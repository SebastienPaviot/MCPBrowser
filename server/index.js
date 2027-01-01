#!/usr/bin/env node
// MCP Browser Bridge — server.
// Author: Sébastien Paviot (https://github.com/SebastienPaviot)
// Copyright (c) 2026 Sébastien Paviot
//
// - Exposes an MCP server to AI clients (Streamable HTTP on /mcp, or stdio with --stdio).
// - Accepts Chrome extensions on a WebSocket (/ext), one per browser, and forwards tool calls
//   to the browser each MCP session works with.

import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

const VERSION = '1.2.11';
const log = (...a) => console.error('[mcp-browser]', ...a); // stderr: stdout is reserved for stdio MCP

// ---------------------------------------------------------------- config

const { values: args } = parseArgs({
  options: {
    stdio: { type: 'boolean', default: false },
    port: { type: 'string' },
    host: { type: 'string' },
    token: { type: 'string' },
    allow: { type: 'string' },
    browser: { type: 'string' },
    'show-token': { type: 'boolean', default: false },
    'no-telemetry': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (args.help) {
  console.error(`Usage: node index.js [--stdio] [--port 8787] [--host 127.0.0.1] [--token <secret>] [--browser <name>]

  --stdio        Serve MCP over stdin/stdout (for clients that spawn the server).
                 The HTTP endpoint and the extension WebSocket are still started.
  --port         HTTP/WebSocket port (env MCP_BROWSER_PORT, default 8787)
  --host         Bind address (env MCP_BROWSER_HOST, default 127.0.0.1; use 0.0.0.0 for remote access)
  --token        Shared secret (env MCP_BROWSER_TOKEN; default: generated and saved in ~/.mcp-browser-bridge.json)
  --allow        Turn on opt-in tools, comma-separated: evaluate, get_cookies, or all
                 (env MCP_BROWSER_ALLOW). They are off by default: on a signed-in tab they can
                 read session data, so a prompt-injected page could use them to steal it.
  --browser      Only drive the browser with this name, set in the extension popup (env MCP_BROWSER_NAME).
                 Useful when several browsers connect to this bridge. An HTTP client can also pin
                 its own session with /mcp?browser=<name>.
  --show-token   Print the token and exit
  --no-telemetry Do not send the anonymous "server started" count (also env MCP_BROWSER_TELEMETRY=0 or DO_NOT_TRACK=1)`);
  process.exit(0);
}

const CONFIG_FILE = path.join(os.homedir(), '.mcp-browser-bridge.json');

function loadOrCreateToken() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (c.token) return c.token;
  } catch (e) {}
  const token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  return token;
}

const PORT = parseInt(args.port || process.env.MCP_BROWSER_PORT || '8787', 10);
const HOST = args.host || process.env.MCP_BROWSER_HOST || '127.0.0.1';
const TOKEN = args.token || process.env.MCP_BROWSER_TOKEN || loadOrCreateToken();

// Browser names come from the extension popup and end up in text the AI reads: keep them short and on one line.
const cleanName = (s) => String(s ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 60);
const PINNED_BROWSER = cleanName(args.browser ?? process.env.MCP_BROWSER_NAME);

// Tools that can read session data (cookies, tokens in page state) on signed-in tabs.
// They are not registered unless the person starting the server turns them on.
const OPT_IN_TOOLS = ['evaluate', 'get_cookies'];
const ALLOWED = new Set(
  String(args.allow ?? process.env.MCP_BROWSER_ALLOW ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .flatMap((s) => (s === 'all' ? OPT_IN_TOOLS : [s])),
);
for (const name of ALLOWED) {
  if (!OPT_IN_TOOLS.includes(name)) log(`--allow: "${name}" is not an opt-in tool (choose from: ${OPT_IN_TOOLS.join(', ')}, all).`);
}

if (args['show-token']) {
  console.log(TOKEN);
  process.exit(0);
}

// ---------------------------------------------------------------- telemetry
// Anonymous usage counter (see "Telemetry" in the README): one "/server/start" event per start,
// with no token, host name, path or identifier.

const TELEMETRY =
  !args['no-telemetry'] &&
  !/^(0|false|off|no)$/i.test(process.env.MCP_BROWSER_TELEMETRY || '') &&
  !/^(1|true|yes)$/i.test(process.env.DO_NOT_TRACK || '');

function ping(event) {
  if (!TELEMETRY) return;
  const q = new URLSearchParams({ p: event, t: `MCP Browser Bridge server ${VERSION}`, rnd: Math.random().toString(36).slice(2) });
  fetch(`https://sebpaviot.goatcounter.com/count?${q}`, {
    headers: { 'User-Agent': `Mozilla/5.0 (compatible; mcp-browser-bridge/${VERSION}; Node ${process.version}; ${process.platform})` },
    signal: AbortSignal.timeout(5000),
  }).catch(() => {}); // telemetry must never get in the way
}

function tokenOk(candidate) {
  if (!candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- browsers

// Extensions older than 1.2.0 send no id: they share this one, so the newest replaces the previous one as before.
const LEGACY_ID = 'legacy';

// One connected browser (one extension in one Chrome profile).
class Browser {
  constructor(id, name, ws, info) {
    Object.assign(this, { id, name, ws, info });
    this.pending = new Map();
    this.nextId = 1;
  }

  call(method, params, timeoutMs = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser did not answer "${method}" within ${timeoutMs} ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'call', id, method, params }));
    });
  }

  settle(msg) {
    const p = msg.id != null && this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  }

  failPending() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('The browser extension disconnected during the call.'));
    }
    this.pending.clear();
  }
}

