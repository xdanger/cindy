import {
  MCP_APP_VIEW_PACKAGE_BLOCK_BYTES,
  mcpAppSdkCacheText,
  type McpAppDocument,
  type McpAppHostEvent,
  type McpAppViewPackage,
} from '@cindy/maker-shared/mcp-apps';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { gzip } from 'pako';

const DEMO_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "frame-src 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'none'",
  "worker-src 'none'",
].join('; ');

const DEMO_EXT_APPS_SDK_SOURCE = `
export class App {
  constructor(info = { name: 'demo-app', version: '1.0.0' }) {
    this.info = info;
    this._nextId = 1;
    this._pending = new Map();
    this._context = {};
    this._capabilities = {};
    this.ontoolinput = null;
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onteardown = null;
    this._onMessage = (event) => {
      if (event.source !== window.parent) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
      if (msg.id !== undefined && msg.method === undefined && this._pending.has(msg.id)) {
        const entry = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'RPC error'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'ui/notifications/tool-input') {
        this.ontoolinput?.(msg.params || {});
        return;
      }
      if (msg.method === 'ui/notifications/tool-result') {
        this.ontoolresult?.(msg.params || {});
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed') {
        this._context = { ...this._context, ...(msg.params || {}) };
        this.onhostcontextchanged?.(msg.params || {});
        return;
      }
      if (msg.method === 'ui/resource-teardown' && msg.id !== undefined) {
        Promise.resolve(this.onteardown?.()).then(
          (res) => window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: res || {} }, '*'),
          () => window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*'),
        );
      }
    };
  }

  getHostContext() {
    return this._context;
  }

  getHostCapabilities() {
    return this._capabilities;
  }

  request(req) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      window.parent.postMessage({ jsonrpc: '2.0', id, method: req.method, params: req.params || {} }, '*');
    });
  }

  notify(method, params = {}) {
    window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
  }

  async connect() {
    window.addEventListener('message', this._onMessage);
    const res = await this.request({
      method: 'ui/initialize',
      params: { appInfo: this.info, appCapabilities: {}, protocolVersion: '2026-01-26' },
    });
    this._context = (res && res.hostContext) || {};
    this._capabilities = (res && res.hostCapabilities) || {};
    this.notify('ui/notifications/initialized', {});
    this._startAutoResize();
    return res;
  }

  _startAutoResize() {
    const measure = () => {
      const root = document.body;
      if (!root) return;
      const height = Math.ceil(root.scrollHeight);
      const width = Math.ceil(root.scrollWidth);
      if (height > 0) this.notify('ui/notifications/size-changed', { width, height });
    };
    requestAnimationFrame(measure);
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(measure).observe(document.body);
    }
  }

  callServerTool(params) {
    return this.request({ method: 'tools/call', params });
  }

  openLink(params) {
    return this.request({ method: 'ui/open-link', params });
  }

  requestDisplayMode(params) {
    return this.request({ method: 'ui/request-display-mode', params });
  }
}
`;

