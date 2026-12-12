import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import {
  PLUGIN_COLLECTION,
  PLUGIN_OAUTH_TTL_MS,
  PLUGIN_PAGE_PRIMITIVE,
  pluginOauthTranscript,
  type PluginDirectoryRequest,
  type PluginOauthHello,
  type PluginOauthPeerIdentity,
  type PluginOauthRequest,
  type PluginPageConfirm,
  type PluginPageFile,
  type PluginSettingsRequest,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteCollectionDescriptor,
  type RemoteCollectionItem,
  type RemoteCollectionListResponse,
  type RemoteResource,
  type RemoteResourceGetRequest,
} from '@cindy/device-link';
import { uint8ArrayToBase64 } from '../net/browserCrypto';
import {
  NaraOauthBox,
  encodeOauthBytes,
  encodeSpkiPublicKey,
  oauthUtf8Bytes,
} from '../plugins/pluginOauthCrypto';

const DEMO_USER_ID = 'demo-user-01';
const DEMO_CONTROLLER_DEVICE_ID = 'demo-web-device-01';

const GITHUB_ICON_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f2328"/><path fill="#ffffff" d="M32 13a19 19 0 0 0-6 37c1 .2 1.3-.4 1.3-1v-3.6c-5.3 1.2-6.4-2.5-6.4-2.5-.9-2.2-2.1-2.8-2.1-2.8-1.7-1.2.1-1.2.1-1.2 1.9.1 2.9 2 2.9 2 1.7 2.9 4.4 2.1 5.5 1.6.2-1.2.7-2.1 1.2-2.5-4.2-.5-8.7-2.1-8.7-9.4 0-2.1.7-3.8 2-5.1-.2-.5-.9-2.4.2-5 0 0 1.6-.5 5.2 2a18 18 0 0 1 9.4 0c3.6-2.5 5.2-2 5.2-2 1.1 2.6.4 4.5.2 5 1.2 1.3 2 3 2 5.1 0 7.3-4.5 8.9-8.7 9.4.7.6 1.3 1.8 1.3 3.6v5.3c0 .6.4 1.2 1.3 1A19 19 0 0 0 32 13Z"/></svg>',
  );

const FEISHU_ICON_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1456f0"/><path fill="#ffffff" d="M18 22l28-6-11 20 11 10-20-6 6-9-14-9Z"/></svg>',
  );

const LINEAR_ICON_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#5e6ad2"/><circle cx="32" cy="32" r="16" fill="none" stroke="#ffffff" stroke-width="5"/><path stroke="#ffffff" stroke-width="5" d="M21 43L43 21"/></svg>',
  );

const DEPLOY_ICON_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f766e"/><path fill="#ffffff" d="M32 15l15 26H17l15-26zm0 9l-7 12h14l-7-12z"/></svg>',
  );

interface DemoPluginRecord {
  id: string;
  manifestId: string;
  name: string;
  version: string;
  description: string;
  author: string;
  enabled: boolean;
  approvalRevision: string;
  iconDataUrl: string;
  statusLabel?: string;
  statusTone?: 'neutral' | 'positive' | 'warning';
  hasSettingsHtml: boolean;
  surfaces: Array<'mainView' | 'panel'>;
  kv: Record<string, unknown>;
  secretsConfigured: Record<string, boolean>;
  oauthConnected: boolean;
  oauthAccount?: string;
  directoryPath?: string;
}

interface DemoOpenPage {
  pageId: string;
  deviceId: string;
  pluginId: string;
  surface: 'mainView' | 'panel' | 'settings';
  desktopSettings: boolean;
  files: Map<string, { mime: string; bytes: Uint8Array }>;
  confirms: Map<string, { value: PluginPageConfirm; onAnswer: (accepted: boolean) => void }>;
  directory: { value: PluginDirectoryRequest; onAnswer: (path: string | null) => void } | null;
  notices: Array<{ id: string; text: string }>;
  authorizations: Map<string, { path: string; result?: { status: number; mime: string; base64: string } }>;
  channels: Set<string>;
}

interface DemoOauthSession {
  id: string;
  deviceId: string;
  ghostId: string;
  box: NaraOauthBox;
  peerPublicKey: string;
  expiresAtMs: number;
}

interface DemoAuthTx {
  id: string;
  requestId: string;
  pageId: string;
  box: NaraOauthBox;
  peerPublicKey: string;
  state: string;
  phase: 'starting' | 'authorizing' | 'exchanging' | 'succeeded' | 'cancelled';
  polls: number;
}

