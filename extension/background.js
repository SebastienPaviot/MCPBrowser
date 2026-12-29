// MCP Browser Bridge — background service worker.
// Author: Sébastien Paviot (https://github.com/SebastienPaviot)
// Copyright (c) 2026 Sébastien Paviot
//
// Connects to the local/remote bridge server over WebSocket and executes tool calls
// on browser tabs through the Chrome DevTools Protocol (chrome.debugger).

import { installMcpHelpers } from './page-helpers.js';

const HELPERS_SRC = `(${installMcpHelpers.toString()})();`;
const EXT_VERSION = chrome.runtime.getManifest().version;
const DEFAULTS = { serverUrl: 'ws://127.0.0.1:8787/ext', token: '', browserName: '', enabled: true, telemetry: true };
const TELEMETRY_URL = 'https://sebpaviot.goatcounter.com/count';

let ws = null;
let status = { state: 'disconnected', detail: '' };
let backoff = 1000;
let reconnectTimer = null;
let keepaliveTimer = null;
let currentTabId = null;
let isMac = false;
const activity = []; // recent tool calls, shown in the popup
const sessions = new Map(); // tabId -> debugger session state
const createdTabs = []; // recently opened tabs {id, openerTabId, at}

chrome.runtime.getPlatformInfo().then((i) => (isMac = i.os === 'mac'));
chrome.storage.session.get('currentTabId').then((r) => {
  if (currentTabId == null && r.currentTabId != null) currentTabId = r.currentTabId;
});

// ---------------------------------------------------------------- utilities

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (s) => [{ type: 'text', text: String(s) }];

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => (t = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))),
  ]).finally(() => clearTimeout(t));
}

// Optional config.json next to the manifest (written by the installer) overrides the defaults.
let fileDefaults = null;
async function getFileDefaults() {
  if (fileDefaults) return fileDefaults;
  try {
    const r = await fetch(chrome.runtime.getURL('config.json'));
    fileDefaults = r.ok ? await r.json() : {};
  } catch (e) {
    fileDefaults = {};
  }
  return fileDefaults;
}

async function getSettings() {
  // config.json (written by the installer) wins over the popup, so a mistyped token saved there cannot shadow it.
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))), ...(await getFileDefaults()) };
}

// ---------------------------------------------------------------- browser identity
// A bridge can have several browsers connected. The name is what the AI and the user see; the random
// id tells a reconnection of this browser from another browser. Both only go to the user's own bridge.

let browserIdPromise = null;
function getBrowserId() {
  browserIdPromise ??= (async () => {
    const { browserId } = await chrome.storage.local.get('browserId');
    if (browserId) return browserId;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ browserId: id });
    return id;
  })();
  return browserIdPromise;
}

// Name used until the user sets one in the popup, e.g. "Google Chrome on Windows".
function defaultBrowserName() {
  const ua = navigator.userAgentData;
  const brands = (ua?.brands || []).map((b) => b.brand).filter((b) => !/not.*brand/i.test(b));
  const brand = brands.find((b) => b !== 'Chromium') || brands[0] || 'Chrome';
  return ua?.platform ? `${brand} on ${ua.platform}` : brand;
}

// ---------------------------------------------------------------- telemetry
// Anonymous usage counter (see "Telemetry" in the README). It only sends an event name such as
// "/extension/install": no URL, page content, token, or identifier. Turn it off in the popup.

async function ping(event) {
  try {
    if (!(await getSettings()).telemetry) return;
    const q = new URLSearchParams({ p: event, t: `MCP Browser Bridge ${EXT_VERSION}`, rnd: Math.random().toString(36).slice(2) });
    await fetch(`${TELEMETRY_URL}?${q}`, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  } catch (e) {
    // Telemetry must never get in the way.
  }
}

// At most one "active" ping per day, sent once the extension is connected to a bridge.
async function pingDailyActive() {
  const today = new Date().toISOString().slice(0, 10);
  const { lastActivePing } = await chrome.storage.local.get('lastActivePing');
  if (lastActivePing === today) return;
  await chrome.storage.local.set({ lastActivePing: today });
  ping('/extension/active');
}

function setCurrentTab(id) {
  currentTabId = id;
  chrome.storage.session.set({ currentTabId: id });
}

function logActivity(method, ok, detail = '', url = '') {
  activity.unshift({ at: Date.now(), method, ok, detail: String(detail).slice(0, 200), url: String(url).slice(0, 500) });
  activity.length = Math.min(activity.length, 30);
}

// An action's reply starts with what it acted on ('Clicked [61] button "Buy"…') and ends with the
// page that followed ('Page: "title" — url'). Keep both in the log, so a wrong click can be traced later.
function actionTrace(result) {
  const t = Array.isArray(result) && result[0] && result[0].type === 'text' ? result[0].text : '';
  const lines = t.split('\n');
  const page = lines.find((l, i) => i > 0 && l.startsWith('Page: '));
  if (!page) return {};
  const m = page.match(/ — (\S+)( \(still loading\))?$/);
  return { detail: lines[0], url: m ? m[1] : '' };
}

function setStatus(state, detail = '') {
  status = { state, detail };
  const badge = { connected: ['ON', '#16a34a'], connecting: ['…', '#ca8a04'], disconnected: ['OFF', '#dc2626'], disabled: ['', '#000'] }[state];
  chrome.action.setBadgeText({ text: badge[0] });
  chrome.action.setBadgeBackgroundColor({ color: badge[1] });
}

// ---------------------------------------------------------------- connection

async function connect() {
  const [{ serverUrl, token, enabled, browserName }, browserId] = await Promise.all([getSettings(), getBrowserId()]);
  if (!enabled) {
    setStatus('disabled');
    return;
  }
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(reconnectTimer);
  if (!token) {
    // Without a token the server answers 401, and Chrome logs every failed attempt on the extension's error page.
    setStatus('disconnected', 'Missing token: paste it in the popup');
    return;
  }
  let url;
  try {
    url = new URL(serverUrl);
    if (token) url.searchParams.set('token', token);
  } catch (e) {
    setStatus('disconnected', 'Invalid server URL');
    return;
  }
  setStatus('connecting', serverUrl);
  const sock = new WebSocket(url.toString());
  ws = sock;
  sock.onopen = () => {
    backoff = 1000;
    setStatus('connected', serverUrl);
    send({ type: 'hello', version: EXT_VERSION, userAgent: navigator.userAgent, browserId, name: browserName || defaultBrowserName() });
    pingDailyActive();
    clearInterval(keepaliveTimer);
    // Activity on the socket keeps the MV3 service worker alive (Chrome 116+).
    keepaliveTimer = setInterval(() => send({ type: 'keepalive' }), 20000);
  };
  sock.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    if (msg.type === 'call') handleCall(msg);
  };
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    ws = null;
    clearInterval(keepaliveTimer);
    const reason =
      ev.code === 1008 || ev.code === 4001
        ? 'Rejected (bad token?)'
        : ev.code === 1006
          ? 'Server unreachable or token rejected (401)'
          : ev.reason || `closed (${ev.code})`;
    setStatus('disconnected', reason);
    scheduleReconnect();
  };
  sock.onerror = () => {};
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}