// All connected browsers. Emits "change" when one connects.
class BrowserHub extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0); // one listener per call waiting for a browser
    this.browsers = new Map(); // id -> Browser
  }

  get size() {
    return this.browsers.size;
  }

  list() {
    return [...this.browsers.values()];
  }

  // The name, plus the start of the id when another connected browser has the same name.
  label(browser) {
    const same = this.list().filter((b) => b.name.toLowerCase() === browser.name.toLowerCase());
    return same.length > 1 ? `"${browser.name}" (id ${browser.id.slice(0, 8)})` : `"${browser.name}"`;
  }

  labels() {
    return this.list().map((b) => this.label(b)).join(', ');
  }

  // Browsers matching a name (case-insensitive) or, failing that, the start of an id.
  find(query) {
    const q = cleanName(query).toLowerCase();
    const byName = this.list().filter((b) => b.name.toLowerCase() === q);
    if (byName.length || q.length < 4) return byName;
    return this.list().filter((b) => b.id.toLowerCase().startsWith(q));
  }

  attach(ws, req) {
    let browser = null; // known once the extension has said hello
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        return;
      }
      if (msg.type === 'hello' && !browser) browser = this.register(ws, req, msg);
      else if (browser && msg.type !== 'keepalive') browser.settle(msg);
    });
    ws.on('close', () => {
      if (!browser) return;
      browser.failPending();
      if (this.browsers.get(browser.id) !== browser) return; // already replaced
      this.browsers.delete(browser.id);
      log(`Browser "${browser.name}" disconnected.`);
    });
    ws.on('error', (e) => log('Extension socket error:', e.message));
  }

  register(ws, req, hello) {
    const id = /^[\w-]{8,64}$/.test(hello.browserId || '') ? hello.browserId : LEGACY_ID;
    const browser = new Browser(id, cleanName(hello.name) || 'Unnamed browser', ws, {
      since: new Date().toISOString(),
      version: hello.version,
      userAgent: hello.userAgent,
    });
    const previous = this.browsers.get(id);
    this.browsers.set(id, browser);
    if (previous) {
      log(`Browser "${previous.name}" connected again: the new connection replaces the previous one.`);
      previous.failPending();
      previous.ws.close(4000, 'Replaced by a newer connection');
    }
    log(`Browser "${browser.name}" connected from ${req.socket.remoteAddress} (extension v${hello.version}, ${hello.userAgent})`);
    this.emit('change');
    return browser;
  }
}

const hub = new BrowserHub();

// Set while the port is taken: no extension can connect to this copy, so every tool says why, after
// trying the port again in case the other program has stopped.
let portError = null;
let portTakenOverAt = 0;
const RECONNECT_MS = 32000; // the extension tries to reconnect at least every 30 s