function encodeFile(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function jsonFetchResult(value: unknown, status = 200): { status: number; mime: string; base64: string } {
  return {
    status,
    mime: 'application/json',
    base64: uint8ArrayToBase64(encodeFile(JSON.stringify(value))),
  };
}

function buildGithubSettingsBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const css = `
.wrap{padding:16px;display:flex;flex-direction:column;gap:14px}
.row{display:flex;flex-direction:column;gap:6px}
.inline{display:flex;align-items:center;justify-content:space-between;gap:10px}
label{font-size:12px;font-weight:500;color:var(--text-secondary)}
input[type="text"],input[type="password"]{width:100%;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--border-default);background:var(--panel-bg);color:var(--text-primary);font-size:13px;outline:none}
input:focus{border-color:var(--focus-ring)}
.actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
button{height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--border-default);background:var(--surface-chip);color:var(--text-primary);font-size:12.5px;font-weight:500;cursor:pointer}
button.primary{background:var(--accent-cta-bg);color:var(--accent-pure-cta-fg);border-color:transparent}
.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11.5px;background:var(--surface-chip);color:var(--text-secondary)}
.pill.ok{color:var(--status-success)}
.hint{font-size:12px;color:var(--text-tertiary)}
.card{padding:12px;border-radius:10px;border:1px solid var(--border-default);background:var(--panel-bg);display:flex;flex-direction:column;gap:8px}
`;
  const js = `
const $ = id => document.getElementById(id);
async function load() {
  const res = await fetch('/kv');
  const data = await res.json();
  $('repo').value = data.defaultRepo || 'makecindy/cindy';
  $('autoReview').checked = Boolean(data.autoReview);
  $('mirrorPath').textContent = data.mirrorDir || 'Not set';
  $('oauthStatus').textContent = data.oauthConnected ? ('Connected · ' + (data.oauthAccount || '@alex')) : 'Not connected';
  $('oauthStatus').className = data.oauthConnected ? 'pill ok' : 'pill';
  $('tokenStatus').textContent = data.tokenSaved ? 'Token saved' : 'Not configured';
  $('tokenStatus').className = data.tokenSaved ? 'pill ok' : 'pill';
}
$('saveBtn').addEventListener('click', async () => {
  $('saveBtn').disabled = true;
  await fetch('/kv', {
    method: 'PUT',
    body: JSON.stringify({
      defaultRepo: $('repo').value.trim() || 'makecindy/cindy',
      autoReview: $('autoReview').checked
    })
  });
  $('saveState').textContent = 'Saved';
  setTimeout(() => { $('saveState').textContent = ''; }, 2000);
  $('saveBtn').disabled = false;
});
$('saveTokenBtn').addEventListener('click', async () => {
  const val = $('token').value.trim();
  if (!val) return;
  await fetch('/secrets/github_token', { method: 'PUT', body: JSON.stringify({ value: val }) });
  $('token').value = '';
  await load();
});
$('oauthBtn').addEventListener('click', async () => {
  $('oauthBtn').disabled = true;
  try {
    await fetch('/oauth/github/connect', { method: 'POST', body: JSON.stringify({ scope: 'repo' }) });
    await load();
  } finally {
    $('oauthBtn').disabled = false;
  }
});
$('pickDirBtn').addEventListener('click', async () => {
  await fetch('/kv?action=pick-directory', { method: 'POST', body: '{}' });
  await load();
});
$('resetCacheBtn').addEventListener('click', async () => {
  await fetch('/kv?action=confirm-reset', { method: 'POST', body: '{}' });
});
window.addEventListener('cindy-settings-refresh', load);
void load();
`;
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="./styles.css">
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="inline">
      <label>GitHub Account</label>
      <span id="oauthStatus" class="pill">Loading…</span>
    </div>
    <div class="actions">
      <button id="oauthBtn" type="button" class="primary">Connect GitHub</button>
      <a href="https://github.com/settings/applications" class="hint">Manage OAuth Apps</a>
    </div>
  </div>
  <div class="row">
    <label for="repo">Default Repository</label>
    <input id="repo" type="text" placeholder="owner/repo" />
  </div>
  <div class="inline">
    <label for="autoReview">Auto-summarize incoming PR checks</label>
    <input id="autoReview" type="checkbox" />
  </div>
  <div class="row">
    <div class="inline">
      <label for="token">Personal Access Token</label>
      <span id="tokenStatus" class="pill">…</span>
    </div>
    <div class="actions">
      <input id="token" type="password" placeholder="ghp_••••••••" style="flex:1;min-width:140px" />
      <button id="saveTokenBtn" type="button">Store</button>
    </div>
  </div>
  <div class="inline">
    <div>
      <label>Local Mirror Folder</label>
      <div id="mirrorPath" class="hint">Not set</div>
    </div>
    <button id="pickDirBtn" type="button">Choose Folder</button>
  </div>
  <div class="actions">
    <button id="saveBtn" type="button" class="primary">Save Settings</button>
    <button id="resetCacheBtn" type="button">Reset Cache</button>
    <span id="saveState" class="hint"></span>
  </div>
</div>
<script type="module" src="./app.js"></script>
</body>
</html>`;
  return new Map([
    ['settings/index.html', { mime: 'text/html', bytes: encodeFile(html) }],
    ['settings/styles.css', { mime: 'text/css', bytes: encodeFile(css) }],
    ['settings/app.js', { mime: 'text/javascript', bytes: encodeFile(js) }],
  ]);
}

function buildGithubMainViewBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const css = `
.page{max-width:860px;margin:0 auto;padding:20px 18px;display:flex;flex-direction:column;gap:16px}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.title{font-size:17px;font-weight:600;color:var(--text-primary);margin:0}
.sub{font-size:12.5px;color:var(--text-tertiary)}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.stat{padding:12px 14px;border-radius:10px;border:1px solid var(--border-default);background:var(--surface)}
.stat-val{font-size:20px;font-weight:600;color:var(--text-primary)}
.stat-lbl{font-size:12px;color:var(--text-tertiary);margin-top:2px}
.list{border-radius:12px;border:1px solid var(--border-default);background:var(--surface);overflow:hidden}
.item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;border-bottom:1px solid var(--border-default);width:100%;text-align:left;background:transparent;color:inherit;border-left:0;border-right:0;border-top:0;cursor:pointer}
.item:last-child{border-bottom:0}
.item-title{font-size:13.5px;font-weight:500;color:var(--text-primary)}
.item-meta{font-size:12px;color:var(--text-tertiary);margin-top:2px}
.badge{padding:2px 8px;border-radius:999px;font-size:11.5px;background:var(--surface-chip);color:var(--status-success);white-space:nowrap}
.badge.warn{color:var(--status-warning)}
.detail{padding:16px;border-radius:12px;border:1px solid var(--border-default);background:var(--surface);display:flex;flex-direction:column;gap:12px}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.btn{height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--border-default);background:var(--surface-chip);color:var(--text-primary);font-size:12.5px;font-weight:500;cursor:pointer}
.btn.primary{background:var(--accent-cta-bg);color:var(--accent-pure-cta-fg);border-color:transparent}
@media(max-width:520px){.stats{grid-template-columns:1fr}.page{padding:14px 12px}}
`;
  const js = `
const prs = [
  { id: 418, title: 'feat(nara): plugin full pages & settings webviews', author: 'alex', status: 'Checks passed', tone: 'ok', branch: 'feat/nara-plugin-pages-settings', sessionId: 'sess-work-fold' },
  { id: 417, title: 'feat(nara): sandbox.runcindy.com origin & MCP Apps', author: 'alex', status: 'Merged', tone: 'ok', branch: 'feat/nara-mcp-apps', sessionId: 'sess-work-fold' },
  { id: 415, title: 'fix(device-link): tighten plugin settings session renewal', author: 'clara', status: 'Review needed', tone: 'warn', branch: 'fix/plugin-oauth-renew', sessionId: 'sess-work-fold' }
];
let selectedPr = null;
let repoName = 'makecindy/cindy';