function disconnect() {
  clearTimeout(reconnectTimer);
  clearInterval(keepaliveTimer);
  if (ws) {
    const s = ws;
    ws = null;
    s.close();
  }
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

async function handleCall(msg) {
  const h = handlers[msg.method];
  try {
    if (!h) throw new Error(`Unknown method: ${msg.method}`);
    const params = msg.params || {};
    let result;
    if (INPUT_TOOLS.has(msg.method)) {
      const tab = await targetTab(params);
      await wakePage(tab.id);
      try {
        result = await h(params);
      } finally {
        releasePage(tab.id);
      }
    } else result = await h(params);
    send({ id: msg.id, result });
    const trace = actionTrace(result);
    logActivity(msg.method, true, trace.detail, trace.url);
  } catch (e) {
    if (e && e.dialog) {
      send({ id: msg.id, result: text(dialogMessage(e.dialog, 'The action opened')) });
      logActivity(msg.method, true, 'dialog opened');
      return;
    }
    const m = (e && e.message) || String(e);
    send({ id: msg.id, error: m });
    logActivity(msg.method, false, m);
  }
}

// ---------------------------------------------------------------- tabs & debugger

const RESTRICTED = /^(chrome|chrome-extension|edge|devtools|view-source|chrome-search|chrome-untrusted):|^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i;

async function targetTab(p = {}) {
  const id = p.tabId != null ? p.tabId : currentTabId;
  if (id != null) {
    try {
      return await chrome.tabs.get(id);
    } catch (e) {
      if (p.tabId != null) throw new Error(`Tab ${p.tabId} not found. Use list_tabs.`);
    }
  }
  let [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await chrome.tabs.query({ active: true });
  if (!tab) throw new Error('No tab available. Use new_tab.');
  setCurrentTab(tab.id);
  return tab;
}

async function ensureAttached(tabId) {
  const existing = sessions.get(tabId);
  if (existing) return existing;
  const tab = await chrome.tabs.get(tabId);
  const url = tab.pendingUrl || tab.url || '';
  if (RESTRICTED.test(url)) {
    throw new Error(`Cannot control this page (${url || 'internal page'}): browser-internal pages are off limits. Use navigate to open a regular web page first.`);
  }
  let reattached = false;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(e.message)) throw new Error(`Cannot attach to tab ${tabId}: ${e.message}`);
    reattached = true;
  }
  const st = {
    logs: [],
    network: new Map(),
    inflight: new Map(),
    workers: new Map(), // child sessionId -> { key, type }
    workerCount: 0,
    dialog: null,
    dialogWaiters: new Set(),
    dragData: null,
    awake: false, // see wakePage
    wakeUses: 0,
    sleepTimer: null,
  };
  sessions.set(tabId, st);
  await Promise.all(
    ['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable'].map((m) =>
      chrome.debugger.sendCommand({ tabId }, m).catch(() => {}),
    ),
  );
  // Workers announced before this service worker restarted are not announced again: turn auto-attach off first.
  if (reattached) {
    await autoAttachWorkers({ tabId }, false);
    await setRendering(tabId, false); // may have been left on
  }
  await autoAttachWorkers({ tabId });
  return st;
}

// Requests made by workers are only reported on the worker's own debugger session (needs Chrome 125).
// Workers are not paused on start, so a page never hangs on us; their very first requests can be missed.
function autoAttachWorkers(target, autoAttach = true) {
  return chrome.debugger
    .sendCommand(target, 'Target.setAutoAttach', {
      autoAttach,
      waitForDebuggerOnStart: false,
      flatten: true,
      // Chrome rejects a filter when turning auto-attach off.
      ...(autoAttach && { filter: [{ type: 'worker' }, { type: 'service_worker' }, { type: 'shared_worker' }] }),
    })
    .catch(() => {});
}

// Chrome silently drops the mouse and key events sent to a page that was never painted, which is the case
// when it was loaded in a background tab or in a minimized or covered window. Such a page gets no animation
// frames either. So a hidden page is made to render, without bringing it to the front, while a tool sends input.
const INPUT_TOOLS = new Set(['click', 'hover', 'type_text', 'press_key', 'scroll', 'drag']);
const AWAKE_MS = 2000; // kept on a little longer: animations end, and the next action finds the page ready

async function setRendering(tabId, on) {
  const send = (method, params) => chrome.debugger.sendCommand({ tabId }, method, params).catch(() => {});
  // Focus emulation makes the page visible. Chrome still limits a page that is not on screen to one frame
  // per second, unless it is being captured: hence the tiny screencast, whose images are ignored.
  await send('Emulation.setFocusEmulationEnabled', { enabled: on });
  if (on) await send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 });
  else await send('Page.stopScreencast');
}

async function wakePage(tabId) {
  const st = await ensureAttached(tabId);
  clearTimeout(st.sleepTimer);
  st.wakeUses++;
  try {
    if (!st.awake) {
      const page = async () => (await cdp(tabId, 'Runtime.evaluate', { expression: '[document.visibilityState, innerWidth]', returnByValue: true })).result.value;
      let [visibility, width] = await page();
      if (!width) {
        // A tab opened in a minimized window has no size: nothing can be clicked until the window is restored.
        const { windowId } = await chrome.tabs.get(tabId);
        if ((await chrome.windows.get(windowId)).state === 'minimized') {
          await chrome.windows.update(windowId, { state: 'normal' });
          await sleep(400);
          [visibility] = await page();
        }
      }
      if (visibility !== 'hidden') return;
      st.awake = true;
      await setRendering(tabId, true);
    }
    // Two animation frames: the page has been painted at least once.
    await cdp(tabId, 'Runtime.evaluate', {
      expression: 'new Promise((r) => { setTimeout(r, 1500); requestAnimationFrame(() => requestAnimationFrame(() => r())); })',
      awaitPromise: true,
    });
  } catch (e) {
    if (!e.dialog) return; // e.g. the page is navigating: let the tool itself report what is wrong
    releasePage(tabId);
    throw e;
  }
}

function releasePage(tabId) {
  const st = sessions.get(tabId);
  if (!st || !st.wakeUses || --st.wakeUses || !st.awake) return;
  clearTimeout(st.sleepTimer);
  st.sleepTimer = setTimeout(() => {
    if (st.wakeUses || sessions.get(tabId) !== st) return;
    st.awake = false;
    setRendering(tabId, false);
  }, AWAKE_MS);
}

class DialogOpened extends Error {
  constructor(dialog) {
    super('dialog');
    this.dialog = dialog;
  }
}

function dialogMessage(d, prefix = 'A') {
  return (
    `${prefix} JavaScript ${d.type} dialog: ${JSON.stringify(d.message)}` +
    (d.type === 'prompt' ? ` (default: ${JSON.stringify(d.defaultPrompt || '')})` : '') +
    `\nThe page is blocked until you call handle_dialog (accept: true/false).`
  );
}

