// MCP Browser Bridge — extension popup (settings, controlled tab, activity log).
// Author: Sébastien Paviot (https://github.com/SebastienPaviot)
// Copyright (c) 2026 Sébastien Paviot

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const STATUS_LABELS = { connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected', disabled: 'Off' };
let loaded = false;
let shownActivity = '';

const el = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });

// Text that may be cut on screen keeps its full version in the tooltip.
function setText(node, text) {
  node.textContent = text;
  node.title = text;
}

function serverHost(url) {
  try {
    return new URL(url).host;
  } catch (e) {
    return url;
  }
}

function activityItem(a) {
  const li = el('li', a.ok ? '' : 'err');
  const mark = el('span', 'mark', a.ok ? '✓' : '✗');
  mark.setAttribute('aria-label', a.ok ? 'Done' : 'Failed');
  mark.setAttribute('role', 'img');
  li.append(mark, el('span', 'method', a.method), el('time', '', new Date(a.at).toLocaleTimeString()));
  if (a.detail) {
    const detail = el('div', 'detail cut');
    setText(detail, a.detail);
    li.append(detail);
  }
  if (a.url) {
    // The page the action led to, so a wrong click can be traced.
    const url = el('div', 'muted cut');
    setText(url, '→ ' + a.url);
    li.append(url);
  }
  return li;
}

async function refresh() {
  const s = await send({ type: 'getStatus' });
  if (!s) return;
  const { state, detail } = s.status;
  if (!loaded) {
    $('serverUrl').value = s.settings.serverUrl;
    $('token').value = s.settings.token;
    $('browserName').value = s.settings.browserName || '';
    if (s.defaultName) $('browserName').placeholder = s.defaultName;
    $('enabled').checked = s.settings.enabled;
    // On by default: a background script from an older version sends no value, which must not read as "off".
    $('telemetry').checked = s.settings.telemetry !== false;
    // Settings stay folded while the connection works. Decided once, so they never move under the user's cursor.
    $('settings').open = state === 'disconnected' || state === 'disabled';
    loaded = true;
  }
  const label = STATUS_LABELS[state] || state;
  if ($('statusText').textContent !== label) $('statusText').textContent = label;
  $('statusText').className = 'pill ' + state;
  $('notice').hidden = state !== 'disconnected' || !detail;
  $('notice').textContent = detail || '';
  setText($('nameLabel'), s.settings.browserName || s.defaultName || 'Connection settings');
  setText($('serverLabel'), serverHost(s.settings.serverUrl));
  const tab = s.currentTab;
  setText($('tabTitle'), tab ? tab.title || 'Untitled' : 'None yet');
  setText($('tabUrl'), tab ? tab.url : 'The AI will start with the active tab');
  // Rebuilt only when it changes, so the list keeps its scroll position and text selection.
  const key = JSON.stringify(s.activity);
  if (key === shownActivity) return;
  shownActivity = key;
  $('activity').replaceChildren(...(s.activity.length ? s.activity.map(activityItem) : [el('li', 'empty', 'No actions yet.')]));
}

$('save').addEventListener('click', async () => {
  await send({
    type: 'saveSettings',
    settings: {
      serverUrl: $('serverUrl').value.trim(),
      token: $('token').value.trim(),
      browserName: $('browserName').value.trim(),
      enabled: $('enabled').checked,
      telemetry: $('telemetry').checked,
    },
  });
  setTimeout(refresh, 400);
});

// The stats checkbox takes effect right away, without reconnecting.
$('telemetry').addEventListener('change', () => chrome.storage.local.set({ telemetry: $('telemetry').checked }));

$('controlThis').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) await send({ type: 'controlTab', tabId: tab.id });
  refresh();
});

$('detach').addEventListener('click', async () => {
  await send({ type: 'detachAll' });
  refresh();
});

// Both links open a pre-filled GitHub issue that the user reviews and submits. It only carries version
// numbers: never the token, the server URL or the activity log, since issues are public.
function issueUrl(title, body) {
  return `${$('reportProblem').href.split('?')[0]}?${new URLSearchParams({ title, body })}`;
}
const chromeVersion = (navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || '?';
const extVersion = chrome.runtime.getManifest().version;
$('version').textContent = `v${extVersion}`;
const versions = `Extension ${extVersion}, Chrome ${chromeVersion}, ${navigator.userAgentData?.platform || navigator.platform}`;
const publicNote = '<!-- This issue is public: do not paste your token or private page content. -->';
$('reportProblem').href = issueUrl(
  'Problem: ',
  `${publicNote}\n\n**What happened?**\n\n\n**What did you expect?**\n\n\n**How can I reproduce it?**\n\n\n**AI client** (Claude Code, Claude Desktop, Cursor…):\n\n**Versions:** ${versions}\n`,
);
$('suggestIdea').href = issueUrl('Idea: ', `${publicNote}\n\n**What would you like to do?**\n\n\n**How do you do it today?**\n\n\n**Versions:** ${versions}\n`);

refresh();
setInterval(refresh, 1000);
