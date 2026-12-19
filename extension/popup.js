// MCP Browser Bridge — extension popup (settings, controlled tab, activity log).
// Author: Sébastien Paviot (https://github.com/SebastienPaviot)
// Copyright (c) 2026 Sébastien Paviot

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
let loaded = false;

async function refresh() {
  const s = await send({ type: 'getStatus' });
  if (!s) return;
  if (!loaded) {
    $('serverUrl').value = s.settings.serverUrl;
    $('token').value = s.settings.token;
    $('browserName').value = s.settings.browserName || '';
    if (s.defaultName) $('browserName').placeholder = s.defaultName;
    $('enabled').checked = s.settings.enabled;
    // On by default: a background script from an older version sends no value, which must not read as "off".
    $('telemetry').checked = s.settings.telemetry !== false;
    loaded = true;
  }
  $('dot').className = 'dot ' + s.status.state;
  const labels = { connected: 'connected', connecting: 'connecting…', disconnected: 'disconnected', disabled: 'disabled' };
  $('statusText').textContent = `— ${labels[s.status.state] || s.status.state}${s.status.detail && s.status.state !== 'connected' ? ` (${s.status.detail})` : ''}`;
  $('statusText').title = s.status.detail || '';
  $('currentTab').textContent = s.currentTab ? `[${s.currentTab.id}] ${s.currentTab.title || ''} — ${s.currentTab.url}` : 'none (defaults to the active tab)';
  const ul = $('activity');
  ul.replaceChildren(
    ...(s.activity.length
      ? s.activity.map((a) => {
          const li = document.createElement('li');
          li.className = a.ok ? '' : 'err';
          li.textContent = `${new Date(a.at).toLocaleTimeString()} ${a.ok ? '✓' : '✗'} ${a.method}${a.detail ? ' — ' + a.detail : ''}`;
          if (a.url) {
            // The page the action led to, so a wrong click can be traced.
            const url = document.createElement('div');
            url.className = 'url';
            url.textContent = '→ ' + a.url;
            li.append(url);
          }
          return li;
        })
      : [Object.assign(document.createElement('li'), { className: 'muted', textContent: 'No actions yet.' })]),
  );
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
const versions = `Extension ${chrome.runtime.getManifest().version}, Chrome ${chromeVersion}, ${navigator.userAgentData?.platform || navigator.platform}`;
const publicNote = '<!-- This issue is public: do not paste your token or private page content. -->';
$('reportProblem').href = issueUrl(
  'Problem: ',
  `${publicNote}\n\n**What happened?**\n\n\n**What did you expect?**\n\n\n**How can I reproduce it?**\n\n\n**AI client** (Claude Code, Claude Desktop, Cursor…):\n\n**Versions:** ${versions}\n`,
);
$('suggestIdea').href = issueUrl('Idea: ', `${publicNote}\n\n**What would you like to do?**\n\n\n**How do you do it today?**\n\n\n**Versions:** ${versions}\n`);

refresh();
setInterval(refresh, 1000);