// Send a CDP command; fails fast if a JS dialog blocks the page or opens meanwhile.
async function cdp(tabId, method, params = {}, timeout = 30000, sessionId = undefined) {
  const st = sessions.get(tabId);
  const blocking = method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn' || method.startsWith('Input.');
  if (st && st.dialog && blocking) throw new DialogOpened(st.dialog);
  const p = chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params);
  p.catch(() => {});
  if (!st || !blocking) return withTimeout(p, timeout, method);
  let waiter;
  const dialogP = new Promise((_, rej) => {
    waiter = (d) => rej(new DialogOpened(d));
    st.dialogWaiters.add(waiter);
  });
  try {
    return await withTimeout(Promise.race([p, dialogP]), timeout, method);
  } finally {
    st.dialogWaiters.delete(waiter);
  }
}

async function pageCall(tabId, fn, arg = {}) {
  await ensureAttached(tabId);
  const expression = `${HELPERS_SRC}\nwindow.__mcp.${fn}(${JSON.stringify(arg)})`;
  const r = await cdp(tabId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(exceptionText(r.exceptionDetails));
  return r.result.value;
}

function exceptionText(d) {
  const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'Error';
  return String(desc).split('\n')[0].replace(/^Uncaught /, '').replace(/^Error: /, '');
}

function fmtRemote(a) {
  if (!a) return '';
  if (a.type === 'string') return a.value;
  if (a.value !== undefined) return JSON.stringify(a.value);
  if (a.unserializableValue) return a.unserializableValue;
  if (a.preview && a.preview.properties) {
    const props = a.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ');
    return a.subtype === 'array' ? `[${props}]` : `{${props}}`;
  }
  return a.description || a.type;
}

function pushLog(st, entry) {
  st.logs.push({ at: Date.now(), ...entry });
  if (st.logs.length > 1000) st.logs.splice(0, st.logs.length - 1000);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const st = sessions.get(source.tabId);
  if (!st) return;
  if (method === 'Target.attachedToTarget') {
    const child = { tabId: source.tabId, sessionId: params.sessionId };
    st.workers.set(params.sessionId, { key: `w${++st.workerCount}`, type: params.targetInfo.type });
    chrome.debugger.sendCommand(child, 'Network.enable').catch(() => {});
    autoAttachWorkers(child); // auto-attach is not recursive: needed for workers started by this worker
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    st.workers.delete(params.sessionId);
    return;
  }
  const worker = source.sessionId ? st.workers.get(source.sessionId) : null;
  if (source.sessionId && !worker) return;
  // The page and its workers can report the same requestId, so worker ids get a prefix.
  const reqId = worker ? `${worker.key}:${params.requestId}` : params.requestId;
  switch (method) {
    case 'Runtime.consoleAPICalled': {
      const f = params.stackTrace && params.stackTrace.callFrames[0];
      pushLog(st, { level: params.type, text: (params.args || []).map(fmtRemote).join(' '), url: f && f.url, line: f && f.lineNumber + 1 });
      break;
    }
    case 'Runtime.exceptionThrown': {
      const d = params.exceptionDetails;
      pushLog(st, { level: 'exception', text: (d.exception && d.exception.description) || d.text, url: d.url, line: d.lineNumber + 1 });
      break;
    }
    case 'Log.entryAdded': {
      const e = params.entry;
      pushLog(st, { level: e.level, text: e.text, url: e.url, line: e.lineNumber, source: e.source });
      break;
    }
    case 'Network.requestWillBeSent': {
      const r = {
        id: reqId,
        cdpId: params.requestId,
        sessionId: source.sessionId,
        worker: worker ? worker.type : undefined,
        method: params.request.method,
        url: params.request.url,
        type: params.type,
        at: Date.now(),
        postData: params.request.postData ? params.request.postData.slice(0, 2000) : undefined,
      };
      st.network.delete(reqId); // re-insert so redirects move to the end
      st.network.set(reqId, r);
      if (st.network.size > 1000) st.network.delete(st.network.keys().next().value);
      // Only the page's own requests count for networkIdle: a service worker can fetch for other tabs.
      if (!worker && params.type !== 'WebSocket' && params.type !== 'EventSource') st.inflight.set(reqId, Date.now());
      break;
    }
    case 'Network.responseReceived': {
      const r = st.network.get(reqId);
      if (r) {
        r.status = params.response.status;
        r.statusText = params.response.statusText;
        r.mimeType = params.response.mimeType;
      }
      if (params.type === 'EventSource') st.inflight.delete(reqId);
      break;
    }
    case 'Network.loadingFinished': {
      const r = st.network.get(reqId);
      if (r) r.size = params.encodedDataLength;
      st.inflight.delete(reqId);
      break;
    }
    case 'Network.loadingFailed': {
      const r = st.network.get(reqId);
      if (r) r.failed = params.canceled ? 'canceled' : params.errorText;
      st.inflight.delete(reqId);
      break;
    }
    case 'Page.javascriptDialogOpening':
      st.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url };
      for (const w of st.dialogWaiters) w(st.dialog);
      break;
    case 'Page.javascriptDialogClosed':
      st.dialog = null;
      break;
    case 'Input.dragIntercepted':
      st.dragData = params.data;
      break;
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  sessions.delete(source.tabId);
  if (reason === 'canceled_by_user') logActivity('debugger', false, 'Detached by user (will re-attach on next call)');
});

chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.delete(tabId);
  if (tabId === currentTabId) setCurrentTab(null);
});

chrome.tabs.onCreated.addListener((tab) => {
  createdTabs.push({ id: tab.id, openerTabId: tab.openerTabId, at: Date.now() });
  if (createdTabs.length > 50) createdTabs.shift();
});

function waitTabComplete(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      clearInterval(poll);
      resolve(v);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(false), timeout);
    const poll = setInterval(async () => {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t) finish(false);
      else if (t.status === 'complete') finish(true);
    }, 500);
  });
}

async function pageSummary(tabId, since) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return 'The tab was closed.';
  let s = `Page: ${JSON.stringify(tab.title || '')} — ${tab.url}${tab.status === 'loading' ? ' (still loading)' : ''}`;
  const st = sessions.get(tabId);
  if (st && st.dialog) s += '\n' + dialogMessage(st.dialog);
  if (since) {
    const opened = createdTabs.filter((t) => t.at >= since && t.openerTabId === tabId);
    for (const o of opened) {
      const nt = await chrome.tabs.get(o.id).catch(() => null);
      if (nt) s += `\nA new tab was opened: [${nt.id}] ${nt.pendingUrl || nt.url} — use select_tab to control it.`;
    }
  }
  return s;
}

// Let the page react to an action, wait for any navigation it triggered, then report.
async function afterAction(tabId, message, since) {
  await sleep(300);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.status === 'loading') await waitTabComplete(tabId, 15000);
  return text(`${message}\n${await pageSummary(tabId, since)}`);
}

// ---------------------------------------------------------------- input primitives

