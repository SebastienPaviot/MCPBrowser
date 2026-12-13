const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
let loaded = false;

async function refresh() {
  const s = await send({ type: 'getStatus' });
  if (!s) return;
  if (!loaded) {
    $('serverUrl').value = s.settings.serverUrl;
    $('token').value = s.settings.token;
    $('enabled').checked = s.settings.enabled;
    loaded = true;
  }
  $('dot').className = 'dot ' + s.status.state;
  const labels = { connected: 'connecté', connecting: 'connexion…', disconnected: 'déconnecté', disabled: 'désactivé' };
  $('statusText').textContent = `— ${labels[s.status.state] || s.status.state}${s.status.detail && s.status.state !== 'connected' ? ` (${s.status.detail})` : ''}`;
  $('statusText').title = s.status.detail || '';
  $('currentTab').textContent = s.currentTab ? `[${s.currentTab.id}] ${s.currentTab.title || ''} — ${s.currentTab.url}` : 'aucun (onglet actif par défaut)';
  const ul = $('activity');
  ul.replaceChildren(
    ...(s.activity.length
      ? s.activity.map((a) => {
          const li = document.createElement('li');
          li.className = a.ok ? '' : 'err';
          li.textContent = `${new Date(a.at).toLocaleTimeString()} ${a.ok ? '✓' : '✗'} ${a.method}${a.detail ? ' — ' + a.detail : ''}`;
          return li;
        })
      : [Object.assign(document.createElement('li'), { className: 'muted', textContent: 'Aucune action pour le moment.' })]),
  );
}

$('save').addEventListener('click', async () => {
  await send({
    type: 'saveSettings',
    settings: { serverUrl: $('serverUrl').value.trim(), token: $('token').value.trim(), enabled: $('enabled').checked },
  });
  setTimeout(refresh, 400);
});

$('controlThis').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) await send({ type: 'controlTab', tabId: tab.id });
  refresh();
});

$('detach').addEventListener('click', async () => {
  await send({ type: 'detachAll' });
  refresh();
});

refresh();
setInterval(refresh, 1000);