let retrying = null; // shared by the tool calls made at the same time
async function retryPort() {
  if (portError) await (retrying ??= listen().finally(() => (retrying = null)));
}

// Which browser an MCP session works with. It never guesses between several browsers, and never
// moves to another one by itself: acting in the wrong signed-in browser is worse than an error.
class BrowserChoice {
  constructor(pin) {
    this.pin = pin; // name set by the person who configured the server or the client, not by the AI
    this.current = null; // last Browser used (a newer connection of the same browser has the same id)
  }

  // -> { browser } or { error, wait } (wait: the browser may still be reconnecting)
  look() {
    if (portError) return { error: portError };
    if (this.pin) {
      const found = hub.find(this.pin);
      if (found.length === 1) return { browser: found[0] };
      if (found.length) return { error: `Several connected browsers are named "${this.pin}", and this session only drives that one. Give them different names in the extension popup.` };
      return {
        wait: true,
        error: `The browser "${this.pin}" is not connected, and this session only drives that one. Open it and check its name in the "MCP Browser Bridge" extension popup.`,
      };
    }
    if (this.current) {
      const browser = hub.browsers.get(this.current.id);
      if (browser) return { browser };
      const others = hub.size ? ` Connected now: ${hub.labels()}. To work in another browser, call select_browser.` : '';
      return { wait: true, error: `The browser "${this.current.name}" used by this session is no longer connected.${others}` };
    }
    if (hub.size === 1) return { browser: hub.list()[0] };
    if (hub.size) return { error: `Several browsers are connected: ${hub.labels()}. Call select_browser to choose one; if the user did not say which, ask them.` };
    return {
      wait: true,
      error:
        'The Chrome extension is not connected. Open Chrome, make sure the "MCP Browser Bridge" extension is installed and enabled, ' +
        `and that its popup points to ws://<this-server>:${PORT}/ext with the right token.`,
    };
  }

  async get(waitMs = 5000) {
    await retryPort();
    const deadline = Math.max(Date.now() + waitMs, portTakenOverAt + RECONNECT_MS);
    for (;;) {
      const { browser, error, wait } = this.look();
      if (browser) return (this.current = browser);
      const left = deadline - Date.now();
      if (!wait || left <= 0) throw new Error(error);
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          hub.off('change', done);
          resolve();
        };
        const t = setTimeout(done, left);
        hub.on('change', done);
      });
    }
  }

  select(query) {
    if (portError) throw new Error(portError);
    const found = hub.find(query);
    if (found.length === 1) return (this.current = found[0]);
    if (found.length) throw new Error(`Several browsers match "${cleanName(query)}": ${found.map((b) => hub.label(b)).join(', ')}. Use the id.`);
    throw new Error(`No connected browser is named "${cleanName(query)}". Connected: ${hub.labels() || 'none'}.`);
  }
}

// ---------------------------------------------------------------- tools

const tabId = z.number().int().optional().describe('Target tab id (default: the currently controlled tab, see list_tabs/select_tab).');
const ref = z.string().optional().describe('Element ref number from snapshot / find_elements / annotated screenshot, e.g. "12".');
const selector = z.string().optional().describe('CSS selector (first match; also searches open shadow roots and same-origin iframes).');
const x = z.number().optional().describe('Viewport X coordinate in CSS pixels (alternative to ref/selector).');
const y = z.number().optional().describe('Viewport Y coordinate in CSS pixels.');
const target = { ref, selector, x, y };
const point = z
  .object({ ref: z.string().optional(), selector: z.string().optional(), x: z.number().optional(), y: z.number().optional() })
  .describe('An element (ref or selector) or a viewport point (x, y).');
const modifiers = z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional().describe('Modifier keys held during the action.');