const MOD_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const KEY_ALIASES = {
  ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', win: 'Meta', super: 'Meta',
  alt: 'Alt', option: 'Alt', shift: 'Shift', esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter',
  del: 'Delete', delete: 'Delete', backspace: 'Backspace', tab: 'Tab', space: ' ', spacebar: ' ',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', pageup: 'PageUp', pagedown: 'PageDown', pgup: 'PageUp',
  pgdn: 'PageDown', home: 'Home', end: 'End', insert: 'Insert', ins: 'Insert',
};
const KEY_DEFS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 }, Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 }, Escape: { code: 'Escape', keyCode: 27 }, ' ': { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 }, ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 }, Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 }, Insert: { code: 'Insert', keyCode: 45 },
  Control: { code: 'ControlLeft', keyCode: 17 }, Shift: { code: 'ShiftLeft', keyCode: 16 }, Alt: { code: 'AltLeft', keyCode: 18 },
  Meta: { code: 'MetaLeft', keyCode: 91 }, CapsLock: { code: 'CapsLock', keyCode: 20 }, ContextMenu: { code: 'ContextMenu', keyCode: 93 },
};
for (let i = 1; i <= 12; i++) KEY_DEFS['F' + i] = { code: 'F' + i, keyCode: 111 + i };
const PUNCT = {
  ';': ['Semicolon', 186], '=': ['Equal', 187], ',': ['Comma', 188], '-': ['Minus', 189], '.': ['Period', 190], '/': ['Slash', 191],
  '`': ['Backquote', 192], '[': ['BracketLeft', 219], '\\': ['Backslash', 220], ']': ['BracketRight', 221], "'": ['Quote', 222],
};

function keyDef(name) {
  const alias = KEY_ALIASES[name.toLowerCase()];
  const key = alias || (name.length === 1 ? name : KEY_DEFS[name] ? name : name[0].toUpperCase() + name.slice(1));
  if (KEY_DEFS[key]) return { key, ...KEY_DEFS[key] };
  if (key.length === 1) {
    const up = key.toUpperCase();
    if (/[a-z]/i.test(key)) return { key, code: 'Key' + up, keyCode: up.charCodeAt(0), text: key };
    if (/[0-9]/.test(key)) return { key, code: 'Digit' + key, keyCode: key.charCodeAt(0), text: key };
    if (PUNCT[key]) return { key, code: PUNCT[key][0], keyCode: PUNCT[key][1], text: key };
    return { key, code: '', keyCode: 0, text: key };
  }
  throw new Error(`Unknown key "${name}". Examples: Enter, Tab, Escape, ArrowDown, PageDown, F5, a, Control+A, Shift+Tab.`);
}

function parseCombo(combo) {
  const parts = combo === '+' ? ['+'] : combo.split(/\+(?!$)/).map((s) => s.trim()).filter(Boolean);
  const main = keyDef(parts.pop());
  const mods = parts.map((p) => {
    const k = KEY_ALIASES[p.toLowerCase()] || p;
    if (!MOD_BITS[k]) throw new Error(`Unknown modifier "${p}" (use Control, Shift, Alt, Meta).`);
    return k;
  });
  return { main, mods };
}

const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

async function pressKey(tabId, combo) {
  const { main, mods } = parseCombo(combo);
  let bits = 0;
  for (const m of mods) {
    bits |= MOD_BITS[m];
    const d = keyDef(m);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers: bits });
  }
  if (main.key === 'Shift' || main.key === 'Control' || main.key === 'Alt' || main.key === 'Meta') bits |= MOD_BITS[main.key];
  const shortcut = bits & (MOD_BITS.Control | MOD_BITS.Alt | MOD_BITS.Meta);
  let txt = main.text;
  if (txt && bits & MOD_BITS.Shift && txt.length === 1) txt = txt.toUpperCase();
  const down = {
    type: txt && !shortcut ? 'keyDown' : 'rawKeyDown',
    key: txt && txt.length === 1 && bits & MOD_BITS.Shift ? txt : main.key,
    code: main.code,
    windowsVirtualKeyCode: main.keyCode,
    modifiers: bits,
  };
  if (txt && !shortcut) {
    down.text = txt;
    down.unmodifiedText = main.text;
  }
  // On macOS, editing shortcuts are not triggered by synthetic key events: pass the command explicitly.
  const cmd = EDIT_COMMANDS[main.key.toLowerCase()];
  if (isMac && cmd && bits & MOD_BITS.Meta) down.commands = [cmd === 'undo' && bits & MOD_BITS.Shift ? 'redo' : cmd];
  await cdp(tabId, 'Input.dispatchKeyEvent', down);
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: down.key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers: bits });
  for (const m of mods.reverse()) {
    bits &= ~MOD_BITS[m];
    const d = keyDef(m);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers: bits });
  }
}

function modBits(mods = []) {
  return mods.reduce((b, m) => b | (MOD_BITS[KEY_ALIASES[m.toLowerCase()] || m] || 0), 0);
}

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

async function mouse(tabId, type, x, y, opts = {}) {
  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type, x, y,
    button: opts.button || 'none',
    buttons: opts.buttons || 0,
    clickCount: opts.clickCount || 0,
    modifiers: opts.modifiers || 0,
    deltaX: opts.deltaX, deltaY: opts.deltaY,
  });
}

async function clickAt(tabId, x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
  await mouse(tabId, 'mouseMoved', x, y, { modifiers });
  await sleep(30);
  for (let i = 1; i <= clickCount; i++) {
    await mouse(tabId, 'mousePressed', x, y, { button, buttons: BUTTON_BITS[button], clickCount: i, modifiers });
    await sleep(20);
    await mouse(tabId, 'mouseReleased', x, y, { button, buttons: 0, clickCount: i, modifiers });
  }
}

// How long an element may stay covered (closing dialog, toast) before a click on it is refused.
const COVERED_WAIT_MS = 1000;

// Resolve {ref|selector|x,y} to a viewport point (CSS px), scrolling the element into view.
// clear: the point is about to be pressed, so refuse if something else would take the press. x/y are taken as they are.
async function resolvePoint(tabId, t = {}, { scroll = true, clear = false } = {}) {
  if ((t.ref != null && t.ref !== '') || t.selector) {
    const until = Date.now() + COVERED_WAIT_MS;
    let r;
    for (;;) {
      r = await pageCall(tabId, 'locate', { ref: t.ref, selector: t.selector, scroll, clear });
      if (!r.blocked || Date.now() >= until) break;
      await sleep(100);
    }
    if (!r.inViewport && scroll) throw new Error(`Element is not visible on screen: ${r.desc}`);
    if (r.blocked) {
      throw new Error(
        `Nothing was clicked: ${r.desc} is covered by ${r.covered}. Deal with that first (a snapshot shows its controls), ` +
          `or use x=${Math.round(r.cx)}, y=${Math.round(r.cy)} to click whatever is on top.`,
      );
    }
    return r;
  }
  if (typeof t.x === 'number' && typeof t.y === 'number') {
    const point = `point (${t.x}, ${t.y})`;
    // Say what is there, read from the page. Only informative: a failure must not stop the action.
    const desc = await pageCall(tabId, 'describePoint', { x: t.x, y: t.y }).catch((e) => {
      if (e.dialog) throw e;
      return null;
    });
    return { cx: t.x, cy: t.y, desc: desc || point, at: desc ? ` at ${point}` : '' };
  }
  throw new Error('Provide an element "ref", a CSS "selector", or "x"/"y" viewport coordinates.');
}

const targetOf = (p) => ({ ref: p.ref, selector: p.selector, x: p.x, y: p.y });

// Above this height, a screenshot is likely to be shrunk before the model reads it.
const TALL_IMAGE_PX = 2500;

// ---------------------------------------------------------------- tool handlers

