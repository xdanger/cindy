/**
 * Dev-only fixture runtime for local Web UI polishing (`?demo=1`, `?demo=empty`,
 * `?demo=offline`, `?demo=login`).
 *
 * Strictly gated behind `import.meta.env.DEV` in `api.ts` so Vite tree-shakes
 * this module completely out of production bundles.
 */
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import {
  SESSION_SYNC_CHANNEL,
  type SharedTaskHostCommand,
  type SharedTaskHostState,
  type DesktopVideoIceConfig,
  type RemoteDesktopRequest,
  type UnsentInputMutation,
} from '@cindy/device-link';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import {
  EMPTY_PR_DETAILS,
  TASK_TAG_PRESETS,
  normalizePrDetail,
  readPrDetailRows,
  type PrDetailKind,
  type PrDetails,
  type PrIdentity,
  type SessionDeleteTarget,
  type TaskTag,
  type TaskTagRequest,
  type TaskTagResult,
} from '@cindy/maker-shared';
import {
  buildUploadedAttachment,
  effectiveUploadMimeType,
  stringifyPersistedUserContent,
  type NaraSerializedAttachment,
} from '../attachments';
import { sentMediaPreviewCache, sha256BlobHex } from '../net/browserMedia';
import type {
  CachedExecutorComposerPrefs,
  CachedScopePrefs,
  ExecutorComposerPrefsPatch,
  NaraRuntimeEvent,
  QueuedInputMoveDirection,
  ScopePrefsPatch,
  ThreadLiveSnapshot,
} from '../net/browserRuntime';
import { cloneExecutorComposerPrefs, mergeExecutorComposerPrefs } from '../net/localCache';
import { planThreadModelSwitch, type ThreadModelRoute } from '../modelPickerPure';
import {
  mergeSlashCommands,
  type ListSlashCommandsParams,
  type ListSlashCommandsResult,
  type SlashCommandRange,
} from '../slashCommands';
import { TabConnectionLeader, type TabLeadershipState } from '../net/tabLeader';
import { TabSyncHub } from '../net/tabSyncHub';
import { getCurrentBuildVersion } from '../versionUpdate';
import { ThreadLiveStateStore } from '../net/threadLiveState';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import { compareThreadsByRecency } from '../threadFilters';
import type {
  AppStateResponse,
  AuthState,
  BuddyProfile,
  ControllerStatus,
  CreateThreadPayload,
  DeleteMessageResult,
  ForkThreadResult,
  LogEntry,
  MovedThreadProjectResult,
  NaraRemoteRunnerCatalog,
  OrcaCollabPolicyResult,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaExecutionDeviceOption,
  OrcaTeamMutationResult,
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
  OrcaUpdateWorkerOptions,
  PendingInteractionEntry,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerDirectoryListing,
  RunnerProjectAliasesSnapshot,
  NaraProjectOrderSnapshot,
  RunnerProjectCatalog,
  RunnerProjectOption,
  SaveRunnerProjectInput,
  RunnerRemoteCatalogsResult,
  RunScheduleNowResult,
  ScheduleRunEntry,
  SchedulesResponse,
  SsoDiscovery,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadMetaPatch,
  ThreadModelSwitchIntent,
  ThreadsResponse,
  UnifiedSchedule,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from '../types';
import { sortUnifiedSchedules } from '../schedules';
import { DEMO_ATTACHMENTS_SESSION_ID, buildDemoAttachmentMessages } from './demoAttachments';
import {
  DEMO_QUEUE_SESSION_ID,
  applyDemoQueueMove,
  applyDemoUnsentMutation,
  buildDemoQueueMessages,
  buildDemoQueueProjection,
} from './demoQueue';
import {
  DEMO_FAILED_ATTEMPTS_SESSION_ID,
  DEMO_PLUGIN_ROWS_SESSION_ID,
  buildDemoFailedAttemptsMessages,
  buildDemoPluginRowsMessages,
} from './demoPluginRows';
import { readDemoProviderUsage, readDemoUsageOverview } from './demoProviderUsage';
import type { RichCallRequest, RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import { DEMO_RICH_ANSWER } from './demoRichAnswer';
import {
  DEMO_WORK_FOLD_SESSION_ID,
  buildDemoWorkFoldMessages,
  buildDemoWorkScript,
  demoPrDetailAnswer,
  demoThreadPrEntries,
} from './demoWorkFold';
import type { ThreadPrEntry } from '../prStatus';
import type { ProviderUsageDeviceRead } from '../net/providerUsageRead';
import type { UsageOverview } from '../providerUsage';
import type { DeviceManageCommand, DeviceManageResult } from '../mcpSettings';
import { createDemoMcpManagement } from './demoMcpManagement';

export type DemoScenario = 'default' | 'empty' | 'offline' | 'login' | 'legacy';

interface DemoDeviceProjects {
  directories: Array<{ path: string; lastUsedAt: number }>;
  folders: Set<string>;
  aliases: Map<string, string>;
  icons: Map<string, string>;
  muted: Set<string>;
}

/** The demo devices' home is `/workspace`: `~` and relative paths resolve against it. */
function demoAbsolutePath(path: string): string {
  const trimmed = path.trim();
  const joined = trimmed.startsWith('/') ? trimmed : `/workspace/${trimmed.replace(/^~\/?/, '')}`;
  return joined.replace(/\/+$/, '') || '/';
}

export function parseDemoScenario(search: string): DemoScenario | null {
  const params = new URLSearchParams(search);
  const raw = params.get('demo')?.trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'false' || raw === 'off') return null;
  if (raw === 'empty') return 'empty';
  if (raw === 'offline') return 'offline';
  if (raw === 'login') return 'login';
  if (raw === 'legacy') return 'legacy';
  return 'default';
}

function demoWorkerPlacement(
  options: { workingDir?: string; projectPath?: string; workerDialogue?: true; executionDeviceId?: string },
  lead: UnifiedThread,
): Pick<UnifiedThread, 'workingDir' | 'projectDir' | 'projectName'> {
  const remote = Boolean(options.executionDeviceId) && options.executionDeviceId !== lead.executorId;
  if (options.workerDialogue || (remote && !options.workingDir)) {
    return { workingDir: null, projectDir: null, projectName: null };
  }
  if (!options.workingDir) {
    return { workingDir: lead.workingDir, projectDir: lead.projectDir, projectName: lead.projectName };
  }
  const projectDir = options.projectPath ?? options.workingDir;
  return {
    workingDir: options.workingDir,
    projectDir,
    projectName: projectDir.split('/').filter(Boolean).pop() ?? projectDir,
  };
}

/** Files the demo device can serve, by name, so a step's file link opens something. */
const DEMO_FILE_TEXT: Readonly<Record<string, string>> = {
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
  'release-notes.txt': 'Draft notes\n\nThe relay now pads every frame, so a watcher on the wire can no longer tell a keystroke from a file chunk by size alone. Nothing changes for people using the app.\n',
  'architecture.zip': 'PK\u0003\u0004 demo archive',
  '走查记录.md': '# 走查记录\n\n- 登录页主按钮对比度不足\n- 设置页分组间距不一致\n',
  'issues.csv': 'id,page,issue\n1,login,Primary button contrast below AA\n2,settings,Uneven group spacing\n',
  // Long enough that the viewer keeps only the lines near the view in the page.
  'relay.log': Array.from(
    { length: 20_000 },
    (_, index) =>
      `2026-12-04T09:${String(Math.floor(index / 600) % 60).padStart(2, '0')}:${String(Math.floor(index / 10) % 60).padStart(2, '0')}Z ${index % 97 === 0 ? 'WARN  frame padded late' : 'INFO  frame relayed'} seq=${index + 1}`,
  ).join('\n'),
};

function demoFileText(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    const path = new URL(url).searchParams.get('path') ?? '';
    return DEMO_FILE_TEXT[path.split('/').pop() ?? ''] ?? null;
  } catch {
    return null;
  }
}