function render() {
  const root = document.getElementById('app');
  if (selectedPr) {
    window.cindyMobile.setNavigation(true, 'PR #' + selectedPr.id);
    root.innerHTML =
      '<div class="detail">' +
        '<div><div class="item-title">#' + selectedPr.id + ' · ' + selectedPr.title + '</div>' +
        '<div class="item-meta">' + repoName + ' · ' + selectedPr.branch + ' · by @' + selectedPr.author + '</div></div>' +
        '<div class="actions">' +
          '<button id="openThread" class="btn primary" type="button">Open Linked Thread</button>' +
          '<button id="approveDeploy" class="btn" type="button">Approve Preview Deploy</button>' +
          '<button id="backList" class="btn" type="button">Back to PRs</button>' +
        '</div>' +
      '</div>';
    document.getElementById('openThread').onclick = () => window.cindyMobile.openTask(selectedPr.sessionId);
    document.getElementById('approveDeploy').onclick = () => fetch('/kv?action=confirm-deploy', { method: 'POST', body: JSON.stringify({ pr: selectedPr.id }) });
    document.getElementById('backList').onclick = () => { selectedPr = null; render(); };
    return;
  }
  window.cindyMobile.setNavigation(false, 'GitHub');
  root.innerHTML =
    '<div class="head">' +
      '<div><h1 class="title">' + repoName + '</h1><div class="sub">Live workspace pull requests</div></div>' +
      '<span class="badge">Synced</span>' +
    '</div>' +
    '<div class="stats">' +
      '<div class="stat"><div class="stat-val">3</div><div class="stat-lbl">Active PRs</div></div>' +
      '<div class="stat"><div class="stat-val">12/12</div><div class="stat-lbl">Checks Passing</div></div>' +
      '<div class="stat"><div class="stat-val">1</div><div class="stat-lbl">Needs Review</div></div>' +
    '</div>' +
    '<div class="list">' +
      prs.map(pr =>
        '<button type="button" class="item" data-pr="' + pr.id + '">' +
          '<div><div class="item-title">#' + pr.id + ' · ' + pr.title + '</div>' +
          '<div class="item-meta">' + pr.branch + ' · @' + pr.author + '</div></div>' +
          '<span class="badge ' + (pr.tone === 'warn' ? 'warn' : '') + '">' + pr.status + '</span>' +
        '</button>'
      ).join('') +
    '</div>';
  root.querySelectorAll('[data-pr]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.getAttribute('data-pr'));
      selectedPr = prs.find(p => p.id === id) || null;
      render();
    });
  });
}

window.cindyMobile.onBack(() => {
  if (selectedPr) {
    selectedPr = null;
    render();
  }
});

async function init() {
  try {
    const res = await fetch('/kv');
    const data = await res.json();
    if (data && data.defaultRepo) repoName = data.defaultRepo;
  } catch {}
  render();
}
void init();
`;
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="./dashboard.css">
</head>
<body>
<div id="app" class="page"></div>
<script type="module" src="./dashboard.js"></script>
</body>
</html>`;
  return new Map([
    ['pages/dashboard.html', { mime: 'text/html', bytes: encodeFile(html) }],
    ['pages/dashboard.css', { mime: 'text/css', bytes: encodeFile(css) }],
    ['pages/dashboard.js', { mime: 'text/javascript', bytes: encodeFile(js) }],
  ]);
}

function buildGithubPanelBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
.panel{padding:16px;display:flex;flex-direction:column;gap:10px}
.row{padding:10px 12px;border-radius:10px;border:1px solid var(--border-default);background:var(--surface)}
.title{font-size:13px;font-weight:600;color:var(--text-primary)}
.meta{font-size:12px;color:var(--text-tertiary);margin-top:2px}
</style></head>
<body>
<div class="panel">
  <div class="row"><div class="title">CI · nara-ci</div><div class="meta">All 312 checks green · 2m ago</div></div>
  <div class="row"><div class="title">Review · @clara</div><div class="meta">Approved PR #417 · 14m ago</div></div>
</div>
<script>
window.cindyMobile?.onUnread(v => window.cindyMobile?.contentRendered(v));
</script>
</body>
</html>`;
  return new Map([['pages/panel.html', { mime: 'text/html', bytes: encodeFile(html) }]]);
}

function buildFeishuSettingsBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
.wrap{padding:16px;display:flex;flex-direction:column;gap:12px}
.row{display:flex;flex-direction:column;gap:5px}
.inline{display:flex;align-items:center;justify-content:space-between;gap:10px}
label{font-size:12px;font-weight:500;color:var(--text-secondary)}
input[type="text"]{width:100%;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--border-default);background:var(--panel-bg);color:var(--text-primary);font-size:13px}
button{height:32px;padding:0 12px;border-radius:8px;border:0;background:var(--accent-cta-bg);color:var(--accent-pure-cta-fg);font-size:12.5px;font-weight:500;cursor:pointer}
.hint{font-size:12px;color:var(--text-tertiary)}
</style></head>
<body>
<div class="wrap">
  <div class="row">
    <label for="domain">Feishu Tenant Domain</label>
    <input id="domain" type="text" placeholder="company.feishu.cn" />
  </div>
  <div class="inline">
    <label for="mentionOnly">Reply only on @mention in groups</label>
    <input id="mentionOnly" type="checkbox" />
  </div>
  <div class="inline">
    <button id="save" type="button">Save Feishu Settings</button>
    <span id="state" class="hint"></span>
  </div>
</div>
<script>
(async()=>{
 const d=document.getElementById('domain');
 const m=document.getElementById('mentionOnly');
 const s=document.getElementById('state');
 const res=await fetch('/kv');
 const kv=await res.json();
 d.value=kv.tenantDomain||'studio.feishu.cn';
 m.checked=kv.mentionOnly!==false;
 document.getElementById('save').addEventListener('click',async()=>{
  await fetch('/kv',{method:'PUT',body:JSON.stringify({tenantDomain:d.value.trim(),mentionOnly:m.checked})});
  s.textContent='Saved';
  setTimeout(()=>{s.textContent='';},1800);
 });
})();
</script>
</body>
</html>`;
  return new Map([['settings/index.html', { mime: 'text/html', bytes: encodeFile(html) }]]);
}

function buildFeishuPanelBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
.wrap{padding:16px;display:flex;flex-direction:column;gap:10px}
.card{padding:12px;border-radius:10px;border:1px solid var(--border-default);background:var(--surface)}
.title{font-size:13px;font-weight:600;color:var(--text-primary)}
.meta{font-size:12px;color:var(--text-tertiary);margin-top:3px}
</style></head>
<body>
<div class="wrap">
  <div class="card"><div class="title">#release-eng</div><div class="meta">Bot online · 3 threads bridged today</div></div>
  <div class="card"><div class="title">#design-crit</div><div class="meta">Listening on @Cindy mentions</div></div>
</div>
</body>
</html>`;
  return new Map([['pages/panel.html', { mime: 'text/html', bytes: encodeFile(html) }]]);
}

function buildLinearSettingsBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
.wrap{padding:16px;display:flex;flex-direction:column;gap:12px}
.row{display:flex;flex-direction:column;gap:5px}
.inline{display:flex;align-items:center;justify-content:space-between;gap:10px}
label{font-size:12px;font-weight:500;color:var(--text-secondary)}
input[type="text"]{width:100%;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--border-default);background:var(--panel-bg);color:var(--text-primary);font-size:13px}
button{height:32px;padding:0 12px;border-radius:8px;border:0;background:var(--accent-cta-bg);color:var(--accent-pure-cta-fg);font-size:12.5px;font-weight:500;cursor:pointer}
.hint{font-size:12px;color:var(--text-tertiary)}
</style></head>
<body>
<div class="wrap">
  <div class="row">
    <label for="teamKey">Linear Team Key</label>
    <input id="teamKey" type="text" placeholder="ENG" />
  </div>
  <div class="inline">
    <label for="syncCycle">Sync active sprint cycle status</label>
    <input id="syncCycle" type="checkbox" />
  </div>
  <div class="inline">
    <button id="save" type="button">Save Linear Settings</button>
    <span id="state" class="hint"></span>
  </div>
</div>
<script>
(async()=>{
 const t=document.getElementById('teamKey');
 const c=document.getElementById('syncCycle');
 const s=document.getElementById('state');
 const res=await fetch('/kv');
 const kv=await res.json();
 t.value=kv.teamKey||'ENG';
 c.checked=kv.syncCycle!==false;
 document.getElementById('save').addEventListener('click',async()=>{
  await fetch('/kv',{method:'PUT',body:JSON.stringify({teamKey:t.value.trim(),syncCycle:c.checked})});
  s.textContent='Saved';
  setTimeout(()=>{s.textContent='';},1800);
 });
})();
</script>
</body>
</html>`;
  return new Map([['settings/index.html', { mime: 'text/html', bytes: encodeFile(html) }]]);
}

