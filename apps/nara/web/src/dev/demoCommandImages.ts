import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import type { RawMessage } from '../types';
import type { DemoThreadRecord } from './demoSeed';

const SESSION_ID = 'sess-command-images';
const MINUTE = 60_000;
const CHART_URL = `cindy-media://blobs/${'5c'.repeat(32)}.png`;
const TREND_URL = `cindy-media://blobs/${'5f'.repeat(32)}.png`;
const REFERENCE_URL = `cindy-media://blobs/${'5d'.repeat(32)}.png`;
const REMOVED_URL = `cindy-media://blobs/${'5e'.repeat(32)}.png`;

const LATENCY = [182, 176, 191, 168, 97, 88, 84];
const DAYS = ['Fri', 'Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu'];

function chartSvg(): string {
  const bars = LATENCY.map((value, index) => {
    const x = 64 + index * 78;
    const fill = index < 4 ? '#b8c4ce' : '#2f8f83';
    return (
      `<rect x="${x}" y="${292 - value}" width="46" height="${value}" rx="5" fill="${fill}"/>` +
      `<text x="${x + 23}" y="${282 - value}" text-anchor="middle" fill="#33404c">${value}</text>` +
      `<text x="${x + 23}" y="316" text-anchor="middle" fill="#6b7885">${DAYS[index]}</text>`
    );
  }).join('');
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 340" width="640" height="340" font-family="sans-serif" font-size="14">' +
    '<rect width="640" height="340" fill="#fbfaf7"/>' +
    '<text x="40" y="44" font-size="19" font-weight="600" fill="#1f2a33">Relay latency p95 (ms)</text>' +
    `<path d="M40 292H600" stroke="#d5dade"/>${bars}</svg>`
  );
}

function trendSvg(): string {
  const points = LATENCY.map((value, index) => `${60 + index * 70},${250 - value}`).join(' ');
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 540 280" width="540" height="280" font-family="sans-serif">' +
    '<rect width="540" height="280" fill="#f4f7fb"/>' +
    '<text x="32" y="40" font-size="18" font-weight="600" fill="#1f2a33">Daily trend</text>' +
    `<polyline points="${points}" fill="none" stroke="#3f6fb5" stroke-width="4" stroke-linejoin="round"/></svg>`
  );
}

export function demoCommandImage(url: string): Blob | null {
  const svg = url === CHART_URL ? chartSvg() : url === TREND_URL ? trendSvg() : null;
  return svg ? new Blob([svg], { type: 'image/svg+xml' }) : null;
}

export function buildDemoCommandImagesRecord(now: number, online: boolean): DemoThreadRecord {
  const at = now - 26 * MINUTE;
  let seq = 0;
  const row = (message: Omit<RawMessage, 'id' | 'createdAt'>): RawMessage => {
    seq += 1;
    return { ...message, id: `m-ci-${seq}`, clientId: `m-ci-${seq}`, createdAt: at + seq * 9_000 };
  };
  const step = (toolName: string, input: Record<string, unknown>, result: string): RawMessage[] => {
    const toolUseId = `call-ci-${seq}`;
    return [
      row({ role: 'tool_use', toolUseId, content: { toolName, input } }),
      row({ role: 'tool_result', toolUseId, content: result }),
    ];
  };
  const answer = (content: string) => row({ role: 'assistant', content, agentMeta: { turnCompleted: true } });
  return {
    thread: {
      id: `runner-studio::${SESSION_ID}`,
      sessionId: SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: online,
      title: 'Plot relay latency for the week',
      preview: 'p95 dropped from 168 ms to 97 ms on Tuesday.',
      workingDir: '/workspace/atlas',
      projectDir: '/workspace/atlas',
      projectName: 'atlas',
      agentKind: 'cc',
      model: 'claude-opus-5-6',
      providerId: 'anthropic',
      effort: 'high',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: at,
      updatedAt: now - 21 * MINUTE,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      row({ role: 'user', content: 'Plot p95 relay latency for the last seven days.' }),
      ...step(
        'Read',
        { file_path: '/workspace/atlas/docs/last-week.png' },
        withToolProcessMedia('Read image', [{ kind: 'image', url: REFERENCE_URL }]),
      ),
      ...step('Bash', { command: 'cat fixtures/result.json' }, JSON.stringify({ xdt_image_url: REFERENCE_URL })),
      ...step(
        'Bash',
        { command: 'python scripts/plot_latency.py --days 7 --out out/latency.png' },
        withToolProcessMedia('Saved out/latency.png', [{ kind: 'image', url: CHART_URL }]),
      ),
      ...step(
        'Bash',
        { command: 'python scripts/plot_trend.py --out out/trend.png' },
        withToolProcessMedia('Saved out/trend.png', [{ kind: 'image', url: TREND_URL }]),
      ),
      answer('p95 dropped from 168 ms to 97 ms on Tuesday, when the new relay region went live, and has stayed there.'),
      row({ role: 'user', content: 'Now the same chart for error rate.' }),
      ...step(
        'Bash',
        { command: 'python scripts/plot_errors.py --days 7 --out out/errors.png' },
        withToolProcessMedia('Saved out/errors.png', [{ kind: 'image', url: REMOVED_URL }]),
      ),
      answer('Error rate stayed under 0.1% all week.'),
    ],
  };
}