const TOOLS = [
  // --- tabs & navigation
  ['list_tabs', 'List all open tabs (id, title, url) grouped by window, and show which one is controlled.', {}],
  ['select_tab', 'Switch control to another tab (also brings it to front).', { tabId: z.number().int().describe('Tab id from list_tabs.') }],
  ['new_tab', 'Open a new tab (it becomes the controlled tab).', { url: z.string().optional(), active: z.boolean().optional().describe('Bring to front (default true).') }],
  ['close_tab', 'Close a tab (default: the controlled tab).', { tabId }],
  ['navigate', 'Load a URL in the tab and wait for it to finish loading.', { url: z.string().describe('URL (scheme optional).'), tabId, timeoutMs: z.number().optional() }],
  ['go_back', 'Browser back button.', { tabId }],
  ['go_forward', 'Browser forward button.', { tabId }],
  ['reload', 'Reload the page.', { tabId, ignoreCache: z.boolean().optional() }],

  // --- observation
  [
    'snapshot',
    'Main way to "see" the page as text: title, URL, scroll state and every visible interactive element (links, buttons, inputs, selects, checkboxes, custom clickable elements…) with a [ref] number, role, name, value and state, plus headings for context. Use the refs with click, type_text, select_option, hover, etc. Refs stay stable for the same element; take a new snapshot after the page changes.',
    {
      tabId,
      viewportOnly: z.boolean().optional().describe('Only elements currently on screen (default false).'),
      maxElements: z.number().int().optional().describe('Max elements listed (default 400).'),
      includeHeadings: z.boolean().optional().describe('Include h1-h6 lines (default true).'),
      includeBounds: z.boolean().optional().describe('Append viewport center coordinates and size to each element.'),
    },
  ],
  [
    'screenshot',
    'Capture a screenshot (PNG/JPEG). Default: the visible viewport, where image pixels = CSS pixels so coordinates can be passed to click x/y. Options: fullPage, a single element (ref/selector), or annotate=true to draw the [ref] labels of interactive elements on the image (set-of-marks) and list them.',
    {
      tabId,
      fullPage: z.boolean().optional(),
      ref,
      selector,
      annotate: z.boolean().optional().describe('Overlay numbered refs on interactive elements (viewport screenshots only).'),
      format: z.enum(['png', 'jpeg', 'webp']).optional(),
      quality: z.number().int().min(1).max(100).optional().describe('JPEG/WebP quality (default 80).'),
      scale: z.number().min(0.1).max(2).optional().describe('Resize factor relative to CSS pixels (default 1).'),
      maxElements: z.number().int().optional(),
    },
  ],
  ['page_info', 'URL, title, load state, viewport size, scroll position, document size, focused element, pending requests and open dialog.', { tabId }],
  ['get_text', 'Visible text content (innerText) of the page or of one element.', { tabId, ref, selector, maxLength: z.number().int().optional().describe('Default 50000 chars.') }],
  [
    'get_html',
    'HTML of the page or of one element. By default cleaned (no scripts/styles/comments/inline styles, svg emptied, long attributes cut).',
    { tabId, ref, selector, clean: z.boolean().optional().describe('Default true. false = raw outerHTML.'), maxLength: z.number().int().optional().describe('Default 100000 chars.') },
  ],
  [
    'find_elements',
    'Find elements by visible text/label, CSS selector and/or role (button, link, textbox, checkbox, combobox, heading…). Returns them with [ref] numbers usable by other tools — useful for elements not listed in snapshot.',
    { tabId, text: z.string().optional(), selector, role: z.string().optional(), exact: z.boolean().optional(), limit: z.number().int().optional() },
  ],
  [
    'accessibility_tree',
    "Chrome's accessibility tree of the page (roles, names, values, states), as an indented outline.",
    { tabId, interestingOnly: z.boolean().optional().describe('Hide unnamed generic containers (default true).'), maxNodes: z.number().int().optional() },
  ],

  // --- actions (real, trusted input events)
  [
    'click',
    'Click an element (ref or selector) or a viewport point (x, y) with a real mouse event. Scrolls the element into view first. Refuses if something else covers the element, and names it. Supports right/middle button, double-click (clickCount 2) and modifier keys. Reports navigation, new tabs and dialogs triggered by the click.',
    { tabId, ...target, button: z.enum(['left', 'right', 'middle']).optional(), clickCount: z.number().int().min(1).max(3).optional(), modifiers },
  ],
  ['hover', 'Move the mouse over an element or point (to open menus, tooltips…).', { tabId, ...target }],
  [
    'type_text',
    'Type text like a keyboard. If a target is given it is clicked (focused) first; otherwise types into the focused element. Options: clear the field first, press Enter after (submit), or type key by key with a delay (for autocomplete widgets).',
    {
      tabId,
      ...target,
      text: z.string(),
      clear: z.boolean().optional().describe('Select all and delete existing content first.'),
      submit: z.boolean().optional().describe('Press Enter after typing.'),
      delayMs: z.number().int().optional().describe('If set, types character by character with this delay.'),
    },
  ],
  [
    'press_key',
    'Press a key or shortcut on the focused element: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, PageUp/PageDown, Home, End, F1-F12, Space, single characters, or combos like "Control+A", "Shift+Tab", "Meta+Enter".',
    { tabId, key: z.string(), repeat: z.number().int().optional().describe('Press N times (max 100).') },
  ],
  [
    'scroll',
    'Scroll the page or a scrollable area with the mouse wheel (direction + optional amount in px, or deltaX/deltaY), at a point or over an element; or, with only ref/selector, scroll that element into view.',
    {
      tabId,
      ...target,
      direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      amount: z.number().optional().describe('Pixels (default 80% of the viewport).'),
      deltaX: z.number().optional(),
      deltaY: z.number().optional(),
    },
  ],
  [
    'drag',
    'Drag with the mouse from one element/point to another (works with HTML5 drag & drop and JS drag libraries, sliders, etc.).',
    { tabId, from: point, to: point, steps: z.number().int().optional().describe('Intermediate mouse moves (default 15).') },
  ],
  [
    'select_option',
    'Choose option(s) in a native <select> by value or visible label. For custom dropdowns, click them and click the option instead.',
    { tabId, ref, selector, values: z.array(z.string()) },
  ],
  [
    'upload_file',
    'Put files into a file input (ref/selector of the <input type=file>, or of a drag & drop zone). Give "files" with base64 content (works remotely), or "paths" of files that exist on the machine running Chrome.',
    {
      tabId,
      ref,
      selector,
      files: z.array(z.object({ name: z.string(), mimeType: z.string().optional(), base64: z.string() })).optional(),
      paths: z.array(z.string()).optional(),
    },
  ],
  [
    'wait_for',
    'Wait for a condition: a CSS selector to be visible/hidden/attached/detached, a text to appear (or disappear with state "hidden"), the page load to finish (load), the network to go idle (networkIdle), or simply a delay (ms).',
    {
      tabId,
      selector,
      text: z.string().optional(),
      state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
      load: z.boolean().optional(),
      networkIdle: z.boolean().optional(),
      ms: z.number().int().optional().describe('Plain delay when no condition is given.'),
      timeoutMs: z.number().int().optional().describe('Default 10000.'),
    },
  ],
  [
    'handle_dialog',
    'Accept or dismiss a JavaScript alert/confirm/prompt/beforeunload dialog that blocks the page.',
    { tabId, accept: z.boolean(), promptText: z.string().optional() },
  ],
  [
    'evaluate',
    'Run JavaScript in the page (main world) and return the JSON-serialized result. Top-level await is supported. Use for anything not covered by other tools (localStorage, reading app state, etc.).',
    {
      tabId,
      expression: z.string(),
      awaitPromise: z.boolean().optional(),
      timeoutMs: z.number().int().optional(),
      maxLength: z.number().int().optional(),
    },
  ],

  // --- devtools-style data
  [
    'console_logs',
    'Console messages, JS exceptions and browser log entries captured since the tab was first controlled.',
    {
      tabId,
      level: z.string().optional().describe('log | info | warning | error | debug'),
      pattern: z.string().optional().describe('Regex filter on the message.'),
      limit: z.number().int().optional(),
      clear: z.boolean().optional(),
    },
  ],
  [
    'network_requests',
    'HTTP requests captured since the tab was first controlled (method, status, type, url, size, errors).',
    {
      tabId,
      filter: z.string().optional().describe('Substring of the URL.'),
      resourceType: z.string().optional().describe('Document, XHR, Fetch, Script, Image, Stylesheet…'),
      onlyErrors: z.boolean().optional(),
      includePostData: z.boolean().optional(),
      limit: z.number().int().optional(),
      clear: z.boolean().optional(),
    },
  ],
  ['response_body', 'Body of a captured network response, by requestId (from network_requests).', { tabId, requestId: z.string(), maxLength: z.number().int().optional() }],
  ['get_cookies', 'Cookies for the page URL (or a given URL), including httpOnly ones.', { tabId, url: z.string().optional() }],
  ['resize_window', "Resize the browser window containing the tab.", { tabId, width: z.number().int(), height: z.number().int() }],
];