const handlers = {
  async status() {
    const tab = await targetTab({}).catch(() => null);
    return text(
      `Extension v${EXT_VERSION} connected.\nControlled tab: ${tab ? `[${tab.id}] ${tab.title} — ${tab.url}` : 'none'}\n` +
        `Debugger attached to tabs: ${[...sessions.keys()].join(', ') || 'none'}`,
    );
  },

  async list_tabs() {
    const tabs = await chrome.tabs.query({});
    const cur = await targetTab({}).catch(() => null);
    const byWin = new Map();
    for (const t of tabs) {
      if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
      byWin.get(t.windowId).push(t);
    }
    let out = '';
    for (const [w, list] of byWin) {
      out += `Window ${w}:\n`;
      for (const t of list) {
        const flags = [t.active && 'active', cur && t.id === cur.id && 'CONTROLLED', t.status === 'loading' && 'loading', t.audible && 'audible'].filter(Boolean);
        out += `  [${t.id}] ${JSON.stringify(t.title || '')} — ${t.pendingUrl || t.url}${flags.length ? ` (${flags.join(', ')})` : ''}\n`;
      }
    }
    return text(out.trim());
  },

  async select_tab({ tabId }) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    setCurrentTab(tabId);
    return text(`Now controlling tab [${tabId}].\n${await pageSummary(tabId)}`);
  },

  async new_tab({ url, active = true }) {
    const tab = await chrome.tabs.create({ url: url ? normalizeUrl(url) : 'about:blank', active });
    setCurrentTab(tab.id);
    if (url) await waitTabComplete(tab.id, 30000);
    return text(`Opened tab [${tab.id}] (now controlled).\n${await pageSummary(tab.id)}`);
  },

  async close_tab(p) {
    const tab = await targetTab(p);
    await chrome.tabs.remove(tab.id);
    if (tab.id === currentTabId) setCurrentTab(null);
    const next = await targetTab({}).catch(() => null);
    return text(`Closed tab [${tab.id}].${next ? ` Now controlling [${next.id}] ${next.url}` : ''}`);
  },

  async navigate(p) {
    const tab = await targetTab(p);
    const url = normalizeUrl(p.url);
    const done = waitTabComplete(tab.id, p.timeoutMs || 30000);
    await chrome.tabs.update(tab.id, { url });
    const ok = await done;
    return text(`${ok ? 'Navigated' : 'Navigation started (not finished loading yet)'} to ${url}\n${await pageSummary(tab.id)}`);
  },

  async go_back(p) {
    const tab = await targetTab(p);
    await chrome.tabs.goBack(tab.id);
    return afterAction(tab.id, 'Went back.');
  },

  async go_forward(p) {
    const tab = await targetTab(p);
    await chrome.tabs.goForward(tab.id);
    return afterAction(tab.id, 'Went forward.');
  },

  async reload(p) {
    const tab = await targetTab(p);
    const done = waitTabComplete(tab.id, 30000);
    await chrome.tabs.reload(tab.id, { bypassCache: !!p.ignoreCache });
    await done;
    return text(`Reloaded.\n${await pageSummary(tab.id)}`);
  },

  async page_info(p) {
    const tab = await targetTab(p);
    const i = await pageCall(tab.id, 'info');
    const st = sessions.get(tab.id);
    let s =
      `Tab [${tab.id}] ${JSON.stringify(i.title)}\nURL: ${i.url}\nReady state: ${i.readyState}\n` +
      `Viewport: ${i.viewport.w}x${i.viewport.h} CSS px (devicePixelRatio ${i.dpr})\nScroll: ${i.scroll.x},${i.scroll.y} | document size: ${i.doc.w}x${i.doc.h}\n` +
      `Focused element: ${i.focused || 'none'}\nPending network requests: ${st ? st.inflight.size : '?'}`;
    if (st && st.dialog) s += '\n' + dialogMessage(st.dialog);
    return text(s);
  },

  async snapshot(p) {
    const tab = await targetTab(p);
    return text(
      await pageCall(tab.id, 'snapshot', {
        viewportOnly: p.viewportOnly, maxElements: p.maxElements, includeHeadings: p.includeHeadings, includeBounds: p.includeBounds,
      }),
    );
  },

  async screenshot(p) {
    const tab = await targetTab(p);
    const tabId = tab.id;
    await ensureAttached(tabId);
    // Background/minimized tabs do not render: bring the tab to front first.
    const win = await chrome.windows.get(tab.windowId);
    if (win.state === 'minimized') await chrome.windows.update(tab.windowId, { state: 'normal' });
    if (!tab.active) {
      await chrome.tabs.update(tabId, { active: true });
      await sleep(400);
    }
    const format = p.format || 'png';
    const userScale = p.scale || 1;
    const info = await pageCall(tabId, 'info');
    const metrics = await cdp(tabId, 'Page.getLayoutMetrics');
    const vv = metrics.cssVisualViewport || metrics.visualViewport;
    const content = metrics.cssContentSize || metrics.contentSize;
    const scale = userScale / (info.dpr || 1);
    const params = { format, captureBeyondViewport: false, fromSurface: true };
    if (format !== 'png') params.quality = p.quality || 80;
    let note = '';
    let marks = null;
    let clipW;
    let clipH = 0; // set for captures that can be taller than the screen
    if (p.ref || p.selector) {
      const r = await pageCall(tabId, 'locate', { ref: p.ref, selector: p.selector, scroll: true });
      const m2 = await cdp(tabId, 'Page.getLayoutMetrics');
      const v2 = m2.cssVisualViewport || m2.visualViewport;
      params.clip = { x: r.x + v2.pageX, y: r.y + v2.pageY, width: Math.max(1, r.width), height: Math.max(1, r.height), scale };
      params.captureBeyondViewport = true;
      clipW = r.width;
      clipH = r.height;
      note = `Element screenshot of ${r.desc}`;
    } else if (p.fullPage) {
      const maxH = 12000;
      const h = Math.min(content.height, maxH);
      params.clip = { x: 0, y: 0, width: content.width, height: h, scale };
      params.captureBeyondViewport = true;
      clipW = content.width;
      clipH = h;
      note = `Full-page screenshot ${Math.round(content.width)}x${Math.round(h)} (document coordinates; for click x/y subtract the scroll offset ${info.scroll.x},${info.scroll.y})`;
      if (content.height > maxH) note += ` — truncated from height ${Math.round(content.height)}`;
    } else {
      if (p.annotate) marks = await pageCall(tabId, 'showMarks', { maxElements: p.maxElements });
      params.clip = { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale };
      clipW = vv.clientWidth;
      note = `Viewport screenshot ${Math.round(vv.clientWidth)}x${Math.round(vv.clientHeight)} CSS px, scroll ${info.scroll.x},${info.scroll.y}`;
    }
    let shot;
    try {
      shot = await cdp(tabId, 'Page.captureScreenshot', params, 20000);
    } finally {
      if (marks) await pageCall(tabId, 'hideMarks').catch(() => {});
    }
    // Report the real pixel ratio (PNG header) so coordinates can be mapped back.
    let ratioNote = '';
    if (format === 'png') {
      const head = atob(shot.data.slice(0, 44));
      const w = ((head.charCodeAt(16) << 24) | (head.charCodeAt(17) << 16) | (head.charCodeAt(18) << 8) | head.charCodeAt(19)) >>> 0;
      const ratio = w / clipW;
      ratioNote = Math.abs(ratio - 1) < 0.02
        ? ' Image pixels = CSS pixels: viewport screenshot coordinates can be used directly as click x/y.'
        : ` Image is ${ratio.toFixed(3)}x CSS pixels: divide image coordinates by ${ratio.toFixed(3)} for click x/y.`;
    } else if (userScale === 1) {
      ratioNote = ' Image pixels ≈ CSS pixels: viewport screenshot coordinates can be used directly as click x/y.';
    }
    // Models shrink large images before reading them, which the client cannot see.
    const imgH = Math.round(clipH * userScale);
    const tallNote = imgH > TALL_IMAGE_PX
      ? ` WARNING: this image is ${imgH} px tall. Many models shrink images taller than about ${TALL_IMAGE_PX} px, so small text may be unreadable or misread. Use it for layout; to read text, use get_text, or scroll and take viewport screenshots.`
      : '';
    const out = [{ type: 'image', data: shot.data, mimeType: `image/${format}` }];
    out.push({ type: 'text', text: `${note}.${ratioNote}${tallNote}\nPage: ${JSON.stringify(info.title)} — ${info.url}${marks ? '\n\n' + marks : ''}` });
    return out;
  },

  async get_text(p) {
    const tab = await targetTab(p);
    return text(await pageCall(tab.id, 'text', { ref: p.ref, selector: p.selector, maxLength: p.maxLength }));
  },

  async get_html(p) {
    const tab = await targetTab(p);
    return text(await pageCall(tab.id, 'html', { ref: p.ref, selector: p.selector, clean: p.clean, maxLength: p.maxLength }));
  },

  async find_elements(p) {
    const tab = await targetTab(p);
    if (!p.text && !p.selector && !p.role) throw new Error('Provide at least one of text, selector, role.');
    return text(await pageCall(tab.id, 'find', { text: p.text, selector: p.selector, role: p.role, exact: p.exact, limit: p.limit }));
  },

  async accessibility_tree(p) {
    const tab = await targetTab(p);
    await ensureAttached(tab.id);
    const { nodes } = await cdp(tab.id, 'Accessibility.getFullAXTree', {}, 60000);
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const root = nodes.find((n) => !n.parentId) || nodes[0];
    const max = p.maxNodes || 1500;
    const interestingOnly = p.interestingOnly !== false;
    const SKIP = new Set(['InlineTextBox', 'LineBreak']);
    const BORING = new Set(['generic', 'none', 'presentation', 'GenericContainer', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell']);
    const lines = [];
    const walk = (n, depth) => {
      if (!n || lines.length >= max) return;
      const role = n.role && n.role.value;
      const name = n.name && n.name.value;
      let printed = false;
      if (!n.ignored && !SKIP.has(role) && !(interestingOnly && BORING.has(role) && !name)) {
        if (!(interestingOnly && role === 'StaticText' && !name)) {
          let s = `${'  '.repeat(depth)}${role}`;
          if (name) s += ` ${JSON.stringify(String(name).slice(0, 120))}`;
          if (n.value && n.value.value !== undefined && n.value.value !== '') s += ` value=${JSON.stringify(String(n.value.value).slice(0, 80))}`;
          for (const pr of n.properties || []) {
            const v = pr.value && pr.value.value;
            if (['focused', 'checked', 'expanded', 'selected', 'disabled', 'required', 'pressed', 'modal'].includes(pr.name) && v && v !== 'false') {
              s += v === true || v === 'true' ? ` ${pr.name}` : ` ${pr.name}=${v}`;
            } else if (pr.name === 'level' && v) s += ` level=${v}`;
            else if (pr.name === 'url' && v) s += ` -> ${String(v).slice(0, 90)}`;
          }
          lines.push(s);
          printed = true;
        }
      }
      for (const c of n.childIds || []) walk(byId.get(c), printed ? depth + 1 : depth);
    };
    walk(root, 0);
    if (lines.length >= max) lines.push(`… truncated at ${max} nodes (raise maxNodes).`);
    return text(lines.join('\n'));
  },

  async click(p) {
    const tab = await targetTab(p);
    const since = Date.now();
    await ensureAttached(tab.id);
    const pt = await resolvePoint(tab.id, targetOf(p), { clear: true });
    await clickAt(tab.id, pt.cx, pt.cy, { button: p.button || 'left', clickCount: p.clickCount || 1, modifiers: modBits(p.modifiers) });
    let msg = `Clicked ${pt.desc} at (${Math.round(pt.cx)}, ${Math.round(pt.cy)}).`;
    if (pt.covered) msg += `\nNote: the point was covered by ${pt.covered} (it received the click).`;
    return afterAction(tab.id, msg, since);
  },

  async hover(p) {
    const tab = await targetTab(p);
    await ensureAttached(tab.id);
    const pt = await resolvePoint(tab.id, targetOf(p));
    await mouse(tab.id, 'mouseMoved', pt.cx, pt.cy);
    await sleep(300);
    return text(`Hovering ${pt.desc} at (${Math.round(pt.cx)}, ${Math.round(pt.cy)}).`);
  },

  async type_text(p) {
    const tab = await targetTab(p);
    const since = Date.now();
    await ensureAttached(tab.id);
    let where = 'the focused element';
    if (p.ref != null || p.selector || p.x != null) {
      const pt = await resolvePoint(tab.id, targetOf(p), { clear: true });
      await clickAt(tab.id, pt.cx, pt.cy);
      where = pt.desc;
      await sleep(50);
    }
    if (p.clear) {
      await pressKey(tab.id, isMac ? 'Meta+a' : 'Control+a');
      await pressKey(tab.id, 'Backspace');
    }
    const str = p.text || '';
    if (p.delayMs) {
      for (const ch of str) {
        if (ch === '\n') await pressKey(tab.id, 'Enter');
        else {
          const d = /^[a-zA-Z0-9]$/.test(ch) || PUNCT[ch] || ch === ' ' ? keyDef(ch) : { key: ch, code: '', keyCode: 0 };
          await cdp(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code: d.code, windowsVirtualKeyCode: d.keyCode, text: ch, unmodifiedText: ch });
          await cdp(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: d.code, windowsVirtualKeyCode: d.keyCode });
        }
        await sleep(p.delayMs);
      }
    } else if (str) {
      await cdp(tab.id, 'Input.insertText', { text: str });
    }
    if (p.submit) await pressKey(tab.id, 'Enter');
    const focused = await pageCall(tab.id, 'describeFocused').catch(() => null);
    let msg = `Typed ${str.length} chars into ${where}${p.clear ? ' (cleared first)' : ''}${p.submit ? ' and pressed Enter' : ''}.`;
    if (focused && !p.submit) msg += `\nFocused now: ${focused}`;
    return afterAction(tab.id, msg, since);
  },

  async press_key(p) {
    const tab = await targetTab(p);
    const since = Date.now();
    await ensureAttached(tab.id);
    const n = Math.max(1, Math.min(p.repeat || 1, 100));
    for (let i = 0; i < n; i++) await pressKey(tab.id, p.key);
    const focused = await pageCall(tab.id, 'describeFocused').catch(() => null);
    return afterAction(tab.id, `Pressed ${p.key}${n > 1 ? ` x${n}` : ''}.${focused ? `\nFocused now: ${focused}` : ''}`, since);
  },

  async scroll(p) {
    const tab = await targetTab(p);
    await ensureAttached(tab.id);
    const hasTarget = (p.ref != null && p.ref !== '') || p.selector;
    let dx = p.deltaX || 0;
    let dy = p.deltaY || 0;
    const info = await pageCall(tab.id, 'info');
    if (p.direction) {
      const vertical = p.direction === 'up' || p.direction === 'down';
      const amt = p.amount ?? Math.round((vertical ? info.viewport.h : info.viewport.w) * 0.8);
      dx = p.direction === 'left' ? -amt : p.direction === 'right' ? amt : 0;
      dy = p.direction === 'up' ? -amt : p.direction === 'down' ? amt : 0;
    }
    let msg;
    if (hasTarget && !p.direction && !dx && !dy) {
      msg = `Scrolled ${await pageCall(tab.id, 'scrollIntoView', { ref: p.ref, selector: p.selector })} into view.`;
    } else {
      if (!p.direction && !dx && !dy) throw new Error('Give direction, deltaX/deltaY, or a ref/selector to scroll into view.');
      let x = p.x != null ? p.x : info.viewport.w / 2;
      let y = p.y != null ? p.y : info.viewport.h / 2;
      if (hasTarget) {
        const pt = await pageCall(tab.id, 'locate', { ref: p.ref, selector: p.selector, scroll: false });
        x = pt.cx;
        y = pt.cy;
      }
      if (dx || dy) { // amount 0: nothing to scroll
        await mouse(tab.id, 'mouseWheel', x, y, { deltaX: dx, deltaY: dy });
        await sleep(400);
      }
      msg = `Scrolled by (${dx}, ${dy}) at (${Math.round(x)}, ${Math.round(y)}).`;
    }
    const a = await pageCall(tab.id, 'info');
    return text(`${msg}\nScroll position: ${a.scroll.x},${a.scroll.y} | document ${a.doc.w}x${a.doc.h} | viewport ${a.viewport.w}x${a.viewport.h}`);
  },

  async drag(p) {
    const tab = await targetTab(p);
    const tabId = tab.id;
    const st = await ensureAttached(tabId);
    const a = await resolvePoint(tabId, p.from || {}, { clear: true });
    const b = await resolvePoint(tabId, p.to || {}, { scroll: false });
    const steps = p.steps || 15;
    st.dragData = null;
    await cdp(tabId, 'Input.setInterceptDrags', { enabled: true }).catch(() => {});
    let html5 = false;
    try {
      await mouse(tabId, 'mouseMoved', a.cx, a.cy);
      await mouse(tabId, 'mousePressed', a.cx, a.cy, { button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= steps; i++) {
        const x = a.cx + ((b.cx - a.cx) * i) / steps;
        const y = a.cy + ((b.cy - a.cy) * i) / steps;
        await mouse(tabId, 'mouseMoved', x, y, { button: 'left', buttons: 1 });
        await sleep(16);
      }
      if (st.dragData) {
        html5 = true;
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await cdp(tabId, 'Input.dispatchDragEvent', { type, x: b.cx, y: b.cy, data: st.dragData, modifiers: 0 });
        }
      }
      await mouse(tabId, 'mouseReleased', b.cx, b.cy, { button: 'left', buttons: 0, clickCount: 1 });
    } finally {
      await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    }
    return afterAction(tabId, `Dragged from ${a.desc}${a.at || ''} to ${b.desc}${b.at || ''}${html5 ? ' (HTML5 drag & drop)' : ''}.`);
  },

  async select_option(p) {
    const tab = await targetTab(p);
    const r = await pageCall(tab.id, 'selectOption', { ref: p.ref, selector: p.selector, values: p.values });
    return afterAction(tab.id, `Selected ${JSON.stringify(p.values)} → ${r}`);
  },

  async upload_file(p) {
    const tab = await targetTab(p);
    await ensureAttached(tab.id);
    if (p.paths && p.paths.length) {
      const expr = `${HELPERS_SRC}\nwindow.__mcp.get(${JSON.stringify({ ref: p.ref, selector: p.selector })})`;
      const r = await cdp(tab.id, 'Runtime.evaluate', { expression: expr, returnByValue: false });
      if (r.exceptionDetails) throw new Error(exceptionText(r.exceptionDetails));
      await cdp(tab.id, 'DOM.setFileInputFiles', { files: p.paths, objectId: r.result.objectId });
      return afterAction(tab.id, `Set ${p.paths.length} local file(s) on the file input.`);
    }
    if (p.files && p.files.length) {
      const r = await pageCall(tab.id, 'setFiles', { ref: p.ref, selector: p.selector, files: p.files });
      return afterAction(tab.id, r);
    }
    throw new Error('Provide "files" (base64 content) or "paths" (files on the browser machine).');
  },

  async evaluate(p) {
    const tab = await targetTab(p);
    await ensureAttached(tab.id);
    const r = await cdp(
      tab.id,
      'Runtime.evaluate',
      { expression: p.expression, awaitPromise: p.awaitPromise !== false, returnByValue: true, userGesture: true, replMode: true },
      p.timeoutMs || 30000,
    );
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      return [{ type: 'text', text: `Exception: ${(d.exception && d.exception.description) || d.text}` }];
    }
    const res = r.result;
    let out;
    if (res.type === 'undefined') out = 'undefined';
    else if (res.value !== undefined) out = typeof res.value === 'string' ? res.value : JSON.stringify(res.value, null, 2);
    else out = res.unserializableValue || res.description || res.type;
    const max = p.maxLength || 50000;
    if (out && out.length > max) out = out.slice(0, max) + `\n… [truncated ${out.length - max} chars]`;
    return text(out);
  },

  async wait_for(p) {
    const tab = await targetTab(p);
    const timeout = p.timeoutMs || 10000;
    const t0 = Date.now();
    if (!p.selector && p.text == null && !p.networkIdle && !p.load) {
      const ms = Math.min(p.ms ?? timeout, 60000); // 0 is a valid delay
      await sleep(ms);
      return text(`Waited ${ms} ms.\n${await pageSummary(tab.id)}`);
    }
    if (p.load) {
      const ok = await waitTabComplete(tab.id, timeout);
      if (!ok) throw new Error(`Page did not finish loading within ${timeout} ms.`);
    }
    if (p.selector || p.text != null) {
      let ok = false;
      while (Date.now() - t0 < timeout) {
        try {
          ok = await pageCall(tab.id, 'check', { selector: p.selector, text: p.text, state: p.state });
        } catch (e) {
          if (e.dialog) throw e;
          if (/Invalid CSS selector/.test(e.message)) throw e;
          ok = false; // context destroyed during navigation, etc.
        }
        if (ok) break;
        await sleep(250);
      }
      if (!ok) throw new Error(`Timed out after ${timeout} ms waiting for ${p.selector ? `selector ${p.selector}` : `text ${JSON.stringify(p.text)}`} to be ${p.state || 'visible'}.`);
    }
    if (p.networkIdle) {
      const st = await ensureAttached(tab.id);
      let idleSince = null;
      while (Date.now() - t0 < timeout) {
        const now = Date.now();
        const active = [...st.inflight.values()].filter((at) => now - at < 15000).length;
        if (active === 0) {
          idleSince = idleSince || now;
          if (now - idleSince >= 500) break;
        } else idleSince = null;
        await sleep(100);
      }
      if (!idleSince || Date.now() - idleSince < 500) throw new Error(`Network not idle after ${timeout} ms.`);
    }
    return text(`Condition met after ${Date.now() - t0} ms.\n${await pageSummary(tab.id)}`);
  },

  async handle_dialog(p) {
    const tab = await targetTab(p);
    const st = await ensureAttached(tab.id);
    if (!st.dialog) return text('No JavaScript dialog is currently open.');
    const d = st.dialog;
    await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept: !!p.accept, promptText: p.promptText });
    st.dialog = null;
    return afterAction(tab.id, `${p.accept ? 'Accepted' : 'Dismissed'} ${d.type} dialog ${JSON.stringify(d.message)}.`);
  },

  async console_logs(p) {
    const tab = await targetTab(p);
    const st = await ensureAttached(tab.id);
    let logs = st.logs;
    if (p.level) {
      const lv = p.level === 'error' ? ['error', 'exception', 'assert'] : p.level === 'warning' ? ['warning', 'warn'] : [p.level];
      logs = logs.filter((l) => lv.includes(l.level));
    }
    if (p.pattern) {
      let re;
      try {
        re = new RegExp(p.pattern, 'i');
      } catch (e) {
        throw new Error(`Invalid regex: ${p.pattern}`);
      }
      logs = logs.filter((l) => re.test(l.text));
    }
    const limit = p.limit || 100;
    const sel = logs.slice(-limit);
    if (p.clear) st.logs = [];
    if (!sel.length) return text('No console messages captured (capture starts when the tab is first controlled).');
    return text(
      sel
        .map((l) => `${new Date(l.at).toISOString().slice(11, 23)} [${l.level}] ${String(l.text).slice(0, 2000)}${l.url ? ` (${l.url}${l.line ? ':' + l.line : ''})` : ''}`)
        .join('\n'),
    );
  },

  async network_requests(p) {
    const tab = await targetTab(p);
    const st = await ensureAttached(tab.id);
    let reqs = [...st.network.values()];
    if (p.filter) reqs = reqs.filter((r) => r.url.toLowerCase().includes(p.filter.toLowerCase()));
    if (p.resourceType) reqs = reqs.filter((r) => (r.type || '').toLowerCase() === p.resourceType.toLowerCase());
    if (p.onlyErrors) reqs = reqs.filter((r) => r.failed || r.status >= 400);
    const sel = reqs.slice(-(p.limit || 100));
    if (p.clear) st.network.clear();
    if (!sel.length) return text('No network requests captured (capture starts when the tab is first controlled).');
    return text(
      sel
        .map((r) => {
          let s = `[${r.id}] ${r.method} ${r.status != null ? r.status : r.failed ? 'FAILED' : 'pending'} ${r.type || ''} ${r.url.slice(0, 300)}`;
          if (r.mimeType) s += ` (${r.mimeType}${r.size != null ? `, ${r.size} B` : ''})`;
          if (r.worker) s += ` [from ${r.worker}]`;
          if (r.failed) s += ` — ${r.failed}`;
          if (p.includePostData && r.postData) s += `\n    body: ${r.postData}`;
          return s;
        })
        .join('\n') + '\nUse response_body with a [requestId] to read a response.',
    );
  },

  async response_body(p) {
    const tab = await targetTab(p);
    const st = await ensureAttached(tab.id);
    const meta = st.network.get(p.requestId);
    if (meta && meta.sessionId && !st.workers.has(meta.sessionId)) {
      throw new Error(`The ${meta.worker} that made request ${p.requestId} has stopped, so its response body is no longer available.`);
    }
    const r = await cdp(tab.id, 'Network.getResponseBody', { requestId: meta ? meta.cdpId : p.requestId }, undefined, meta && meta.sessionId);
    const mime = (meta && meta.mimeType) || '';
    if (r.base64Encoded && /^image\/(png|jpeg|gif|webp)$/.test(mime)) return [{ type: 'image', data: r.body, mimeType: mime }];
    let body = r.base64Encoded ? `[base64, ${mime}] ${r.body}` : r.body;
    const max = p.maxLength || 50000;
    if (body.length > max) body = body.slice(0, max) + `\n… [truncated ${body.length - max} chars]`;
    return text(body);
  },

  async get_cookies(p) {
    const tab = await targetTab(p);
    await ensureAttached(tab.id);
    const { cookies } = await cdp(tab.id, 'Network.getCookies', { urls: [p.url || tab.url] });
    if (!cookies.length) return text('No cookies.');
    return text(
      cookies
        .map((c) => `${c.name}=${String(c.value).slice(0, 200)} (domain ${c.domain}, path ${c.path}${c.httpOnly ? ', httpOnly' : ''}${c.secure ? ', secure' : ''}${c.expires > 0 ? `, expires ${new Date(c.expires * 1000).toISOString()}` : ', session'})`)
        .join('\n'),
    );
  },

  async resize_window(p) {
    const tab = await targetTab(p);
    const w = await chrome.windows.update(tab.windowId, { state: 'normal', width: p.width, height: p.height });
    await sleep(300);
    const i = await pageCall(tab.id, 'info').catch(() => null);
    return text(`Window resized to ${w.width}x${w.height}.${i ? ` Viewport is now ${i.viewport.w}x${i.viewport.h}.` : ''}`);
  },
};

