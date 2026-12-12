import {
  DEMO_DRAWIO_XML,
  buildDemoGlbBytes,
  buildDemoWavBytes,
  buildDemoXlsxBytes,
} from './demoRichMediaFixtures';

export const DEMO_FILE_TEXT: Readonly<Record<string, string>> = {
  'AGENTS.md': [
    '# Nara',
    '',
    'Nara is the web client for Cindy. It follows two design principles.',
    '',
    '## Simple',
    '',
    '1. **Remove and merge**: leave out what is not needed.',
    '2. **Icons first**: a control that an icon explains carries no label.',
    '',
    '## Refined',
    '',
    '- Anything in progress gets a small, restrained animation.',
    '- Complex state is drawn, not listed.',
    '',
    '```ts',
    'export const ROUTES = [\'/thread\', \'/status\', \'/settings\'] as const;',
    '```',
    '',
  ].join('\n'),
  'ThreadView.tsx': Array.from(
    { length: 120 },
    (_, i) =>
      i % 12 === 0
        ? `export function Section${i / 12}({ title }: { title: string }) {`
        : i % 12 === 11
          ? '}'
          : `  const value${i} = useMemo(() => computeLayout(title, ${i}), [title]); // demo line ${i + 1}`,
  ).join('\n'),
  'styles.css': '.nara-activity-file {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n}\n',
  'e2ee-architecture.md': [
    '# Zero-knowledge E2EE architecture',
    '',
    'How a browser reaches a device without the relay ever seeing plaintext. See also the',
    '[handshake check](../scripts/verify-handshake.ts) and the [latency samples](../data/latency.csv).',
    '',
    '## Goals',
    '',
    '- The relay forwards ciphertext and learns **nothing** about its content.',
    '- Keys are generated in the browser and never leave it.',
    '- A device that is removed can no longer decrypt new traffic.',
    '',
    '## Key generation',
    '',
    'The browser loads `core.wasm` and derives a static key pair on first sign-in.',
    '',
    '```ts',
    'const keys = await core.generateStaticKeyPair();',
    'await store.put(accountScope, keys.privateKey);',
    '```',
    '',
    '### Storage',
    '',
    'The private key is kept in IndexedDB as a non-extractable `CryptoKey`.',
    '',
    '### Rotation',
    '',
    'Keys rotate when a device is removed from the account.',
    '',
    '## Handshake',
    '',
    '| Step | From | To | Carries |',
    '| --- | --- | --- | --- |',
    '| 1 | Browser | Device | ephemeral key |',
    '| 2 | Device | Browser | ephemeral key, encrypted static key |',
    '| 3 | Browser | Device | encrypted static key, payload |',
    '',
    '> The relay sees three opaque frames and their sizes.',
    '',
    '```mermaid',
    'sequenceDiagram',
    '  participant B as Browser',
    '  participant R as Relay',
    '  participant D as Device',
    '  B->>R: ephemeral key',
    '  R->>D: opaque frame',
    '  D->>R: ephemeral key, encrypted static key',
    '  R->>B: opaque frame',
    '  B->>D: encrypted static key, payload',
    '```',
    '',
    '## Relay boundary',
    '',
    'The Cloudflare Worker is stateless: it checks a ticket, then pipes frames between two sockets.',
    '',
    '1. Verify the ticket signature and expiry.',
    '2. Attach the socket to the room for that device.',
    '3. Forward frames unchanged until either side closes.',
    '',
    '## Device verification',
    '',
    'The device checks the static key against the account directory before it answers a request.',
    '',
    '### Failure modes',
    '',
    'A mismatch closes the session and reports the device as untrusted.',
    '',
    '## Open questions',
    '',
    '- [ ] Should removed devices be listed for 30 days?',
    '- [x] Tickets expire after 60 seconds.',
    '',
    ...Array.from({ length: 14 }, (_, i) => `Appendix paragraph ${i + 1}: the transport pads every frame to the next 64 bytes so sizes leak less.\n`),
  ].join('\n'),
  'verify-handshake.ts': [
    "import { createHash } from 'node:crypto';",
    '',
    '/** One frame of the handshake as the relay sees it. */',
    'export interface Frame {',
    '  readonly step: 1 | 2 | 3;',
    '  readonly bytes: Uint8Array;',
    '}',
    '',
    'const PAD = 64;',
    '',
    'export function padded(length: number): number {',
    '  return Math.ceil(length / PAD) * PAD;',
    '}',
    '',
    'export async function verify(frames: readonly Frame[], expected: string): Promise<boolean> {',
    "  const hash = createHash('sha256');",
    '  for (const frame of frames) {',
    '    if (frame.bytes.length !== padded(frame.bytes.length)) {',
    '      throw new Error(`frame ${frame.step} is not padded`);',
    '    }',
    '    hash.update(frame.bytes);',
    '  }',
    "  return hash.digest('hex') === expected; // constant-time compare omitted in the demo",
    '}',
    '',
    ...Array.from({ length: 60 }, (_, i) => [
      `export function check${i}(input: string): boolean {`,
      `  const match = /^step-(\\d+)$/.exec(input);`,
      `  return match !== null && Number(match[1]) === ${i};`,
      '}',
      '',
    ]).flat(),
  ].join('\n'),
  'latency.csv': [
    'region,samples,p50_ms,p95_ms,p99_ms,note',
    'us-west,1820,41,88,132,"baseline, wired"',
    'us-east,1764,58,121,190,',
    'eu-central,1502,96,180,262,"includes one relay failover"',
    'ap-southeast,1310,142,265,391,',
    'ap-northeast,1188,118,231,340,"mobile, 5G"',
    ...Array.from({ length: 40 }, (_, i) => `synthetic-${i + 1},${900 + i * 7},${60 + (i % 9) * 6},${130 + (i % 7) * 11},${200 + (i % 5) * 23},`),
  ].join('\n'),
  'handshake.html': [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Handshake</title>',
    '<style>body{font:15px system-ui;margin:40px;color:#1f2933}button{font:inherit;padding:6px 14px;border-radius:8px;border:1px solid #cbd2d9;background:#fff}li{margin:6px 0}</style>',
    '</head><body>',
    '<h1>Handshake walkthrough</h1>',
    '<p>Press the button to step through the three frames.</p>',
    '<button id="next">Next frame</button>',
    '<ol id="frames"></ol>',
    '<script>',
    "const frames = ['Browser → Device: ephemeral key', 'Device → Browser: ephemeral key + encrypted static key', 'Browser → Device: encrypted static key + payload'];",
    'let i = 0;',
    "document.getElementById('next').onclick = () => {",
    '  if (i >= frames.length) return;',
    "  const li = document.createElement('li'); li.textContent = frames[i++];",
    "  document.getElementById('frames').appendChild(li);",
    '};',
    '</script>',
    '</body></html>',
  ].join('\n'),
  'site/index.html': [
    '<!doctype html>',
    '<html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>Relay Telemetry</title>',
    '<link rel="stylesheet" href="./site.css">',
    '</head><body>',
    '<main class="shell">',
    '  <header class="hero">',
    '    <img src="./logo.svg" alt="Cindy Telemetry" class="logo" width="36" height="36">',
    '    <div><h1>Relay Latency</h1><p class="sub">Bundled from ./site.css, ./chart.js &amp; ./logo.svg</p></div>',
    '    <button id="toggle-metric" type="button" class="pill">Metric: p95</button>',
    '  </header>',
    '  <section id="chart" class="chart" aria-label="Regional latency chart"></section>',
    '</main>',
    '<script src="./chart.js"></script>',
    '</body></html>',
  ].join('\n'),
  'site/site.css': [
    ':root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }',
    'body { margin: 0; padding: 24px; background: #f8f9fc; color: #16181d; }',
    '.shell { max-width: 640px; margin: 0 auto; background: #fff; border: 1px solid #e2e6ef; border-radius: 14px; padding: 20px; box-shadow: 0 8px 24px -16px rgba(15,23,42,.2); }',
    '.hero { display: flex; align-items: center; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }',
    '.hero h1 { margin: 0; font-size: 18px; line-height: 1.25; }',
    '.sub { margin: 2px 0 0; font-size: 12px; color: #64748b; }',
    '.logo { border-radius: 9px; flex-shrink: 0; }',
    '.pill { margin-left: auto; padding: 6px 12px; border-radius: 999px; border: 1px solid #cbd5e1; background: #f8fafc; color: #0f172a; font-size: 12px; font-weight: 600; cursor: pointer; }',
    '.chart { display: flex; flex-direction: column; gap: 10px; }',
    '.row { display: grid; grid-template-columns: 96px 1fr 56px; align-items: center; gap: 10px; font-size: 13px; }',
    '.track { height: 12px; border-radius: 999px; background: #eef2ff; overflow: hidden; }',
    '.bar { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #4f46e5, #0ea5e9); transition: width 180ms ease; }',
    '.val { text-align: right; font-variant-numeric: tabular-nums; color: #475569; font-weight: 600; }',
    '@media (prefers-color-scheme: dark) {',
    '  body { background: #111318; color: #f1f5f9; }',
    '  .shell { background: #1a1d24; border-color: #2d3340; }',
    '  .sub, .val { color: #94a3b8; }',
    '  .pill { background: #232834; border-color: #363e50; color: #f1f5f9; }',
    '  .track { background: #262c3a; }',
    '}',
  ].join('\n'),
  'site/chart.js': [
    'const regions = [',
    '  { name: "us-west", p50: 41, p95: 88 },',
    '  { name: "us-east", p50: 58, p95: 121 },',
    '  { name: "eu-central", p50: 96, p95: 180 },',
    '  { name: "ap-northeast", p50: 118, p95: 231 },',
    '];',
    'let metric = "p95";',
    'const root = document.getElementById("chart");',
    'const toggle = document.getElementById("toggle-metric");',
    'function render() {',
    '  if (!root) return;',
    '  root.textContent = "";',
    '  const max = Math.max(...regions.map((r) => r[metric]));',
    '  for (const r of regions) {',
    '    const row = document.createElement("div"); row.className = "row";',
    '    const label = document.createElement("span"); label.textContent = r.name;',
    '    const track = document.createElement("div"); track.className = "track";',
    '    const bar = document.createElement("div"); bar.className = "bar"; bar.style.width = `${Math.round((r[metric] / max) * 100)}%`;',
    '    track.appendChild(bar);',
    '    const val = document.createElement("span"); val.className = "val"; val.textContent = `${r[metric]} ms`;',
    '    row.append(label, track, val);',
    '    root.appendChild(row);',
    '  }',
    '  if (toggle) toggle.textContent = `Metric: ${metric}`;',
    '}',
    'if (toggle) toggle.onclick = () => { metric = metric === "p95" ? "p50" : "p95"; render(); };',
    'render();',
  ].join('\n'),
  'site/logo.svg': [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="36" height="36">',
    '  <rect width="36" height="36" rx="9" fill="#4f46e5"/>',
    '  <rect x="7" y="18" width="5" height="11" rx="2" fill="#c7d2fe"/>',
    '  <rect x="15.5" y="13" width="5" height="16" rx="2" fill="#e0e7ff"/>',
    '  <rect x="24" y="8" width="5" height="21" rx="2" fill="#ffffff"/>',
    '</svg>',
  ].join('\n'),
  'release-notes.txt': 'Draft notes\n\nThe relay now pads every frame, so a watcher on the wire can no longer tell a keystroke from a file chunk by size alone. Nothing changes for people using the app.\n',
  'architecture.zip': 'PK\u0003\u0004 demo archive',
  '走查记录.md': '# 走查记录\n\n- 登录页主按钮对比度不足\n- 设置页分组间距不一致\n',
  'issues.csv': 'id,page,issue\n1,login,Primary button contrast below AA\n2,settings,Uneven group spacing\n',
  'relay.log': Array.from(
    { length: 20_000 },
    (_, index) =>
      `2026-12-04T09:${String(Math.floor(index / 600) % 60).padStart(2, '0')}:${String(Math.floor(index / 10) % 60).padStart(2, '0')}Z ${index % 97 === 0 ? 'WARN  frame padded late' : 'INFO  frame relayed'} seq=${index + 1}`,
  ).join('\n'),
  'relay-topology.drawio': DEMO_DRAWIO_XML,
};