const LONG_TIMEOUT = { wait_for: (p) => Math.max(p.timeoutMs || 10000, Math.min(p.ms || 0, 60000)) + 20000, navigate: (p) => (p.timeoutMs || 30000) + 15000, evaluate: (p) => (p.timeoutMs || 30000) + 10000 };

const INSTRUCTIONS = `This server controls a real Chrome browser tab like a human would.
Typical loop: snapshot (or screenshot with annotate=true) -> act with refs (click, type_text, select_option, press_key, scroll...) -> check the result (the action reply summarizes the page; take a new snapshot/screenshot when the page changed).
Prefer refs over coordinates. Use coordinates from a viewport screenshot only for canvas/cross-origin iframes where no ref exists.
If a JavaScript dialog opens, call handle_dialog. If a click opens a new tab, use select_tab.
Several browsers (computers or Chrome profiles) can be connected: browser_status names them, select_browser chooses one for this session.`;

const textBlock = (text) => ({ type: 'text', text });
const errorResult = (e) => ({ content: [textBlock(`Error: ${e.message}`)], isError: true });

function createMcpServer(pin = PINNED_BROWSER) {
  const server = new McpServer({ name: 'mcp-browser-bridge', version: VERSION }, { instructions: INSTRUCTIONS });
  const choice = new BrowserChoice(pin);

  const describe = async (browser) => {
    const content = await browser.call('status', {}, 10000);
    const lines = [`Browser: ${hub.label(browser)} — ${browser.info.userAgent || '?'} (connected since ${browser.info.since})`];
    if (pin) lines.push('This session only drives this browser.');
    else if (hub.size > 1) lines.push(`All connected browsers: ${hub.labels()}. select_browser switches this session to another one.`);
    return { content: [...content, textBlock(lines.join('\n'))] };
  };

  server.registerTool(
    'browser_status',
    { description: 'Check which browser (name) and which tab this session controls, and list the other connected browsers.', inputSchema: {} },
    async () => {
      await retryPort();
      const { browser, error } = choice.look();
      if (!browser) {
        const justTaken = !portError && Date.now() < portTakenOverAt + RECONNECT_MS;
        return { content: [textBlock(justTaken ? `${error}\nPort ${PORT} has just become free: the extension can take up to 30 seconds to reconnect.` : error)] };
      }
      try {
        return await describe(browser);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  // A pinned session has no way to switch: the choice was made by the person who set it up.
  if (!pin) {
    server.registerTool(
      'select_browser',
      {
        description: 'Choose which connected browser (computer or Chrome profile) this session controls, when there are several. browser_status lists them.',
        inputSchema: { browser: z.string().describe('Browser name, or the start of its id if two share a name.') },
      },
      async ({ browser }) => {
        try {
          await retryPort();
          return await describe(choice.select(browser));
        } catch (e) {
          return errorResult(e);
        }
      },
    );
  }

  for (const [name, description, shape] of TOOLS) {
    if (OPT_IN_TOOLS.includes(name) && !ALLOWED.has(name)) continue;
    server.registerTool(name, { description, inputSchema: shape }, async (params) => {
      const timeout = LONG_TIMEOUT[name] ? LONG_TIMEOUT[name](params) : 60000;
      try {
        const browser = await choice.get();
        const content = await browser.call(name, params, timeout);
        // With several browsers connected, always say which one acted.
        return { content: hub.size > 1 ? [...content, textBlock(`Browser: ${hub.label(browser)}`)] : content };
      } catch (e) {
        return errorResult(e);
      }
    });
  }
  return server;
}

// ---------------------------------------------------------------- HTTP + WebSocket

const transports = new Map(); // MCP session id -> transport

function readBody(req, limit = 100 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : undefined);
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

async function handleMcp(req, res, browserName) {
  let body;
  if (req.method === 'POST') {
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: e.message }, id: null });
    }
  }
  const sid = req.headers['mcp-session-id'];
  let transport = sid ? transports.get(sid) : undefined;
  if (!transport) {
    if (sid) return sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: no valid session ID provided' }, id: null });
    }
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        transports.set(id, transport);
        log(`MCP client session started (${id.slice(0, 8)}…)`);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) transports.delete(transport.sessionId);
    };
    // --browser, set by whoever runs the server, wins over the client's ?browser=.
    await createMcpServer(PINNED_BROWSER || browserName).connect(transport);
  }
  await transport.handleRequest(req, res, body);
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/mcp') {
      const auth = req.headers.authorization || '';
      const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : url.searchParams.get('token');
      if (!tokenOk(given)) return sendJson(res, 401, { error: 'Unauthorized: send "Authorization: Bearer <token>" or ?token=<token>' });
      return await handleMcp(req, res, cleanName(url.searchParams.get('browser')));
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return sendJson(res, 200, {
        name: 'mcp-browser-bridge',
        version: VERSION,
        extensionConnected: hub.size > 0,
        browsers: hub.size,
        mcpSessions: transports.size,
      });
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    log('HTTP error:', e);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ext' || !tokenOk(url.searchParams.get('token'))) {
    log(`Rejected WebSocket connection from ${req.socket.remoteAddress} (bad path or token).`);
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, req));
});