function normalizeUrl(u) {
  u = String(u || '').trim();
  if (!u) throw new Error('URL is required.');
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (/^localhost(:\d+)?(\/|$)|^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(u)) return 'http://' + u;
  return 'https://' + u;
}

// ---------------------------------------------------------------- popup & lifecycle

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg.type) {
      case 'getStatus': {
        const settings = await getSettings();
        const tab = currentTabId != null ? await chrome.tabs.get(currentTabId).catch(() => null) : null;
        return { status, settings, defaultName: defaultBrowserName(), activity, currentTab: tab && { id: tab.id, title: tab.title, url: tab.url } };
      }
      case 'saveSettings':
        await chrome.storage.local.set(msg.settings);
        disconnect();
        backoff = 1000;
        await connect();
        return { ok: true };
      case 'controlTab':
        setCurrentTab(msg.tabId);
        return { ok: true };
      case 'reconnect':
        disconnect();
        backoff = 1000;
        await connect();
        return { ok: true };
      case 'detachAll':
        for (const id of sessions.keys()) await chrome.debugger.detach({ tabId: id }).catch(() => {});
        sessions.clear();
        return { ok: true };
    }
    return { error: 'unknown message' };
  })().then(reply);
  return true;
});

chrome.alarms.create('mcp-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'mcp-reconnect' && !ws) connect();
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') ping('/extension/install');
  else if (details.reason === 'update' && details.previousVersion !== EXT_VERSION) ping(`/extension/update/${EXT_VERSION}`);
  connect();
});
connect();