const WEATHER_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; font-family: var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, #171428); background: var(--color-background-primary, #fbfafe); }
  .wrap { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .city-tabs { display: inline-flex; gap: 4px; }
  .btn { border: 1px solid var(--color-border-primary, rgba(0,0,0,0.14)); background: transparent; color: var(--color-text-secondary, #444); padding: 4px 9px; border-radius: 7px; font-size: 12px; cursor: pointer; font-family: inherit; }
  .btn.active { color: var(--color-text-primary, #111); border-color: currentColor; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .day { border: 1px solid var(--color-border-secondary, rgba(0,0,0,0.1)); border-radius: 10px; padding: 10px 11px; display: flex; flex-direction: column; gap: 4px; }
  .day-label { font-size: 11px; color: var(--color-text-tertiary, #666); }
  .day-cond { font-size: 13px; font-weight: 600; }
  .day-temp { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .meta { font-size: 11px; color: var(--color-text-tertiary, #666); display: flex; justify-content: space-between; gap: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="city-tabs" id="cities"></div>
    <button type="button" class="btn" id="unit-btn">°C</button>
  </div>
  <div class="grid" id="days"></div>
  <div class="meta">
    <span id="summary">Loading forecast…</span>
    <span id="origin-tag"></span>
  </div>
</div>
<script type="module">
  import { App } from '@modelcontextprotocol/ext-apps';
  const app = new App({ name: 'demo-weather', version: '1.0.0' });
  let state = {
    city: 'Hangzhou',
    unit: 'C',
    days: [
      { label: 'Tue', cond: 'Sunny', hi: 18, lo: 9 },
      { label: 'Wed', cond: 'Cloudy', hi: 16, lo: 10 },
      { label: 'Thu', cond: 'Light rain', hi: 13, lo: 9 },
    ],
  };
  const cities = ['Hangzhou', 'Tokyo', 'San Francisco'];
  const fmt = (c) => state.unit === 'F' ? Math.round(c * 9 / 5 + 32) + '°F' : c + '°C';
  function render() {
    const cityWrap = document.getElementById('cities');
    cityWrap.innerHTML = '';
    for (const c of cities) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn' + (c === state.city ? ' active' : '');
      b.textContent = c;
      b.onclick = () => selectCity(c);
      cityWrap.appendChild(b);
    }
    document.getElementById('unit-btn').textContent = state.unit === 'C' ? '°C → °F' : '°F → °C';
    const grid = document.getElementById('days');
    grid.innerHTML = '';
    for (const d of state.days) {
      const el = document.createElement('div');
      el.className = 'day';
      el.innerHTML = '<div class="day-label">' + d.label + '</div><div class="day-cond">' + d.cond + '</div><div class="day-temp">' + fmt(d.hi) + ' / ' + fmt(d.lo) + '</div>';
      grid.appendChild(el);
    }
    document.getElementById('summary').textContent = state.city + ' · 3-day outlook';
    document.getElementById('origin-tag').textContent = 'sandbox:' + (window.origin === 'null' ? 'opaque' : window.origin);
  }
  async function selectCity(city) {
    const res = await app.callServerTool({ name: 'switch_forecast', arguments: { city, unit: state.unit } });
    if (res && res.structuredContent) {
      state = { ...state, ...res.structuredContent };
      render();
    }
  }
  document.getElementById('unit-btn').onclick = async () => {
    const nextUnit = state.unit === 'C' ? 'F' : 'C';
    const res = await app.callServerTool({ name: 'switch_forecast', arguments: { city: state.city, unit: nextUnit } });
    if (res && res.structuredContent) {
      state = { ...state, ...res.structuredContent };
      render();
    }
  };
  app.ontoolresult = (params) => {
    if (params && params.structuredContent) {
      state = { ...state, ...params.structuredContent };
    }
    render();
  };
  render();
  await app.connect();
</script>
</body>
</html>`;

const KANBAN_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; font-family: var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, #171428); background: var(--color-background-primary, #fbfafe); }
  .wrap { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  .cols { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .col { border: 1px solid var(--color-border-secondary, rgba(0,0,0,0.1)); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .col-title { font-size: 11px; font-weight: 600; color: var(--color-text-tertiary, #666); text-transform: uppercase; letter-spacing: 0.04em; }
  .card { border: 1px solid var(--color-border-primary, rgba(0,0,0,0.12)); border-radius: 8px; padding: 7px 9px; font-size: 12px; cursor: pointer; text-align: left; background: transparent; color: inherit; font-family: inherit; }
  .footer { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: var(--color-text-tertiary, #666); }
  .link-btn { border: 0; background: transparent; color: var(--color-text-secondary, #444); text-decoration: underline; cursor: pointer; font-size: 11px; padding: 0; font-family: inherit; }
</style>
</head>
<body>
<div class="wrap">
  <div class="cols" id="cols"></div>
  <div class="footer">
    <span id="count">Click a card to advance stage</span>
    <button type="button" class="link-btn" id="open-radar">Open Release Radar ↗</button>
  </div>
</div>
<script type="module">
  import { App } from '@modelcontextprotocol/ext-apps';
  const app = new App({ name: 'demo-kanban', version: '1.0.0' });
  let cards = [
    { id: 'k1', title: 'Sandbox CSP audit', col: 'doing' },
    { id: 'k2', title: 'SW package isolation', col: 'doing' },
    { id: 'k3', title: 'Safari importmap test', col: 'blocked' },
    { id: 'k4', title: 'Device Link handshake', col: 'done' },
  ];
  const order = ['doing', 'blocked', 'done'];
  const labels = { doing: 'Doing', blocked: 'Blocked', done: 'Done' };
  function render() {
    const wrap = document.getElementById('cols');
    wrap.innerHTML = '';
    for (const col of order) {
      const el = document.createElement('div');
      el.className = 'col';
      const title = document.createElement('div');
      title.className = 'col-title';
      title.textContent = labels[col] + ' (' + cards.filter((c) => c.col === col).length + ')';
      el.appendChild(title);
      for (const card of cards.filter((c) => c.col === col)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'card';
        b.textContent = card.title;
        b.onclick = async () => {
          const res = await app.callServerTool({ name: 'advance_card', arguments: { id: card.id } });
          if (res && res.structuredContent && Array.isArray(res.structuredContent.cards)) {
            cards = res.structuredContent.cards;
            render();
          }
        };
        el.appendChild(b);
      }
      wrap.appendChild(el);
    }
  }
  document.getElementById('open-radar').onclick = () => {
    void app.openLink({ url: 'cindy://session/sess-plugin-page' });
  };
  app.ontoolresult = (params) => {
    if (params && params.structuredContent && Array.isArray(params.structuredContent.cards)) {
      cards = params.structuredContent.cards;
    }
    render();
  };
  render();
  await app.connect();
</script>
</body>
</html>`;

const RELEASE_RADAR_BADGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="none"><rect x="1" y="1" width="18" height="18" rx="5" stroke="#6c5ce7" stroke-width="1.5"/><path d="M6 10.5L8.8 13.2L14 7.5" stroke="#6c5ce7" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const RELEASE_RADAR_DOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="#22c55e"/></svg>`;

const RELEASE_RADAR_GATES_JSON = JSON.stringify([
  { id: 'c1', name: 'sandbox.runcindy.com edge isolation', detail: 'Worker strict routing + no cookies + frame-src none', passed: true },
  { id: 'c2', name: 'view-package-v1 opaque srcdoc bundle', detail: 'tar+gzip SHA-256 verified with per-view null origin', passed: true },
  { id: 'c3', name: 'CSP & opaque single-HTML frame', detail: 'Zero access to parent storage or sibling views', passed: true },
  { id: 'c4', name: 'Release readiness sign-off', detail: 'Click to toggle final gate', passed: false },
]);

const RELEASE_RADAR_DEP_JS = `export const PACKAGE_DELIVERY_LABEL = 'view-package-v1';
export function formatGateSummary(checks) {
  const passedCount = checks.filter((c) => c.passed).length;
  return passedCount + ' / ' + checks.length;
}
`;

const RELEASE_RADAR_CSS = `* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; font-family: var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, #171428); background: var(--color-background-primary, #fbfafe); }
.page { min-height: 100%; padding: 20px 24px; display: flex; flex-direction: column; gap: 16px; max-width: 860px; margin: 0 auto; }
.header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; border-bottom: 1px solid var(--color-border-secondary, rgba(0,0,0,0.1)); padding-bottom: 14px; }
.title-row { display: flex; align-items: center; gap: 8px; }
.badge-icon { width: 20px; height: 20px; display: block; flex-shrink: 0; }
.title { margin: 0; font-size: 18px; font-weight: 600; }
.sub { margin: 4px 0 0; font-size: 13px; color: var(--color-text-secondary, #555); }
.toolbar { display: flex; gap: 8px; flex-wrap: wrap; }
.btn { border: 1px solid var(--color-border-primary, rgba(0,0,0,0.15)); background: transparent; color: var(--color-text-primary, #111); border-radius: 8px; padding: 6px 12px; font-size: 12px; font-weight: 500; cursor: pointer; font-family: inherit; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.stat { border: 1px solid var(--color-border-secondary, rgba(0,0,0,0.1)); border-radius: 10px; padding: 12px 14px; }
.stat-label { font-size: 11px; color: var(--color-text-tertiary, #666); }
.stat-value { font-size: 18px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; display: flex; align-items: center; gap: 6px; }
.status-dot { width: 8px; height: 8px; display: inline-block; background-image: url('./dot.svg'); background-size: contain; background-repeat: no-repeat; flex-shrink: 0; }
.checks { display: flex; flex-direction: column; gap: 8px; }
.check { border: 1px solid var(--color-border-secondary, rgba(0,0,0,0.1)); border-radius: 10px; padding: 11px 14px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.check-name { font-size: 13px; font-weight: 500; }
.check-meta { font-size: 12px; color: var(--color-text-tertiary, #666); }
.pill { font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--color-border-primary, rgba(0,0,0,0.14)); background: transparent; color: var(--color-text-primary, #111); cursor: pointer; font-family: inherit; }
`;

const RELEASE_RADAR_JS = `import { App } from '@modelcontextprotocol/ext-apps';
import { PACKAGE_DELIVERY_LABEL, formatGateSummary } from './dep.js';
const app = new App({ name: 'demo-release-radar', version: '1.0.0' });
let checks = [];
try {
  const res = await fetch('./gates.json');
  if (res.ok) checks = await res.json();
} catch {}
if (!Array.isArray(checks) || checks.length === 0) {
  checks = [
    { id: 'c1', name: 'sandbox.runcindy.com edge isolation', detail: 'Worker strict routing + no cookies + frame-src none', passed: true },
    { id: 'c2', name: 'view-package-v1 opaque srcdoc bundle', detail: 'tar+gzip SHA-256 verified with per-view null origin', passed: true },
    { id: 'c3', name: 'CSP & opaque single-HTML frame', detail: 'Zero access to parent storage or sibling views', passed: true },
    { id: 'c4', name: 'Release readiness sign-off', detail: 'Click to toggle final gate', passed: false },
  ];
}
function render() {
  document.getElementById('ready-count').textContent = formatGateSummary(checks);
  document.getElementById('mode-label').textContent = PACKAGE_DELIVERY_LABEL;
  const list = document.getElementById('checks');
  list.innerHTML = '';
  for (const item of checks) {
    const row = document.createElement('div');
    row.className = 'check';
    const left = document.createElement('div');
    left.innerHTML = '<div class="check-name">' + item.name + '</div><div class="check-meta">' + item.detail + '</div>';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pill';
    btn.textContent = item.passed ? 'Passed' : 'Pending';
    btn.onclick = async () => {
      const res = await app.callServerTool({ name: 'toggle_gate', arguments: { id: item.id } });
      if (res && res.structuredContent && Array.isArray(res.structuredContent.checks)) {
        checks = res.structuredContent.checks;
        render();
      }
    };
    row.appendChild(left);
    row.appendChild(btn);
    list.appendChild(row);
  }
}
document.getElementById('btn-thread').onclick = () => {
  void app.openLink({ url: 'cindy://session/sess-plugin-rows' });
};
document.getElementById('btn-settings').onclick = () => {
  void app.openLink({ url: 'cindy://settings-link/ghosts?device=runner-studio' });
};
render();
await app.connect();
`;

const RELEASE_RADAR_PACKAGE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<link rel="stylesheet" href="./styles.css">
</head>
<body>
<div class="page">
  <div class="header">
    <div>
      <div class="title-row">
        <img class="badge-icon" id="badge-icon" src="./badge.svg" alt="" width="20" height="20">
        <h1 class="title">Release Radar</h1>
      </div>
      <p class="sub">Full-page plugin session rendered in the isolated Nara sandbox.</p>
    </div>
    <div class="toolbar">
      <button type="button" class="btn" id="btn-thread">Open plugin thread</button>
      <button type="button" class="btn" id="btn-settings">Plugin settings</button>
    </div>
  </div>
  <div class="stats">
    <div class="stat"><div class="stat-label">Gates passed</div><div class="stat-value" id="ready-count">3 / 4</div></div>
    <div class="stat"><div class="stat-label">Delivery mode</div><div class="stat-value"><span class="status-dot" id="status-dot"></span><span id="mode-label">view-package-v1</span></div></div>
    <div class="stat"><div class="stat-label">Target channel</div><div class="stat-value">runcindy.com</div></div>
  </div>
  <div class="checks" id="checks"></div>
</div>
<script type="module" src="./app.js"></script>
</body>
</html>`;

const RELEASE_RADAR_INLINE_HTML = RELEASE_RADAR_PACKAGE_HTML
  .replace('<link rel="stylesheet" href="./styles.css">', `<style>${RELEASE_RADAR_CSS}</style>`)
  .replace(
    '<script type="module" src="./app.js"></script>',
    `<script type="module">${RELEASE_RADAR_JS.replace("import { PACKAGE_DELIVERY_LABEL, formatGateSummary } from './dep.js';", "const PACKAGE_DELIVERY_LABEL = 'single-html';\nconst formatGateSummary = (items) => items.filter((c) => c.passed).length + ' / ' + items.length;")}</script>`,
  );

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, '0');
  for (let i = 0; i < encoded.length && i < length - 1; i += 1) {
    target[offset + i] = encoded.charCodeAt(i);
  }
  target[offset + length - 1] = 0;
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    target[offset + i] = text.charCodeAt(i);
  }
}

export function buildDemoTarGzipPackage(files: ReadonlyArray<{ name: string; content: string }>): {
  bytes: Uint8Array;
  sha256: string;
} {
  const encoder = new TextEncoder();
  const blocks: Uint8Array[] = [];
  for (const file of files) {
    const data = encoder.encode(file.content);
    const header = new Uint8Array(512);
    writeAscii(header, 0, file.name);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, data.length);
    writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
    header.fill(32, 148, 156);
    header[156] = 48;
    writeAscii(header, 257, 'ustar\0');
    writeAscii(header, 263, '00');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    writeOctal(header, 148, 7, checksum);
    header[155] = 32;
    blocks.push(header);
    const paddedSize = Math.ceil(data.length / 512) * 512;
    const body = new Uint8Array(paddedSize);
    body.set(data);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const totalLen = blocks.reduce((sum, b) => sum + b.length, 0);
  const tar = new Uint8Array(totalLen);
  let pos = 0;
  for (const block of blocks) {
    tar.set(block, pos);
    pos += block.length;
  }
  const compressed = gzip(tar);
  return { bytes: compressed, sha256: bytesToHex(sha256(compressed)) };
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

const CITY_FORECASTS: Readonly<Record<string, Array<{ label: string; cond: string; hi: number; lo: number }>>> = {
  Hangzhou: [
    { label: 'Tue', cond: 'Sunny', hi: 18, lo: 9 },
    { label: 'Wed', cond: 'Cloudy', hi: 16, lo: 10 },
    { label: 'Thu', cond: 'Light rain', hi: 13, lo: 9 },
  ],
  Tokyo: [
    { label: 'Tue', cond: 'Clear', hi: 15, lo: 7 },
    { label: 'Wed', cond: 'Breezy', hi: 14, lo: 6 },
    { label: 'Thu', cond: 'Sunny', hi: 17, lo: 8 },
  ],
  'San Francisco': [
    { label: 'Tue', cond: 'Coastal fog', hi: 14, lo: 9 },
    { label: 'Wed', cond: 'Partly sunny', hi: 16, lo: 10 },
    { label: 'Thu', cond: 'Clear', hi: 18, lo: 10 },
  ],
};

interface DemoAppViewState {
  viewId: string;
  kind: 'weather' | 'kanban' | 'release-radar';
  seq: number;
  events: Array<McpAppHostEvent<Record<string, unknown>>>;
  context: Record<string, unknown>;
  displayMode: 'inline' | 'fullscreen';
  pendingLinks: Map<string, string>;
  packageTicket?: string;
  packageBytes?: Uint8Array;
  kanbanCards: Array<{ id: string; title: string; col: string }>;
  radarChecks: Array<{ id: string; name: string; detail: string; passed: boolean }>;
}

export function createDemoMcpAppsHost() {
  const views = new Map<string, DemoAppViewState>();
  let nextView = 0;
  let nextLink = 0;
  const sdk = { source: DEMO_EXT_APPS_SDK_SOURCE };
  const sdkHash = bytesToHex(sha256(new TextEncoder().encode(mcpAppSdkCacheText(sdk))));
  let cachedRadarPackage: { bytes: Uint8Array; sha256: string } | null = null;

  const getRadarPackage = () => {
    cachedRadarPackage ??= buildDemoTarGzipPackage([
      { name: 'index.html', content: RELEASE_RADAR_PACKAGE_HTML },
      { name: 'styles.css', content: RELEASE_RADAR_CSS },
      { name: 'app.js', content: RELEASE_RADAR_JS },
      { name: 'dep.js', content: RELEASE_RADAR_DEP_JS },
      { name: 'gates.json', content: RELEASE_RADAR_GATES_JSON },
      { name: 'badge.svg', content: RELEASE_RADAR_BADGE_SVG },
      { name: 'dot.svg', content: RELEASE_RADAR_DOT_SVG },
    ]);
    return cachedRadarPackage;
  };

  const enqueueEvent = (view: DemoAppViewState, message: Record<string, unknown>) => {
    view.seq += 1;
    view.events.push({ seq: view.seq, message });
  };

  const enqueueLink = (view: DemoAppViewState, url: string) => {
    const id = `demo-link-${++nextLink}`;
    view.pendingLinks.set(id, url);
    view.seq += 1;
    view.events.push({ seq: view.seq, openLink: { id, url } });
    return id;
  };

  return (sessionId: string | null, rawOp: Record<string, unknown>): unknown => {
    const op = typeof rawOp?.op === 'string' ? rawOp.op : '';

    if (op === 'open' || op === 'open-session') {
      const clientId = typeof rawOp.clientId === 'string' ? rawOp.clientId : '';
      const isRadar = op === 'open-session' && sessionId === 'sess-plugin-page';
      const isKanban = op === 'open' && clientId === 'm-pl-kanban';
      const isWeather = op === 'open' && clientId === 'm-pl-weather';
      if (!isRadar && !isKanban && !isWeather) {
        throw new Error(op === 'open-session' ? 'MCP_APP_SESSION_UNAVAILABLE' : 'MCP_APP_CARD_UNAVAILABLE');
      }

      const viewId = `demo-view-${++nextView}`;
      const context =
        rawOp.context && typeof rawOp.context === 'object'
          ? { ...(rawOp.context as Record<string, unknown>) }
          : {};
      const state: DemoAppViewState = {
        viewId,
        kind: isRadar ? 'release-radar' : isKanban ? 'kanban' : 'weather',
        seq: 0,
        events: [],
        context,
        displayMode: 'inline',
        pendingLinks: new Map(),
        kanbanCards: [
          { id: 'k1', title: 'Sandbox CSP audit', col: 'doing' },
          { id: 'k2', title: 'SW package isolation', col: 'doing' },
          { id: 'k3', title: 'Safari importmap test', col: 'blocked' },
          { id: 'k4', title: 'Device Link handshake', col: 'done' },
        ],
        radarChecks: [
          { id: 'c1', name: 'sandbox.runcindy.com edge isolation', detail: 'Worker strict routing + no cookies + frame-src none', passed: true },
          { id: 'c2', name: 'view-package-v1 opaque srcdoc bundle', detail: 'tar+gzip SHA-256 verified with per-view null origin', passed: true },
          { id: 'c3', name: 'CSP & opaque single-HTML frame', detail: 'Zero access to parent storage or sibling views', passed: true },
          { id: 'c4', name: 'Release readiness sign-off', detail: 'Click to toggle final gate', passed: false },
        ],
      };

      const hashes = Array.isArray(rawOp.sdkCacheHashes) ? rawOp.sdkCacheHashes : [];
      const sdkPayload = hashes.includes(sdkHash) ? { sdkRef: sdkHash } : { sdk };

      if (isRadar && rawOp.viewPackage === 1) {
        const pkg = getRadarPackage();
        const ticket = '11111111-2222-4333-8444-555555555555';
        state.packageTicket = ticket;
        state.packageBytes = pkg.bytes;
        views.set(viewId, state);
        const viewPackage: McpAppViewPackage = {
          format: 'tar+gzip',
          ticket,
          entry: 'index.html',
          size: pkg.bytes.length,
          sha256: pkg.sha256,
          installSha256: pkg.sha256,
        };
        return {
          viewId,
          html: '',
          csp: DEMO_CSP,
          prefersBorder: false,
          viewPackage,
          ...sdkPayload,
        } satisfies McpAppDocument;
      }

      views.set(viewId, state);
      return {
        viewId,
        html: isRadar ? RELEASE_RADAR_INLINE_HTML : isKanban ? KANBAN_HTML : WEATHER_HTML,
        csp: DEMO_CSP,
        prefersBorder: !isRadar,
        ...sdkPayload,
      } satisfies McpAppDocument;
    }

    if (op === 'package-read') {
      const view = views.get(String(rawOp.viewId ?? ''));
      const offset = Number(rawOp.offset ?? -1);
      if (!view?.packageBytes || view.packageTicket !== rawOp.ticket || offset < 0 || offset >= view.packageBytes.length) {
        throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      }
      const slice = view.packageBytes.subarray(
        offset,
        Math.min(offset + MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, view.packageBytes.length),
      );
      return { offset, data: encodeBytesBase64(slice) };
    }

    if (op === 'package-ready') {
      const view = views.get(String(rawOp.viewId ?? ''));
      if (!view?.packageBytes || view.packageTicket !== rawOp.ticket) {
        throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      }
      return { ok: true };
    }

    if (op === 'poll') {
      const view = views.get(String(rawOp.viewId ?? ''));
      if (!view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      const after = typeof rawOp.after === 'number' ? rawOp.after : 0;
      return view.events.filter((ev) => ev.seq > after);
    }

    if (op === 'message') {
      const view = views.get(String(rawOp.viewId ?? ''));
      if (!view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      const msg = (rawOp.message ?? {}) as Record<string, unknown>;
      const method = typeof msg.method === 'string' ? msg.method : '';

      if (method === 'ui/initialize') {
        enqueueEvent(view, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'Cindy', version: '0.19.4' },
            hostCapabilities: { openLinks: {}, serverTools: {} },
            hostContext: {
              ...view.context,
              displayMode: view.displayMode,
              'cindy/host-controls': { fullscreenButton: view.kind !== 'release-radar' },
            },
          },
        });
        return {};
      }

      if (method === 'ui/notifications/initialized') {
        enqueueEvent(view, {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: {
            ...view.context,
            displayMode: view.displayMode,
            'cindy/host-controls': { fullscreenButton: view.kind !== 'release-radar' },
          },
        });
        if (view.kind === 'weather') {
          enqueueEvent(view, {
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: {
              structuredContent: {
                city: 'Hangzhou',
                unit: 'C',
                days: CITY_FORECASTS.Hangzhou,
              },
            },
          });
        } else if (view.kind === 'kanban') {
          enqueueEvent(view, {
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: {
              structuredContent: { cards: view.kanbanCards },
            },
          });
        }
        return {};
      }

      if (method === 'tools/call') {
        const params = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        if (params.name === 'switch_forecast') {
          const city =
            typeof params.arguments?.city === 'string' && CITY_FORECASTS[params.arguments.city]
              ? params.arguments.city
              : 'Hangzhou';
          const unit = params.arguments?.unit === 'F' ? 'F' : 'C';
          enqueueEvent(view, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: `${city} (${unit})` }],
              structuredContent: { city, unit, days: CITY_FORECASTS[city] },
            },
          });
          return {};
        }
        if (params.name === 'advance_card') {
          const cardId = String(params.arguments?.id ?? '');
          const order = ['doing', 'blocked', 'done'];
          view.kanbanCards = view.kanbanCards.map((card) => {
            if (card.id !== cardId) return card;
            const next = order[(order.indexOf(card.col) + 1) % order.length]!;
            return { ...card, col: next };
          });
          enqueueEvent(view, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: 'Card moved' }],
              structuredContent: { cards: view.kanbanCards },
            },
          });
          return {};
        }
        if (params.name === 'toggle_gate') {
          const checkId = String(params.arguments?.id ?? '');
          view.radarChecks = view.radarChecks.map((check) =>
            check.id === checkId ? { ...check, passed: !check.passed } : check,
          );
          enqueueEvent(view, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: 'Gate toggled' }],
              structuredContent: { checks: view.radarChecks },
            },
          });
          return {};
        }
        enqueueEvent(view, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [] },
        });
        return {};
      }

      if (method === 'ui/open-link') {
        const url = typeof (msg.params as { url?: unknown } | undefined)?.url === 'string'
          ? String((msg.params as { url: string }).url)
          : '';
        if (url) {
          enqueueLink(view, url);
        }
        enqueueEvent(view, { jsonrpc: '2.0', id: msg.id, result: {} });
        return {};
      }

      if (method === 'ui/request-display-mode') {
        const mode = (msg.params as { mode?: unknown } | undefined)?.mode;
        if (mode === 'inline' || mode === 'fullscreen') {
          view.displayMode = mode;
          enqueueEvent(view, {
            jsonrpc: '2.0',
            method: 'ui/notifications/host-context-changed',
            params: { displayMode: mode },
          });
        }
        enqueueEvent(view, { jsonrpc: '2.0', id: msg.id, result: { mode: view.displayMode } });
        return {};
      }

      return {};
    }

    if (op === 'context') {
      const view = views.get(String(rawOp.viewId ?? ''));
      if (!view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      const nextContext =
        rawOp.context && typeof rawOp.context === 'object'
          ? (rawOp.context as Record<string, unknown>)
          : {};
      view.context = { ...view.context, ...nextContext };
      enqueueEvent(view, {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: { ...nextContext },
      });
      return {};
    }

    if (op === 'display-mode') {
      const view = views.get(String(rawOp.viewId ?? ''));
      if (!view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      const mode = rawOp.mode === 'fullscreen' ? 'fullscreen' : 'inline';
      view.displayMode = mode;
      enqueueEvent(view, {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: { displayMode: mode },
      });
      return {};
    }

    if (op === 'authorize-link') {
      const view = views.get(String(rawOp.viewId ?? ''));
      const linkId = String(rawOp.linkId ?? '');
      if (!view || !view.pendingLinks.has(linkId)) {
        throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
      }
      return { authorized: true, validForMs: 30_000 };
    }

    if (op === 'link-result') {
      const view = views.get(String(rawOp.viewId ?? ''));
      view?.pendingLinks.delete(String(rawOp.linkId ?? ''));
      return {};
    }

    if (op === 'teardown') {
      views.delete(String(rawOp.viewId ?? ''));
      return {};
    }

    if (op === 'cancel-open') {
      return {};
    }

    throw new Error('MCP_APP_INVALID_REQUEST');
  };
}