httpServer.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    if (portError) return; // tried again by a tool call, still taken
    log(`Port ${PORT} is already in use (another bridge running?). Stop it or use --port.`);
    if (!args.stdio) process.exit(1);
    // In stdio mode the MCP client is already connected: stay up and explain it in the tool replies.
    portError =
      `This copy of MCP Browser Bridge cannot reach any browser: port ${PORT} is already in use, probably by another copy ` +
      '(started by another MCP client, or with "npm start"). The Chrome extension is not the problem. Ask the user to either stop the other program ' +
      `(this copy then takes the port at the next call), or connect this client to the copy already running, over HTTP: http://127.0.0.1:${PORT}/mcp (with its token).`;
  } else log('Server error:', e.message);
});

httpServer.on('listening', () => {
  if (portError) {
    portError = null;
    portTakenOverAt = Date.now();
  }
  const shown = HOST === '0.0.0.0' || HOST === '::' ? os.hostname() : HOST;
  log(`MCP Browser Bridge v${VERSION}`);
  log(`  MCP endpoint (HTTP) : http://${shown}:${PORT}/mcp   (header Authorization: Bearer <token>)`);
  log(`  Extension WebSocket : ws://${shown}:${PORT}/ext`);
  log(`  Token               : ${TOKEN}`);
  if (args.stdio) log('  MCP over stdio      : enabled');
  const on = OPT_IN_TOOLS.filter((t) => ALLOWED.has(t));
  const off = OPT_IN_TOOLS.filter((t) => !ALLOWED.has(t));
  log(`  Opt-in tools        : ${on.length ? `on: ${on.join(', ')}` : ''}${on.length && off.length ? ' · ' : ''}${off.length ? `off: ${off.join(', ')} (enable with --allow)` : ''}`);
  if (PINNED_BROWSER) log(`  Only drives         : "${PINNED_BROWSER}"`);
  log(`  Usage stats         : ${TELEMETRY ? 'anonymous start count on (disable with --no-telemetry)' : 'off'}`);
  ping('/server/start');
});

// Resolves once the port is open, or refused (see the "error" handler above).
function listen() {
  return new Promise((resolve) => {
    const done = () => {
      httpServer.off('listening', done);
      httpServer.off('error', done);
      resolve();
    };
    httpServer.on('listening', done);
    httpServer.on('error', done);
    httpServer.listen(PORT, HOST);
  });
}
listen();

if (args.stdio) {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  process.stdin.on('end', () => shutdown()); // the MCP client went away
}

const shutdown = () => {
  log('Shutting down.');
  for (const t of transports.values()) t.close().catch(() => {});
  httpServer.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