function buildLinearMainViewBundle(): Map<string, { mime: string; bytes: Uint8Array }> {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
.wrap{padding:20px;display:flex;flex-direction:column;gap:12px;max-width:720px;margin:0 auto}
h1{margin:0;font-size:16px;font-weight:600;color:var(--text-primary)}
.sub{font-size:12.5px;color:var(--text-tertiary)}
.card{padding:12px 14px;border-radius:10px;border:1px solid var(--border-default);background:var(--surface);display:flex;justify-content:space-between;align-items:center;gap:10px}
.title{font-size:13px;font-weight:500;color:var(--text-primary)}
.meta{font-size:12px;color:var(--text-tertiary);margin-top:2px}
.pill{font-size:11px;padding:2px 8px;border-radius:999px;background:var(--surface-chip);color:var(--text-secondary)}
</style></head>
<body>
<div class="wrap">
  <div><h1>Linear · Cycle 24</h1><div class="sub">Active sprint issues synced from team ENG</div></div>
  <div class="card"><div><div class="title">ENG-418 · Plugin full pages & settings webviews</div><div class="meta">In Progress · @alex</div></div><span class="pill">High</span></div>
  <div class="card"><div><div class="title">ENG-412 · Sandbox origin CSP hardening</div><div class="meta">Done · @clara</div></div><span class="pill">Done</span></div>
</div>
<script>
window.cindyMobile?.setNavigation(false,'Linear');
</script>
</body>
</html>`;
  return new Map([['pages/dashboard.html', { mime: 'text/html', bytes: encodeFile(html) }]]);
}

export function createDemoPluginsHost(opts?: {
  onCollectionChanged?: (deviceId: string) => void;
  region?: () => 'cn' | 'global';
  userId?: string;
  peerDeviceId?: string;
}) {
  const getRegion = opts?.region ?? (() => 'global' as const);
  const demoUserId = opts?.userId ?? DEMO_USER_ID;
  const controllerDeviceId = opts?.peerDeviceId ?? DEMO_CONTROLLER_DEVICE_ID;
  const pluginsByDevice = new Map<string, DemoPluginRecord[]>([
    [
      'runner-studio',
      [
        {
          id: 'cindy-github',
          manifestId: 'cindy-github',
          name: 'GitHub',
          version: '2.4.0',
          description: 'Pull requests, checks, and repository automation.',
          author: 'Cindy',
          enabled: true,
          approvalRevision: 'rev-gh-240',
          iconDataUrl: GITHUB_ICON_URL,
          statusLabel: 'Connected',
          statusTone: 'positive',
          hasSettingsHtml: true,
          surfaces: ['mainView', 'panel'],
          kv: {
            defaultRepo: 'makecindy/cindy',
            autoReview: true,
            mirrorDir: '/workspace/cindy',
          },
          secretsConfigured: { github_token: true },
          oauthConnected: true,
          oauthAccount: '@alexchen',
          directoryPath: '/workspace/cindy',
        },
        {
          id: 'cindy-feishu',
          manifestId: 'cindy-feishu',
          name: 'Feishu',
          version: '1.8.2',
          description: 'Bridge group chats, docs, and bot commands.',
          author: 'Cindy',
          enabled: true,
          approvalRevision: 'rev-fs-182',
          iconDataUrl: FEISHU_ICON_URL,
          statusLabel: 'Online',
          statusTone: 'positive',
          hasSettingsHtml: true,
          surfaces: ['panel'],
          kv: { tenantDomain: 'studio.feishu.cn', mentionOnly: true },
          secretsConfigured: {},
          oauthConnected: false,
        },
        {
          id: 'cindy-linear',
          manifestId: 'cindy-linear',
          name: 'Linear',
          version: '1.2.0',
          description: 'Track issues and sync sprint status.',
          author: 'Cindy',
          enabled: false,
          approvalRevision: 'rev-ln-120',
          iconDataUrl: LINEAR_ICON_URL,
          hasSettingsHtml: true,
          surfaces: ['mainView'],
          kv: {},
          secretsConfigured: {},
          oauthConnected: false,
        },
      ],
    ],
    [
      'runner-linux',
      [
        {
          id: 'cindy-deploy',
          manifestId: 'cindy-deploy',
          name: 'Deploy CLI',
          version: '0.9.4',
          description: 'Headless staging rollout hooks.',
          author: 'Cindy',
          enabled: true,
          approvalRevision: 'rev-dp-094',
          iconDataUrl: DEPLOY_ICON_URL,
          hasSettingsHtml: true,
          surfaces: [],
          kv: {},
          secretsConfigured: {},
          oauthConnected: false,
        },
      ],
    ],
  ]);

  const signingKeyByDevice = new Map<string, { privateKey: Uint8Array; publicKey: string; bootId: string }>();
  const getDeviceSigning = (deviceId: string) => {
    let entry = signingKeyByDevice.get(deviceId);
    if (!entry) {
      const privateKey = sha256(oauthUtf8Bytes(`nara-demo-plugin-oauth-v1:default:${deviceId}`));
      const publicKey = encodeSpkiPublicKey('ed25519', ed25519.getPublicKey(privateKey));
      entry = { privateKey, publicKey, bootId: `demo-boot-${deviceId}` };
      signingKeyByDevice.set(deviceId, entry);
    }
    return entry;
  };

  const openPages = new Map<string, DemoOpenPage>();
  const oauthSessions = new Map<string, DemoOauthSession>();
  const authTxs = new Map<string, DemoAuthTx>();
  let seq = 1;

  const isHeadlessDevice = (deviceId: string) => deviceId === 'runner-linux';

  const listFor = (deviceId: string): DemoPluginRecord[] => pluginsByDevice.get(deviceId) ?? [];

  const toCollectionItem = (deviceId: string, plugin: DemoPluginRecord): RemoteCollectionItem => {
    const headless = isHeadlessDevice(deviceId);
    const actions: RemoteCollectionItem['actions'] = [
      { id: plugin.enabled ? 'disable' : 'enable', label: plugin.enabled ? 'Disable' : 'Enable' },
      ...(!headless && plugin.enabled
        ? plugin.surfaces.map((surface) => ({ id: `open:${surface}`, label: surface }))
        : []),
    ];
    return {
      ref: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: plugin.id },
      display: {
        title: plugin.name,
        subtitle: plugin.description,
        avatar: {
          kind: 'asset',
          value: plugin.iconDataUrl,
          fallbackText: plugin.name.slice(0, 1).toUpperCase(),
        },
        ...(plugin.statusLabel && plugin.enabled
          ? { status: { label: plugin.statusLabel, tone: plugin.statusTone ?? 'neutral' } }
          : {}),
      },
      links: [],
      actions,
      revision: `${plugin.approvalRevision}:${plugin.enabled ? '1' : '0'}`,
    };
  };

  const pluginCollectionDescriptor = (deviceId: string): RemoteCollectionDescriptor => ({
    id: PLUGIN_COLLECTION,
    resourceKind: 'plugin',
    title: 'Plugins',
    actions: isHeadlessDevice(deviceId)
      ? [{ id: 'management:snapshot', label: 'Snapshot' }]
      : [{ id: 'management:snapshot', label: 'Snapshot' }],
  });

  const handleList = (deviceId: string): RemoteCollectionListResponse => ({
    collectionId: PLUGIN_COLLECTION,
    revision: `demo-${Date.now()}`,
    items: listFor(deviceId).map((p) => toCollectionItem(deviceId, p)),
  });

  const handleGet = (deviceId: string, req: RemoteResourceGetRequest): RemoteResource | null => {
    const plugin = listFor(deviceId).find((p) => p.id === req.ref.id);
    return plugin ? toCollectionItem(deviceId, plugin) : null;
  };

  const bundleFor = (pluginId: string, surface: 'mainView' | 'panel' | 'settings') => {
    if (surface === 'settings') {
      if (pluginId === 'cindy-feishu') return buildFeishuSettingsBundle();
      if (pluginId === 'cindy-linear') return buildLinearSettingsBundle();
      return buildGithubSettingsBundle();
    }
    if (surface === 'panel') {
      return pluginId === 'cindy-feishu' ? buildFeishuPanelBundle() : buildGithubPanelBundle();
    }
    if (pluginId === 'cindy-linear') return buildLinearMainViewBundle();
    return buildGithubMainViewBundle();
  };

  const toFileList = (files: Map<string, { mime: string; bytes: Uint8Array }>): PluginPageFile[] =>
    [...files.entries()].map(([path, file]) => ({
      path,
      mime: file.mime,
      size: file.bytes.length,
    }));

  const handleSettingsFetch = (
    page: DemoOpenPage,
    plugin: DemoPluginRecord,
    path: string,
    method: string,
    body?: string,
  ) => {
    const url = new URL(path, 'https://plugin.invalid');
    if (url.pathname === '/wake') return jsonFetchResult({ ok: true });
    if (url.pathname === '/kv') {
      if (method === 'GET') {
        return jsonFetchResult({
          ...plugin.kv,
          oauthConnected: plugin.oauthConnected,
          oauthAccount: plugin.oauthAccount,
          tokenSaved: Boolean(plugin.secretsConfigured.github_token),
        });
      }
      if (url.searchParams.get('action') === 'confirm-reset') {
        const confirmId = `confirm-${++seq}`;
        page.confirms.set(confirmId, {
          value: {
            id: confirmId,
            pluginId: plugin.id,
            title: 'Reset GitHub cache?',
            body: 'Cached pull request metadata will be re-fetched on next sync.',
            confirmText: 'Reset',
            cancelText: 'Cancel',
            danger: true,
            expiresAt: Date.now() + 60_000,
          },
          onAnswer: (accepted) => {
            if (accepted) {
              page.notices.push({ id: `notice-${++seq}`, text: 'GitHub cache cleared.' });
            }
          },
        });
        return jsonFetchResult({ ok: true });
      }
      if (url.searchParams.get('action') === 'pick-directory') {
        const dirId = `dir-${++seq}`;
        page.directory = {
          value: {
            id: dirId,
            pluginId: plugin.id,
            ghostName: plugin.name,
            purpose: 'Choose a local folder for repository mirrors.',
            expiresAt: Date.now() + 120_000,
          },
          onAnswer: (chosen) => {
            if (chosen) {
              plugin.kv.mirrorDir = chosen;
              page.notices.push({ id: `notice-${++seq}`, text: `Mirror folder set to ${chosen}` });
            }
          },
        };
        return jsonFetchResult({ ok: true });
      }
      if (body) {
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          Object.assign(plugin.kv, parsed);
          page.notices.push({ id: `notice-${++seq}`, text: `${plugin.name} settings saved.` });
        } catch {}
      }
      return jsonFetchResult({ ok: true });
    }
    if (url.pathname.startsWith('/secrets/')) {
      const key = url.pathname.slice('/secrets/'.length).split('/')[0] ?? '';
      if (key) {
        plugin.secretsConfigured[key] = true;
        page.notices.push({ id: `notice-${++seq}`, text: 'Secret stored securely on runner.' });
      }
      return jsonFetchResult({ ok: true });
    }
    return jsonFetchResult({ ok: true });
  };

  const handleSettingsCommand = (deviceId: string, req: PluginSettingsRequest): unknown => {
    const page = openPages.get(req.id);
    if (!page || !page.desktopSettings || page.deviceId !== deviceId) {
      throw new Error('PLUGIN_SETTINGS_UNAVAILABLE');
    }
    const plugin = listFor(deviceId).find((p) => p.id === page.pluginId);
    if (!plugin || !plugin.enabled) throw new Error('PLUGIN_SETTINGS_UNAVAILABLE');
    const cmd = req.command;
    switch (cmd.kind) {
      case 'document':
        return { ok: true };
      case 'asset': {
        const asset = page.files.get(cmd.path);
        if (!asset || cmd.offset < 0 || cmd.offset > asset.bytes.length) {
          throw new Error('PLUGIN_SETTINGS_ASSET_INVALID');
        }
        const slice = asset.bytes.subarray(cmd.offset, cmd.offset + 48 * 1024);
        return { mime: asset.mime, base64: uint8ArrayToBase64(slice) };
      }
      case 'fetch':
        return handleSettingsFetch(page, plugin, cmd.path, cmd.method, cmd.body);
      case 'subscribe':
        for (const ch of cmd.channels) page.channels.add(ch);
        return {};
      case 'unsubscribe':
        page.channels.delete(cmd.channel);
        return {};
      case 'post':
        return {};
      case 'poll':
        return {
          events: [],
          confirms: [...page.confirms.values()].map((c) => c.value),
          notifications: page.notices.splice(0),
          directories: page.directory ? [page.directory.value] : [],
          modelPickers: [],
        };
      case 'confirm': {
        const pending = page.confirms.get(cmd.requestId);
        if (pending) {
          page.confirms.delete(cmd.requestId);
          pending.onAnswer(cmd.accepted);
        }
        return {};
      }
      case 'answer-directory': {
        if (page.directory && page.directory.value.id === cmd.requestId) {
          const pending = page.directory;
          page.directory = null;
          pending.onAnswer(cmd.path);
        }
        return {};
      }
      case 'answer-model-picker':
        return {};
      case 'authorize': {
        const requestId = `demo-oauth-req-${++seq}`;
        page.authorizations.set(requestId, { path: cmd.path });
        return { requestId, actionId: 'settings-oauth', expectedRevision: 0 };
      }
      case 'authorization-result': {
        const auth = page.authorizations.get(cmd.requestId);
        page.authorizations.delete(cmd.requestId);
        return auth?.result ?? jsonFetchResult({ ok: true });
      }
      case 'close':
        openPages.delete(page.pageId);
        return {};
    }
  };

  const handleOauthInnerRequest = async (
    deviceId: string,
    inner: PluginOauthRequest,
  ): Promise<unknown> => {
    if (inner.op === 'settings') {
      return handleSettingsCommand(deviceId, inner);
    }
    if (inner.op === 'capabilities') {
      return {
        version: 1,
        encrypted: true,
        callback: 'desktop-loopback',
        deviceUserCode: true,
        authorizationV1: true,
        deviceAuthorization: true,
      };
    }
    if (inner.op === 'start') {
      const txId = `demo-tx-${++seq}`;
      const txBox = new NaraOauthBox();
      const page = [...openPages.values()].find((p) => p.authorizations.has(inner.requestId));
      const tx: DemoAuthTx = {
        id: txId,
        requestId: inner.requestId,
        pageId: page?.pageId ?? '',
        box: txBox,
        peerPublicKey: inner.publicKey,
        state: encodeOauthBytes(sha256(oauthUtf8Bytes(`state:${txId}`))),
        phase: 'authorizing',
        polls: 0,
      };
      authTxs.set(txId, tx);
      return { id: txId, publicKey: txBox.publicKey };
    }
    if (inner.op === 'status') {
      const tx = authTxs.get(inner.id);
      if (!tx) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      tx.polls += 1;
      if (tx.phase === 'exchanging') {
        tx.phase = 'succeeded';
        const page = openPages.get(tx.pageId);
        const plugin = page ? listFor(deviceId).find((p) => p.id === page.pluginId) : null;
        if (plugin) {
          plugin.oauthConnected = true;
          plugin.oauthAccount = '@alexchen';
        }
        const entry = page?.authorizations.get(tx.requestId);
        if (entry) entry.result = jsonFetchResult({ ok: true });
        return { phase: 'succeeded' };
      }
      if (tx.phase === 'authorizing') {
        const offer = await tx.box.seal(tx.peerPublicKey, tx.id, 'offer', {
          kind: 'device',
          authorizeUrl: 'https://github.com/login/device',
          userCode: 'CNDY-418A',
          state: tx.state,
        });
        return { phase: 'authorizing', offer };
      }
      return { phase: tx.phase };
    }
    if (inner.op === 'callback') {
      const tx = authTxs.get(inner.id);
      if (!tx) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      await tx.box.open(tx.peerPublicKey, tx.id, 'callback', inner.box);
      tx.phase = 'exchanging';
      return { accepted: true };
    }
    if (inner.op === 'cancel') {
      const tx = authTxs.get(inner.id);
      if (tx) {
        tx.phase = 'cancelled';
        tx.box.dispose();
        authTxs.delete(inner.id);
      }
      return { ok: true };
    }
    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  };

  const handlePluginOauth = async (deviceId: string, raw: unknown): Promise<unknown> => {
    const req = raw as Record<string, unknown> | null;
    if (!req || typeof req !== 'object') throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
    const signing = getDeviceSigning(deviceId);
    const now = Date.now();

    if (req.op === 'identity' && req.version === 3) {
      const identity: PluginOauthPeerIdentity = {
        version: 1,
        publicKey: signing.publicKey,
        bootId: signing.bootId,
        realm: getRegion(),
        deviceId,
        membershipId: demoUserId,
        observedAtMs: now,
        expiresAtMs: now + 55_000,
      };
      return identity;
    }

    if (req.op === 'hello' && req.version === 3) {
      const hello = req as unknown as PluginOauthHello;
      const page =
        openPages.get(hello.action.requestId) ??
        [...openPages.values()].find((p) => p.authorizations.has(hello.action.requestId));
      if (!page || page.deviceId !== deviceId) throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      const sessionId = `demo-oauth-sess-${++seq}`;
      const sessionBox = new NaraOauthBox();
      const expiresAtMs = now + PLUGIN_OAUTH_TTL_MS;
      const unsignedReply = {
        version: 3 as const,
        id: sessionId,
        publicKey: sessionBox.publicKey,
        bootId: signing.bootId,
        ghostId: page.pluginId,
        expiresAtMs,
      };
      const transcript = pluginOauthTranscript(
        hello,
        unsignedReply,
        {
          realm: getRegion(),
          membershipId: demoUserId,
          deviceId,
          publicKey: signing.publicKey,
        },
        controllerDeviceId,
      );
      const signature = encodeOauthBytes(ed25519.sign(oauthUtf8Bytes(transcript), signing.privateKey));
      oauthSessions.set(sessionId, {
        id: sessionId,
        deviceId,
        ghostId: page.pluginId,
        box: sessionBox,
        peerPublicKey: hello.publicKey,
        expiresAtMs,
      });
      return { ...unsignedReply, signature };
    }

    if (req.op === 'exchange' && typeof req.id === 'string' && typeof req.box === 'string') {
      const session = oauthSessions.get(req.id);
      if (!session || session.deviceId !== deviceId || now >= session.expiresAtMs) {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
      const keyId = `authenticated-plugin-oauth-v3:${session.id}`;
      const opened = (await session.box.open(
        session.peerPublicKey,
        keyId,
        'callback',
        req.box,
      )) as { nonce: string; request: PluginOauthRequest };
      const result = await handleOauthInnerRequest(deviceId, opened.request);
      const sealed = await session.box.seal(session.peerPublicKey, keyId, 'offer', {
        nonce: opened.nonce,
        ok: true,
        result,
      });
      return { box: sealed };
    }

    throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
  };

  const handleInvoke = (
    deviceId: string,
    request: RemoteActionInvokeRequest,
  ): RemoteActionInvokeResponse => {
    const input = request.input ?? {};
    const plugins = listFor(deviceId);

    if (request.actionId === 'management:snapshot') {
      return {
        effects: [],
        result: {
          version: 1,
          ghosts: plugins.map((p) => ({
            instanceKey: p.id,
            manifest: {
              schemaVersion: 3,
              id: p.manifestId,
              name: p.name,
              version: p.version,
              description: p.description,
              author: p.author,
              ...(p.hasSettingsHtml ? { settingsHtml: 'settings/index.html' } : {}),
            },
            enabled: p.enabled,
            approval: { state: 'approved', revision: p.approvalRevision },
            iconDataUrl: p.iconDataUrl,
          })),
          market: {
            items: [],
            unavailableReason: null,
            customSourceNames: [],
            unavailableCustomSourceNames: [],
          },
          ...(isHeadlessDevice(deviceId) ? {} : { settingsPage: true as const }),
        },
      };
    }

    const pluginId = request.resourceRef?.id ?? '';
    const plugin = plugins.find((p) => p.id === pluginId);
    if (!plugin) throw new Error('PLUGIN_NOT_FOUND');

    if (request.actionId === 'enable' || request.actionId === 'disable') {
      plugin.enabled = request.actionId === 'enable';
      opts?.onCollectionChanged?.(deviceId);
      return {
        effects: [{ kind: 'refresh-collection', collectionId: PLUGIN_COLLECTION }],
      };
    }

    if (request.actionId === 'settings:open') {
      if (isHeadlessDevice(deviceId) || !plugin.enabled || !plugin.hasSettingsHtml) {
        throw new Error('PLUGIN_SETTINGS_UNAVAILABLE');
      }
      if (input.expectedInstalledApproval !== `approved:${plugin.approvalRevision}`) {
        throw new Error('PLUGIN_APPROVAL_MISMATCH');
      }
      const pageId = `demo-settings-${++seq}`;
      const files = bundleFor(plugin.id, 'settings');
      openPages.set(pageId, {
        pageId,
        deviceId,
        pluginId: plugin.id,
        surface: 'settings',
        desktopSettings: true,
        files,
        confirms: new Map(),
        directory: null,
        notices: [],
        authorizations: new Map(),
        channels: new Set(),
      });
      return {
        effects: [],
        result: {
          pageId,
          pluginId: plugin.id,
          manifestId: plugin.manifestId,
          name: plugin.name,
          controllerAuthorization: true,
          documentIsolation: true,
          entry: 'settings/index.html',
          files: toFileList(files),
        },
      };
    }

    if (request.actionId.startsWith('open:')) {
      const surface = request.actionId.slice(5);
      if (
        isHeadlessDevice(deviceId) ||
        !plugin.enabled ||
        (surface !== 'mainView' && surface !== 'panel') ||
        !plugin.surfaces.includes(surface)
      ) {
        throw new Error('Plugin has no mobile page');
      }
      const pageId = `demo-plugin-page-${++seq}`;
      const files = bundleFor(plugin.id, surface);
      const entry = surface === 'mainView' ? 'pages/dashboard.html' : 'pages/panel.html';
      openPages.set(pageId, {
        pageId,
        deviceId,
        pluginId: plugin.id,
        surface,
        desktopSettings: false,
        files,
        confirms: new Map(),
        directory: null,
        notices: [],
        authorizations: new Map(),
        channels: new Set(['updates']),
      });
      return {
        effects: [],
        result: {
          pageId,
          pluginId: plugin.id,
          title: plugin.name,
          surface,
          entry,
          channels: ['updates'],
          files: toFileList(files),
          unreadAt: surface === 'panel' ? Date.now() : undefined,
        },
      };
    }

    const pageId = typeof input.pageId === 'string' ? input.pageId : '';
    const page = openPages.get(pageId);
    if (!page || page.desktopSettings || page.deviceId !== deviceId || page.pluginId !== plugin.id) {
      throw new Error('PLUGIN_PAGE_CLOSED');
    }

    switch (request.actionId) {
      case 'asset': {
        const assetPath = typeof input.path === 'string' ? input.path : '';
        const offset = typeof input.offset === 'number' ? input.offset : 0;
        const asset = page.files.get(assetPath);
        if (!asset || offset < 0 || offset > asset.bytes.length) {
          throw new Error('PLUGIN_PAGE_ASSET_INVALID');
        }
        const slice = asset.bytes.subarray(offset, offset + 48 * 1024);
        return {
          effects: [],
          result: { mime: asset.mime, base64: uint8ArrayToBase64(slice) },
        };
      }
      case 'poll':
        return {
          effects: [],
          result: {
            events: [],
            confirms: [...page.confirms.values()].map((c) => c.value),
            notifications: page.notices.splice(0),
            directories: page.directory ? [page.directory.value] : [],
            modelPickers: [],
            intents: [],
          },
        };
      case 'fetch': {
        const path = typeof input.path === 'string' ? input.path : '/kv';
        const method = typeof input.method === 'string' ? input.method : 'GET';
        const url = new URL(path, 'https://plugin.invalid');
        if (url.pathname === '/kv' && url.searchParams.get('action') === 'confirm-deploy') {
          const confirmId = `confirm-${++seq}`;
          page.confirms.set(confirmId, {
            value: {
              id: confirmId,
              pluginId: plugin.id,
              title: 'Approve preview deployment?',
              body: 'Trigger staging preview build for this pull request.',
              confirmText: 'Approve',
              cancelText: 'Cancel',
              danger: false,
              expiresAt: Date.now() + 60_000,
            },
            onAnswer: (confirmed) => {
              if (confirmed) {
                page.notices.push({ id: `notice-${++seq}`, text: 'Preview deployment approved.' });
              }
            },
          });
          return { effects: [], result: jsonFetchResult({ ok: true }) };
        }
        return {
          effects: [],
          result: handleSettingsFetch(
            page,
            plugin,
            path,
            method,
            typeof input.body === 'string' ? input.body : undefined,
          ),
        };
      }
      case 'answer': {
        const confirmId = typeof input.confirmId === 'string' ? input.confirmId : '';
        const pending = page.confirms.get(confirmId);
        if (pending) {
          page.confirms.delete(confirmId);
          pending.onAnswer(input.confirmed === true);
        }
        return { effects: [] };
      }
      case 'answer-directory': {
        if (page.directory && page.directory.value.id === input.requestId) {
          const pending = page.directory;
          page.directory = null;
          pending.onAnswer(typeof input.path === 'string' ? input.path : null);
        }
        return { effects: [] };
      }
      case 'answer-model-picker':
      case 'intent:ack':
      case 'post':
      case 'seen':
      case 'cover':
      case 'suspend':
        return { effects: [] };
      case 'close':
        openPages.delete(page.pageId);
        return { effects: [] };
      default:
        throw new Error('PLUGIN_ACTION_UNSUPPORTED');
    }
  };

  const ownsPluginOauthRequest = (raw: unknown): boolean => {
    const req = raw as Record<string, unknown> | null;
    if (!req || typeof req !== 'object') return false;
    if (req.op === 'hello' && req.version === 3) {
      const action = (req as { action?: { requestId?: unknown } }).action;
      const requestId = typeof action?.requestId === 'string' ? action.requestId : '';
      return (
        openPages.has(requestId) ||
        [...openPages.values()].some((p) => p.authorizations.has(requestId))
      );
    }
    if (req.op === 'exchange' && typeof req.id === 'string') {
      return oauthSessions.has(req.id);
    }
    return false;
  };

  return {
    pluginCollectionDescriptor,
    handleList,
    handleGet,
    handleInvoke,
    handlePluginOauth,
    ownsPluginOauthRequest,
    primitive: PLUGIN_PAGE_PRIMITIVE,
  };
}