function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildDemoPdfBytes(): Uint8Array {
  const page1Stream = [
    '0.95 0.94 0.98 rg 48 692 516 56 re f',
    '0.24 0.18 0.44 rg 48 692 5 56 re f',
    '0.10 0.08 0.18 rg',
    'BT /F2 18 Tf 66 724 Td (Zero-Knowledge E2EE Architecture Summary) Tj ET',
    '0.35 0.33 0.43 rg',
    'BT /F1 10 Tf 66 704 Td (RunCindy / Nara Demo Document  |  2 pages) Tj ET',
    '0.12 0.10 0.20 rg',
    'BT /F2 13 Tf 48 656 Td (1. Core Design Goals) Tj ET',
    'BT /F1 11 Tf 48 634 Td (The browser generates a static Noise key pair inside core.wasm on first sign-in.) Tj ET',
    'BT /F1 11 Tf 48 616 Td (Every RPC frame and media transfer is end-to-end encrypted before reaching the relay.) Tj ET',
    'BT /F1 11 Tf 48 598 Td (The Cloudflare Worker only validates short-lived tickets and pipes opaque ciphertext.) Tj ET',
    'BT /F2 13 Tf 48 560 Td (2. Three-Step Handshake) Tj ET',
    'BT /F1 11 Tf 64 538 Td (Step 1: Browser -> Device  |  ephemeral public key) Tj ET',
    'BT /F1 11 Tf 64 520 Td (Step 2: Device -> Browser  |  ephemeral key + encrypted static key) Tj ET',
    'BT /F1 11 Tf 64 502 Td (Step 3: Browser -> Device  |  encrypted static key + session payload) Tj ET',
    '0.88 0.86 0.93 RG 1 w 48 476 m 564 476 l S',
    'BT /F2 13 Tf 48 446 Td (3. File Preview Pipeline) Tj ET',
    'BT /F1 11 Tf 48 424 Td (Files stream over device-link:media:fetch with device-side path and size enforcement.) Tj ET',
    'BT /F1 11 Tf 48 406 Td (PDF documents render lazily page by page with native text selection and local download.) Tj ET',
    '0.45 0.43 0.52 rg',
    'BT /F1 9 Tf 48 54 Td (Page 1 of 2  -  e2ee-architecture-summary.pdf) Tj ET',
  ].join('\n');

  const page2Stream = [
    '0.10 0.08 0.18 rg',
    'BT /F2 16 Tf 48 730 Td (Verification & Key Rotation Checklist) Tj ET',
    '0.88 0.86 0.93 RG 1 w 48 716 m 564 716 l S',
    '0.12 0.10 0.20 rg',
    'BT /F1 11 Tf 48 688 Td ([x] Private keys remain non-extractable CryptoKeys in IndexedDB.) Tj ET',
    'BT /F1 11 Tf 48 666 Td ([x] Tickets expire after 60 seconds and cannot replay across devices.) Tj ET',
    'BT /F1 11 Tf 48 644 Td ([x] Removing a paired device rotates keys and invalidates old sessions.) Tj ET',
    'BT /F1 11 Tf 48 622 Td ([x] Frame padding rounds chunks to 64-byte boundaries on the wire.) Tj ET',
    'BT /F2 13 Tf 48 576 Td (Latency Summary (p50 / p95 / p99)) Tj ET',
    'BT /F1 11 Tf 64 552 Td (us-west:      41 ms /  88 ms / 132 ms) Tj ET',
    'BT /F1 11 Tf 64 534 Td (eu-central:   96 ms / 180 ms / 262 ms) Tj ET',
    'BT /F1 11 Tf 64 516 Td (ap-northeast: 118 ms / 231 ms / 340 ms) Tj ET',
    '0.45 0.43 0.52 rg',
    `BT /F1 9 Tf 48 54 Td (${pdfEscape('Page 2 of 2  -  e2ee-architecture-summary.pdf')}) Tj ET`,
  ].join('\n');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 6 0 R >>',
    `<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream`,
    `<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [encoder.encode('%PDF-1.4\n')];
  const offsets: number[] = [0];
  let byteOffset = chunks[0]!.length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(byteOffset);
    const body = encoder.encode(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
    chunks.push(body);
    byteOffset += body.length;
  }

  const xrefOffset = byteOffset;
  const xrefLines = [
    `xref\n0 ${objects.length + 1}\n`,
    '0000000000 65535 f \n',
    ...offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  ];
  const trailerBytes = encoder.encode(xrefLines.join(''));
  chunks.push(trailerBytes);
  byteOffset += trailerBytes.length;

  const out = new Uint8Array(byteOffset);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

let cachedDemoPdfBytes: Uint8Array | null = null;

export function demoFilePdf(url: string): Uint8Array | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    const path = new URL(url).searchParams.get('path') ?? '';
    if (path.split('/').pop() !== 'e2ee-architecture-summary.pdf') return null;
    cachedDemoPdfBytes ??= buildDemoPdfBytes();
    return cachedDemoPdfBytes;
  } catch {
    return null;
  }
}

export const DEMO_MAIL_BANNER_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;

const DEMO_MAIL_BANNER_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAHgAAAAkCAYAAABCKP5eAAAAgElEQVR42u3asQnAMBAEwe/VoPINUgNSCc4Ef55gw09uDEpc79pbuZURAAuwAIf2jPkZYMCAAQNuBXzrwyiDAwYMGDDg0DcRMGDAgBsDp7+JgAEDBvxDYHeAAQMGXKAAGxwwKMDuALsDDBgwYMCADQ7Y4IDdAXbnlx0BFmDAiuwAw8mEsyVPAjAAAAAASUVORK5CYII=';

let cachedDemoMailBannerBytes: Uint8Array | null = null;

export function demoMailBannerPng(url: string): Uint8Array | null {
  if (url !== DEMO_MAIL_BANNER_URL) return null;
  if (!cachedDemoMailBannerBytes) {
    const raw = atob(DEMO_MAIL_BANNER_PNG_BASE64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    cachedDemoMailBannerBytes = bytes;
  }
  return cachedDemoMailBannerBytes;
}

export function demoFileMimeType(url: string): string {
  try {
    const path = (new URL(url).searchParams.get('path') ?? '').toLowerCase();
    if (path.endsWith('.html') || path.endsWith('.htm')) return 'text/html';
    if (path.endsWith('.css')) return 'text/css';
    if (path.endsWith('.js') || path.endsWith('.mjs')) return 'text/javascript';
    if (path.endsWith('.svg')) return 'image/svg+xml';
    if (path.endsWith('.json')) return 'application/json';
  } catch {
  }
  return 'text/plain';
}

export interface DemoBinaryFile {
  bytes: Uint8Array;
  mimeType: string;
}

const binaryCache = new Map<string, DemoBinaryFile>();

const DEMO_BINARY_BUILDERS: Readonly<Record<string, () => DemoBinaryFile>> = {
  'metrics-q4.xlsx': () => ({
    bytes: buildDemoXlsxBytes(),
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }),
  'legacy-ledger.xls': () => {
    const bytes = new Uint8Array(512);
    bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
    return {
      bytes,
      mimeType: 'application/vnd.ms-excel',
    };
  },
  'prism-crystal.glb': () => ({
    bytes: buildDemoGlbBytes(),
    mimeType: 'model/gltf-binary',
  }),
  'briefing-summary.wav': () => ({
    bytes: buildDemoWavBytes(),
    mimeType: 'audio/wav',
  }),
};

export function demoFileBinary(url: string): DemoBinaryFile | null {
  if (!url.startsWith('xdt-file://') && !url.startsWith('xdt-audio://')) return null;
  try {
    const path = new URL(url).searchParams.get('path') ?? '';
    const fileName = path.split('/').pop() ?? '';
    const cached = binaryCache.get(fileName);
    if (cached) return cached;
    const build = DEMO_BINARY_BUILDERS[fileName];
    if (!build) return null;
    const built = build();
    binaryCache.set(fileName, built);
    return built;
  } catch {
    return null;
  }
}

export function demoFileText(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    const path = (new URL(url).searchParams.get('path') ?? '').replace(/^\/+/, '');
    for (const [key, value] of Object.entries(DEMO_FILE_TEXT)) {
      if (key.includes('/') && (path === key || path.endsWith(`/${key}`))) {
        return value;
      }
    }
    return DEMO_FILE_TEXT[path.split('/').pop() ?? ''] ?? null;
  } catch {
    return null;
  }
}