interface DemoThreadRecord {
  thread: UnifiedThread;
  messages: RawMessage[];
  pendingInteractions: PendingInteractionEntry[];
  pendingModelIntent?: ThreadModelSwitchIntent | null;
  inTurn: boolean;
  inputProjection?: Record<string, unknown>;
  liveStream?: {
    thinking: string;
    tool: { name: string; input: Record<string, unknown> };
    chunks: string[];
  };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function buildDemoSeed(scenario: DemoScenario, now: number): {
  runners: RunnerDevice[];
  records: Map<string, DemoThreadRecord>;
  orcaWorkersByLead: Map<string, OrcaTeamWorker[]>;
  logs: LogEntry[];
} {
  const allOffline = scenario === 'offline';
  const studioLegacy = scenario === 'legacy';

  const runners: RunnerDevice[] = [
    {
      deviceId: 'runner-studio',
      name: 'MacBook Pro · Studio',
      online: !allOffline,
      remoteControlEnabled: true,
      busy: !allOffline && scenario === 'default',
      platform: 'darwin',
      appVersion: studioLegacy ? '0.18.9' : '0.19.4',
      lastSeenAt: allOffline ? now - 45 * 60 * 1000 : now - 2_000,
      transport: studioLegacy ? 'device-link' : 'agent-net',
      path: allOffline || studioLegacy ? null : 'p2p-direct',
      rttMs: allOffline ? null : studioLegacy ? 68 : 11,
      linked: !allOffline,
      isSelf: false,
    },
    {
      deviceId: 'runner-linux',
      name: 'Linux Build Box',
      online: !allOffline && scenario !== 'empty',
      remoteControlEnabled: true,
      busy: false,
      platform: 'linux',
      appVersion: '0.19.4',
      lastSeenAt: allOffline ? now - 2 * HOUR : now - 5_000,
      transport: 'agent-net',
      path: allOffline ? null : 'relay',
      rttMs: allOffline ? null : 46,
      linked: !allOffline && scenario !== 'empty',
      isSelf: false,
    },
    {
      deviceId: 'runner-mini',
      name: 'Mac Mini · Home',
      online: false,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.18.9',
      lastSeenAt: now - 16 * HOUR,
      transport: 'device-link',
      path: null,
      rttMs: null,
      linked: false,
      isSelf: false,
    },
  ];

  const logs: LogEntry[] = [
    { at: now - 60_000, level: 'info', message: `[demo:${scenario}] Dev fixture runtime initialized (no network calls).` },
    allOffline
      ? { at: now - 12_000, level: 'warn', message: 'Agent-Net relay disconnected — retrying with exponential backoff (attempt 3).' }
      : studioLegacy
        ? { at: now - 18_000, level: 'info', message: 'Connected to MacBook Pro · Studio over legacy Device Link (68ms).' }
        : { at: now - 18_000, level: 'info', message: 'Noise E2EE session established with MacBook Pro · Studio (p2p-direct, 11ms).' },
    { at: now - 4_000, level: 'info', message: 'Synced unified thread index across online runners.' },
  ];

  const records = new Map<string, DemoThreadRecord>();
  const orcaWorkersByLead = new Map<string, OrcaTeamWorker[]>();
  if (scenario === 'empty' || scenario === 'login') {
    return { runners, records, orcaWorkersByLead, logs };
  }

  const addRecord = (rec: DemoThreadRecord) => {
    records.set(rec.thread.id, rec);
  };

  // 0. Orca Collaboration Lead + 3 Workers (Unity / 美术 / 策划)
  const orcaLeadId = 'runner-studio::sess-orca-lead';
  addRecord({
    thread: {
      id: orcaLeadId,
      sessionId: 'sess-orca-lead',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: '曹操传 · 协同开发',
      preview: '夜战单帧耗时已降至 3.99 ms，正在同步美术与策划收尾…',
      workingDir: '/workspace/caocao-3d',
      projectDir: '/workspace/caocao-3d',
      projectName: 'caocao-3d',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      orcaRole: 'lead',
      status: 'active',
      pinned: true,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 48 * 60 * 1000,
      updatedAt: now - 5_000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-orca-lead-1',
        role: 'user',
        content: '把夜战场景的渲染帧率压到 4ms 以内，同时让美术检查光影截图、策划核对关卡数值。',
        createdAt: now - 42 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-dispatch',
        role: 'assistant',
        content: '已拆成三项并行分派给 Unity、美术、策划，等各自回报后汇总。',
        createdAt: now - 41 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-design-progress',
        clientId: 'm-orca-lead-from-design-progress',
        role: 'user',
        content: JSON.stringify({
          orcaSource: 'worker',
          content: '伏兵触发半径已读完配置表，开始逐关复核视野衰减。',
        }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: '策划', senderSessionId: 'sess-orca-w-design' },
        },
        createdAt: now - 30 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-ack-design',
        role: 'assistant',
        content: '已记录：策划在逐关复核视野衰减，不打断。',
        createdAt: now - 29 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-unity-progress',
        clientId: 'm-orca-lead-from-unity-progress',
        role: 'user',
        content: JSON.stringify({
          orcaSource: 'worker',
          content: 'Clustered Lighting 查表纹理已烘焙，正在接入片元着色器。',
        }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: 'Unity', senderSessionId: 'sess-orca-w-unity' },
        },
        createdAt: now - 20 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-ack-unity-progress',
        role: 'assistant',
        content: '已记录：Unity 在接入着色器，等合批完成后一起回报。',
        createdAt: now - 19 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-unity',
        clientId: 'm-orca-lead-from-unity',
        role: 'user',
        content: JSON.stringify({
          orcaSource: 'worker',
          content: [
            '夜战着色器与合批两项都已完成，画质零折损。',
            '',
            '| 指标 | 优化前 | 优化后 |',
            '| --- | --- | --- |',
            '| 单帧耗时 | 5.37 ms | 3.99 ms |',
            '| Draw Calls | 281 | 172 |',
            '| 夜灯查表纹理 | — | 6 KB |',
            '',
            '1. **Clustered Lighting**：44×32 空间分簇预烘焙成查表纹理，片元着色器在无光暗区 0 次循环跳过。',
            '2. **InstancedMesh 合批**：铁火盆、篝火、灯笼全部合批，Draw Calls 降 39%。',
            '3. 已在 `NightBattle.unity` 的三个机位复测，帧时间抖动小于 0.2 ms。',
            '',
            '遗留一项需要你定：水面反射仍走全分辨率，降到半分辨率可再省约 0.3 ms，但桥头倒影会略糊。',
          ].join('\n'),
        }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: 'Unity', senderSessionId: 'sess-orca-w-unity' },
        },
        createdAt: now - 9 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-ack-unity',
        role: 'assistant',
        content: '收到，Unity 侧达标。水面反射先保持全分辨率，等美术看过截图再定。',
        agentMeta: {
          turnUsageDetails: {
            inputTokens: 18_240,
            outputTokens: 612,
            totalTokens: 18_852,
            durationMs: 14_300,
            turnDurationMs: 21_800,
          },
        },
        createdAt: now - 8 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-art',
        clientId: 'm-orca-lead-from-art',
        role: 'user',
        content: JSON.stringify({
          orcaSource: 'worker',
          content:
            '[Auto-bridged: worker 已完成，系统自动回传结果]\n\n三张实机截图对照已输出，桥头与水面色调无损，可以合入。',
        }),
        agentMeta: {
          origin: {
            kind: 'orca',
            senderLabel: '美术',
            senderSessionId: 'sess-orca-w-art',
            autoBridge: true,
          },
        },
        createdAt: now - 5 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-2',
        role: 'assistant',
        content:
          '已分派给 3 位协同 Worker 并行处理：\n\n- **Unity**：完成 Clustered Lighting 与 InstancedMesh 批处理，夜战单帧耗时从 `5.37 ms` 降到 `3.99 ms`（Draw Calls `281 → 172`）。\n- **美术**：已输出三张实机截图对照，桥头与水面色调无损。\n- **策划**：正在复核夜战视野衰减与伏兵触发半径。',
        createdAt: now - 4 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-design-radius',
        clientId: 'm-orca-lead-from-design-radius',
        role: 'user',
        content: JSON.stringify({ orcaSource: 'worker', content: '伏兵触发半径复核完第 1–4 关，数值与设计稿一致。' }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: '策划', senderSessionId: 'sess-orca-w-design' },
        },
        createdAt: now - 3 * 60 * 1000 - 30_000,
      },
      {
        id: 'm-orca-lead-ack-design-radius',
        role: 'assistant',
        content: '已记录：策划复核过半，不打断。',
        createdAt: now - 3 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-art-lantern',
        clientId: 'm-orca-lead-from-art-lantern',
        role: 'user',
        content: JSON.stringify({ orcaSource: 'worker', content: '灯笼辉光贴图已按夜战色调重导，等 Unity 侧换上。' }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: '美术', senderSessionId: 'sess-orca-w-art' },
        },
        createdAt: now - 2 * 60 * 1000 - 30_000,
      },
      {
        id: 'm-orca-lead-ack-art-lantern',
        role: 'assistant',
        content: '已转给 Unity 换贴图。',
        createdAt: now - 2 * 60 * 1000,
      },
      {
        id: 'm-orca-lead-from-unity-lantern',
        clientId: 'm-orca-lead-from-unity-lantern',
        role: 'user',
        content: JSON.stringify({ orcaSource: 'worker', content: '新灯笼贴图已替换，帧时间无变化。' }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: 'Unity', senderSessionId: 'sess-orca-w-unity' },
        },
        createdAt: now - 1 * 60 * 1000 - 30_000,
      },
      {
        id: 'm-orca-lead-ack-unity-lantern',
        role: 'assistant',
        content: '已记录：贴图替换完成，帧时间不变。',
        createdAt: now - 1 * 60 * 1000,
      },
    ],
  });

  // Answer components (`cindy-ui`): stats, charts, steps, table, tabs and a send button.
  addRecord({
    thread: {
      id: 'runner-studio::sess-rich-answer',
      sessionId: 'sess-rich-answer',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: '夜战性能周报',
      preview: '夜战场景已压到 4 ms 以内，三项指标如下。',
      workingDir: '/workspace/caocao-3d',
      projectDir: '/workspace/caocao-3d',
      projectName: 'caocao-3d',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 30 * 60 * 1000,
      updatedAt: now - 60_000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-rich-1',
        role: 'user',
        content: '给我一份夜战场景的性能周报。',
        createdAt: now - 3 * 60 * 1000,
      },
      {
        id: 'm-rich-2',
        role: 'assistant',
        content: DEMO_RICH_ANSWER,
        createdAt: now - 60_000,
      },
    ],
  });

  addRecord({
    thread: {
      id: 'runner-studio::sess-orca-w-unity',
      sessionId: 'sess-orca-w-unity',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Worker · Unity',
      preview: 'Clustered lighting texture baked (6 KB), Draw Calls reduced by 39%.',
      workingDir: '/workspace/caocao-3d',
      projectDir: '/workspace/caocao-3d',
      projectName: 'caocao-3d',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      source: 'orca',
      orcaRole: 'worker',
      orcaLeadSessionId: 'sess-orca-lead',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 40 * 60 * 1000,
      updatedAt: now - 6 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-orca-w-unity-1',
        role: 'user',
        content: JSON.stringify({
          orcaSource: 'lead',
          content: '优化夜战着色器与小物件合批，确保零画质折损。',
        }),
        agentMeta: {
          origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'sess-orca-lead' },
        },
        createdAt: now - 40 * 60 * 1000,
      },
      {
        id: 'm-orca-w-unity-2',
        role: 'assistant',
        content:
          '已完成两项核心优化：\n1. 44×32 空间分簇夜灯网格预烘焙为极小查表纹理（6 KB），片元着色器无光暗区 0 次循环跳过。\n2. 铁火盆、篝火、灯笼全部合批为 `InstancedMesh`，Draw Calls `281 → 172`（-39%）。',
        createdAt: now - 6 * 60 * 1000,
      },
    ],
  });

  addRecord({
    thread: {
      id: 'runner-studio::sess-orca-w-art',
      sessionId: 'sess-orca-w-art',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Worker · 美术',
      preview: '三张实机夜战截图已验收，画质与泛光层次一致。',
      workingDir: '/workspace/caocao-3d',
      projectDir: '/workspace/caocao-3d',
      projectName: 'caocao-3d',
      agentKind: 'claude-code',
      model: 'claude-sonnet-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      source: 'orca',
      orcaRole: 'worker',
      orcaLeadSessionId: 'sess-orca-lead',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 39 * 60 * 1000,
      updatedAt: now - 3 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-orca-w-art-1',
        role: 'user',
        content: '对比优化前后夜战封面与汴水之战场景的泛光与色彩还原度。',
        createdAt: now - 39 * 60 * 1000,
      },
      {
        id: 'm-orca-w-art-2',
        role: 'assistant',
        content:
          '同帧像素均值对比通过：桥头画面 RGB `[15.87, 14.94, 22.66] → [15.90, 15.02, 22.63]`，视觉几乎完全一致。可以直接打开夜战试玩版体验手感。',
        createdAt: now - 3 * 60 * 1000,
      },
    ],
  });

  addRecord({
    thread: {
      id: 'runner-studio::sess-orca-w-design',
      sessionId: 'sess-orca-w-design',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Worker · 策划',
      preview: '正在核对夜战伏兵触发半径与火计伤害系数…',
      workingDir: '/workspace/caocao-3d',
      projectDir: '/workspace/caocao-3d',
      projectName: 'caocao-3d',
      agentKind: 'codex',
      model: 'codex/gpt-5.4',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
      source: 'orca',
      orcaRole: 'worker',
      orcaLeadSessionId: 'sess-orca-lead',
      status: 'active',
      pinned: false,
      running: !allOffline,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 38 * 60 * 1000,
      updatedAt: now - 20_000,
    },
    inTurn: !allOffline,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-orca-w-design-1',
        role: 'user',
        content: '复核汴水之战夜战视野范围与伏兵触发距离。',
        createdAt: now - 38 * 60 * 1000,
      },
      {
        id: 'm-orca-w-design-2',
        role: 'assistant',
        content: '正在对照关卡配置表检查火盆光照半径与伏兵警戒圈的重叠边界…',
        createdAt: now - 20_000,
      },
    ],
  });

  orcaWorkersByLead.set(orcaLeadId, [
    {
      workerId: 'w-unity',
      sessionId: 'sess-orca-w-unity',
      role: 'Unity',
      label: 'unity',
      status: 'idle',
      focused: false,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      effort: 'high',
      title: 'Worker · Unity',
    },
    {
      workerId: 'w-art',
      sessionId: 'sess-orca-w-art',
      role: '美术',
      label: 'art',
      status: 'done',
      focused: true,
      agentKind: 'claude-code',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      title: 'Worker · 美术',
    },
    {
      workerId: 'w-design',
      sessionId: 'sess-orca-w-design',
      role: '策划',
      label: 'design',
      status: allOffline ? 'idle' : 'running',
      focused: false,
      agentKind: 'codex',
      model: 'codex/gpt-5.4',
      effort: 'high',
      title: 'Worker · 策划',
    },
  ]);

  // 1. Pinned + Running (live streaming preview)
  addRecord({
    thread: {
      id: 'runner-studio::sess-stream',
      sessionId: 'sess-stream',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Refine Nara sidebar spacing and dark-mode contrast',
      preview: 'Auditing CSS custom properties across ThreadSidebar and ThreadView…',
      workingDir: '/workspace/cindy/.worktrees/nara-ui-polish',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: true,
      running: !allOffline,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 35 * 60 * 1000,
      updatedAt: now - 8_000,
    },
    inTurn: !allOffline,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-stream-1',
        role: 'user',
        content: '帮我检查一下侧边栏在 Light 和 Dark 模式下的文字对比度、选中态圆角以及分栏符 hover 动效，顺便给出调整方案。',
        createdAt: now - 30 * 60 * 1000,
      },
      {
        id: 'm-stream-2',
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Need to inspect `styles.css` tokens for both `:root` and `[data-theme="dark"]`, focusing on `--nara-fg-muted`, active item pill background, and divider hover transitions.',
          },
          {
            type: 'tool_use',
            name: 'read_file',
            input: { path: 'apps/nara/web/src/styles.css', startLine: 1, endLine: 140 },
          },
          {
            type: 'tool_result',
            content: 'Read 140 lines from apps/nara/web/src/styles.css (light + dark CSS custom properties).',
          },
          {
            type: 'text',
            text: '我先扫描了 `styles.css` 中的色彩 token 和侧边栏样式，发现 3 个可以明显提升观感的细节：\n\n1. Dark 模式下 `--nara-fg-muted` 偏暗，小字号时间戳在低亮度屏幕下接近 WCAG AA 临界值。\n2. 分组折叠后，右侧计数徽章与折叠图标之间的间距可以收紧 2px，视觉更利落。\n3. 顶部 Tab 栏在打开 5+ 个会话时，非激活标签的关闭按钮建议改为 hover 显现。',
          },
        ],
        createdAt: now - 28 * 60 * 1000,
      },
      {
        id: 'm-stream-bg-dev',
        toolUseId: 'demo-bg-dev',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'pnpm --filter @cindy/nara dev:web --host 0.0.0.0 --port 5173', run_in_background: true },
        },
        createdAt: now - 26 * 60 * 1000,
      },
      {
        id: 'm-stream-demo-bg-dev-result',
        toolUseId: 'demo-bg-dev',
        role: 'tool_result',
        content: 'Command running in background with ID: demo-bg-dev',
        createdAt: now - 26 * 60 * 1000 + 1_000,
      },
      {
        id: 'm-stream-bg-watch',
        toolUseId: 'demo-bg-watch',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'pnpm --filter @cindy/nara exec vitest --watch transcriptModel', run_in_background: true },
        },
        createdAt: now - 3 * 60 * 1000,
      },
      {
        id: 'm-stream-demo-bg-watch-result',
        toolUseId: 'demo-bg-watch',
        role: 'tool_result',
        content: 'Command running in background with ID: demo-bg-watch',
        createdAt: now - 3 * 60 * 1000 + 1_000,
      },
      {
        id: 'm-stream-3',
        role: 'user',
        content: '可以，继续检查消息气泡、工具折叠卡和输入框的对齐细节。',
        createdAt: now - 2 * 60 * 1000,
        agentMeta: {
          origin: {
            kind: 'scheduler',
            scheduleId: 'sch-morning-pr',
            scheduleName: 'Morning PR & UI audit',
            runId: 'run-mpr-4',
          },
        },
      },
      {
        id: 'm-stream-plan',
        toolUseId: 'demo-call-plan',
        role: 'tool_use',
        content: {
          toolName: 'update_plan',
          input: {
            plan: [
              { step: '扫描色彩 token 与侧边栏样式', status: 'completed' },
              { step: '检查消息气泡的间距与圆角', status: 'completed' },
              { step: '对齐工具折叠卡与正文左边缘', status: 'in_progress' },
              { step: '校准输入框工具栏的基线', status: 'pending' },
              { step: '在 Light / Dark 下截图复核', status: 'pending' },
              { step: '提交 PR 并等待 CI', status: 'pending' },
            ],
          },
        },
        createdAt: now - 100_000,
      },
      {
        id: 'm-stream-4',
        toolUseId: 'demo-call-1',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'eza -l --sort=modified apps/nara/web/src/components | tail -10' },
        },
        createdAt: now - 90_000,
      },
      {
        id: 'm-stream-5',
        toolUseId: 'demo-call-1',
        role: 'tool_result',
        content: 'ThreadSidebar.tsx\nThreadView.tsx\nHomeView.tsx\nRunnersView.tsx',
        createdAt: now - 88_000,
      },
      {
        id: 'm-stream-6',
        toolUseId: 'demo-call-2',
        role: 'tool_use',
        content: {
          toolName: 'Grep',
          input: { path: 'apps/nara/web/src', pattern: 'nara-activity|nara-composer' },
        },
        createdAt: now - 80_000,
      },
      {
        id: 'm-stream-7',
        toolUseId: 'demo-call-2',
        role: 'tool_result',
        content: 'styles.css:1150 .nara-activity-group\nstyles.css:1380 .nara-composer-box',
        createdAt: now - 78_000,
      },
      {
        id: 'm-stream-8',
        toolUseId: 'demo-call-3',
        role: 'tool_use',
        content: {
          toolName: 'Read',
          input: { file_path: '/workspace/cindy/apps/nara/web/src/components/ThreadView.tsx' },
        },
        createdAt: now - 70_000,
      },
      {
        id: 'm-stream-9',
        toolUseId: 'demo-call-3',
        role: 'tool_result',
        content: 'Read 590 lines from ThreadView.tsx.',
        createdAt: now - 68_000,
      },
      {
        id: 'm-stream-9a',
        toolUseId: 'demo-call-5',
        role: 'tool_use',
        content: {
          toolName: 'Read',
          input: { file_path: '/workspace/cindy/apps/nara/AGENTS.md' },
        },
        createdAt: now - 60_000,
      },
      {
        id: 'm-stream-9b',
        toolUseId: 'demo-call-5',
        role: 'tool_result',
        content: 'Read 34 lines from AGENTS.md.',
        createdAt: now - 58_000,
      },
      {
        id: 'm-stream-9c',
        toolUseId: 'demo-call-6',
        role: 'tool_use',
        content: {
          toolName: 'Edit',
          input: {
            file_path: 'apps/nara/web/src/styles.css',
            old_string: 'gap: 4px;',
            new_string: 'gap: 6px;',
          },
        },
        createdAt: now - 40_000,
      },
      {
        id: 'm-stream-9d',
        toolUseId: 'demo-call-6',
        role: 'tool_result',
        content: 'The file apps/nara/web/src/styles.css has been updated.',
        createdAt: now - 38_000,
      },
      {
        id: 'm-stream-10',
        toolUseId: 'demo-call-4',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'pnpm --filter @cindy/nara test -- transcriptModel && pnpm --filter @cindy/nara typecheck' },
        },
        createdAt: now - 10_000,
      },
    ],
    liveStream: undefined,
  });

  // 1b. A long finished turn with a pull request; sending a message plays a scripted multi-phase run.
  addRecord({
    thread: {
      id: `runner-studio::${DEMO_WORK_FOLD_SESSION_ID}`,
      sessionId: DEMO_WORK_FOLD_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Provider usage dashboard design',
      preview: 'PR #129 已创建，等检查结束后处理审查意见。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'cc',
      model: 'claude-fable-5-2',
      providerId: 'anthropic',
      effort: 'high',
      status: 'active',
      pinned: true,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 40 * 60 * 1000,
      updatedAt: now - 5 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoWorkFoldMessages(now),
  });

  // 2. Pinned + Needs You (Permission + Plan Review cards)
  addRecord({
    thread: {
      id: 'runner-studio::sess-approval',
      sessionId: 'sess-approval',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Migrate Cloudflare Worker proxy headers & cache policy',
      preview: 'Waiting for your approval to run wrangler deploy --dry-run',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      status: 'active',
      pinned: true,
      running: false,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: 2,
      createdAt: now - 2 * HOUR,
      updatedAt: now - 5 * 60 * 1000,
    },
    inTurn: false,
    messages: [
      {
        id: 'm-app-1',
        role: 'user',
        content: '检查一下 Cloudflare Worker 代理层的 Cache-Control 头，并给出改动计划。',
        createdAt: now - 20 * 60 * 1000,
      },
      {
        id: 'm-app-2',
        role: 'assistant',
        content: '已经整理好代理层调整方案，并准备执行 `wrangler deploy --dry-run` 验证产物。请先确认下方计划和命令授权。',
        createdAt: now - 6 * 60 * 1000,
      },
    ],
    pendingInteractions: [
      {
        request: {
          requestId: 'req-perm-1',
          kind: 'permission',
          displayName: 'Run Shell Command',
          toolName: 'bash',
          description: 'Execute dry-run bundle check before touching worker config.',
          input: {
            command: 'pnpm --filter @cindy/nara cf:dry-run',
            cwd: '/workspace/cindy/apps/nara',
          },
        },
      },
      {
        request: {
          requestId: 'req-plan-1',
          kind: 'plan_review',
          plan: '### Worker Cache Policy Plan\n\n1. Enforce `Cache-Control: no-store` on every `/proxy/*` response.\n2. Strip hop-by-hop headers before forwarding to upstream auth/relay origins.\n3. Add regression assertions in `worker/index.test.ts`.',
        },
      },
    ],
  });

  // 3. Project `cindy` (Linux runner, merged into same `cindy` group) + AskUserQuestion card
  addRecord({
    thread: {
      id: 'runner-linux::sess-question',
      sessionId: 'sess-question',
      executorId: 'runner-linux',
      executorName: 'Linux Build Box',
      executorOnline: !allOffline,
      title: 'Design keyboard shortcuts for tab switching & search',
      preview: 'Should ⌘P open quick thread switcher or command palette?',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: 1,
      createdAt: now - 4 * HOUR,
      updatedAt: now - 14 * 60 * 1000,
    },
    inTurn: false,
    messages: [
      {
        id: 'm-q-1',
        role: 'user',
        content: '给 Nara 补齐一套顺手的桌面浏览器快捷键，不要和 Chrome 原生快捷键打架。',
        createdAt: now - 30 * 60 * 1000,
      },
      {
        id: 'm-q-move',
        role: 'assistant',
        content: '',
        agentMeta: {
          taskMove: {
            from: 'MacBook Pro · Studio',
            to: 'Linux Build Box',
            model: { from: 'Gemini 4 Neon', to: 'Opus 5.5' },
          },
        },
        createdAt: now - 29 * 60 * 1000,
      },
      {
        id: 'm-q-ask',
        role: 'ask_user',
        content: JSON.stringify({
          requestId: 'req-ask-0',
          status: 'answered',
          questions: [
            {
              id: 'shortcut_scope',
              question: '快捷键只在 Thread 页生效，还是**全站**生效？\n约定见 /workspace/cindy/AGENTS.md',
              options: [{ label: '全站' }, { label: '仅 Thread 页' }],
            },
          ],
          answers: { shortcut_scope: '全站' },
        }),
        createdAt: now - 20 * 60 * 1000,
      },
      {
        id: 'm-q-2',
        role: 'assistant',
        content:
          '我已经列了一份常用快捷键对比表：\n\n| 快捷键 | 行为 | 与 Chrome 冲突 |\n| --- | --- | --- |\n| `⌘K` | 新建 Thread | 无（已拦截） |\n| `⌘B` | 折叠 / 展开侧边栏 | 无 |\n| `⌘/` | 聚焦侧边栏搜索 | 无 |\n| `⌥1–9` | 切换已打开标签页 | 无 |\n\n有一个交互取舍想先和你确认一下：',
        createdAt: now - 15 * 60 * 1000,
      },
    ],
    pendingInteractions: [
      {
        request: {
          requestId: 'req-ask-1',
          kind: 'ask_user_question',
          questions: [
            {
              id: 'shortcut_style',
              question:
                '切换已打开的 Thread Tab 更偏好哪种快捷键方案？\n现有处理在 apps/nara/web/src/components/ThreadView.tsx:24，Chrome 的保留键见 https://support.google.com/chrome/answer/157179',
              options: [
                {
                  label: 'Alt + 1..9（推荐，不占浏览器标签切换）',
                  description: 'Avoids colliding with Chrome Cmd+1..9',
                  preview: "```ts\n{ id: 'tab.goto', keys: ['Alt+1', 'Alt+9'] }\n```",
                },
                {
                  label: 'Cmd + Shift + [ / ]',
                  description: 'Cycles previous/next open thread tab',
                  preview: '与 **Safari** 一致，见 https://support.apple.com/HT201236',
                },
                {
                  label: '仅靠鼠标与 Cmd+K 搜索',
                  description: 'Keep keyboard surface minimal',
                  preview: '+---------------+\n| Cmd+K  Search |\n+---------------+',
                },
              ],
            },
          ],
        },
      },
    ],
  });

  // 4. Project `cindy` — Long title + rich markdown + code + error tool result
  addRecord({
    thread: {
      id: 'runner-studio::sess-long',
      sessionId: 'sess-long',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Investigate intermittent WebSocket ticket expiration when switching networks on macOS wake from sleep',
      preview: 'Added jittered reconnect + fresh ticket fetch when close code is 4001',
      workingDir: '/workspace/cindy/.worktrees/ws-reconnect',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'pi',
      model: 'claude-sonnet-4-5',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: true,
      unreadAttention: true,
      waitingOn: 'user',
      pendingInteractionCount: 0,
      createdAt: now - 8 * HOUR,
      updatedAt: now - 42 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-long-1',
        role: 'user',
        content: '笔记本合盖休眠再唤醒之后，偶尔会出现 WebSocket 一直 4001 重连失败，帮忙排查一下原因。',
        createdAt: now - 2 * HOUR,
      },
      {
        id: 'm-long-2',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'run_command',
            input: { cmd: 'pnpm --filter @cindy/nara test -- wsTicketSocket' },
          },
          {
            type: 'tool_result',
            isError: true,
            content: 'FAIL src/net/wsTicketSocket.test.ts\nAssertionError: expected reconnect to request a fresh ticket after 4001 close',
          },
          {
            type: 'text',
            text: '定位到了根因：`wsTicketSocket.ts` 在休眠唤醒触发 `close(4001)` 时复用了过期的短期 ticket。\n\n```ts\nif (event.code === 4001 || event.code === 4401) {\n  this.cachedTicket = null;\n}\n```\n\n修复后单测全部通过，休眠唤醒后会在 1 次重连内自动恢复加密通道。',
          },
        ],
        createdAt: now - 45 * 60 * 1000,
      },
      {
        id: 'm-long-3',
        role: 'error',
        content: 'Transient diagnostic example: previous relay probe timed out after 3000ms before switching to direct path.',
        createdAt: now - 43 * 60 * 1000,
      },
      {
        id: 'm-long-switch',
        role: 'agent_switch',
        content: JSON.stringify({
          fromAgentKind: 'claude-code',
          toAgentKind: 'pi',
          fromModel: 'claude-opus-5-5',
          toModel: 'claude-sonnet-4-5',
          handoff: '== Conversation so far ==\nUser: WebSocket keeps failing with 4001 after wake from sleep.\nAssistant: Root cause is a cached short-lived ticket reused after close(4001); fixed by clearing it.\n== end; the user\'s new message follows ==',
          handoffCoverage: 'complete',
          resumed: false,
        }),
        createdAt: now - 42.5 * 60 * 1000,
      },
      {
        id: 'm-long-fallback',
        role: 'user',
        content: '再加一个回归测试，覆盖 4401 的情况。',
        agentMeta: {
          dispatchRoute: {
            agentKind: 'pi',
            model: 'claude-sonnet-4-5',
            providerId: 'anthropic',
            agentDeviceId: null,
            selected: { agentKind: 'pi', model: 'kimi-k3', providerId: 'moonshot', agentDeviceId: null },
            switchError: 'moonshot: provider key expired (401)',
          },
        },
        createdAt: now - 42 * 60 * 1000,
      },
      {
        id: 'm-long-fallback-reply',
        role: 'assistant',
        content: '已补充 `4401` 关闭码的回归测试，确认重连前会丢弃缓存的 ticket。',
        createdAt: now - 41.5 * 60 * 1000,
      },
      {
        id: 'm-long-model',
        role: 'assistant',
        content: '',
        agentMeta: { modelChange: { fromModel: 'claude-sonnet-4-5', toModel: 'kimi-k3', modelOnly: true } },
        createdAt: now - 41 * 60 * 1000,
      },
      {
        id: 'm-long-relocate',
        role: 'agent_switch',
        content: JSON.stringify({
          fromAgentKind: 'pi',
          toAgentKind: 'pi',
          fromModel: 'kimi-k3',
          toModel: 'kimi-k3',
          toAgentDeviceId: 'runner-linux',
          toAgentDeviceName: 'Linux Build Box',
          switchReason: 'quota-rebalance',
          handoff: '',
          resumed: true,
        }),
        createdAt: now - 40.5 * 60 * 1000,
      },
      {
        id: 'm-long-rebuild',
        role: 'assistant',
        content: '',
        agentMeta: {
          contextRebuild: {
            reason: 'context-overflow',
            handoff: '交接摘要：已修复休眠唤醒后 4001/4401 重连复用过期 ticket 的问题，并补了回归测试。',
            handoffCoverage: 'condensed',
          },
        },
        createdAt: now - 40 * 60 * 1000,
      },
    ],
  });

  // 5. Project `runcindy-docs` — Waiting on schedule (tests Waiting On filter)
  addRecord({
    thread: {
      id: 'runner-linux::sess-sched',
      sessionId: 'sess-sched',
      executorId: 'runner-linux',
      executorName: 'Linux Build Box',
      executorOnline: !allOffline,
      title: 'Nightly release notes digest for RunCindy changelog',
      preview: 'Scheduled to summarize merged PRs at 09:00 UTC',
      workingDir: '/workspace/runcindy-docs',
      projectDir: '/workspace/runcindy-docs',
      projectName: 'runcindy-docs',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'schedule',
      pendingInteractionCount: 0,
      createdAt: now - 10 * HOUR,
      updatedAt: now - 3 * HOUR,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-sched-1',
        role: 'user',
        content: '每天早上 9 点汇总昨天合入 `nara` 分支的 PR 并生成更新日志草稿。',
        createdAt: now - 3 * HOUR,
      },
      {
        id: 'm-sched-2',
        role: 'assistant',
        content: '已配置定时任务，下一次将在明天 09:00 自动拉取 `origin/nara` 提交记录并更新草稿。',
        createdAt: now - 3 * HOUR + 15_000,
      },
    ],
  });

  // 6. Project `runcindy-docs` — 4 days ago (tests Last 7 Days filter)
  addRecord({
    thread: {
      id: 'runner-studio::sess-docs-old',
      sessionId: 'sess-docs-old',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Write zero-knowledge E2EE architecture diagram',
      preview: 'Added Mermaid sequence diagram for browser WASM Noise handshake',
      workingDir: '/workspace/runcindy-docs',
      projectDir: '/workspace/runcindy-docs',
      projectName: 'runcindy-docs',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 5 * DAY,
      updatedAt: now - 4 * DAY,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-docs-1',
        role: 'user',
        content: '补一份面向开发者的零知识端到端加密架构说明。',
        createdAt: now - 4 * DAY,
      },
      {
        id: 'm-docs-2',
        role: 'assistant',
        content: [
          '已完成文档初稿，清晰标注了浏览器 `core.wasm` 密钥生成、Cloudflare Worker 无状态转发边界以及设备端解密校验步骤。',
          '',
          '- 架构说明：[e2ee-architecture.md](docs/e2ee-architecture.md)',
          '- 握手校验脚本：[verify-handshake.ts](scripts/verify-handshake.ts)',
          '- 延迟采样：[latency.csv](data/latency.csv)',
          '- 可交互演示：[handshake.html](diagrams/handshake.html)',
          '- 发布说明草稿：[release-notes.txt](notes/release-notes.txt)',
          '- 打包产物：[architecture.zip](dist/architecture.zip)',
          '- 中转日志：[relay.log](logs/relay.log)',
          '- 校验入口：[verify-handshake.ts:15](scripts/verify-handshake.ts:15)，补帧告警见 [relay.log#L12029](logs/relay.log#L12029)',
          '- 协同任务：[Unity 回报](cindy://session/sess-orca-lead?device=runner-studio&message=m-orca-lead-from-unity)',
          '- 设置入口：[打开设置 · MacBook Pro · Studio](cindy://settings-link/providers?device=runner-studio)，[打开设置 · Linux Build Box](cindy://settings-link/providers?device=runner-linux)',
          '',
          '握手的核心只有几行：',
          '',
          '```ts',
          '// The relay never sees these keys.',
          'const keys = await core.generateStaticKeyPair();',
          'const session = await handshake(device, { staticKey: keys.privateKey, timeoutMs: 5_000 });',
          '```',
          '',
          '```mermaid',
          'flowchart LR',
          '  Browser -- ciphertext --> Relay -- ciphertext --> Device',
          '  Browser -. keys stay here .-> Browser',
          '```',
        ].join('\n'),
        createdAt: now - 4 * DAY + 30_000,
      },
      {
        id: 'm-docs-3',
        role: 'user',
        content: '握手超时后的重试间隔怎么算？顺便估一下中转成本。',
        createdAt: now - 4 * DAY + 60_000,
      },
      {
        id: 'm-docs-4',
        role: 'assistant',
        content: [
          '第 $n$ 次重试等待 $t_n = \\min(t_0 \\cdot 2^n,\\ t_{\\max})$，其中 \\(t_0 = 250\\,\\text{ms}\\)，并加上抖动：',
          '',
          '$$',
          't_n^{\\ast} = t_n \\cdot (1 + \\varepsilon), \\quad \\varepsilon \\sim \\mathcal{U}\\!\\left(-\\tfrac{1}{4}, \\tfrac{1}{4}\\right)',
          '$$',
          '',
          '$k$ 次内全部失败的概率为',
          '',
          '\\[',
          'P_{\\text{fail}} = \\prod_{i=1}^{k} p_i \\approx p^{k}',
          '\\]',
          '',
          '中转按流量计费，每月约 $5 到 $10，配置见 `$RELAY_HOME/wrangler.toml` 与 [\\[Relay\\] 计费说明](https://developers.cloudflare.com/workers/platform/pricing/)。',
        ].join('\n'),
        createdAt: now - 4 * DAY + 90_000,
      },
    ],
  });

  // 7. Project `design-system` — 18 days ago (tests Last 30 Days filter)
  addRecord({
    thread: {
      id: 'runner-mini::sess-tokens',
      sessionId: 'sess-tokens',
      executorId: 'runner-mini',
      executorName: 'Mac Mini · Home',
      executorOnline: false,
      title: 'Audit surface elevation tokens across light and dark palettes',
      preview: 'Offline runner thread — verifies read-only composer banner',
      workingDir: '/workspace/design-system',
      projectDir: '/workspace/design-system',
      projectName: 'design-system',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 19 * DAY,
      updatedAt: now - 18 * DAY,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-tok-1',
        role: 'user',
        content: '核对一下亮暗两套主题的卡片层级和边框透明度，确保离线设备上的历史会话也可以顺畅查阅。',
        createdAt: now - 18 * DAY,
      },
      {
        id: 'm-tok-2',
        role: 'assistant',
        content: '这条会话挂在当前离线的 `Mac Mini · Home` 上，打开它可以直接检查只读状态和离线提示条的样式。',
        createdAt: now - 18 * DAY + 20_000,
      },
    ],
  });

  // 8. Unassigned (no projectDir) — 45 days ago (tests All Time + Unassigned group)
  addRecord({
    thread: {
      id: 'runner-studio::sess-unassigned',
      sessionId: 'sess-unassigned',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Quick typography notes for CJK & Latin mixed headings',
      preview: 'Comparing Inter + PingFang SC fallback metrics',
      workingDir: null,
      projectDir: null,
      projectName: null,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 46 * DAY,
      updatedAt: now - 45 * DAY,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-un-1',
        role: 'user',
        content: '对比一下中英文混排标题的行高和字重。',
        createdAt: now - 45 * DAY,
      },
      {
        id: 'm-un-2',
        role: 'assistant',
        content: '中英文混排时建议 `line-height: 1.55`，标题用 `font-weight: 600` 并在中英之间保留标准空格。',
        createdAt: now - 45 * DAY + 12_000,
      },
    ],
  });

  const sideChatCreatedAt = now - 20 * 60 * 1000;
  addRecord({
    thread: {
      id: 'runner-studio::sess-side-chat-promoted',
      sessionId: 'sess-side-chat-promoted',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: '离线重放为什么按 rowid 排序？',
      preview: '同一毫秒内的多条消息只能靠 rowid 保持写入顺序。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      source: 'desktop',
      sideChatPromoted: true,
      sideChatCreatedAt,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: sideChatCreatedAt,
      updatedAt: now - 12 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      ...Array.from({ length: 80 }, (_, idx): RawMessage => ({
        id: `m-side-parent-${idx + 1}`,
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content:
          idx % 2 === 0
            ? `同步引擎第 ${idx / 2 + 1} 步：继续拆分离线队列。`
            : `第 ${(idx + 1) / 2} 步已完成，离线队列按会话分片写入。`,
        createdAt: sideChatCreatedAt - 2 * DAY + idx * 60_000,
      })),
      {
        id: 'm-side-1',
        role: 'user',
        content: '离线重放为什么要按 rowid 排序，只按 createdAt 不够吗？',
        createdAt: sideChatCreatedAt,
      },
      {
        id: 'm-side-2',
        role: 'assistant',
        content: '同一毫秒内可能写入多条消息，`createdAt` 相同时只能靠 `rowid` 保持写入顺序。',
        createdAt: sideChatCreatedAt + 15_000,
      },
      {
        id: 'm-side-3',
        role: 'user',
        content: '那就开一个 Worker 把重放排序补上测试。',
        createdAt: now - 14 * 60 * 1000,
      },
      {
        id: 'm-side-4',
        role: 'assistant',
        content: '已交给 Worker 处理，完成后会在这里汇报。',
        createdAt: now - 12 * 60 * 1000,
      },
    ],
  });

  // Messages sent with attachments: mixed image sizes, files, and images that cannot be shown.
  addRecord({
    thread: {
      id: `runner-studio::${DEMO_ATTACHMENTS_SESSION_ID}`,
      sessionId: DEMO_ATTACHMENTS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Screenshots and files in a message',
      preview: '第一张已读到，另外两张需要你确认。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 32 * 60 * 1000,
      updatedAt: now - 2 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoAttachmentMessages(now),
  });

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_QUEUE_SESSION_ID}`,
      sessionId: DEMO_QUEUE_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'End-to-end run on build-runner',
      preview: '`pnpm lint` 没有新增告警，端到端测试仍在后台运行。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 30 * 60 * 1000,
      updatedAt: now - 11 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoQueueMessages(now),
    inputProjection: buildDemoQueueProjection(now),
  });

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_PLUGIN_ROWS_SESSION_ID}`,
      sessionId: DEMO_PLUGIN_ROWS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Plugin video, weather card and kanban',
      preview: '视频和方形封面都做好了，下面是天气卡片和看板。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 20 * 60 * 1000,
      updatedAt: now - 16 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoPluginRowsMessages(now),
  });

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_FAILED_ATTEMPTS_SESSION_ID}`,
      sessionId: DEMO_FAILED_ATTEMPTS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Release checklist after stream retries',
      preview: '发布注意事项：迁移、灰度、值班。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 10 * 60 * 1000,
      updatedAt: now - 8 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoFailedAttemptsMessages(now),
  });

  // 9. Archived thread
  addRecord({
    thread: {
      id: 'runner-studio::sess-archived-1',
      sessionId: 'sess-archived-1',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Initial prototype: legacy local server bootstrap',
      preview: 'Superseded by browser WASM E2EE runtime',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      status: 'archived',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 12 * DAY,
      updatedAt: now - 10 * DAY,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-arch-1',
        role: 'user',
        content: '归档旧版原型讨论记录。',
        createdAt: now - 10 * DAY,
      },
      {
        id: 'm-arch-2',
        role: 'assistant',
        content: '该会话已归档，可用于测试 Archived 列表视图和恢复归档按钮。',
        createdAt: now - 10 * DAY + 10_000,
      },
    ],
  });

  // 10. Buddy Cindy threads (canonical chat + scheduled memory routine)
  addRecord({
    thread: {
      id: 'runner-studio::sess-buddy-cindy-main',
      sessionId: 'sess-buddy-cindy-main',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Cindy',
      preview: 'Morning briefing ready — 2 PRs merged to nara overnight.',
      workingDir: '/workspace/Buddy Cindy',
      projectDir: '/workspace/Buddy Cindy',
      projectName: 'Buddy Cindy',
      companionId: 'bot-cindy',
      isBuddyThread: true,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 3 * DAY,
      updatedAt: now - 12 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-bc-1',
        role: 'user',
        content: '帮我盯一下 `runcindy.com` 最近合入的改动和待处理的 UI 细节。',
        createdAt: now - 15 * 60 * 1000,
      },
      {
        id: 'm-bc-2',
        role: 'assistant',
        content: '已经帮你整理好了今天的进展：\n\n- 侧边栏与消息流已按 Amp 风格完成精简，工具调用行对齐了流光动画；\n- `Buddy` 入口已经放到左侧最上方，点击头像可直接切换你的日常伙伴对话。',
        createdAt: now - 12 * 60 * 1000,
      },
      {
        id: 'm-bc-3',
        role: 'user',
        content: '把这些细节分给对应的任务跟进，再开一个写周报的任务。',
        createdAt: now - 11 * 60 * 1000,
      },
      ...demoSendToSessionRows(now - 11 * 60 * 1000 + 5_000, [
        { id: 'bc-send-stream', target: 'sess-stream', title: 'Refine Nara sidebar spacing and dark-mode contrast', wake: 'queued' },
        { id: 'bc-send-approval', target: 'sess-approval', title: 'Migrate Cloudflare Worker proxy headers & cache policy', wake: 'resumed' },
        {
          id: 'bc-send-linux',
          target: 'sess-question',
          title: 'Design keyboard shortcuts for tab switching & search',
          wake: 'resumed',
          taskLink: 'cindy://session/sess-question?device=runner-linux',
        },
        { id: 'bc-send-archived', target: 'sess-archived-1', title: 'Initial prototype: legacy local server bootstrap', wake: 'resumed' },
        { id: 'bc-send-gone', target: 'sess-retired-checklist', title: 'Old release checklist', wake: 'resumed' },
        { id: 'bc-send-created', target: 'sess-weekly-notes', title: 'Weekly release notes draft', wake: 'created', gateway: true },
      ]),
      {
        id: 'm-bc-4',
        role: 'assistant',
        content: '已经交给对应的任务：侧边栏对比度、代理头部迁移和快捷键设计各自继续推进；归档的原型任务也补了一条说明。周报草稿开了新任务在写。',
        createdAt: now - 10 * 60 * 1000,
      },
    ],
  });

  addRecord({
    thread: {
      id: 'runner-studio::sess-buddy-cindy-routine',
      sessionId: 'sess-buddy-cindy-routine',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: '[Schedule] Cindy · Review memory',
      preview: "Review Cindy's conversations from the past 24 hours…",
      workingDir: '/workspace/Buddy Cindy',
      projectDir: '/workspace/Buddy Cindy',
      projectName: 'Buddy Cindy',
      companionId: 'bot-cindy',
      isBuddyThread: true,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'schedule',
      pendingInteractionCount: 0,
      createdAt: now - 2 * DAY,
      updatedAt: now - 6 * HOUR,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-bcr-1',
        role: 'user',
        content: "Review Cindy's conversations from the past 24 hours and distill durable notes.",
        createdAt: now - 6 * HOUR,
      },
      {
        id: 'm-bcr-2',
        role: 'assistant',
        content: '已完成今日记忆复盘，提炼了 3 条偏好更新并写入长期记忆。',
        createdAt: now - 6 * HOUR + 20_000,
      },
    ],
  });

  // 11. Second Buddy (`Clara`) with older activity to verify reverse-chronological default selection
  addRecord({
    thread: {
      id: 'runner-studio::sess-buddy-clara-main',
      sessionId: 'sess-buddy-clara-main',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Clara',
      preview: 'Drafted monthly invoice checklist for review.',
      workingDir: '/workspace/Buddy Clara',
      projectDir: '/workspace/Buddy Clara',
      projectName: 'Buddy Clara',
      companionId: 'bot-clara',
      isBuddyThread: true,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 5 * DAY,
      updatedAt: now - 9 * HOUR,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-cl-1',
        role: 'user',
        content: '帮我核对一下本月的账单清单。',
        createdAt: now - 9 * HOUR,
      },
      {
        id: 'm-cl-2',
        role: 'assistant',
        content: '账单清单草稿已准备好，待确认金额与发送时间。',
        createdAt: now - 9 * HOUR + 10_000,
      },
    ],
  });

  addRecord({
    thread: {
      id: 'runner-studio::sess-weekly-notes',
      sessionId: 'sess-weekly-notes',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Weekly release notes draft',
      preview: 'Collecting merged PRs from the past week…',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 11 * 60 * 1000,
      updatedAt: now - 9 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      {
        id: 'm-wn-1',
        role: 'user',
        content: '整理过去一周合入 nara 的 PR，起草周报。',
        createdAt: now - 11 * 60 * 1000,
      },
      {
        id: 'm-wn-2',
        role: 'assistant',
        content: '周报草稿已整理好，共 12 个合入的 PR，按功能分成 4 组。',
        createdAt: now - 9 * 60 * 1000,
      },
    ],
  });

  return { runners, records, orcaWorkersByLead, logs };
}

function demoSendToSessionRows(
  startAt: number,
  sends: ReadonlyArray<{
    id: string;
    target: string;
    title: string;
    wake: string;
    taskLink?: string;
    gateway?: boolean;
  }>,
): RawMessage[] {
  return sends.flatMap((send, index) => {
    const args = { target_session_id: send.target, message: send.title };
    const at = startAt + index * 4_000;
    return [
      {
        id: `m-${send.id}`,
        toolUseId: send.id,
        role: 'tool_use',
        content: send.gateway
          ? {
              toolName: 'cindy_mcp_call_tool',
              input: { server: 'cindy_helper', tool: 'call_tool', args: { name: 'send_to_session', args } },
            }
          : { toolName: 'mcp__cindy_helper__call_tool', input: { name: 'send_to_session', args } },
        createdAt: at,
      },
      {
        id: `m-${send.id}-result`,
        toolUseId: send.id,
        role: 'tool_result',
        content: JSON.stringify({
          ok: true,
          target_session_id: send.target,
          target_title: send.title,
          wake_kind: send.wake,
          ...(send.taskLink ? { task_link: send.taskLink } : {}),
        }),
        createdAt: at + 1_500,
      },
    ];
  });
}

function buildDemoSchedules(
  scenario: DemoScenario,
  now: number,
): { schedules: UnifiedSchedule[]; runsByScheduleId: Map<string, ScheduleRunEntry[]> } {
  const runsByScheduleId = new Map<string, ScheduleRunEntry[]>();
  if (scenario === 'empty' || scenario === 'login') {
    return { schedules: [], runsByScheduleId };
  }
  const allOffline = scenario === 'offline';

  const sch1Id = 'runner-studio::sch-morning-pr';
  const sch1Runs: ScheduleRunEntry[] = [
    {
      id: 'run-mpr-4',
      scheduleId: 'sch-morning-pr',
      executorId: 'runner-studio',
      sessionId: 'sess-stream',
      threadId: 'runner-studio::sess-stream',
      firedAt: now - 25 * 60 * 1000,
      finishedAt: now - 23 * 60 * 1000,
      status: 'success',
      errorMsg: null,
      resultText: 'Reviewed 3 open PRs; flagged 1 race condition in `browserRuntime.ts`.',
      triggerSource: null,
      readAt: now - 20 * 60 * 1000,
    },
    {
      id: 'run-mpr-3',
      scheduleId: 'sch-morning-pr',
      executorId: 'runner-studio',
      sessionId: 'sess-stream',
      threadId: 'runner-studio::sess-stream',
      firedAt: now - DAY - 25 * 60 * 1000,
      finishedAt: now - DAY - 24 * 60 * 1000,
      status: 'success',
      errorMsg: null,
      resultText: 'All CI checks green across 4 PRs; posted concise morning digest.',
      triggerSource: null,
      readAt: now - DAY,
    },
    {
      id: 'run-mpr-2',
      scheduleId: 'sch-morning-pr',
      executorId: 'runner-studio',
      sessionId: 'sess-stream',
      threadId: 'runner-studio::sess-stream',
      firedAt: now - 2 * DAY,
      finishedAt: now - 2 * DAY + 3_000,
      status: 'skipped',
      errorMsg: null,
      resultText: null,
      triggerSource: null,
      readAt: now - 2 * DAY,
    },
  ];
  runsByScheduleId.set(sch1Id, sch1Runs);

  const sch2Id = 'runner-linux::sch-ci-watch';
  const sch2Runs: ScheduleRunEntry[] = [
    {
      id: 'run-ci-3',
      scheduleId: 'sch-ci-watch',
      executorId: 'runner-linux',
      sessionId: null,
      threadId: null,
      firedAt: now - 18 * 60 * 1000,
      finishedAt: now - 17 * 60 * 1000,
      status: 'failed',
      errorMsg: 'GitHub token expired while checking workflow runs (HTTP 401).',
      resultText: null,
      triggerSource: 'pr-check',
      readAt: null,
    },
    {
      id: 'run-ci-2',
      scheduleId: 'sch-ci-watch',
      executorId: 'runner-linux',
      sessionId: null,
      threadId: null,
      firedAt: now - 2 * HOUR,
      finishedAt: now - 2 * HOUR + 42_000,
      status: 'success',
      errorMsg: null,
      resultText: 'All 12 build matrix jobs passed on `origin/nara`.',
      triggerSource: null,
      readAt: now - HOUR,
    },
    {
      id: 'run-ci-1',
      scheduleId: 'sch-ci-watch',
      executorId: 'runner-linux',
      sessionId: null,
      threadId: null,
      firedAt: now - 4 * HOUR,
      finishedAt: now - 4 * HOUR + 36_000,
      status: 'success',
      errorMsg: null,
      resultText: 'No regressions detected in nightly benchmarks.',
      triggerSource: null,
      readAt: now - 3 * HOUR,
    },
  ];
  runsByScheduleId.set(sch2Id, sch2Runs);

  const sch3Id = 'runner-studio::sch-weekly-deps';
  const sch3Runs: ScheduleRunEntry[] = [
    {
      id: 'run-deps-1',
      scheduleId: 'sch-weekly-deps',
      executorId: 'runner-studio',
      sessionId: null,
      threadId: null,
      firedAt: now - 5 * DAY,
      finishedAt: now - 5 * DAY + 95_000,
      status: 'success',
      errorMsg: null,
      resultText: 'Audited 14 outdated packages; prepared changelog summary.',
      triggerSource: null,
      readAt: now - 5 * DAY,
    },
  ];
  runsByScheduleId.set(sch3Id, sch3Runs);

  const schedules: UnifiedSchedule[] = [
    {
      id: sch1Id,
      scheduleId: 'sch-morning-pr',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      name: 'Morning PR & UI audit',
      prompt:
        'Check open pull requests on `cindy`, summarize review blockers, and note any contrast or layout regressions in Nara.',
      status: 'active',
      source: 'user',
      projectConfigId: null,
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      intervalMs: null,
      targetSessionId: 'sess-stream',
      targetThreadId: 'runner-studio::sess-stream',
      persistentSession: true,
      workingDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      executionMode: 'agent',
      silentWhenIdle: true,
      hasWebhook: false,
      hasPreRunHook: true,
      nextFireAt: now + 3 * HOUR + 15 * 60 * 1000,
      lastFiredAt: now - 25 * 60 * 1000,
      lastFinishedAt: now - 23 * 60 * 1000,
      expireAt: null,
      createdAt: now - 10 * DAY,
      updatedAt: now - 23 * 60 * 1000,
      running: false,
      unreadCount: 0,
      unreadFailedCount: 0,
      latestRunStatus: 'success',
      latestRunAt: now - 25 * 60 * 1000,
      latestRunSessionId: 'sess-stream',
      latestRunThreadId: 'runner-studio::sess-stream',
      recentRuns: sch1Runs.map((r) => ({
        id: r.id,
        status: r.status,
        firedAt: r.firedAt,
        finishedAt: r.finishedAt,
        sessionId: r.sessionId,
        threadId: r.threadId,
        readAt: r.readAt,
      })),
    },
    {
      id: sch2Id,
      scheduleId: 'sch-ci-watch',
      executorId: 'runner-linux',
      executorName: 'Linux Build Box',
      executorOnline: !allOffline,
      name: 'CI & deploy health watch',
      prompt: 'Check the latest CI workflow runs on `origin/nara` and report any flaky tests or deploy errors.',
      status: 'active',
      source: 'user',
      projectConfigId: null,
      cronExpr: '*/30 * * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      intervalMs: 30 * 60 * 1000,
      targetSessionId: null,
      targetThreadId: null,
      persistentSession: false,
      workingDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'codex',
      model: 'gpt-5.4',
      executionMode: 'agent',
      silentWhenIdle: true,
      hasWebhook: true,
      hasPreRunHook: false,
      nextFireAt: now + 12 * 60 * 1000,
      lastFiredAt: now - 18 * 60 * 1000,
      lastFinishedAt: now - 17 * 60 * 1000,
      expireAt: null,
      createdAt: now - 7 * DAY,
      updatedAt: now - 17 * 60 * 1000,
      running: false,
      unreadCount: 1,
      unreadFailedCount: 1,
      latestRunStatus: 'failed',
      latestRunAt: now - 18 * 60 * 1000,
      latestRunSessionId: null,
      latestRunThreadId: null,
      recentRuns: sch2Runs.map((r) => ({
        id: r.id,
        status: r.status,
        firedAt: r.firedAt,
        finishedAt: r.finishedAt,
        sessionId: r.sessionId,
        threadId: r.threadId,
        readAt: r.readAt,
      })),
    },
    {
      id: sch3Id,
      scheduleId: 'sch-weekly-deps',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      name: 'Weekly dependency audit',
      prompt: 'List security advisories and outdated dependencies across `apps/nara` and prepare an upgrade summary.',
      status: 'paused',
      source: 'user',
      projectConfigId: null,
      cronExpr: '30 10 * * 1',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      intervalMs: null,
      targetSessionId: null,
      targetThreadId: null,
      persistentSession: false,
      workingDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      executionMode: 'agent',
      silentWhenIdle: false,
      hasWebhook: false,
      hasPreRunHook: false,
      nextFireAt: null,
      lastFiredAt: now - 5 * DAY,
      lastFinishedAt: now - 5 * DAY + 95_000,
      expireAt: null,
      createdAt: now - 20 * DAY,
      updatedAt: now - 2 * DAY,
      running: false,
      unreadCount: 0,
      unreadFailedCount: 0,
      latestRunStatus: 'success',
      latestRunAt: now - 5 * DAY,
      latestRunSessionId: null,
      latestRunThreadId: null,
      recentRuns: sch3Runs.map((r) => ({
        id: r.id,
        status: r.status,
        firedAt: r.firedAt,
        finishedAt: r.finishedAt,
        sessionId: r.sessionId,
        threadId: r.threadId,
        readAt: r.readAt,
      })),
    },
  ];

  return { schedules: sortUnifiedSchedules(schedules), runsByScheduleId };
}

export class DemoNaraRuntime {
  private readonly scenario: DemoScenario;
  private region: AuthRegion = 'global';
  private authenticated: boolean;
  private readonly runners: RunnerDevice[];
  private readonly records: Map<string, DemoThreadRecord>;
  private readonly orcaWorkersByLead: Map<string, OrcaTeamWorker[]>;
  private readonly logs: LogEntry[];
  private schedules: UnifiedSchedule[];
  private readonly runsByScheduleId: Map<string, ScheduleRunEntry[]>;
  private readonly listeners = new Set<(event: NaraRuntimeEvent) => void>();
  private readonly activeTimers = new Map<string, number[]>();
  private readonly liveThreads = new ThreadLiveStateStore();
  private readonly tabLeader: TabConnectionLeader;
  private readonly tabHub: TabSyncHub<NaraRuntimeEvent>;
  private mirroredPendingCreations: Record<string, PendingThreadCreation> = {};
  private bootstrapped = false;
  private nextSeq = 1;
  private readonly backgroundCommandsByThread = new Map<string, Array<Record<string, unknown>>>([
    [
      'runner-studio::sess-stream',
      [
        {
          taskId: 'demo-bg-dev',
          taskType: 'local_bash',
          provider: 'claude-code',
          backgroundCommandKind: 'service',
          title: 'Nara dev server',
          toolUseId: 'demo-bg-dev',
        },
        {
          taskId: 'demo-bg-watch',
          taskType: 'local_bash',
          provider: 'claude-code',
          backgroundCommandKind: 'work',
          toolUseId: 'demo-bg-watch',
        },
      ],
    ],
  ]);

  constructor(scenario: DemoScenario) {
    this.scenario = scenario;
    this.authenticated = scenario !== 'login';
    const now = Date.now();
    const seed = buildDemoSeed(scenario, now);
    this.runners = seed.runners;
    this.records = seed.records;
    this.orcaWorkersByLead = seed.orcaWorkersByLead;
    this.logs = seed.logs;
    const schedSeed = buildDemoSchedules(scenario, now);
    this.schedules = schedSeed.schedules;
    this.runsByScheduleId = schedSeed.runsByScheduleId;
    if (typeof window !== 'undefined') {
      void this.loadInputProjectionNormalizer().catch(() => undefined);
    }

    this.tabLeader = new TabConnectionLeader({
      buildVersion: getCurrentBuildVersion(),
      channelName: `nara_demo_leader_${scenario}_v1`,
      storageKey: `nara_demo_lease_${scenario}_v1`,
      lockName: `nara_demo_lock_${scenario}_v1`,
    });
    this.tabHub = new TabSyncHub<NaraRuntimeEvent>({
      leader: this.tabLeader,
      channelName: `nara_demo_hub_${scenario}_v1`,
      handleRpc: (method, args, ctx) => this.handleHubRpc(method, args, ctx),
      onRemoteEvent: (event) => this.handleRemoteHubEvent(event),
      onLeaderReady: () => {
        if (!this.isFollowerProxy()) return;
        void this.syncFromLeader('leader-ready');
      },
      onThreadSubscriptionDiff: ({ removed }) => {
        for (const threadId of removed) {
          this.clearThreadTimers(threadId);
        }
      },
    });
    this.tabLeader.onChange((leadership) => {
      this.emitLocal({ type: 'tab-leadership', data: leadership });
      if (leadership === 'leader') {
        this.tabHub.announceLeaderReady();
      }
    });
  }

  private isFollowerProxy(): boolean {
    return this.tabLeader.getState() === 'standby' && this.tabHub.hasChannel();
  }

  private emitLocal(event: NaraRuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors in dev fixture runtime.
      }
    }
  }

  private emitLiveSnapshot(snap: ThreadLiveSnapshot): void {
    this.emitLocal({ type: 'thread-live-state', data: snap });
    if (this.tabLeader.getState() === 'leader') {
      this.tabHub.broadcastEvent({ type: 'thread-live-state', data: snap });
    }
  }

  private inputProjectionNormalizer: ((raw: unknown) => ThreadInputProjection | null) | null = null;

  private loadInputProjectionNormalizer(): Promise<(raw: unknown) => ThreadInputProjection | null> {
    if (this.inputProjectionNormalizer) return Promise.resolve(this.inputProjectionNormalizer);
    return import('../net/browserRuntime').then(({ normalizeInputProjection }) => {
      this.inputProjectionNormalizer = normalizeInputProjection;
      return normalizeInputProjection;
    });
  }

  private applyInputProjectionPush(deviceId: string, payload: unknown): void {
    const sessionId =
      payload && typeof payload === 'object' ? (payload as { sessionId?: unknown }).sessionId : null;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const threadId = `${deviceId}::${sessionId}`;
    const apply = (normalize: (raw: unknown) => ThreadInputProjection | null) => {
      const snap = this.liveThreads.applyInputProjection(threadId, normalize(payload));
      if (!snap) return;
      const rec = this.records.get(threadId);
      if (rec) rec.inputProjection = payload as Record<string, unknown>;
      this.emitLiveSnapshot(snap);
    };
    if (this.inputProjectionNormalizer) apply(this.inputProjectionNormalizer);
    else void this.loadInputProjectionNormalizer().then(apply);
  }

  private emit(event: NaraRuntimeEvent): void {
    if (event.type === 'remote-push' && event.data && typeof event.data === 'object') {
      const push = event.data as { deviceId: string; channel: string; payload: unknown };
      if (push.channel === 'maker:input:projection') {
        this.applyInputProjectionPush(push.deviceId, push.payload);
      } else {
        const snap = this.liveThreads.applyRemotePush(push.deviceId, push.channel, push.payload);
        if (snap) this.emitLiveSnapshot(snap);
      }
    }
    this.emitLocal(event);
    if (
      this.tabLeader.getState() === 'leader' &&
      event.type !== 'tab-leadership' &&
      event.type !== 'cache-hydrated'
    ) {
      this.tabHub.broadcastEvent(event);
    }
  }

  private handleRemoteHubEvent(ev: NaraRuntimeEvent): void {
    if (ev.type === 'thread-live-state') {
      this.liveThreads.applySnapshot(ev.data);
    } else if (ev.type === 'pending-creations') {
      if (ev.data.senderTabId === this.tabLeader.tabId) return;
      if (ev.data.snapshot) {
        this.mirroredPendingCreations = { ...ev.data.snapshot };
      } else if (ev.data.patch) {
        const next = { ...this.mirroredPendingCreations };
        for (const [id, entry] of Object.entries(ev.data.patch)) {
          if (entry === null) delete next[id];
          else next[id] = entry;
        }
        this.mirroredPendingCreations = next;
      }
    } else if (ev.type === 'auth') {
      this.authenticated = ev.data.authenticated;
      this.region = ev.data.region;
    } else if (ev.type === 'runner-removed') {
      this.forgetRunner(ev.data.deviceId);
    } else if (ev.type === 'runner-renamed') {
      const target = this.runners.find((r) => r.deviceId === ev.data.deviceId);
      if (target) target.name = ev.data.name;
      for (const rec of this.records.values()) {
        if (rec.thread.executorId === ev.data.deviceId) {
          rec.thread.executorName = ev.data.name;
        }
      }
    } else if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
      const push = ev.data as { deviceId: string; channel: string; payload: unknown };
      if (
        push.channel === 'local-db:messages:created' &&
        push.payload &&
        typeof push.payload === 'object'
      ) {
        const p = push.payload as { sessionId?: string; message?: RawMessage };
        if (p.sessionId && p.message) {
          const rec = this.records.get(`${push.deviceId}::${p.sessionId}`);
          if (rec) {
            const dup = rec.messages.some(
              (m) =>
                (m.id && m.id === p.message!.id) ||
                (m.clientId && m.clientId === p.message!.clientId),
            );
            if (!dup) rec.messages.push(p.message);
          }
        }
      }
    } else if (ev.type === 'threads-changed') {
      // Keep demo records synced for seamless leader failover.
      void this.syncDemoRecordsFromLeader();
    }
    this.emitLocal(ev);
  }

  private async syncDemoRecordsFromLeader(): Promise<void> {
    if (!this.isFollowerProxy()) return;
    try {
      const records = await this.tabHub.callRpc<Array<[string, DemoThreadRecord]>>(
        'getDemoRecords',
        [],
      );
      if (Array.isArray(records)) {
        this.records.clear();
        for (const [id, rec] of records) {
          this.records.set(id, rec);
        }
      }
    } catch {
      // ignore transient sync failure
    }
  }

  private async syncFromLeader(reason: string): Promise<AppStateResponse | null> {
    if (!this.isFollowerProxy()) return null;
    try {
      const full = await this.tabHub.callRpc<{
        state: AppStateResponse;
        liveSnapshots: ThreadLiveSnapshot[];
        pendingCreations: Record<string, PendingThreadCreation>;
        records?: Array<[string, DemoThreadRecord]>;
        runners?: RunnerDevice[];
      }>('getFullSyncState', []);
      this.authenticated = full.state.auth.authenticated;
      this.region = full.state.auth.region;
      if (Array.isArray(full.records)) {
        this.records.clear();
        for (const [id, rec] of full.records) {
          this.records.set(id, rec);
        }
      }
      if (Array.isArray(full.runners)) {
        this.runners.splice(0, this.runners.length, ...full.runners);
      }
      this.liveThreads.hydrateAll(full.liveSnapshots ?? []);
      this.mirroredPendingCreations = { ...(full.pendingCreations ?? {}) };
      this.emitLocal({ type: 'auth', data: full.state.auth });
      this.emitLocal({ type: 'status', data: full.state.controller });
      this.emitLocal({
        type: 'pending-creations',
        data: { senderTabId: '__leader-sync__', snapshot: { ...this.mirroredPendingCreations } },
      });
      this.emitLocal({ type: 'threads-changed', data: { reason } });
      return full.state;
    } catch {
      return null;
    }
  }

  private async handleHubRpc(
    method: string,
    args: unknown[],
    ctx: { fromTabId: string; signal: AbortSignal; onProgress: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<unknown> {
    switch (method) {
      case 'getFullSyncState':
        return {
          state: {
            auth: this.buildAuthState(),
            controller: this.buildControllerStatus(),
            credentialStorageMode: 'memory' as const,
            endpoints: {
              region: this.region,
              authApiBaseUrl: this.region === 'cn' ? 'https://auth.cindy.com.cn' : 'https://auth.cindy.app',
              agentNetApiBaseUrl: this.region === 'cn' ? 'https://agent-net.cindy.com.cn' : 'https://agent-net.cindy.app',
              deviceLinkApiBaseUrl: this.region === 'cn' ? 'https://device-link.cindy.com.cn' : 'https://device-link.cindy.app',
            },
          },
          liveSnapshots: this.liveThreads.exportAll(),
          pendingCreations: { ...this.mirroredPendingCreations },
          records: [...this.records.entries()],
          runners: this.runners.map((r) => ({ ...r })),
        };
      case 'getDemoRecords':
        return [...this.records.entries()];
      case 'getThreadInputProjection':
        return this.getThreadInputProjection(args[0] as string);
      case 'mutateUnsentInput':
        return this.mutateUnsentInput(args[0] as string, args[1] as UnsentInputMutation);
      case 'moveQueuedInput':
        return this.moveQueuedInput(
          args[0] as string,
          args[1] as string,
          args[2] as string,
          args[3] as QueuedInputMoveDirection,
        );
      case 'listThreads':
        return this.listThreads(
          args[0] as 'active' | 'archived' | undefined,
          args[1] as number | undefined,
          args[2] as string | null | undefined,
          args[3] as boolean | undefined,
        );
      case 'createThread':
        return this.createThread(args[0] as CreateThreadPayload);
      case 'getThreadMessages':
        return this.getThreadMessages(args[0] as string, args[1] as number | undefined);
      case 'loadOlderThreadMessages':
        return this.loadOlderThreadMessages(
          args[0] as string,
          (args[1] ?? {}) as Parameters<DemoNaraRuntime['loadOlderThreadMessages']>[1],
        );
      case 'loadThreadWorkDetails': {
        const rpcOpts = args[2] as { after?: string } | undefined;
        return this.loadThreadWorkDetails(
          args[0] as string,
          args[1] as { firstMessageId?: string; lastMessageId?: string },
          { signal: ctx.signal, ...(rpcOpts?.after ? { after: rpcOpts.after } : {}) },
        );
      }
      case 'subscribeThreadForPeer': {
        const threadId = args[0] as string;
        await this.ensureDemoThreadSubscribed(threadId);
        return { liveSnapshot: this.liveThreads.getSnapshot(threadId) };
      }
      case 'sendMessage':
        return this.sendMessage(
          args[0] as string,
          args[1] as string,
          args[2] as 'send' | 'steer' | 'enqueue' | undefined,
          args[3] as readonly NaraSerializedAttachment[] | undefined,
          args[4] as { clientId?: string } | undefined,
        );
      case 'abortThread':
        return this.abortThread(args[0] as string);
      case 'archiveThread':
        return this.archiveThread(
          args[0] as string,
          args[1] as 'active' | 'archived' | undefined,
          args[2] as { discardWorktreeChanges?: true } | undefined,
        );
      case 'patchThreadMeta':
        return this.patchThreadMeta(args[0] as string, args[1] as ThreadMetaPatch);
      case 'clearThreadAttention':
        return this.clearThreadAttention(args[0] as string);
      case 'deleteThread':
        return this.deleteThread(
          args[0] as string,
          args[1] as { deleteTarget?: SessionDeleteTarget } | undefined,
        );
      case 'forkThread':
        return this.forkThread(
          args[0] as string,
          args[1] as { messageClientId?: string; requestId?: string } | undefined,
        );
      case 'deleteMessage':
        return this.deleteMessage(args[0] as string, args[1] as string);
      case 'getMessagesAroundClientId':
        return this.getMessagesAroundClientId(
          args[0] as string,
          args[1] as string,
          args[2] as number | undefined,
        );
      case 'regenerateThreadTitle':
        return this.regenerateThreadTitle(args[0] as string);
      case 'getWorktreeRemovalPreview':
        return this.getWorktreeRemovalPreview(args[0] as string);
      case 'executeTaskTags':
        return this.executeTaskTags(args[0] as string, args[1] as TaskTagRequest);
      case 'moveThreadToProject':
        return this.moveThreadToProject(args[0] as string, args[1] as string | null);
      case 'getRunnerProjects':
        return this.getRunnerProjects(args[0] as string);
      case 'invokeSharedTaskHost':
        return this.invokeSharedTaskHost(args[0] as string, args[1] as SharedTaskHostCommand);
      case 'remoteDesktopRequest':
        return this.remoteDesktopRequest(args[0] as string, args[1] as RemoteDesktopRequest);
      case 'navigateDeviceSettings':
        return this.navigateDeviceSettings(args[0] as SettingsNavigationTarget);
      case 'manageDevice':
        return this.manageDevice(args[0] as string, args[1] as DeviceManageCommand);
      case 'listRunners':
        return this.listRunners();
      case 'renameRunner':
        return this.renameRunner(args[0] as string, args[1] as string);
      case 'deleteRunner':
        return this.deleteRunner(args[0] as string, args[1] as { region: string; userId: string } | undefined);
      case 'rejoinDevice':
        return this.rejoinDevice();
      case 'getRunnerMeta':
        return this.getRunnerMeta(args[0] as string, args[1] as { onlyStale?: boolean } | undefined);
      case 'getRunnerProjectAliases':
        return this.getRunnerProjectAliases(args[0] as string);
      case 'getRunnerProjectCatalog':
        return this.getRunnerProjectCatalog(args[0] as string);
      case 'saveRunnerProject':
        return this.saveRunnerProject(args[0] as string, args[1] as SaveRunnerProjectInput);
      case 'removeRunnerProject':
        return this.removeRunnerProject(args[0] as string, args[1] as string);
      case 'listRunnerDirectory':
        return this.listRunnerDirectory(args[0] as string, args[1] as string);
      case 'createRunnerDirectory':
        return this.createRunnerDirectory(args[0] as string, args[1] as string);
      case 'getRunnerProjectIconImage':
        return this.getRunnerProjectIconImage(args[0] as string, args[1] as string);
      case 'getRunnerProjectOrder':
        return this.getRunnerProjectOrder(args[0] as string);
      case 'resolveInteraction':
        return this.resolveInteraction(args[0] as string, args[1] as string, args[2]);
      case 'getThreadModelSwitchIntent':
        return this.getThreadModelSwitchIntent(args[0] as string);
      case 'switchThreadModel':
        return this.switchThreadModel(
          args[0] as string,
          args[1] as SwitchThreadModelPayload,
          args[2] as {
            current?: ThreadModelRoute;
            pendingIntent?: ThreadModelSwitchIntent | null;
          } | undefined,
        );
      case 'setThreadPermissionMode':
        return this.setThreadPermissionMode(args[0] as string, args[1] as string);
      case 'uploadAttachment':
        return this.uploadAttachment(args[0] as string, args[1] as File, {
          signal: ctx.signal,
          onProgress: ctx.onProgress,
        });
      case 'logout':
        return this.logout();
      case 'startSocial':
        return this.startSocial(args[0] as SocialProvider);
      case 'publishPendingCreationsPatch': {
        const patch = args[0] as Record<string, PendingThreadCreation | null>;
        const senderTabId = (args[1] as string) || ctx.fromTabId;
        const next = { ...this.mirroredPendingCreations };
        for (const [id, entry] of Object.entries(patch)) {
          if (entry === null) delete next[id];
          else next[id] = entry;
        }
        this.mirroredPendingCreations = next;
        const ev: NaraRuntimeEvent = {
          type: 'pending-creations',
          data: { senderTabId, patch },
        };
        if (senderTabId !== this.tabLeader.tabId) this.emitLocal(ev);
        this.tabHub.broadcastEvent(ev);
        return { ok: true };
      }
      default:
        return null;
    }
  }

  peekThreadLiveState(threadId: string): ThreadLiveSnapshot | null {
    return this.liveThreads.getSnapshot(threadId);
  }

  peekPendingCreations(): Record<string, PendingThreadCreation> {
    return { ...this.mirroredPendingCreations };
  }

  publishPendingCreationsPatch(patch: Record<string, PendingThreadCreation | null>): void {
    if (Object.keys(patch).length === 0) return;
    if (this.isFollowerProxy()) {
      void this.tabHub
        .callRpc('publishPendingCreationsPatch', [patch, this.tabLeader.tabId])
        .catch(() => undefined);
      return;
    }
    const next = { ...this.mirroredPendingCreations };
    for (const [id, entry] of Object.entries(patch)) {
      if (entry === null) delete next[id];
      else next[id] = entry;
    }
    this.mirroredPendingCreations = next;
    this.tabHub.broadcastEvent({
      type: 'pending-creations',
      data: { senderTabId: this.tabLeader.tabId, patch },
    });
  }

  dispose(): void {
    for (const id of [...this.activeTimers.keys()]) {
      this.clearThreadTimers(id);
    }
    this.tabHub.dispose();
    this.tabLeader.dispose();
  }

  private clearThreadTimers(threadId: string): void {
    const timers = this.activeTimers.get(threadId);
    if (!timers) return;
    for (const id of timers) clearTimeout(id);
    this.activeTimers.delete(threadId);
  }

  private buildAuthState(): AuthState {
    return {
      authenticated: this.authenticated,
      region: this.region,
      deviceId: 'demo-web-device-01',
      deviceName: `Cindy Web (Demo · ${this.scenario})`,
      user: this.authenticated
        ? {
            id: 'demo-user-01',
            displayName: 'Alex Chen',
            email: 'alex@example.com',
            kind: 'personal',
            orgId: null,
            orgName: `Demo Mode (${this.scenario})`,
            role: 'owner',
          }
        : null,
      error: null,
    };
  }

  private buildControllerStatus(): ControllerStatus {
    const offline = this.scenario === 'offline' || !this.authenticated;
    return {
      status: !this.authenticated ? 'offline' : offline ? 'reconnecting' : 'online',
      primaryEncrypted: !offline,
      agentNetActive: !offline,
      issue:
        this.scenario === 'offline' && this.authenticated
          ? {
              kind: 'relay_unreachable',
              detail: 'Simulated offline state (?demo=offline): waiting for relay reconnect.',
            }
          : null,
      linkedDeviceIds: this.runners.filter((r) => r.linked).map((r) => r.deviceId),
      recentLogs: [...this.logs],
    };
  }

  async bootstrap(): Promise<AppStateResponse> {
    if (!this.bootstrapped) {
      this.bootstrapped = true;
      this.tabLeader.start();
      this.tabHub.start();
      const leadership = await this.tabLeader.waitForInitialElection();
      this.emitLocal({ type: 'tab-leadership', data: leadership });
      if (leadership === 'standby' && this.tabHub.hasChannel()) {
        const synced = await this.syncFromLeader('bootstrap');
        if (synced) return synced;
      } else {
        this.tabHub.announceLeaderReady();
      }
    }
    return {
      auth: this.buildAuthState(),
      controller: this.buildControllerStatus(),
      credentialStorageMode: 'memory',
      endpoints: {
        region: this.region,
        authApiBaseUrl: this.region === 'cn' ? 'https://auth.cindy.com.cn' : 'https://auth.cindy.app',
        agentNetApiBaseUrl: this.region === 'cn' ? 'https://agent-net.cindy.com.cn' : 'https://agent-net.cindy.app',
        deviceLinkApiBaseUrl: this.region === 'cn' ? 'https://device-link.cindy.com.cn' : 'https://device-link.cindy.app',
      },
    };
  }

  async setRegion(
    region: AuthRegion,
    _opts?: { skipSessionRestore?: boolean },
  ): Promise<AppStateResponse> {
    this.region = region;
    return this.bootstrap();
  }

  async getProviders(): Promise<ProviderConfig> {
    return {
      region: this.region,
      attribution: this.region === 'cn' ? 'phone' : 'email',
      email: this.region !== 'cn',
      phone: this.region === 'cn',
      social: this.region === 'cn' ? ['wechat', 'apple'] : ['google', 'apple'],
    };
  }

  async startSocial(_provider: SocialProvider): Promise<PendingSsoLogin> {
    this.authenticated = true;
    this.emit({ type: 'auth', data: this.buildAuthState() });
    return {
      loginId: 'demo-login',
      org: 'demo',
      orgName: 'Demo',
      connectionId: 'demo',
      connectionName: 'Demo',
      authorizeUrl: '',
      status: 'ok',
    };
  }

  async requestCode(): Promise<void> {
    // No-op in demo mode.
  }

  async verifyCode(): Promise<PendingSsoLogin> {
    return this.startSocial('google');
  }

  async discoverSso(org: string): Promise<SsoDiscovery> {
    return {
      region: this.region,
      orgName: org || 'Demo Org',
      connections: [{ connectionId: 'demo-oidc', connectionName: 'Demo OIDC', protocol: 'oidc' }],
    };
  }

  async startSso(
    org: string,
    _connectionId?: string,
    _discovery?: SsoDiscovery,
  ): Promise<PendingSsoLogin> {
    return {
      ...(await this.startSocial('google')),
      org,
      orgName: org || 'Demo Org',
    };
  }

  async getSsoStatus(loginId: string): Promise<PendingSsoLogin> {
    return {
      loginId,
      org: 'demo',
      orgName: 'Demo',
      connectionId: 'demo',
      connectionName: 'Demo',
      authorizeUrl: '',
      status: 'ok',
    };
  }

  async selectAccount(loginId: string): Promise<PendingSsoLogin> {
    return this.getSsoStatus(loginId);
  }

  async requestSsoCode(): Promise<void> {
    // No-op in demo mode.
  }

  async verifySsoCode(loginId: string): Promise<PendingSsoLogin> {
    return this.getSsoStatus(loginId);
  }

  async logout(): Promise<void> {
    this.authenticated = false;
    this.emit({ type: 'auth', data: this.buildAuthState() });
  }

  private buildThreadsSnapshotSync(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
  ): ThreadsResponse {
    const all = Array.from(this.records.values())
      .map((r) => ({
        ...r.thread,
        projectIcon: this.demoProjectsOf(r.thread.executorId).icons.get(r.thread.projectDir ?? '') ?? null,
      }))
      .filter((t) => t.status === status)
      .filter((t) => !executorId || t.executorId === executorId)
      .sort(compareThreadsByRecency)
      .slice(0, limit);

    const studioName =
      this.runners.find((r) => r.deviceId === 'runner-studio')?.name ?? 'MacBook Pro · Studio';
    const buddies: BuddyProfile[] =
      this.scenario === 'empty' || this.scenario === 'login'
        ? []
        : [
            {
              id: 'runner-studio::bot-cindy',
              botId: 'bot-cindy',
              executorId: 'runner-studio',
              executorName: studioName,
              executorOnline: this.scenario !== 'offline',
              name: 'Cindy',
              description: 'Personal AI Buddy',
              avatar: '✨',
              avatarColor: '#6366f1',
              status: 'active',
              canonicalSessionId: 'sess-buddy-cindy-main',
              canonicalThreadId: 'runner-studio::sess-buddy-cindy-main',
              sessionIds: ['sess-buddy-cindy-main', 'sess-buddy-cindy-routine'],
              lastActivityAt:
                this.records.get('runner-studio::sess-buddy-cindy-main')?.thread.updatedAt ?? Date.now(),
              running: false,
              needsYou: false,
            },
            {
              id: 'runner-studio::bot-clara',
              botId: 'bot-clara',
              executorId: 'runner-studio',
              executorName: studioName,
              executorOnline: this.scenario !== 'offline',
              name: 'Clara',
              description: 'Finance & Ops Buddy',
              avatar: '🦉',
              avatarColor: '#0f766e',
              status: 'active',
              canonicalSessionId: 'sess-buddy-clara-main',
              canonicalThreadId: 'runner-studio::sess-buddy-clara-main',
              sessionIds: ['sess-buddy-clara-main'],
              lastActivityAt:
                this.records.get('runner-studio::sess-buddy-clara-main')?.thread.updatedAt ?? Date.now() - 9 * HOUR,
              running: false,
              needsYou: false,
            },
          ];

    return {
      threads: all,
      buddies: buddies.filter((b) => this.runners.some((r) => r.deviceId === b.executorId)),
      counts: {
        total: all.length,
        running: all.filter((t) => t.running).length,
        needsYou: all.filter((t) => t.needsYou).length,
      },
      runners: this.runners.map((r) => ({ ...r })),
      directoryConfirmed: this.scenario !== 'offline',
      directoryComplete: this.scenario !== 'offline',
      errors:
        this.scenario === 'offline'
          ? [{ executorId: 'runner-studio', executorName: 'MacBook Pro · Studio', error: 'Runner offline' }]
          : [],
    };
  }

  async listThreads(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
    force = false,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<ThreadsResponse>('listThreads', [
        status,
        limit,
        executorId,
        force,
        onlyRunnerIds ?? null,
      ]);
    }
    return this.buildThreadsSnapshotSync(status, limit, executorId);
  }

  async createThread(
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('createThread', [payload]);
    }
    const runner = this.runners.find((r) => r.deviceId === payload.executorId) ?? this.runners[0];
    const sessionId = payload.sessionId?.trim() || `sess-demo-${this.nextSeq++}`;
    const threadId = `${runner.deviceId}::${sessionId}`;
    const now = Date.now();
    const workingDir = payload.workingDir?.trim() || '/workspace/cindy';
    const projectName = workingDir.split(/[\\/]/).filter(Boolean).pop() ?? 'cindy';
    const prompt = payload.prompt?.trim() ?? '';
    const attachments = payload.attachments ? [...payload.attachments] : [];
    const displayPrompt =
      prompt && payload.slashCommandRanges?.length
        ? projectSlashCommandsInText(prompt, payload.slashCommandRanges)
        : prompt;
    const fallbackTitle = displayPrompt || attachments[0]?.name || 'New demo thread';
    const persistedContent = stringifyPersistedUserContent(
      prompt,
      attachments,
      payload.slashCommandRanges,
    );

    const rec: DemoThreadRecord = {
      thread: {
        id: threadId,
        sessionId,
        executorId: runner.deviceId,
        executorName: runner.name,
        executorOnline: runner.online,
        title: fallbackTitle.slice(0, 64),
        preview: fallbackTitle.slice(0, 140),
        workingDir,
        projectDir: workingDir,
        projectName,
        agentKind: payload.agentKind || 'claude-code',
        model: payload.model || 'claude-sonnet-4-5',
        ...(payload.providerId ? { providerId: payload.providerId } : {}),
        ...(payload.agentDeviceId ? { agentDeviceId: payload.agentDeviceId } : {}),
        ...(payload.effort ? { effort: payload.effort } : {}),
        ...(payload.fastMode !== undefined ? { fastMode: payload.fastMode } : {}),
        ...(payload.permissionMode ? { permissionMode: payload.permissionMode } : {}),
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: [
        {
          id: `msg-user-${this.nextSeq++}`,
          ...(payload.clientId ? { clientId: payload.clientId } : {}),
          role: 'user',
          content: persistedContent,
          createdAt: now,
        },
        {
          id: `msg-asst-${this.nextSeq++}`,
          role: 'assistant',
          content: `已在 **Demo 模式** 下创建会话 \`${sessionId}\`（目录：\`${workingDir}\`，引擎：\`${payload.agentKind || 'claude-code'}\`${attachments.length > 0 ? `，附件：${attachments.length} 个` : ''}）。你可以继续发送消息体验流式输出效果。`,
          createdAt: now + 500,
        },
      ],
      pendingInteractions: [],
      inTurn: false,
    };

    this.records.set(threadId, rec);
    this.emit({ type: 'threads-changed', data: { reason: 'create-thread', threadId } });
    return { threadId, executorId: runner.deviceId, sessionId };
  }

  private formatDemoMessages(rec: DemoThreadRecord): RawMessage[] {
    return rec.messages.map((msg, idx) => ({
      ...msg,
      rowid: idx + 1,
      createdAt:
        typeof msg.createdAt === 'number'
          ? new Date(msg.createdAt).toISOString()
          : msg.createdAt,
    }));
  }

  private buildThreadMessagesSnapshot(threadId: string, limit = 80): ThreadMessagesResponse | null {
    const rec = this.records.get(threadId);
    if (!rec) return null;
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const all = this.formatDemoMessages(rec);
    const hasMoreOlder = all.length > safeLimit;
    const page = hasMoreOlder ? all.slice(all.length - safeLimit) : all;
    return {
      threadId: rec.thread.id,
      executorId: rec.thread.executorId,
      sessionId: rec.thread.sessionId,
      session: {
        id: rec.thread.sessionId,
        title: rec.thread.title,
        workingDir: rec.thread.workingDir,
        agentKind: rec.thread.agentKind,
        model: rec.thread.model,
        providerId: rec.thread.providerId ?? null,
        agentDeviceId: rec.thread.agentDeviceId ?? null,
        effort: rec.thread.effort ?? null,
        fastMode: rec.thread.fastMode ?? false,
        createdAt: new Date(rec.thread.createdAt).toISOString(),
        ...(rec.thread.source ? { source: rec.thread.source } : {}),
        ...(rec.thread.sideChatPromoted ? { sideChatPromoted: true } : {}),
      },
      // Mirror Cindy Desktop/Host `local-db:messages:list`: newest-first with ISO-8601 `createdAt` + `rowid`.
      messages: [...page].reverse(),
      pendingInteractions: [...rec.pendingInteractions],
      inTurn: rec.inTurn,
      hasMoreOlder,
    };
  }

  async getThreadMessages(threadId: string, limit = 80): Promise<ThreadMessagesResponse> {
    if (this.isFollowerProxy()) {
      const snap = await this.tabHub.callRpc<ThreadMessagesResponse>('getThreadMessages', [threadId, limit]);
      this.liveThreads.applyMessagesResponse(threadId, snap);
      return snap;
    }
    const snap = this.buildThreadMessagesSnapshot(threadId, limit);
    if (!snap) {
      throw new Error(`Demo thread not found: ${threadId}`);
    }
    this.liveThreads.applyMessagesResponse(threadId, snap);
    return snap;
  }

  async loadThreadWorkDetails(
    threadId: string,
    ref: { firstMessageId?: string; lastMessageId?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: string | null }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc(
        'loadThreadWorkDetails',
        [threadId, ref, opts?.after ? { after: opts.after } : undefined],
        { signal: opts?.signal },
      );
    }
    const rec = this.records.get(threadId);
    if (!rec) return { messages: [], complete: true, nextCursor: null };
    const all = this.formatDemoMessages(rec);
    const startIdx = ref.firstMessageId ? all.findIndex((m) => m.id === ref.firstMessageId) : -1;
    const endIdx = ref.lastMessageId ? all.findIndex((m) => m.id === ref.lastMessageId) : -1;
    if (startIdx >= 0 && endIdx >= startIdx) {
      return { messages: all.slice(startIdx, endIdx + 1), complete: true, nextCursor: null };
    }
    return { messages: [], complete: true, nextCursor: null };
  }

  async loadOlderThreadMessages(
    threadId: string,
    opts: {
      beforeId?: string;
      beforeTs?: number;
      beforeRowid?: number;
      limit?: number;
      clearedAt?: number | null;
      cacheOnly?: boolean;
    },
  ): Promise<{
    threadId: string;
    messages: RawMessage[];
    hasMoreOlder: boolean;
    source: 'cache' | 'remote';
  }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('loadOlderThreadMessages', [threadId, opts]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      return { threadId, messages: [], hasMoreOlder: false, source: 'remote' };
    }
    if (opts.cacheOnly) {
      return { threadId, messages: [], hasMoreOlder: true, source: 'cache' };
    }
    const safeLimit = Math.min(Math.max(1, opts.limit ?? 80), 100);
    const all = this.formatDemoMessages(rec);
    let endIdx = all.length;
    if (opts.beforeId) {
      const idx = all.findIndex((m) => m.id === opts.beforeId);
      if (idx >= 0) endIdx = idx;
      else return { threadId, messages: [], hasMoreOlder: false, source: 'remote' };
    } else if (typeof opts.beforeTs === 'number') {
      endIdx = all.findIndex((m) => {
        const ts = typeof m.createdAt === 'string' ? Date.parse(m.createdAt) : Number(m.createdAt);
        return Number.isFinite(ts) && ts >= opts.beforeTs!;
      });
      if (endIdx < 0) endIdx = all.length;
    }
    const startIdx = Math.max(0, endIdx - safeLimit);
    return {
      threadId,
      messages: all.slice(startIdx, endIdx),
      hasMoreOlder: startIdx > 0,
      source: 'remote',
    };
  }

  private async ensureDemoThreadSubscribed(threadId: string): Promise<void> {
    const rec = this.records.get(threadId);
    if (!rec?.inTurn) return;
    if (this.activeTimers.has(threadId)) return;

    const { executorId, sessionId } = rec.thread;
    const persistId = `demo-live-${Date.now()}`;
    const timers: number[] = [];
    this.activeTimers.set(threadId, timers);
    this.scheduleDemoGenerationTicks(rec, timers);
    if (!rec.liveStream) return;

    timers.push(
      window.setTimeout(() => {
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: {
              sessionId,
              persistId,
              event: { type: 'thinking', data: { text: rec.liveStream!.thinking, isFullText: true } },
            },
          },
        });
      }, 150),
    );

    timers.push(
      window.setTimeout(() => {
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: {
              sessionId,
              persistId,
              event: {
                type: 'tool_use',
                data: { name: rec.liveStream!.tool.name, input: rec.liveStream!.tool.input },
              },
            },
          },
        });
      }, 320),
    );

    rec.liveStream.chunks.forEach((chunk, idx) => {
      timers.push(
        window.setTimeout(() => {
          this.emit({
            type: 'remote-push',
            data: {
              deviceId: executorId,
              channel: 'maker:event',
              payload: {
                sessionId,
                persistId,
                event: { type: 'text', data: { text: chunk } },
              },
            },
          });
        }, 500 + idx * 240),
      );
    });

  }

  private scheduleDemoGenerationTicks(rec: DemoThreadRecord, timers: number[]): void {
    const { executorId, sessionId } = rec.thread;
    const startedAt = Date.now();
    let tick = 0;
    let outputTokens = 0;
    const emitTick = () => {
      if (!rec.inTurn) return;
      tick += 1;
      const elapsedMs = Date.now() - startedAt;
      const rate = 42 + 9 * Math.sin(tick / 3) + (tick % 5) * 0.7;
      outputTokens += Math.round(rate);
      this.emit({
        type: 'remote-push',
        data: {
          deviceId: executorId,
          channel: 'maker:event',
          payload: {
            sessionId,
            event: {
              type: 'status',
              data: {
                status: 'Generating...',
                isRunning: true,
                tokenUsage: 18_400 + outputTokens,
                outputTokens,
                generationDurationMs: elapsedMs,
                generationActive: true,
                generationReliable: true,
                tokenSpeed: {
                  rate,
                  average: (outputTokens * 1000) / Math.max(1, elapsedMs),
                  tokens: outputTokens,
                  elapsedMs,
                  streaming: true,
                  measurement: {
                    latest: { kind: 'stream', rate, atMs: elapsedMs, measuredAt: Date.now() },
                    average: (outputTokens * 1000) / Math.max(1, elapsedMs),
                  },
                },
              },
            },
          },
        },
      });
      timers[slot] = window.setTimeout(emitTick, 1000);
    };
    const slot = timers.push(window.setTimeout(emitTick, 600)) - 1;
  }

  async subscribeThread(threadId: string, previousThreadId?: string | null): Promise<void> {
    const { removed } = this.tabHub.setLocalThreadSubscription(threadId, previousThreadId);
    if (this.isFollowerProxy()) {
      const res = await this.tabHub.callRpc<{ liveSnapshot: ThreadLiveSnapshot | null }>(
        'subscribeThreadForPeer',
        [threadId],
      );
      if (res?.liveSnapshot) {
        this.liveThreads.applySnapshot(res.liveSnapshot);
        this.emitLocal({ type: 'thread-live-state', data: res.liveSnapshot });
      }
      return;
    }
    for (const removedId of removed) {
      this.clearThreadTimers(removedId);
    }
    await this.ensureDemoThreadSubscribed(threadId);
  }

  async unsubscribeThread(threadId: string): Promise<void> {
    const { removed } = this.tabHub.removeLocalThreadSubscription(threadId);
    if (this.isFollowerProxy()) return;
    for (const removedId of removed) {
      this.clearThreadTimers(removedId);
    }
  }

  async sendMessage(
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
  ): Promise<null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<null>('sendMessage', [threadId, text, mode, attachments, opts]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return null;
    const now = Date.now();
    const persistedContent = stringifyPersistedUserContent(
      text.trim(),
      attachments,
      opts?.slashCommandRanges,
    );
    const userMsg: RawMessage = {
      id: `msg-user-${this.nextSeq++}`,
      ...(opts?.clientId ? { clientId: opts.clientId } : {}),
      role: 'user',
      content: persistedContent,
      createdAt: now,
    };
    rec.messages.push(userMsg);
    rec.thread.preview = (text.trim() || attachments.map((a) => a.name).join(', ')).slice(0, 140);
    rec.thread.updatedAt = now;
    rec.thread.running = true;
    rec.inTurn = true;

    const { executorId, sessionId } = rec.thread;
    const isoNow = new Date(now).toISOString();
    const appliedIntent = rec.pendingModelIntent ?? null;
    if (appliedIntent) {
      rec.pendingModelIntent = null;
      rec.thread.agentKind =
        appliedIntent.targetAgentKind === 'claude-code' ? 'cc' : appliedIntent.targetAgentKind;
      rec.thread.model = appliedIntent.model;
      rec.thread.providerId = appliedIntent.providerId;
      rec.thread.effort = appliedIntent.effort ?? null;
      rec.thread.fastMode = appliedIntent.fastMode ?? false;
      if (appliedIntent.agentDeviceId !== undefined) {
        rec.thread.agentDeviceId = appliedIntent.agentDeviceId;
      }
    }
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId,
          patch: {
            lastActivityAt: isoNow,
            userSendAt: isoNow,
            updatedAt: isoNow,
            ...(appliedIntent
              ? {
                  agentKind: rec.thread.agentKind,
                  model: rec.thread.model,
                  providerId: rec.thread.providerId ?? null,
                  effort: rec.thread.effort ?? null,
                  fastMode: rec.thread.fastMode ?? false,
                  agentSwitchIntent: null,
                }
              : {}),
          },
        },
      },
    });
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:messages:created',
        payload: { sessionId, message: userMsg },
      },
    });
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:activity',
        payload: { sessionId, phase: 'running' },
      },
    });

    this.clearThreadTimers(threadId);
    if (sessionId === DEMO_WORK_FOLD_SESSION_ID) {
      this.playDemoWorkScript(threadId, rec);
      return null;
    }
    const persistId = `demo-reply-${this.nextSeq++}`;
    const replyChunks = [
      `已收到你的消息（mode: \`${mode}\`）：\n\n> ${text}\n\n`,
      '这是 **Demo 预览模式** 下的模拟流式回复，用来快速验证消息排版、滚动跟随与停止按钮状态。',
    ];
    const timers: number[] = [];

    timers.push(
      window.setTimeout(() => {
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: {
              sessionId,
              persistId,
              event: { type: 'thinking', data: { text: 'Drafting a simulated streaming reply for UI verification…', isFullText: true } },
            },
          },
        });
      }, 120),
    );

    replyChunks.forEach((chunk, idx) => {
      timers.push(
        window.setTimeout(() => {
          this.emit({
            type: 'remote-push',
            data: {
              deviceId: executorId,
              channel: 'maker:event',
              payload: {
                sessionId,
                persistId,
                event: { type: 'text', data: { text: chunk } },
              },
            },
          });
        }, 300 + idx * 280),
      );
    });

    timers.push(
      window.setTimeout(() => {
        const completedAt = Date.now();
        const finalMsg: RawMessage = {
          id: persistId,
          clientId: persistId,
          role: 'assistant',
          content: replyChunks.join(''),
          createdAt: completedAt,
        };
        rec.messages.push(finalMsg);
        rec.thread.running = false;
        rec.thread.updatedAt = completedAt;
        rec.inTurn = false;
        const isoCompleted = new Date(completedAt).toISOString();
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:sessions:patched',
            payload: { sessionId, patch: { lastActivityAt: isoCompleted, updatedAt: isoCompleted } },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:messages:created',
            payload: { sessionId, message: finalMsg },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:sessions:activity',
            payload: { sessionId, phase: 'completed' },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: { sessionId, persistId, event: { type: 'done', data: {} } },
          },
        });
      }, 1050),
    );

    this.activeTimers.set(threadId, timers);
    return null;
  }

  /** Plays a multi-phase run as saved messages arriving one by one, then ends the turn. */
  private playDemoWorkScript(threadId: string, rec: DemoThreadRecord): void {
    const { executorId, sessionId } = rec.thread;
    const { steps, totalMs } = buildDemoWorkScript(String(this.nextSeq++));
    const timers = steps.map((step) =>
      window.setTimeout(() => {
        const message: RawMessage = { ...step.message, createdAt: Date.now() };
        rec.messages.push(message);
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:messages:created',
            payload: { sessionId, message },
          },
        });
      }, step.afterMs),
    );
    timers.push(
      window.setTimeout(() => {
        rec.thread.running = false;
        rec.thread.updatedAt = Date.now();
        rec.inTurn = false;
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:sessions:activity',
            payload: { sessionId, phase: 'completed' },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: { sessionId, event: { type: 'done', data: {} } },
          },
        });
      }, totalMs + 200),
    );
    this.scheduleDemoGenerationTicks(rec, timers);
    this.activeTimers.set(threadId, timers);
  }

  private readonly demoPrReads = new Map<string, number>();

  async getThreadPrStatus(
    threadId: string,
    _skipStatusFor?: readonly string[],
    _signal?: AbortSignal,
  ): Promise<ThreadPrEntry[]> {
    const rec = this.records.get(threadId);
    if (!rec) return [];
    const step = this.demoPrReads.get(threadId) ?? 0;
    this.demoPrReads.set(threadId, step + 1);
    return demoThreadPrEntries(rec.thread.sessionId ?? '', step, Date.now());
  }

  async getPrDetails(
    threadId: string,
    ref: PrIdentity,
    kinds: readonly PrDetailKind[],
    _refresh = false,
    _headSha: string | null = null,
  ): Promise<PrDetails> {
    // Long enough to see the rows being waited for.
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    const read = Math.max(0, (this.demoPrReads.get(threadId) ?? 1) - 1);
    const answers = await Promise.all(
      kinds.map(async (kind) =>
        normalizePrDetail(
          ref,
          kind,
          await readPrDetailRows(async () => demoPrDetailAnswer(ref.prNumber, kind, read, Date.now())),
        ),
      ),
    );
    return Object.assign({}, EMPTY_PR_DETAILS, ...answers) as PrDetails;
  }

  async abortThread(threadId: string): Promise<null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<null>('abortThread', [threadId]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return null;
    this.clearThreadTimers(threadId);
    rec.thread.running = false;
    rec.inTurn = false;
    const { executorId, sessionId } = rec.thread;
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:activity',
        payload: { sessionId, phase: 'completed' },
      },
    });
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: SESSION_SYNC_CHANNEL,
        payload: { sessionId, resyncRequired: true },
      },
    });
    return null;
  }

  async resumeThreadQueue(_threadId: string): Promise<null> {
    return null;
  }

  async getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<ThreadInputProjection | null>('getThreadInputProjection', [threadId]);
    }
    const raw = this.records.get(threadId)?.inputProjection;
    if (!raw) return null;
    return (await this.loadInputProjectionNormalizer())(raw);
  }

  async mutateUnsentInput(
    threadId: string,
    mutation: UnsentInputMutation,
  ): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<ThreadInputProjection | null>('mutateUnsentInput', [
        threadId,
        mutation,
      ]);
    }
    const rec = this.records.get(threadId);
    if (!rec?.inputProjection) return null;
    rec.inputProjection = applyDemoUnsentMutation(rec.inputProjection, mutation);
    const projection = await this.getThreadInputProjection(threadId);
    const snap = this.liveThreads.applyInputProjection(threadId, projection);
    if (snap) this.emit({ type: 'thread-live-state', data: snap });
    this.emit({ type: 'threads-changed', data: { reason: 'unsent-input' } });
    return projection;
  }

  async retryThreadInputError(_threadId: string): Promise<null> {
    return null;
  }

  async clearThreadInputError(_threadId: string): Promise<null> {
    return null;
  }

  async cancelThreadAutoContinue(_threadId: string): Promise<null> {
    return null;
  }

  async moveQueuedInput(
    threadId: string,
    clientId: string,
    anchorId: string,
    direction: QueuedInputMoveDirection,
  ): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<ThreadInputProjection | null>('moveQueuedInput', [
        threadId,
        clientId,
        anchorId,
        direction,
      ]);
    }
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    const rec = this.records.get(threadId);
    if (!rec?.inputProjection) return null;
    const { resolveQueuedInputMoveTarget } = await import('../net/browserRuntime');
    const targetIndex = resolveQueuedInputMoveTarget(rec.inputProjection, clientId, anchorId, direction);
    if (targetIndex !== null) {
      rec.inputProjection = applyDemoQueueMove(rec.inputProjection, clientId, targetIndex);
    }
    const projection = await this.getThreadInputProjection(threadId);
    const snap = this.liveThreads.applyInputProjection(threadId, projection);
    if (snap) this.emit({ type: 'thread-live-state', data: snap });
    if (targetIndex !== null) this.emit({ type: 'threads-changed', data: { reason: 'queue-move' } });
    return projection;
  }

  async removeQueuedInput(_threadId: string, _clientId: string): Promise<null> {
    return null;
  }

  async withdrawQueuedInput(
    _threadId: string,
    _clientId: string,
    _opts?: { hadEditLock?: boolean },
  ): Promise<{ removed: boolean; inputProjection: null }> {
    return { removed: false, inputProjection: null };
  }

  async getQueuedInputReceipt(
    _threadId: string,
    _clientId: string,
    _opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ): Promise<{ state: 'unknown'; inputProjection: null }> {
    return { state: 'unknown', inputProjection: null };
  }

  async setQueuedInputEditLock(
    _threadId: string,
    _clientId: string,
    _locked: boolean,
  ): Promise<null> {
    return null;
  }

  async steerQueuedInput(
    _threadId: string,
    _item: {
      clientId: string;
      text: string;
      files?: readonly unknown[];
      slashCommandRanges?: readonly SlashCommandRange[];
    },
  ): Promise<{ steered: boolean; inputProjection: null }> {
    return { steered: false, inputProjection: null };
  }

  private readonly demoTagsByRunner = new Map<string, TaskTag[]>();
  private readonly demoSharedTasks = new Map<string, { sharedTaskId: string; title: string }>();
  private demoDesktop: {
    lease: string;
    display: { id: string; name: string; width: number; height: number };
    inputs: number;
  } | null = null;

  private ensureDemoTags(executorId: string): TaskTag[] {
    let list = this.demoTagsByRunner.get(executorId);
    if (!list) {
      list = TASK_TAG_PRESETS.map((preset, idx) => ({
        id: preset.id,
        name: preset.name,
        color: preset.color,
        favoriteOrder: idx,
        sortOrder: idx,
        revision: 1,
      }));
      this.demoTagsByRunner.set(executorId, list);
    }
    return list;
  }

  async archiveThread(
    threadId: string,
    status: 'active' | 'archived' = 'archived',
    opts?: { discardWorktreeChanges?: true },
  ): Promise<void> {
    await this.patchThreadMeta(threadId, {
      status,
      ...(opts?.discardWorktreeChanges ? { discardWorktreeChanges: true } : {}),
    });
  }

  async patchThreadMeta(
    threadId: string,
    patch: ThreadMetaPatch,
  ): Promise<Record<string, unknown> | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('patchThreadMeta', [threadId, patch]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return null;
    if (patch.status === 'deleted') {
      this.records.delete(threadId);
      this.emit({ type: 'threads-changed', data: { reason: 'patch-meta', threadId } });
      return { id: rec.thread.sessionId, status: 'deleted' };
    }
    if (patch.status === 'active' || patch.status === 'archived') {
      rec.thread.status = patch.status;
    }
    if (patch.title !== undefined) {
      rec.thread.title = patch.title.trim();
    }
    if (patch.pinnedAt !== undefined) {
      rec.thread.pinnedAt = patch.pinnedAt;
      rec.thread.pinned = patch.pinnedAt !== null;
    }
    if (patch.snoozedUntil !== undefined) {
      rec.thread.snoozedUntil = patch.snoozedUntil;
      rec.thread.snoozedAt = patch.snoozedUntil ? new Date().toISOString() : null;
      rec.thread.waitingOn = patch.snoozedUntil ? 'schedule' : rec.thread.needsYou ? 'user' : 'none';
    }
    this.emit({ type: 'threads-changed', data: { reason: 'patch-meta', threadId } });
    return {
      id: rec.thread.sessionId,
      status: rec.thread.status,
      title: rec.thread.title,
      pinnedAt: rec.thread.pinnedAt ?? null,
      snoozedUntil: rec.thread.snoozedUntil ?? null,
      snoozedAt: rec.thread.snoozedAt ?? null,
    };
  }

  async deleteThread(
    threadId: string,
    opts?: { deleteTarget?: SessionDeleteTarget },
  ): Promise<void> {
    await this.patchThreadMeta(threadId, {
      status: 'deleted',
      ...(opts?.deleteTarget ? { deleteTarget: opts.deleteTarget } : {}),
    });
  }

  async forkThread(
    threadId: string,
    opts?: { messageClientId?: string; requestId?: string },
  ): Promise<ForkThreadResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('forkThread', [threadId, opts]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      throw Object.assign(new Error('Source session not found'), { code: 'NOT_FOUND' });
    }
    let sliceEnd = rec.messages.length;
    if (opts?.messageClientId) {
      const idx = rec.messages.findIndex(
        (m) => m.clientId === opts.messageClientId || m.id === opts.messageClientId,
      );
      if (idx < 0) {
        throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
      }
      const target = rec.messages[idx]!;
      if (target.role === 'user') {
        sliceEnd = idx;
      } else {
        const nextUserIdx = rec.messages.findIndex((m, i) => i > idx && m.role === 'user');
        sliceEnd = nextUserIdx >= 0 ? nextUserIdx : rec.messages.length;
      }
    } else {
      const lastAssistantIdx = [...rec.messages]
        .reverse()
        .findIndex((m) => m.role === 'assistant');
      if (lastAssistantIdx < 0) {
        throw Object.assign(new Error('Wait for the first completed reply'), {
          code: 'NO_PRIOR_ASSISTANT',
        });
      }
    }
    const now = Date.now();
    const newSessionId = `demo-fork-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const newThreadId = `${rec.thread.executorId}::${newSessionId}`;
    const newTitle = rec.thread.title.startsWith('[Fork')
      ? rec.thread.title
      : `[Fork] ${rec.thread.title}`;
    const clonedMessages = rec.messages.slice(0, sliceEnd).map((m, i) => ({
      ...m,
      id: `${newSessionId}-m-${i}`,
      clientId: `${newSessionId}-c-${i}`,
    }));
    this.records.set(newThreadId, {
      thread: {
        ...rec.thread,
        id: newThreadId,
        sessionId: newSessionId,
        title: newTitle,
        status: 'active',
        pinned: false,
        pinnedAt: null,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: clonedMessages,
      pendingInteractions: [],
      inTurn: false,
    });
    this.emit({ type: 'threads-changed', data: { reason: 'fork', threadId: newThreadId } });
    return {
      threadId: newThreadId,
      executorId: rec.thread.executorId,
      sessionId: newSessionId,
      title: newTitle,
      outcome: 'native',
    };
  }

  async deleteMessage(threadId: string, messageClientId: string): Promise<DeleteMessageResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('deleteMessage', [threadId, messageClientId]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
    }
    const idx = rec.messages.findIndex(
      (m) => m.clientId === messageClientId || m.id === messageClientId,
    );
    if (idx < 0) {
      throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
    }
    const target = rec.messages[idx]!;
    const removedIds: string[] = [];
    if (target.role === 'user') {
      const removed = rec.messages.splice(idx, 1);
      for (const m of removed) {
        if (m.clientId) removedIds.push(m.clientId);
      }
    } else {
      let start = idx;
      while (start > 0 && rec.messages[start - 1]?.role !== 'user') start -= 1;
      let end = idx + 1;
      while (end < rec.messages.length && rec.messages[end]?.role !== 'user') end += 1;
      const removed = rec.messages.splice(start, end - start);
      for (const m of removed) {
        if (m.clientId) removedIds.push(m.clientId);
      }
    }
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: rec.thread.executorId,
        channel: 'local-db:messages:deleted',
        payload: { sessionId: rec.thread.sessionId, clientIds: removedIds },
      },
    });
    return {
      sessionId: rec.thread.sessionId,
      clientId: messageClientId,
      deletedClientIds: removedIds.length > 0 ? removedIds : [messageClientId],
    };
  }

  async getMessagesAroundClientId(
    threadId: string,
    messageClientId: string,
    radius = 20,
  ): Promise<RawMessage[]> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getMessagesAroundClientId', [threadId, messageClientId, radius]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return [];
    const idx = rec.messages.findIndex(
      (m) => m.clientId === messageClientId || m.id === messageClientId,
    );
    if (idx < 0) return [];
    const start = Math.max(0, idx - radius);
    const end = Math.min(rec.messages.length, idx + radius + 1);
    return rec.messages.slice(start, end);
  }

  async regenerateThreadTitle(threadId: string): Promise<{ title: string | null }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('regenerateThreadTitle', [threadId]);
    }
    const rec = this.records.get(threadId);
    return { title: rec ? `${rec.thread.title} (AI)` : null };
  }

  async getWorktreeRemovalPreview(threadId: string): Promise<WorktreeRemovalPreflight> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getWorktreeRemovalPreview', [threadId]);
    }
    return 'clean';
  }

  async executeTaskTags(executorId: string, request: TaskTagRequest): Promise<TaskTagResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('executeTaskTags', [executorId, request]);
    }
    const catalog = this.ensureDemoTags(executorId);
    if (request.action === 'create') {
      const next: TaskTag = {
        id: `demo-tag-${Date.now()}`,
        name: request.name.trim(),
        nameCustomized: true,
        color: request.color,
        favoriteOrder: catalog.length,
        sortOrder: catalog.length,
        revision: 1,
      };
      catalog.push(next);
    } else if (request.action === 'update') {
      const idx = catalog.findIndex((t) => t.id === request.tagId);
      if (idx >= 0) {
        catalog[idx] = {
          ...catalog[idx]!,
          ...(request.name !== undefined ? { name: request.name.trim(), nameCustomized: true } : {}),
          ...(request.color !== undefined ? { color: request.color } : {}),
          revision: catalog[idx]!.revision + 1,
        };
      }
    } else if (request.action === 'delete') {
      const idx = catalog.findIndex((t) => t.id === request.tagId);
      if (idx >= 0) catalog.splice(idx, 1);
      for (const rec of this.records.values()) {
        if (rec.thread.executorId === executorId && rec.thread.tags) {
          rec.thread.tags = rec.thread.tags.filter((t) => t.id !== request.tagId);
        }
      }
    } else if (request.action === 'previewDelete') {
      const tag = catalog.find((t) => t.id === request.tagId);
      let count = 0;
      for (const rec of this.records.values()) {
        if (rec.thread.executorId === executorId && rec.thread.tags?.some((t) => t.id === request.tagId)) {
          count += 1;
        }
      }
      return {
        tags: [...catalog],
        sessions: [],
        deletion: tag ? { tagId: tag.id, revision: tag.revision, count } : undefined,
      };
    } else if (request.action === 'attach' || request.action === 'detach') {
      for (const sid of request.sessionIds) {
        const rec = this.records.get(`${executorId}::${sid}`);
        if (!rec) continue;
        const current = new Map((rec.thread.tags ?? []).map((t) => [t.id, t]));
        for (const tagId of request.tagIds) {
          if (request.action === 'attach') {
            const tag = catalog.find((t) => t.id === tagId);
            if (tag) current.set(tag.id, tag);
          } else {
            current.delete(tagId);
          }
        }
        rec.thread.tags = [...current.values()];
      }
    }
    const sessions: Array<{ sessionId: string; tags: TaskTag[] }> = [];
    if ('sessionIds' in request && Array.isArray(request.sessionIds)) {
      for (const sid of request.sessionIds) {
        const rec = this.records.get(`${executorId}::${sid}`);
        sessions.push({ sessionId: sid, tags: [...(rec?.thread.tags ?? [])] });
      }
    }
    this.emit({ type: 'threads-changed', data: { reason: `task-tags:${request.action}` } });
    return { tags: [...catalog], sessions };
  }

  async moveThreadToProject(
    threadId: string,
    workingDir: string | null,
  ): Promise<MovedThreadProjectResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('moveThreadToProject', [threadId, workingDir]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      return {
        workingDir,
        projectDir: workingDir,
        projectName: workingDir ? workingDir.split(/[\\/]/).filter(Boolean).pop() ?? null : null,
        workspaceKind: workingDir ? 'project' : 'dialogue',
      };
    }
    if (rec.thread.running) throw new Error('MIGRATION_PROJECT_RUNNING');
    rec.thread.workingDir = workingDir;
    rec.thread.projectDir = workingDir;
    rec.thread.workspaceKind = workingDir ? 'project' : 'dialogue';
    rec.thread.projectName = workingDir
      ? workingDir.split(/[\\/]/).filter(Boolean).pop() ?? null
      : null;
    this.emit({ type: 'threads-changed', data: { reason: 'move-project', threadId } });
    return {
      workingDir: rec.thread.workingDir,
      projectDir: rec.thread.projectDir,
      projectName: rec.thread.projectName,
      projectIcon: this.demoProjectsOf(rec.thread.executorId).icons.get(workingDir ?? '') ?? null,
      workspaceKind: rec.thread.workspaceKind,
    };
  }

  async getRunnerProjects(deviceId: string): Promise<RunnerProjectOption[]> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getRunnerProjects', [deviceId]);
    }
    const seen = new Map<string, RunnerProjectOption>();
    for (const rec of this.records.values()) {
      if (rec.thread.executorId !== deviceId) continue;
      const dir = rec.thread.projectDir ?? rec.thread.workingDir;
      if (dir && !seen.has(dir)) {
        seen.set(dir, { path: dir, name: rec.thread.projectName || dir.split('/').pop() || dir });
      }
    }
    return [...seen.values()];
  }

  /** Each demo device keeps its own project list and folder tree, so project edits show up. */
  private demoProjects = new Map<string, DemoDeviceProjects>();

  private demoProjectsOf(deviceId: string): DemoDeviceProjects {
    let state = this.demoProjects.get(deviceId);
    if (!state) {
      const day = 86_400_000;
      const listed =
        deviceId === 'runner-linux'
          ? ['/workspace/cindy', '/workspace/runcindy-docs']
          : ['/workspace/cindy', '/workspace/design-system', '/workspace/runcindy-docs'];
      state = {
        directories: listed.map((path, index) => ({ path, lastUsedAt: Date.now() - index * day })),
        folders: new Set([
          ...listed,
          '/workspace/caocao-3d',
          '/workspace/playground',
          '/workspace/playground/sketches',
          '/workspace/notes',
          ...(deviceId === 'runner-studio'
            ? [
                '/workspace/cindy/.worktrees',
                '/workspace/cindy/.worktrees/nara-ui-polish',
                '/workspace/cindy/.worktrees/ws-reconnect',
              ]
            : []),
        ]),
        aliases: new Map(deviceId === 'runner-studio' ? [['/workspace/runcindy-docs', 'RunCindy docs']] : []),
        icons: new Map(
          deviceId === 'runner-studio'
            ? [
                ['/workspace/cindy', 'symbol:Sparkles:purple'],
                ['/workspace/design-system', 'symbol:Palette:pink'],
                ['/workspace/caocao-3d', '🐎'],
              ]
            : deviceId === 'runner-mini'
              ? [['/workspace/design-system', 'text:WW:teal']]
              : [],
        ),
        muted: new Set(),
      };
      this.demoProjects.set(deviceId, state);
    }
    return state;
  }

  // Reads answer from this tab's own fixture: a tab still waiting to learn whether it leads would
  // otherwise hold the page's first read until the RPC times out.
  async getRunnerProjectCatalog(deviceId: string): Promise<RunnerProjectCatalog> {
    const state = this.demoProjectsOf(deviceId);
    return {
      deviceId,
      directories: state.directories.map((entry) => ({ ...entry, exists: state.folders.has(entry.path) })),
      settings: {
        platform: 'darwin',
        settingsSupported: true,
        settingsVersion: 10,
        creationRoot: '/workspace',
        aliases: [...state.aliases].map(([dir, alias]) => ({ projectKey: `local:${dir}`, alias })),
        icons: Object.fromEntries([...state.icons].map(([dir, icon]) => [`local:${dir}`, icon])),
        mutedProjects: [...state.muted].map((dir) => `local:${dir}`),
      },
    };
  }

  async saveRunnerProject(deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }> {
    if (this.isFollowerProxy()) return this.tabHub.callRpc('saveRunnerProject', [deviceId, input]);
    const state = this.demoProjectsOf(deviceId);
    const dir = input.dir;
    if (input.create) {
      if (!state.folders.has(dir)) throw new Error('[IPC_ERROR] [INVALID_PARAMS] working_dir is not a directory.');
      state.directories = [
        { path: dir, lastUsedAt: Date.now() },
        ...state.directories.filter((entry) => entry.path !== dir),
      ];
    }
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name) state.aliases.set(dir, name);
      else state.aliases.delete(dir);
      for (const rec of this.records.values()) {
        if (rec.thread.executorId !== deviceId) continue;
        if ((rec.thread.projectDir ?? rec.thread.workingDir) !== dir) continue;
        rec.thread.projectName = name || dir.split('/').pop() || dir;
      }
    }
    if (input.muted !== undefined) {
      if (input.muted) state.muted.add(dir);
      else state.muted.delete(dir);
    }
    this.emit({ type: 'threads-changed', data: { reason: 'demo-project-saved' } });
    return { dir };
  }

  async removeRunnerProject(deviceId: string, dir: string): Promise<void> {
    if (this.isFollowerProxy()) return this.tabHub.callRpc('removeRunnerProject', [deviceId, dir]);
    const state = this.demoProjectsOf(deviceId);
    state.directories = state.directories.filter((entry) => entry.path !== dir);
    state.aliases.delete(dir);
    state.icons.delete(dir);
  }

  async listRunnerDirectory(deviceId: string, path: string): Promise<RunnerDirectoryListing> {
    const { folders } = this.demoProjectsOf(deviceId);
    const resolved = demoAbsolutePath(path);
    if (resolved !== '/' && resolved !== '/workspace' && !folders.has(resolved)) {
      throw new Error('[IPC_ERROR] [FS_BROWSE_FAILED] list dir failed: ENOENT');
    }
    const prefix = resolved === '/' ? '/' : `${resolved}/`;
    const names = new Set<string>(resolved === '/' ? ['workspace'] : []);
    for (const folder of folders) {
      if (folder.startsWith(prefix)) names.add(folder.slice(prefix.length).split('/')[0]!);
    }
    return {
      path: resolved,
      parent: resolved === '/' ? null : resolved.slice(0, resolved.lastIndexOf('/')) || '/',
      entries: [...names].sort().map((name) => ({ name, path: `${prefix}${name}` })),
    };
  }

  async createRunnerDirectory(deviceId: string, path: string): Promise<string> {
    if (this.isFollowerProxy()) return this.tabHub.callRpc('createRunnerDirectory', [deviceId, path]);
    const resolved = demoAbsolutePath(path);
    this.demoProjectsOf(deviceId).folders.add(resolved);
    return resolved;
  }

  async getRunnerProjectIconImage(_deviceId: string, _dir: string): Promise<string | null> {
    return null;
  }

  /** A stand-in computer with two displays and no video: the pane shows its still pictures. */
  async remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('remoteDesktopRequest', [deviceId, request]);
    }
    const displays = [
      { id: 'demo-1', name: 'Built-in Display', width: 1440, height: 900 },
      { id: 'demo-2', name: 'Studio Display', width: 1920, height: 1080 },
    ];
    if (request.op === 'privacyScreen') await new Promise((resolve) => setTimeout(resolve, 1200));
    const reply = (): unknown => {
      switch (request.op) {
        case 'capabilities':
          return {
            version: 1,
            enabled: true,
            canControl: true,
            autoControl: true,
            automaticReconnect: true,
            connectionTakeover: true,
            lockOnExit: true,
            idleLock: true,
            privacyScreen: true,
            platform: 'darwin',
            displays,
          };
        case 'start': {
          const display = displays.find((d) => d.id === request.displayId) ?? displays[0]!;
          this.demoDesktop = { lease: `demo-${Date.now()}`, display, inputs: 0 };
          return { lease: this.demoDesktop.lease, display, controlling: true };
        }
        case 'heartbeat':
        case 'control':
          return { controlling: true };
        case 'input':
          if (this.demoDesktop) this.demoDesktop.inputs += request.events.length;
          return { ok: true };
        case 'frame': {
          const desktop = this.demoDesktop;
          if (!desktop) return { jpeg: null };
          const canvas = document.createElement('canvas');
          canvas.width = desktop.display.width / 2;
          canvas.height = desktop.display.height / 2;
          const ctx = canvas.getContext('2d')!;
          const sky = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
          sky.addColorStop(0, '#1e3a5f');
          sky.addColorStop(1, '#6b4e8a');
          ctx.fillStyle = sky;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#ffffffd0';
          ctx.font = '20px system-ui';
          ctx.fillText(`${desktop.display.name} · ${desktop.inputs} input events`, 32, 48);
          return { jpeg: canvas.toDataURL('image/jpeg', 0.7).split(',')[1] };
        }
        case 'stop':
          this.demoDesktop = null;
          return { ok: true };
        case 'viewerHidden':
          return { hidden: request.hidden };
        case 'privacyScreen':
          return { enabled: request.enabled };
        default:
          throw Object.assign(new Error('[IPC_ERROR] DESKTOP_VIDEO_UNAVAILABLE'), { code: 'IPC_ERROR' });
      }
    };
    return reply() as T;
  }

  async remoteDesktopIce(_deviceId: string): Promise<DesktopVideoIceConfig> {
    return { kind: 'stun' };
  }

  async navigateDeviceSettings(target: SettingsNavigationTarget): Promise<unknown> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('navigateDeviceSettings', [target]);
    }
    await new Promise((resolve) => setTimeout(resolve, 900));
    const runner = this.runners.find((r) => r.deviceId === target.deviceId);
    if (!runner?.online || runner.platform !== 'darwin') {
      throw Object.assign(new Error('[IPC_ERROR] CHANNEL_NOT_ALLOWED'), { code: 'IPC_ERROR' });
    }
    return { ok: true, deviceId: target.deviceId };
  }

  async invokeSharedTaskHost<T = unknown>(
    executorId: string,
    command: SharedTaskHostCommand,
  ): Promise<T> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('invokeSharedTaskHost', [executorId, command]);
    }
    if (command.action === 'state') {
      const existing = this.demoSharedTasks.get(command.sessionId);
      const state: SharedTaskHostState = {
        available: true,
        detail: existing
          ? {
              sharedTaskId: existing.sharedTaskId,
              sessionId: command.sessionId,
              ownerAccountId: 'demo-user',
              hostDeviceId: executorId,
              revision: 1,
              status: 'active',
              guests: [],
              title: existing.title,
              memberLabels: [],
            }
          : null,
      };
      return state as T;
    }
    if (command.action === 'open') {
      const rec = this.records.get(`${executorId}::${command.sessionId}`);
      const sharedTaskId = `demo-share-${command.sessionId}`;
      this.demoSharedTasks.set(command.sessionId, {
        sharedTaskId,
        title: rec?.thread.title ?? 'Thread',
      });
      return { sharedTaskId } as T;
    }
    if (command.action === 'invite') {
      const demoToken = 'DemoSharedTaskInviteToken0123456789abcdefgh';
      return {
        invitation: demoToken,
        invitationLink: `https://device-link.cindy.app/shared-task/join#${demoToken}`,
      } as T;
    }
    if (command.action === 'close') {
      for (const [sid, val] of this.demoSharedTasks.entries()) {
        if (val.sharedTaskId === command.sharedTaskId) this.demoSharedTasks.delete(sid);
      }
      return { ok: true } as T;
    }
    return { ok: true } as T;
  }

  async listRunners(): Promise<{
    runners: RunnerDevice[];
    directoryConfirmed?: boolean;
    directoryComplete?: boolean;
  }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('listRunners', []);
    }
    return {
      runners: this.runners.map((r) => ({ ...r })),
      directoryConfirmed: true,
      directoryComplete: true,
    };
  }

  async rejoinDevice(expectedScope?: {
    region: AuthRegion;
    userId: string;
  }): Promise<{ agentNet: 'rejoined' | 'unavailable' }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('rejoinDevice', expectedScope ? [expectedScope] : []);
    }
    return { agentNet: 'rejoined' };
  }

  async renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('renameRunner', [deviceId, name]);
    }
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Device name is required');
    const runner = this.runners.find((r) => r.deviceId === deviceId);
    if (!runner) throw new Error('Device not found');
    runner.name = trimmed;
    for (const rec of this.records.values()) {
      if (rec.thread.executorId === deviceId) {
        rec.thread.executorName = trimmed;
      }
    }
    this.emit({ type: 'runner-renamed', data: { deviceId, name: trimmed } });
    return { deviceId, name: trimmed };
  }

  async deleteRunner(
    deviceId: string,
    expectedScope?: { region: string; userId: string },
  ): Promise<{ deviceId: string; deleted: boolean }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('deleteRunner', [deviceId, expectedScope]);
    }
    const runner = this.runners.find((r) => r.deviceId === deviceId);
    if (!runner) throw Object.assign(new Error('Device not found'), { code: 'NOT_FOUND', status: 404 });
    if (runner.online) throw Object.assign(new Error('Device is online'), { code: 'DEVICE_ONLINE' });
    this.forgetRunner(deviceId);
    this.emit({ type: 'runner-removed', data: { deviceId } });
    return { deviceId, deleted: true };
  }

  private forgetRunner(deviceId: string): void {
    const index = this.runners.findIndex((r) => r.deviceId === deviceId);
    if (index >= 0) this.runners.splice(index, 1);
    for (const [key, rec] of this.records) {
      if (rec.thread.executorId === deviceId) this.records.delete(key);
    }
    this.schedules = this.schedules.filter((s) => s.executorId !== deviceId);
  }

  private demoProviders(deviceId: string): unknown[] {
    const providers: unknown[] = [
      {
        id: 'anthropic',
        name: 'Claude',
        connected: deviceId !== 'runner-linux',
        subscriptionAccountKeys: ['anthropic:demo-account'],
        ...(deviceId === 'runner-linux'
          ? { subscriptionAccount: { source: 'oauth', reconnectRequired: true } }
          : {}),
        remoteInvocationEnabled: true,
        agents: ['claude-code', 'codex', 'pi'],
        routing: {
          'claude-code': { wireProtocol: 'anthropic-messages' },
          codex: { wireProtocol: 'anthropic-messages' },
          pi: {},
        },
        models: {
          'claude-code': [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              description: 'Feature work, best at front-end',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high', 'max'],
              defaultEffort: 'medium',
              supportsFastMode: true,
              contextWindow: 200_000,
            },
            {
              id: 'claude-sonnet-4-5',
              name: 'Sonnet 4.5',
              description: 'Fast everyday coding and reviews',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: true,
              contextWindow: 200_000,
            },
          ],
          codex: [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              description: 'Feature work, best at front-end',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: false,
              contextWindow: 200_000,
            },
          ],
          pi: [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: false,
              contextWindow: 200_000,
            },
          ],
        },
      },
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        remoteInvocationEnabled: true,
        subscriptionAccountKeys: ['openai:demo-account'],
        agents: ['codex', 'claude-code', 'pi'],
        routing: {
          codex: { wireProtocol: 'openai-responses' },
          'claude-code': { wireProtocol: 'openai-responses' },
          pi: {},
        },
        models: {
          codex: [
            {
              id: 'gpt-6.2-astra',
              name: 'GPT-6.2 Astra',
              description: 'Cross-service bugs, open problems',
              group: 'gpt',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
              supportsFastMode: true,
              supportsUltrafastMode: true,
              contextWindow: 272_000,
            },
            {
              id: 'gpt-6.2-sol',
              name: 'GPT-6.2 Sol',
              description: 'Bug fixes and feature work',
              group: 'gpt',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: true,
              contextWindow: 272_000,
            },
          ],
          'claude-code': [
            {
              id: 'chatgpt/gpt-6.2-astra',
              name: 'GPT-6.2 Astra',
              group: 'gpt',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'high',
              supportsFastMode: false,
              contextWindow: 272_000,
            },
          ],
        },
      },
    ];
    if (deviceId !== 'runner-studio') return providers;
    const claude = providers[0] as Record<string, unknown>;
    return [...providers, { ...claude, id: 'anthropic-work', name: 'Claude (work login)' }];
  }

  private demoRemoteCatalogs(deviceId: string): NaraRemoteRunnerCatalog[] {
    return this.runners
      .filter((runner) => runner.online && runner.deviceId !== deviceId)
      .map((runner) => ({
        deviceId: runner.deviceId,
        deviceName: runner.name,
        providers: this.demoProviders(runner.deviceId),
        pluginEngines: [],
      }));
  }

  async getRunnerMeta(
    deviceId: string,
    _opts?: { onlyStale?: boolean },
  ): Promise<RunnerMetaResponse> {
    const hasAntigravity = deviceId !== 'runner-linux';
    return {
      workdirs: this.demoProjectsOf(deviceId).directories.map((entry) => entry.path),
      agents: [
        { id: 'claude-code', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
        { id: 'pi', name: 'Pi' },
      ],
      providers: this.demoProviders(deviceId),
      providerOrder: ['anthropic', 'openai'],
      remoteCatalogs: this.demoRemoteCatalogs(deviceId),
      favorites: [
        {
          uid: 'demo-fav-opus',
          providerId: 'anthropic',
          modelId: 'claude-opus-5-5',
          agent: 'cc',
          effort: 'medium',
        },
        {
          uid: 'demo-fav-astra',
          providerId: 'openai',
          modelId: 'gpt-6.2-astra',
          agent: 'codex',
          effort: 'high',
          fast: true,
        },
      ],
      favoritesLoaded: true,
      pluginEngines: hasAntigravity
        ? [
            {
              key: '_ns__local__antigravity:agy',
              ghostId: '_ns__local__antigravity',
              providerId: 'acp-plugin:_ns__local__antigravity:agy',
              name: 'Antigravity',
              availability: { state: 'available' },
              remoteUse: { supported: true, enabled: true },
              models: [
                {
                  id: 'gemini-4-neon',
                  displayName: 'Gemini 4 Neon',
                  description: 'Repo debugging, tool-heavy tasks',
                  efforts: ['low', 'medium', 'high'],
                  defaultEffort: 'high',
                },
                {
                  id: 'claude-sonnet-5-thinking',
                  displayName: 'Claude Sonnet 5 (Thinking)',
                  description: 'Claude through Antigravity',
                  efforts: ['low', 'medium', 'high'],
                  defaultEffort: 'medium',
                },
              ],
              permissionModes: [
                { id: 'ask', displayName: 'Default permissions' },
                { id: 'bypassPermissions', displayName: 'Full access' },
              ],
              defaultPermissionMode: 'ask',
            },
          ]
        : [],
      agentFastModeCaps: {
        'claude-code': true,
        codex: true,
        pi: false,
      },
    };
  }

  private demoScopePrefs: CachedScopePrefs | null = null;
  private readonly demoExecutorPrefs = new Map<string, CachedExecutorComposerPrefs>();

  getCachedThreads(status: 'active' | 'archived' = 'active'): ThreadsResponse | null {
    if (!this.authenticated) return null;
    return this.buildThreadsSnapshotSync(status);
  }

  getLastScopePrefs(): CachedScopePrefs | null {
    return this.demoScopePrefs ? { ...this.demoScopePrefs } : null;
  }

  getLastExecutorComposerPrefs(deviceId: string): CachedExecutorComposerPrefs | null {
    const entry = this.demoExecutorPrefs.get(deviceId.trim());
    return entry ? cloneExecutorComposerPrefs(entry) : null;
  }

  async saveScopePrefs(patch: ScopePrefsPatch): Promise<void> {
    const next: CachedScopePrefs = {
      ...(this.demoScopePrefs ?? {}),
      updatedAt: Date.now(),
    };
    if (patch.lastExecutorId !== undefined && patch.lastExecutorId.trim()) {
      next.lastExecutorId = patch.lastExecutorId.trim();
    }
    if (patch.lastViewedRoute === null) {
      delete next.lastViewedRoute;
    } else if (patch.lastViewedRoute !== undefined) {
      next.lastViewedRoute = { ...patch.lastViewedRoute };
    }
    this.demoScopePrefs = next;
  }

  async saveExecutorComposerPrefs(
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
  ): Promise<void> {
    const trimmed = deviceId.trim();
    if (!trimmed) return;
    const next = mergeExecutorComposerPrefs(this.demoExecutorPrefs.get(trimmed), patch, Date.now());
    this.demoExecutorPrefs.set(trimmed, next);
  }

  peekCachedThreadMessages(threadId: string): ThreadMessagesResponse | null {
    return this.buildThreadMessagesSnapshot(threadId);
  }

  async getCachedThreadMessages(threadId: string): Promise<ThreadMessagesResponse | null> {
    return this.buildThreadMessagesSnapshot(threadId);
  }

  /** Demo transcripts are always in memory, so there is nothing to warm. */
  async prefetchThreadMessages(_threadId: string): Promise<boolean> {
    return true;
  }

  hasUnopenedThreadPrefetch(_threadId: string): boolean {
    return false;
  }

  peekCachedRunnerMeta(_deviceId: string): RunnerMetaResponse | null {
    return null;
  }

  getDeviceConfigSnapshot(_deviceId: string) {
    return null;
  }

  retainDeviceConfig(_deviceId: string): () => void {
    return () => {};
  }

  async refreshRunnerPluginsForPicker(_deviceId: string): Promise<void> {
    // Demo runtime has static plugin engines
  }

  async refreshRunnerPluginsIfStale(_deviceId: string, _maxAgeMs?: number): Promise<void> {
    // Demo runtime has static plugin engines
  }

  peekCachedRunnerWorkdirs(_deviceId: string): string[] | null {
    return null;
  }

  async getRunnerWorkdirs(deviceId: string): Promise<string[]> {
    const meta = await this.getRunnerMeta(deviceId);
    return (Array.isArray(meta.workdirs) ? meta.workdirs : []).filter(
      (d): d is string => typeof d === 'string' && d.trim().length > 0,
    );
  }

  peekCachedRunnerProjectAliases(_deviceId: string): RunnerProjectAliasesSnapshot | null {
    return null;
  }

  async getRunnerProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null> {
    return deviceId === 'runner-studio'
      ? {
          projectOrder: 'custom',
          manualProjectOrder: ['local:/workspace/runcindy-docs', 'local:/workspace/cindy', 'local:/workspace/caocao-3d'],
        }
      : { projectOrder: 'activity', manualProjectOrder: [] };
  }

  async getRunnerProjectAliases(deviceId: string): Promise<RunnerProjectAliasesSnapshot | null> {
    const meta = await this.getRunnerMeta(deviceId);
    return meta.projectAliases ?? null;
  }

  async getRunnerRemoteCatalogs(_deviceId: string): Promise<RunnerRemoteCatalogsResult> {
    return { remoteCatalogs: [] };
  }

  async listSlashCommands(params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> {
    if (!params.executorId.trim()) return { commands: [] };
    const isPi = params.agentKind === 'pi';
    return {
      commands: mergeSlashCommands(
        [],
        params.pluginEngineActive
          ? []
          : [
              {
                kind: 'agent-builtin',
                name: 'compact',
                description: 'Compact the current conversation context to free up space.',
              },
            ],
        params.remoteHostId
          ? []
          : [
              {
                kind: 'agent-skill',
                name: 'learn',
                description: 'Distill a reusable Skill from this task.',
                builtIn: true,
                source: 'skill',
                scope: 'global',
                runtimeCommandName: isPi ? 'skill:learn' : 'cindy:learn',
              },
              {
                kind: 'agent-skill',
                name: 'cindy-skill-creator',
                description: 'Create or update a Cindy Skill.',
                builtIn: true,
                source: 'skill',
                scope: 'global',
                runtimeCommandName: isPi ? 'skill:cindy-skill-creator' : 'cindy:cindy-skill-creator',
              },
              {
                kind: 'agent-skill',
                name: 'pr',
                description: 'Open a PR, fix CI and review feedback, and follow it to merge.',
                source: 'skill',
                scope: 'user',
              },
              {
                kind: 'agent-skill',
                name: 'git-commit',
                description: 'Create atomic git commits with Conventional Commits and Gitmoji.',
                source: 'user',
                scope: 'user',
              },
            ],
      ),
    };
  }

  async getCachedRunnerMeta(_deviceId: string): Promise<RunnerMetaResponse | null> {
    return null;
  }

  async flushCache(): Promise<void> {
    // Demo runtime does not persist to IndexedDB
  }

  getTabLeadership(): TabLeadershipState {
    return this.tabLeader.getState();
  }

  getLeaderBuildVersion(): string | null {
    return this.tabLeader.getLeaderBuildVersion();
  }

  claimTabLeadership(): void {
    this.tabLeader.start();
    this.tabLeader.claim();
  }

  async getDiagnosticsAuthContext(_opts?: {
    forceRefresh?: boolean;
  }): Promise<{ token: string; region: 'cn' | 'global'; accountScope: string | null } | null> {
    return null;
  }

  async resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('resolveInteraction', [executorId, requestId, decision]);
    }
    for (const rec of this.records.values()) {
      if (rec.thread.executorId !== executorId) continue;
      const before = rec.pendingInteractions.length;
      rec.pendingInteractions = rec.pendingInteractions.filter(
        (entry) => (entry.request?.requestId ?? entry.requestId) !== requestId,
      );
      if (rec.pendingInteractions.length !== before) {
        rec.thread.pendingInteractionCount = rec.pendingInteractions.length;
        rec.thread.needsYou = rec.pendingInteractions.length > 0;
        if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') {
          rec.thread.waitingOn = 'none';
        }
        rec.thread.updatedAt = Date.now();
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:interaction-dismissed',
            payload: { sessionId: rec.thread.sessionId, requestId },
          },
        });
      }
    }
  }

  async uploadAttachment(
    _deviceId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<NaraSerializedAttachment> {
    opts?.signal?.throwIfAborted();
    if (file.size <= 0) throw new Error('Cannot upload an empty file');
    opts?.onProgress?.(Math.floor(file.size / 2), file.size);
    const sha256 = await sha256BlobHex(file, { signal: opts?.signal });
    opts?.onProgress?.(file.size, file.size);
    const mimeType = effectiveUploadMimeType(file.type || undefined);
    const attachment = buildUploadedAttachment({
      ossKey: `demo/uploads/${this.nextSeq++}-${file.name}`,
      name: file.name,
      size: file.size,
      sha256,
      mimeType,
    });
    if (attachment.category === 'image') {
      sentMediaPreviewCache.register(
        [attachment.url ?? attachment.path, `sha256:${attachment.sha256}`],
        file,
        attachment.mimeType,
      );
    }
    return attachment;
  }

  async discardUploadedAttachment(_attachment: { path: string }): Promise<void> {
    // Demo mode keeps no remote objects.
  }

  async fetchRemoteMedia(
    _deviceId: string,
    url: string,
    opts?: {
      thumbnail?: boolean;
      sha256?: string;
      cacheVersion?: string;
      maxBytes?: number;
      requireBoundedPreflight?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
    const localHit = sentMediaPreviewCache.lookup(url, opts?.sha256);
    if (localHit) {
      return { url: localHit.url, mimeType: localHit.mimeType, size: localHit.size };
    }
    const demoFile = demoFileText(url);
    if (demoFile !== null) {
      const blob = new Blob([demoFile], { type: 'text/plain' });
      const objectUrl = URL.createObjectURL(blob);
      return {
        url: objectUrl,
        mimeType: blob.type,
        size: blob.size,
        revoke: () => URL.revokeObjectURL(objectUrl),
      };
    }
    throw new Error('Demo remote media unavailable');
  }

  async getThreadModelSwitchIntent(threadId: string): Promise<ThreadModelSwitchIntent | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<ThreadModelSwitchIntent | null>('getThreadModelSwitchIntent', [
        threadId,
      ]);
    }
    return this.records.get(threadId)?.pendingModelIntent ?? null;
  }

  async setThreadPermissionMode(
    threadId: string,
    mode: string,
  ): Promise<{ hostPatchedDuringSwitch: boolean }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<{ hostPatchedDuringSwitch: boolean }>('setThreadPermissionMode', [
        threadId,
        mode,
      ]);
    }
    const rec = this.records.get(threadId);
    if (!rec) throw new Error('Thread not found');
    const normalized = mode.trim();
    if (!normalized) throw new Error('Invalid permission mode');
    rec.thread = { ...rec.thread, permissionMode: normalized };
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: rec.thread.executorId,
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: rec.thread.sessionId,
          patch: { permissionMode: normalized },
        },
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'set-permission-mode', threadId } });
    return { hostPatchedDuringSwitch: true };
  }

  async switchThreadModel(
    threadId: string,
    payload: SwitchThreadModelPayload,
    opts?: {
      current?: ThreadModelRoute;
      pendingIntent?: ThreadModelSwitchIntent | null;
    },
  ): Promise<SwitchThreadModelResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<SwitchThreadModelResult>('switchThreadModel', [
        threadId,
        payload,
        opts,
      ]);
    }
    const rec = this.records.get(threadId);
    if (!rec) throw new Error('Thread not found');
    const committed: ThreadModelRoute = {
      agentKind: opts?.current?.agentKind ?? rec.thread.agentKind,
      model: opts?.current?.model ?? rec.thread.model,
      providerId: opts?.current?.providerId ?? rec.thread.providerId ?? null,
      agentDeviceId: opts?.current?.agentDeviceId ?? rec.thread.agentDeviceId ?? null,
      effort: opts?.current?.effort ?? rec.thread.effort ?? null,
      fastMode: opts?.current?.fastMode ?? rec.thread.fastMode ?? false,
    };
    const plan = planThreadModelSwitch({
      committed,
      pendingIntent: opts?.pendingIntent ?? rec.pendingModelIntent ?? null,
      target: payload,
      localDeviceId: rec.thread.executorId,
    });
    if (plan.kind === 'noop') {
      return { deferred: false, kind: 'noop', intent: rec.pendingModelIntent ?? null };
    }
    const { executorId, sessionId } = rec.thread;
    if (plan.kind === 'switch-agent') {
      const intent: ThreadModelSwitchIntent = {
        targetAgentKind: plan.targetAgentKind,
        model: plan.model,
        providerId: plan.providerId,
        ...(plan.effort ? { effort: plan.effort } : {}),
        fastMode: plan.fastMode,
        ...(plan.relocateAgentDevice ? { agentDeviceId: plan.agentDeviceId } : {}),
      };
      rec.pendingModelIntent = intent;
      this.emit({
        type: 'remote-push',
        data: {
          deviceId: executorId,
          channel: 'local-db:sessions:patched',
          payload: { sessionId, patch: { agentSwitchIntent: intent } },
        },
      });
      return { deferred: true, hostPatchedDuringSwitch: true, kind: 'switch-agent', intent };
    }
    rec.pendingModelIntent = null;
    if (plan.kind === 'set-effort') {
      rec.thread.effort = plan.effort;
    } else if (plan.kind === 'set-fast-mode') {
      rec.thread.fastMode = plan.fastMode;
    } else if (!plan.sameCommittedAcpRoute) {
      rec.thread.agentKind =
        plan.targetAgentKind === 'claude-code' ? 'cc' : plan.targetAgentKind;
      rec.thread.model = plan.model;
      rec.thread.providerId = plan.providerId;
      rec.thread.effort = plan.effort;
      rec.thread.fastMode = plan.fastMode;
    }
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId,
          patch: {
            agentKind: rec.thread.agentKind,
            model: rec.thread.model,
            providerId: rec.thread.providerId ?? null,
            effort: rec.thread.effort ?? null,
            fastMode: rec.thread.fastMode ?? false,
            agentSwitchIntent: null,
          },
        },
      },
    });
    return { deferred: false, hostPatchedDuringSwitch: true, kind: plan.kind, intent: null };
  }

  async listSchedules(
    _force = false,
    _targetDeviceIds?: readonly string[] | null,
  ): Promise<SchedulesResponse> {
    return {
      schedules: sortUnifiedSchedules(this.schedules.map((s) => ({ ...s }))),
      errors: [],
    };
  }

  async getSchedule(scheduleKey: string): Promise<UnifiedSchedule | null> {
    const found = this.schedules.find((s) => s.id === scheduleKey);
    return found ? { ...found } : null;
  }

  async getScheduleInflightCount(scheduleKey: string): Promise<number> {
    const found = this.schedules.find((s) => s.id === scheduleKey);
    return found?.running ? 1 : 0;
  }

  async listScheduleRuns(scheduleKey: string, limit = 30): Promise<ScheduleRunEntry[]> {
    const runs = this.runsByScheduleId.get(scheduleKey) ?? [];
    return runs.slice(0, limit).map((r) => ({ ...r }));
  }

  /** Stands in for the device: the sample reply's button gets a canned plugin result. */
  async callAnswerPlugin(_threadId: string, request: RichCallRequest, _receiptKey: string): Promise<RichPluginCallResult> {
    if (request.tool !== 'capture_frames') return { ok: false, message: '' };
    const scene = typeof request.args.scene === 'string' ? request.args.scene : '';
    return {
      ok: true,
      result: {
        frames: [
          { name: `${scene} · 01`, ms: 4.31, state: '待优化' },
          { name: `${scene} · 02`, ms: 3.96, state: '达标' },
          { name: `${scene} · 03`, ms: 3.88, state: '达标' },
        ],
      },
    };
  }

  async pauseSchedule(scheduleKey: string): Promise<void> {
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey
        ? { ...s, status: 'paused', running: false, nextFireAt: null, unreadCount: 0, unreadFailedCount: 0 }
        : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'pause' } });
  }

  async resumeSchedule(scheduleKey: string): Promise<void> {
    const nextFireAt = Date.now() + 2 * HOUR;
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey ? { ...s, status: 'active', nextFireAt } : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'resume' } });
  }

  async runScheduleNow(scheduleKey: string): Promise<RunScheduleNowResult> {
    const now = Date.now();
    const target = this.schedules.find((s) => s.id === scheduleKey);
    if (!target) return {};
    const runId = `demo-run-${this.nextSeq++}`;
    const newRun: ScheduleRunEntry = {
      id: runId,
      scheduleId: target.scheduleId,
      executorId: target.executorId,
      sessionId: target.targetSessionId,
      threadId: target.targetThreadId,
      firedAt: now,
      finishedAt: now + 2_500,
      status: 'success',
      errorMsg: null,
      resultText: 'Triggered manually from Nara demo runtime.',
      triggerSource: null,
      readAt: now,
    };
    const prevRuns = this.runsByScheduleId.get(scheduleKey) ?? [];
    this.runsByScheduleId.set(scheduleKey, [newRun, ...prevRuns]);
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey
        ? {
            ...s,
            running: false,
            lastFiredAt: now,
            lastFinishedAt: now + 2_500,
            latestRunStatus: 'success',
            latestRunAt: now,
            recentRuns: [
              {
                id: newRun.id,
                status: newRun.status,
                firedAt: newRun.firedAt,
                finishedAt: newRun.finishedAt,
                sessionId: newRun.sessionId,
                threadId: newRun.threadId,
                readAt: newRun.readAt,
              },
              ...s.recentRuns,
            ].slice(0, 8),
          }
        : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'run-now' } });
    return {};
  }

  async deleteSchedule(
    scheduleKey: string,
    _target?: {
      source?: string | null;
      workingDir?: string | null;
      projectConfigId?: string | null;
    },
  ): Promise<void> {
    this.schedules = this.schedules.filter((s) => s.id !== scheduleKey);
    this.runsByScheduleId.delete(scheduleKey);
    this.emit({ type: 'schedules-changed', data: { reason: 'delete' } });
  }

  async clearThreadAttention(threadKey: string, stillViewing?: () => boolean): Promise<boolean> {
    if (stillViewing && !stillViewing()) throw new Error('Read receipt superseded');
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc<boolean>('clearThreadAttention', [threadKey]);
    }
    const rec = this.records.get(threadKey);
    if (rec?.thread.unreadAttention) {
      rec.thread.unreadAttention = false;
      rec.thread.needsYou = rec.thread.pendingInteractionCount > 0;
      if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') rec.thread.waitingOn = 'none';
      this.emit({ type: 'threads-changed', data: { reason: 'attention-cleared', threadId: threadKey } });
    }
    return true;
  }

  async markScheduleRunsRead(scheduleKey: string): Promise<void> {
    const now = Date.now();
    const runs = this.runsByScheduleId.get(scheduleKey);
    if (runs) {
      this.runsByScheduleId.set(
        scheduleKey,
        runs.map((r) => (r.readAt ? r : { ...r, readAt: now })),
      );
    }
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey ? { ...s, unreadCount: 0, unreadFailedCount: 0 } : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'mark-read' } });
  }

  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async listOrcaWorkers(leadThreadId: string): Promise<OrcaTeamWorker[]> {
    return [...(this.orcaWorkersByLead.get(leadThreadId) ?? [])];
  }

  async getOrcaLeadByWorkerThread(workerThreadId: string): Promise<string | null> {
    const rec = this.records.get(workerThreadId);
    if (rec?.thread.orcaLeadSessionId) {
      return `${rec.thread.executorId}::${rec.thread.orcaLeadSessionId}`;
    }
    for (const [leadId, workers] of this.orcaWorkersByLead.entries()) {
      const leadRec = this.records.get(leadId);
      if (!leadRec) continue;
      if (
        workers.some(
          (w) =>
            `${leadRec.thread.executorId}::${w.sessionId}` === workerThreadId ||
            (w.executionDevice &&
              `${w.executionDevice.deviceId}::${w.executionDevice.remoteSessionId}` === workerThreadId),
        )
      ) {
        return leadId;
      }
    }
    return null;
  }

  async readProviderUsage(deviceId: string, _signal?: AbortSignal): Promise<ProviderUsageDeviceRead> {
    if (this.scenario === 'empty') {
      return { deviceId, accounts: [], failedProviderIds: [], readAtMs: Date.now() };
    }
    return readDemoProviderUsage(deviceId, Date.now());
  }

  async readUsageOverview(deviceId: string, _signal?: AbortSignal): Promise<UsageOverview | null> {
    if (this.scenario === 'empty') return null;
    return readDemoUsageOverview(deviceId, Date.now());
  }

  private readonly mcpManagement = createDemoMcpManagement();

  async manageDevice(deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('manageDevice', [deviceId, command]);
    }
    return this.mcpManagement(deviceId, command);
  }

  async getOrcaCollaborationSettings(_executorId: string): Promise<OrcaCollaborationSettings> {
    return DEFAULT_ORCA_COLLABORATION_SETTINGS;
  }

  async getOrcaCollabPolicy(
    _executorId: string,
    _workspaceKind: 'project' | 'dialogue',
    _workingDir?: string | null,
  ): Promise<OrcaCollabPolicyResult> {
    return { enabled: this.scenario !== 'offline', unsupported: false };
  }

  async listOrcaExecutionDevices(executorId: string): Promise<OrcaExecutionDeviceOption[]> {
    return this.runners
      .filter((r) => r.remoteControlEnabled && r.deviceId !== executorId)
      .map((r) => ({
        deviceId: r.deviceId,
        name: r.name,
        platform: r.platform,
        supported: true,
      }));
  }

  async readOrcaWorkerProjectSupport(_executorId: string): Promise<OrcaWorkerProjectSupport> {
    return { project: true, dialogue: true };
  }

  private demoWorkerProjectInfo(deviceId: string, directory: string): OrcaWorkerProjectInfo {
    const exists =
      directory === '/' || directory === '/workspace' || this.demoProjectsOf(deviceId).folders.has(directory);
    return { directory, baseRepo: exists ? directory : null, exists };
  }

  async getOrcaWorkerProjectContext(leadThreadId: string): Promise<OrcaWorkerProjectContext> {
    const lead = this.records.get(leadThreadId)?.thread;
    if (!lead) throw new Error('Thread not found');
    const recordedDirectory = lead.workingDir ?? '';
    const state = this.demoProjectsOf(lead.executorId);
    return {
      recordedDirectory,
      inherited: recordedDirectory
        ? this.demoWorkerProjectInfo(lead.executorId, recordedDirectory)
        : { directory: '', baseRepo: null, exists: false },
      dialogue: !recordedDirectory,
      projects: state.directories
        .filter((entry) => entry.path !== recordedDirectory)
        .map((entry) => ({
          path: entry.path,
          name: state.aliases.get(entry.path) ?? entry.path.split('/').pop() ?? entry.path,
          missing: !state.folders.has(entry.path),
        })),
    };
  }

  async probeOrcaWorkerProject(leadThreadId: string, directory: string): Promise<OrcaWorkerProjectInfo> {
    const lead = this.records.get(leadThreadId)?.thread;
    if (!lead) throw new Error('Thread not found');
    return this.demoWorkerProjectInfo(lead.executorId, directory);
  }

  async enableOrcaTeam(
    leadThreadId: string,
    options: OrcaEnableTeamOptions,
  ): Promise<OrcaTeamMutationResult> {
    const leadRec = this.records.get(leadThreadId);
    if (!leadRec) throw new Error('Thread not found');
    leadRec.thread = { ...leadRec.thread, orcaRole: 'lead' };
    const seq = this.nextSeq++;
    const workerId = `w-demo-${seq}`;
    const workerSessionId = `sess-orca-w-${seq}`;
    const targetExecutorId = options.executionDeviceId || leadRec.thread.executorId;
    const targetRunner = this.runners.find((r) => r.deviceId === targetExecutorId);
    const workerThreadKey = `${targetExecutorId}::${workerSessionId}`;
    const workerAgent = options.workerAgent === 'acp' ? 'claude-code' : options.workerAgent;
    const now = Date.now();
    const initialMessages: RawMessage[] = options.delegateTask?.trim()
      ? [
          {
            id: `m-orca-init-${seq}`,
            role: 'user',
            content: options.delegateTask.trim(),
            createdAt: now,
          },
        ]
      : [];
    const workerRecord: OrcaTeamWorker = {
      workerId,
      sessionId: workerSessionId,
      role: options.role,
      label: options.label,
      status: options.delegateTask?.trim() ? 'running' : 'idle',
      focused: true,
      agentKind: workerAgent,
      model: options.model ?? leadRec.thread.model ?? 'claude-opus-5-5',
      effort: options.effort ?? leadRec.thread.effort ?? 'high',
      title: `Worker · ${options.role}`,
      ...(options.executionDeviceId && options.executionDeviceId !== leadRec.thread.executorId
        ? {
            executionDevice: {
              deviceId: options.executionDeviceId,
              remoteSessionId: workerSessionId,
              deviceName: targetRunner?.name ?? options.executionDeviceId,
              reachable: targetRunner?.online ?? true,
            },
          }
        : {}),
    };
    this.records.set(workerThreadKey, {
      thread: {
        id: workerThreadKey,
        sessionId: workerSessionId,
        executorId: targetExecutorId,
        executorName: targetRunner?.name ?? leadRec.thread.executorName,
        executorOnline: targetRunner?.online ?? leadRec.thread.executorOnline,
        title: `Worker · ${options.role}`,
        preview: options.delegateTask?.trim() || null,
        ...demoWorkerPlacement(options, leadRec.thread),
        agentKind: options.workerAgent,
        model: workerRecord.model,
        providerId: options.providerId ?? leadRec.thread.providerId ?? null,
        effort: workerRecord.effort,
        fastMode: options.fast ?? false,
        source: 'orca',
        orcaRole: targetExecutorId === leadRec.thread.executorId ? 'worker' : null,
        orcaLeadSessionId:
          targetExecutorId === leadRec.thread.executorId ? leadRec.thread.sessionId : null,
        orcaRemoteLead:
          targetExecutorId !== leadRec.thread.executorId
            ? {
                leadDeviceId: leadRec.thread.executorId,
                leadDeviceName: leadRec.thread.executorName,
                leadSessionId: leadRec.thread.sessionId,
                leadTitle: leadRec.thread.title,
                workerLabel: options.label,
                releasedAt: null,
              }
            : null,
        status: 'active',
        pinned: false,
        running: workerRecord.status === 'running',
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: initialMessages,
      pendingInteractions: [],
      inTurn: workerRecord.status === 'running',
    });
    this.orcaWorkersByLead.set(leadThreadId, [workerRecord]);
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: leadRec.thread.executorId,
        channel: 'local-db:sessions:patched',
        payload: { sessionId: leadRec.thread.sessionId, patch: { orcaRole: 'lead' } },
      },
    });
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-enable', threadId: leadThreadId } });
    return { ok: true, workerId, workerSessionId };
  }

  async disableOrcaTeam(leadThreadId: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    if (!leadRec) return;
    leadRec.thread = { ...leadRec.thread, orcaRole: null };
    const existing = this.orcaWorkersByLead.get(leadThreadId) ?? [];
    for (const w of existing) {
      const wKey = w.executionDevice
        ? `${w.executionDevice.deviceId}::${w.executionDevice.remoteSessionId}`
        : `${leadRec.thread.executorId}::${w.sessionId}`;
      const wRec = this.records.get(wKey);
      if (wRec) {
        wRec.thread = { ...wRec.thread, status: 'archived', running: false };
      }
    }
    this.orcaWorkersByLead.delete(leadThreadId);
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: leadRec.thread.executorId,
        channel: 'local-db:sessions:patched',
        payload: { sessionId: leadRec.thread.sessionId, patch: { orcaRole: null } },
      },
    });
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-disable', threadId: leadThreadId } });
  }

  async createOrcaWorker(
    leadThreadId: string,
    options: OrcaCreateWorkerOptions,
  ): Promise<OrcaTeamMutationResult> {
    const leadRec = this.records.get(leadThreadId);
    if (!leadRec) throw new Error('Thread not found');
    const existing = this.orcaWorkersByLead.get(leadThreadId) ?? [];
    const seq = this.nextSeq++;
    const workerId = `w-demo-${seq}`;
    const workerSessionId = `sess-orca-w-${seq}`;
    const targetExecutorId = options.executionDeviceId || leadRec.thread.executorId;
    const targetRunner = this.runners.find((r) => r.deviceId === targetExecutorId);
    const workerThreadKey = `${targetExecutorId}::${workerSessionId}`;
    const workerAgent = options.agent === 'acp' ? 'claude-code' : options.agent;
    const now = Date.now();
    const initialMessages: RawMessage[] = options.initialTask?.trim()
      ? [
          {
            id: `m-orca-init-${seq}`,
            role: 'user',
            content: options.initialTask.trim(),
            createdAt: now,
          },
        ]
      : [];
    const nextWorker: OrcaTeamWorker = {
      workerId,
      sessionId: workerSessionId,
      role: options.role,
      label: options.label,
      status: options.initialTask?.trim() ? 'running' : 'idle',
      focused: true,
      agentKind: workerAgent,
      model: options.model ?? leadRec.thread.model ?? 'claude-opus-5-5',
      effort: options.effort ?? leadRec.thread.effort ?? 'high',
      title: `Worker · ${options.role}`,
      ...(options.executionDeviceId && options.executionDeviceId !== leadRec.thread.executorId
        ? {
            executionDevice: {
              deviceId: options.executionDeviceId,
              remoteSessionId: workerSessionId,
              deviceName: targetRunner?.name ?? options.executionDeviceId,
              reachable: targetRunner?.online ?? true,
            },
          }
        : {}),
    };
    this.records.set(workerThreadKey, {
      thread: {
        id: workerThreadKey,
        sessionId: workerSessionId,
        executorId: targetExecutorId,
        executorName: targetRunner?.name ?? leadRec.thread.executorName,
        executorOnline: targetRunner?.online ?? leadRec.thread.executorOnline,
        title: `Worker · ${options.role}`,
        preview: options.initialTask?.trim() || null,
        ...demoWorkerPlacement(options, leadRec.thread),
        agentKind: options.agent,
        model: nextWorker.model,
        providerId: options.providerId ?? leadRec.thread.providerId ?? null,
        effort: nextWorker.effort,
        fastMode: options.fast ?? false,
        source: 'orca',
        orcaRole: targetExecutorId === leadRec.thread.executorId ? 'worker' : null,
        orcaLeadSessionId:
          targetExecutorId === leadRec.thread.executorId ? leadRec.thread.sessionId : null,
        orcaRemoteLead:
          targetExecutorId !== leadRec.thread.executorId
            ? {
                leadDeviceId: leadRec.thread.executorId,
                leadDeviceName: leadRec.thread.executorName,
                leadSessionId: leadRec.thread.sessionId,
                leadTitle: leadRec.thread.title,
                workerLabel: options.label,
                releasedAt: null,
              }
            : null,
        status: 'active',
        pinned: false,
        running: nextWorker.status === 'running',
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: initialMessages,
      pendingInteractions: [],
      inTurn: nextWorker.status === 'running',
    });
    const updatedList = [...existing.map((w) => ({ ...w, focused: false })), nextWorker];
    this.orcaWorkersByLead.set(leadThreadId, updatedList);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-worker-create', threadId: leadThreadId } });
    return {
      ok: true,
      workerId,
      workerSessionId,
      softLimitExceeded: updatedList.length > DEFAULT_ORCA_COLLABORATION_SETTINGS.workerSoftLimit,
    };
  }

  async switchOrcaWorkerFocus(leadThreadId: string, workerIdOrLabel: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    const next = list.map((w) => ({
      ...w,
      focused: w.workerId === workerIdOrLabel || w.label === workerIdOrLabel || w.sessionId === workerIdOrLabel,
    }));
    this.orcaWorkersByLead.set(leadThreadId, next);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
  }

  async acknowledgeOrcaWorkerDone(leadThreadId: string, workerId: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    let changed = false;
    const next = list.map((w) => {
      if (w.workerId === workerId && w.status === 'done') {
        changed = true;
        return { ...w, status: 'idle' as const };
      }
      return w;
    });
    if (!changed) return;
    this.orcaWorkersByLead.set(leadThreadId, next);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
  }

  async updateOrcaWorker(
    leadThreadId: string,
    workerId: string,
    patch: OrcaUpdateWorkerOptions,
  ): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    const next = list.map((w) => {
      if (w.workerId !== workerId) return w;
      const role = patch.role?.trim() || w.role;
      const label = patch.label?.trim() || w.label;
      return { ...w, role, label, title: `Worker · ${role}` };
    });
    this.orcaWorkersByLead.set(leadThreadId, next);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
  }

  async listBackgroundCommands(threadId: string): Promise<unknown> {
    return { tasks: [...(this.backgroundCommandsByThread.get(threadId) ?? [])], pendingContinuations: 0 };
  }

  async readBackgroundCommandOutput(threadId: string, taskId: string): Promise<unknown> {
    const known = this.backgroundCommandsByThread.get(threadId)?.some((task) => task.taskId === taskId);
    if (!known) return { ok: false, reason: 'not_found' };
    const tick = Math.floor(Date.now() / 1000);
    const text =
      taskId === 'demo-bg-dev'
        ? [
            '> @cindy/nara@0.0.0 dev:web',
            '> vite --config web/vite.config.ts',
            '',
            '  VITE v6.3.5  ready in 412 ms',
            '',
            '  ➜  Local:   http://localhost:5173/',
            '  ➜  Network: http://192.168.1.24:5173/',
            `[vite] hmr update /src/components/ThreadView.tsx (x${(tick % 7) + 1})`,
          ].join('\n')
        : Array.from({ length: 24 }, (_, i) =>
            i % 6 === 5
              ? ` Test Files  1 passed (1)   Tests  ${48 + (i % 4)} passed`
              : ` ✓ transcriptModel > case ${tick - 24 + i} (${(i * 7) % 40} ms)`,
          ).join('\n');
    return { ok: true, text, size: text.length, ageMs: (tick % 5) * 1000, truncated: false };
  }

  async stopBackgroundCommand(threadId: string, taskId: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const list = this.backgroundCommandsByThread.get(threadId);
    if (!list) return;
    this.backgroundCommandsByThread.set(
      threadId,
      list.filter((task) => task.taskId !== taskId),
    );
  }

  async archiveOrcaWorker(leadThreadId: string, workerId: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    const target = list.find((w) => w.workerId === workerId || w.sessionId === workerId);
    if (target) {
      const wKey = target.executionDevice
        ? `${target.executionDevice.deviceId}::${target.executionDevice.remoteSessionId}`
        : `${leadRec.thread.executorId}::${target.sessionId}`;
      const wRec = this.records.get(wKey);
      if (wRec) {
        wRec.thread = { ...wRec.thread, status: 'archived', running: false };
      }
    }
    const remaining = list.filter((w) => w !== target);
    if (remaining.length > 0 && !remaining.some((w) => w.focused)) {
      remaining[0] = { ...remaining[0]!, focused: true };
    }
    this.orcaWorkersByLead.set(leadThreadId, remaining);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-worker-archive', threadId: leadThreadId } });
  }
}

export function createDemoRuntime(scenario: DemoScenario): DemoNaraRuntime {
  return new DemoNaraRuntime(scenario);
}
