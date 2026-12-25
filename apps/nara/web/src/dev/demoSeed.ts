import { orcaWorkerSessionTitle } from '@cindy/maker-shared/orca-team';
import type { NaraOrcaTeamWorker } from '../orca';
import type { UsageCostMoney } from '@cindy/maker-shared/usage-cost-details';
import type {
  LogEntry,
  PendingInteractionEntry,
  RawMessage,
  RunnerDevice,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../types';
import { DEMO_ATTACHMENTS_SESSION_ID, buildDemoAttachmentMessages } from './demoAttachments';
import { DEMO_AUTO_RESUME_SESSION_ID, buildDemoAutoResumeMessages } from './demoAutoResume';
import {
  DEMO_QUEUE_SESSION_ID,
  buildDemoQueueMessages,
  buildDemoQueueProjection,
} from './demoQueue';
import {
  DEMO_FAILED_ATTEMPTS_SESSION_ID,
  DEMO_PLUGIN_PAGE_SESSION_ID,
  DEMO_PLUGIN_ROWS_SESSION_ID,
  buildDemoFailedAttemptsMessages,
  buildDemoPluginRowsMessages,
} from './demoPluginRows';
import {
  DEMO_GHOST_CARDS_SESSION_ID,
  buildDemoGhostCardsMessages,
} from './demoGhostCards';
import { DEMO_RICH_ANSWER } from './demoRichAnswer';
import {
  DEMO_SYSTEM_CARDS_SESSION_ID,
  buildDemoSystemCardsMessages,
} from './demoSystemCards';
import { DEMO_PR_THREADS, buildDemoPrMessages } from './demoPrStates';
import { buildDemoAgentsRecord } from './demoAgents';
import { buildDemoCommandImagesRecord } from './demoCommandImages';
import { buildDemoTablesRecord } from './demoTables';
import {
  DEMO_WORK_DETAILS_SESSION_ID,
  DEMO_WORK_FOLD_SESSION_ID,
  buildDemoWorkDetailsMessages,
  buildDemoWorkFoldMessages,
} from './demoWorkFold';

export type DemoScenario = 'default' | 'empty' | 'offline' | 'login' | 'legacy';

export interface DemoThreadUsage {
  contextTokens: number;
  contextWindow: number;
  totalTokenUsage: number;
  totalMoney?: UsageCostMoney;
  claudeRoute?: 'gateway' | 'subscription' | null;
}

export interface DemoThreadRecord {
  thread: UnifiedThread;
  messages: RawMessage[];
  pendingInteractions: PendingInteractionEntry[];
  pendingModelIntent?: ThreadModelSwitchIntent | null;
  inTurn: boolean;
  inputProjection?: Record<string, unknown>;
  usage?: DemoThreadUsage;
  liveStream?: {
    thinking: string;
    tool: { name: string; input: Record<string, unknown> };
    chunks: string[];
  };
}

export const HOUR = 60 * 60 * 1000;

export const DAY = 24 * HOUR;

export function buildDemoSeed(scenario: DemoScenario, now: number): {
  runners: RunnerDevice[];
  records: Map<string, DemoThreadRecord>;
  orcaWorkersByLead: Map<string, NaraOrcaTeamWorker[]>;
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
      path: allOffline || studioLegacy ? null : 'direct',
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
      relayVia: allOffline ? null : 'webrtc',
      rttMs: allOffline ? null : 46,
      linked: !allOffline && scenario !== 'empty',
      isSelf: false,
    },
    {
      deviceId: 'runner-office',
      name: 'Windows · Office',
      online: !allOffline && scenario !== 'empty',
      remoteControlEnabled: true,
      busy: false,
      platform: 'win32',
      appVersion: '0.19.4',
      lastSeenAt: allOffline ? now - 3 * HOUR : now - 8_000,
      transport: 'agent-net',
      path: allOffline ? null : 'relay',
      relayVia: allOffline ? null : 'websocket',
      rttMs: allOffline ? null : 132,
      linked: false,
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
  const orcaWorkersByLead = new Map<string, NaraOrcaTeamWorker[]>();
  if (scenario === 'empty' || scenario === 'login') {
    return { runners, records, orcaWorkersByLead, logs };
  }

  const addRecord = (rec: DemoThreadRecord) => {
    records.set(rec.thread.id, rec);
  };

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
      title: 'Worker · 美术 · art',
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
      title: 'Worker · 策划 · design',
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
      title: 'Worker · 美术 · art',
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
      title: 'Worker · 策划 · design',
    },
  ]);

  const checkoutLead: UnifiedThread = {
    id: 'runner-studio::sess-orca-checkout',
    sessionId: 'sess-orca-checkout',
    executorId: 'runner-studio',
    executorName: 'MacBook Pro · Studio',
    executorOnline: !allOffline,
    title: 'Rework the checkout flow',
    preview: 'Both reviewers signed off on the new payment form.',
    workingDir: '/workspace/cindy',
    projectDir: '/workspace/cindy',
    projectName: 'cindy',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    effort: 'high',
    fastMode: false,
    orcaRole: 'lead',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: now - 60 * 60 * 1000,
    updatedAt: now - 90_000,
  };
  const checkoutTeam = [
    { role: 'developer', label: 'developer', preview: 'Payment form moved to the new layout.' },
    { role: 'developer', label: 'developer-2', preview: 'Order summary now updates as you type.' },
    { role: 'reviewer', label: 'frontend', preview: 'Form validation reads well.' },
    { role: 'reviewer', label: 'backend', preview: 'Payment webhook reads well.' },
    { role: 'tester', label: 'tester', buddyName: 'Clara', preview: 'Checked three declined cards.' },
  ];
  const checkoutThreads: UnifiedThread[] = checkoutTeam.map(({ role, label, preview }, index) => ({
    ...checkoutLead,
    id: `${checkoutLead.id}-w${index + 1}`,
    sessionId: `${checkoutLead.sessionId}-w${index + 1}`,
    title: orcaWorkerSessionTitle(role, label),
    preview,
    source: 'orca',
    orcaRole: 'worker',
    orcaLeadSessionId: checkoutLead.sessionId,
    createdAt: checkoutLead.createdAt + (index + 1) * 60_000,
  }));
  for (const thread of [checkoutLead, ...checkoutThreads]) {
    addRecord({
      thread,
      inTurn: false,
      pendingInteractions: [],
      messages: [
        { id: `m-${thread.sessionId}`, role: 'assistant', content: thread.preview!, createdAt: thread.updatedAt },
      ],
    });
  }
  orcaWorkersByLead.set(
    checkoutLead.id,
    checkoutTeam.map(({ role, label, buddyName }, index) => ({
      workerId: `w-checkout-${index + 1}`,
      sessionId: checkoutThreads[index]!.sessionId,
      role,
      label,
      ...(buddyName ? { buddyName } : {}),
      status: 'idle',
      focused: index === 0,
      agentKind: 'claude-code',
      model: checkoutLead.model,
      effort: 'high',
      title: checkoutThreads[index]!.title,
    })),
  );

  addRecord({
    thread: {
      id: 'runner-studio::sess-stream',
      permissionMode: 'auto',
      sessionId: 'sess-stream',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Refine Nara sidebar spacing and dark-mode contrast',
      preview: 'Auditing CSS custom properties across ThreadSidebar and ThreadView…',
      workingDir: '/workspace/cindy/.worktrees/nara-ui-polish',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      createdBySession: { sessionId: 'sess-buddy-cindy-main', botId: 'bot-cindy' },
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
        id: 'm-stream-bg-build',
        toolUseId: 'demo-bg-build',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'pnpm --filter @cindy/nara build', run_in_background: true },
        },
        createdAt: now - 10 * 60 * 1000,
        agentMeta: {
          agentTaskStatus: 'failed',
          backgroundBashResult: { taskId: 'demo-bg-build', summary: 'exit code 1' },
        },
      },
      {
        id: 'm-stream-demo-bg-build-result',
        toolUseId: 'demo-bg-build',
        role: 'tool_result',
        content: 'Command running in background with ID: demo-bg-build',
        createdAt: now - 10 * 60 * 1000 + 1_000,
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
        id: 'm-stream-plan-result',
        toolUseId: 'demo-call-plan',
        role: 'tool_result',
        content: 'Plan updated.',
        createdAt: now - 99_500,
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
            old_string: '.nara-activity-file {\n  display: inline-flex;\n  gap: 4px;\n}',
            new_string:
              '.nara-activity-file {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n}',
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
    usage: {
      contextTokens: 86_000,
      contextWindow: 200_000,
      totalTokenUsage: 194_000,
      totalMoney: { amount: 0.78, currency: 'USD', kind: 'value-estimate', approximate: true },
      claudeRoute: 'subscription',
    },
    liveStream: undefined,
  });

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
    usage: {
      contextTokens: 144_000,
      contextWindow: 200_000,
      totalTokenUsage: 412_000,
      totalMoney: { amount: 1.84, currency: 'USD', kind: 'value-estimate', approximate: true },
      claudeRoute: 'subscription',
    },
    messages: buildDemoWorkFoldMessages(now),
  });

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_WORK_DETAILS_SESSION_ID}`,
      sessionId: DEMO_WORK_DETAILS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Settings structure review',
      preview: '两项检查都通过，继续看 CI。',
      pinned: false,
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'cc',
      model: 'claude-fable-5-2',
      providerId: 'anthropic',
      effort: 'high',
      status: 'active',
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 6 * 60 * 1000,
      updatedAt: now - 50_000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoWorkDetailsMessages(now),
  });

  for (const item of DEMO_PR_THREADS) {
    const updatedAt = now - item.hoursAgo * 60 * 60 * 1000;
    addRecord({
      thread: {
        id: `runner-studio::${item.sessionId}`,
        sessionId: item.sessionId,
        executorId: 'runner-studio',
        executorName: 'MacBook Pro · Studio',
        executorOnline: !allOffline,
        title: item.title,
        preview: item.preview,
        workingDir: '/workspace/atlas',
        projectDir: '/workspace/atlas',
        projectName: 'atlas',
        agentKind: 'cc',
        model: 'claude-fable-5-2',
        providerId: 'anthropic',
        effort: 'high',
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: updatedAt - 60 * 60 * 1000,
        updatedAt,
      },
      inTurn: false,
      pendingInteractions: [],
      messages: buildDemoPrMessages(item.sessionId, now, item.hoursAgo),
    });
  }

  addRecord(buildDemoAgentsRecord(now, !allOffline));
  addRecord(buildDemoCommandImagesRecord(now, !allOffline));
  addRecord(buildDemoTablesRecord(now, !allOffline));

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
      createdBySession: { sessionId: 'sess-buddy-cindy-main', botId: 'bot-cindy' },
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

  addRecord({
    thread: {
      id: 'runner-studio::sess-remote-cards',
      sessionId: 'sess-remote-cards',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Remote confirmations: feedback, sign-in & plugin setup',
      preview: 'Waiting for feedback confirmation, GitHub sign-in & plugin setup',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: 4,
      createdAt: now - 90 * 60 * 1000,
      updatedAt: now - 4 * 60 * 1000,
    },
    inTurn: false,
    messages: [
      {
        id: 'm-rc-1',
        role: 'user',
        content: 'Draft a GitHub issue for the reconnect regression and finish connecting the GitHub plugin.',
        createdAt: now - 25 * 60 * 1000,
      },
      {
        id: 'm-rc-handoff-record',
        clientId: 'input-handoff-result:req-handoff-prev',
        role: 'user',
        content:
          '[UI_ACTION_TRIGGER][Input handoff ended] status=succeeded steps=2 origin=https://github.com/login answered_on="Cindy Web"',
        createdAt: now - 12 * 60 * 1000,
      },
      {
        id: 'm-rc-2',
        role: 'assistant',
        content:
          'Prepared the public feedback draft, paused on the GitHub sign-in prompt, and queued the GitHub plugin setup steps below.',
        createdAt: now - 4 * 60 * 1000,
      },
    ],
    pendingInteractions: [
      {
        request: {
          requestId: 'req-issue-demo-1',
          kind: 'issue_confirm',
          remoteConfirmSupported: true,
          draft: {
            title: 'Reconnect drops pending input handoff after network switch',
            body: '### Summary\nWhen switching Wi-Fi networks mid-turn, the cached Device Link ticket triggers a 4001 close before the pending interaction resyncs.\n\n### Steps\n1. Start a session with an active remote card.\n2. Switch networks and wait for reconnect.\n\n## 相关日志\n```text\n[device-link] close=4001 retry=1\n```',
            type: 'bug',
          },
          submissionIdentity: { kind: 'platform', login: 'cindy-bot' },
          githubUserIdentity: { kind: 'github-user', login: 'alexchen' },
          suggestedPublicName: 'Alex Chen',
          env: {
            appVersion: '0.18.0',
            platform: 'darwin',
            arch: 'arm64',
            osVersion: '15.3',
            harness: 'claude-code',
            modelId: 'claude-opus-5-5',
            region: 'global',
          },
        },
      },
      {
        request: {
          requestId: 'req-handoff-demo-1',
          kind: 'input_handoff',
          revision: 1,
          phase: 'ready',
          remoteInput: true,
          liveView: true,
          purpose: 'Sign in to GitHub',
          note: 'Enter credentials or approve with the one-time device code.',
          source: { app: 'Chrome', origin: 'https://github.com' },
          deviceCode: {
            code: 'WDJB-MJHT',
            url: 'https://github.com/login/device',
            origin: 'https://github.com',
          },
          controls: [
            {
              id: 'username',
              kind: 'text',
              label: 'Username or email',
              contentType: 'email',
              placeholder: 'alex@example.com',
            },
            {
              id: 'password',
              kind: 'text',
              label: 'Password',
              contentType: 'password',
            },
          ],
        },
      },
      {
        request: {
          requestId: 'req-plugin-demo-1',
          kind: 'plugin_setup',
          revision: 1,
          remoteOauth: true,
          remoteSecret: true,
          remoteConnection: true,
          ghost: { id: 'github', name: 'GitHub' },
          intro: 'Connect your GitHub account or configure an enterprise instance to run repository tools.',
          steps: [
            {
              id: 'step-oauth',
              title: 'Authorize GitHub account',
              description: 'Sign in using a one-time device code in your browser.',
              phase: 'pending',
              action: { kind: 'oauth_connect', id: 'oauth_connect:github' },
            },
            {
              id: 'step-secret',
              title: 'Webhook signing secret',
              description: 'Stored encrypted on MacBook Pro · Studio only.',
              phase: 'pending',
              action: {
                kind: 'inline_form',
                id: 'inline_form:webhook_secret',
                form: {
                  fields: [
                    {
                      label: 'Webhook secret',
                      description: 'Used to verify incoming GitHub event signatures.',
                      placeholder: 'whsec_…',
                      maxLength: 256,
                    },
                  ],
                },
              },
            },
            {
              id: 'step-conn',
              title: 'GitHub Enterprise host',
              description: 'Optional self-hosted instance connection.',
              phase: 'pending',
              action: {
                kind: 'manage_connection',
                id: 'manage_connection:connection:ghe',
              },
            },
            {
              id: 'step-desktop',
              title: 'Local SSH agent bridge',
              description: 'Requires local keychain confirmation on the host computer.',
              phase: 'pending',
              action: { kind: 'open_plugin_settings', id: 'open_plugin_settings:ssh' },
            },
          ],
        },
      },
      {
        request: {
          requestId: 'req-rename-demo-1',
          kind: 'rename_sessions_confirm',
        },
      },
    ],
  });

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
      createdBySession: {
        sessionId: 'runner-studio::sess-buddy-cindy-main',
        deviceId: 'runner-studio',
        botId: 'bot-cindy',
      },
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

  const asyncQuestions = [
    {
      requestId: 'req-async-1',
      persistId: 'm-async-ask-1',
      questions: [
        {
          id: 'req-async-1',
          question: 'Which export format should the monthly report use?',
          options: [{ label: 'CSV' }, { label: 'Excel workbook' }, { label: 'PDF' }],
          multiSelect: true,
        },
      ],
    },
    {
      requestId: 'req-async-2',
      persistId: 'm-async-ask-2',
      questions: [{ id: 'req-async-2', question: 'Who should receive the report each month?' }],
    },
  ];
  addRecord({
    thread: {
      id: 'runner-studio::sess-async-questions',
      sessionId: 'sess-async-questions',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Monthly report export',
      preview: 'Preparing the export while waiting for two answers',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'codex',
      model: 'gpt-5-codex',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: asyncQuestions.length,
      createdAt: now - 50 * 60 * 1000,
      updatedAt: now - 9 * 60 * 1000,
    },
    inTurn: false,
    messages: [
      {
        id: 'm-async-1',
        role: 'user',
        content: 'Set up the monthly report export.',
        createdAt: now - 50 * 60 * 1000,
      },
      {
        id: 'm-async-2',
        role: 'assistant',
        content: 'I am checking the existing exporter. Two details would help in the meantime.',
        createdAt: now - 10 * 60 * 1000,
      },
      ...asyncQuestions.map(({ requestId, persistId, questions }) => ({
        id: persistId,
        clientId: persistId,
        role: 'ask_user',
        content: JSON.stringify({ requestId, status: 'pending', questions }),
        createdAt: now - 9 * 60 * 1000,
      })),
    ],
    pendingInteractions: asyncQuestions.map(({ requestId, persistId, questions }) => ({
      persistId,
      request: { requestId, kind: 'ask_user_question', delivery: 'async', questions },
    })),
  });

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
      createdBySession: { sessionId: 'sess-buddy-cindy-main', botId: 'bot-cindy' },
      agentKind: 'pi',
      model: 'claude-sonnet-4-5',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: true,
      unreadAttention: true,
      activityCompletionToken: 'demo:sess-long-1',
      waitingOn: 'user',
      pendingInteractionCount: 0,
      createdAt: now - 8 * HOUR,
      updatedAt: now - 42 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    usage: {
      contextTokens: 184_000,
      contextWindow: 200_000,
      totalTokenUsage: 528_000,
      totalMoney: { amount: 2.36, currency: 'USD', kind: 'actual-cost', approximate: false },
    },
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
        agentMeta: {
          turnUsageDetails: {
            inputTokens: 28_000,
            outputTokens: 9_600,
            cacheReadTokens: 214_000,
            cacheCreateTokens: 32_000,
            totalTokens: 283_600,
          },
          modelMismatch: {
            selected: 'claude-sonnet-4-5',
            actual: 'claude-sonnet-4-5-fallback',
          },
        },
        createdAt: now - 41.5 * 60 * 1000,
      },
      {
        id: 'm-long-provider',
        role: 'assistant',
        content: '',
        agentMeta: {
          modelChange: {
            fromModel: 'claude-sonnet-4-5',
            toModel: 'claude-sonnet-4-5',
            modelOnly: true,
            fromProviderId: 'anthropic',
            toProviderId: 'anthropic-work',
            fromProviderDeviceId: 'runner-studio',
            toProviderDeviceId: 'runner-studio',
          },
        },
        createdAt: now - 41.25 * 60 * 1000,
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
      {
        id: 'm-long-switch-resumed',
        role: 'agent_switch',
        content: JSON.stringify({
          fromAgentKind: 'pi',
          toAgentKind: 'claude-code',
          fromModel: 'kimi-k3',
          toModel: 'claude-opus-5-5',
          handoff:
            '== Intervening updates ==\n1. Added regression test for close(4401) clearing cached ticket.\n2. Verified wsTicketSocket.test.ts passes (14/14).\n3. Relocated run to Linux Build Box under quota rebalance.\n4. Rebuilt context after overflow with condensed recap.\n== end; the user\'s new message follows ==',
          handoffCoverage: 'condensed',
          handoffWorkLedgerCount: 4,
          nativeHistory: 'restored',
          resumed: true,
        }),
        createdAt: now - 39.5 * 60 * 1000,
      },
      {
        id: 'm-long-from-docs',
        clientId: 'm-long-from-docs',
        role: 'user',
        content: [
          '架构图里的重连时序已按你这边的修复核对完，下面是需要同步的结论。',
          '### 结论',
          '1. 关闭码 `4001` 与 `4401` 都要先丢弃缓存 ticket，再走带抖动的重连。',
          '2. 唤醒后的首次重连不复用休眠前的握手状态，Noise 会话整体重建。',
          '3. 抖动窗口取 `250–1250 ms`，上限 5 次，之后退回指数退避。',
          '### 时序',
          '```text\nwake → close(4001) → drop ticket → jitter → fetch ticket → open → noise handshake → resume\n```',
          '### 逐项核对',
          '- 浏览器侧：`wsTicketSocket` 在 `close` 事件里同步清缓存，避免并发重连拿到旧 ticket。',
          '- Worker 侧：ticket 校验失败统一返回 `4401`，不再区分过期与签名不符。',
          '- 设备侧：收到新握手后丢弃旧会话的未确认帧，由浏览器重放。',
          '- 文档侧：时序图新增「唤醒」泳道，并标出 ticket 的生命周期。',
          '### 仍待确认',
          '- 切换网络但未休眠时，`online` 事件是否也应触发一次主动重连。',
          '- 多标签页共享连接时，跟随标签页是否需要感知 ticket 更换。',
          '- 抖动上限用尽后的提示文案，是否沿用现有的离线横幅。',
          '如果这三点没有异议，我会把图和说明一起合入文档仓库。',
        ].join('\n\n'),
        agentMeta: {
          origin: {
            kind: 'session',
            senderSessionId: 'runner-studio::sess-docs-old',
            senderSessionTitle: 'Write zero-knowledge E2EE architecture diagram',
          },
        },
        createdAt: now - 39 * 60 * 1000,
      },
      {
        id: 'm-long-from-docs-reply',
        role: 'assistant',
        content: '三点都没有异议：`online` 事件触发一次主动重连，跟随标签页不感知 ticket 更换，提示沿用离线横幅。',
        createdAt: now - 38.5 * 60 * 1000,
      },
    ],
  });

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
      running: !allOffline,
      needsYou: false,
      waitingOn: 'schedule',
      pendingInteractionCount: 0,
      createdAt: now - 10 * HOUR,
      updatedAt: now - 3 * HOUR,
      ...(allOffline ? {} : { runningActivityAt: now - 10_000, autoRunStartedAtMs: now - 20_000 }),
    },
    inTurn: !allOffline,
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
          '- 架构摘要 PDF：[e2ee-architecture-summary.pdf](docs/e2ee-architecture-summary.pdf)',
          '- 季度指标表：[metrics-q4.xlsx](data/metrics-q4.xlsx)（旧格式：[legacy-ledger.xls](data/legacy-ledger.xls)）',
          '- 中转拓扑图：[relay-topology.drawio](diagrams/relay-topology.drawio)',
          '- 3D 晶体模型：[prism-crystal.glb](assets/prism-crystal.glb)',
          '- 握手校验脚本：[verify-handshake.ts](scripts/verify-handshake.ts)',
          '- 延迟采样：[latency.csv](data/latency.csv)',
          '- 可交互演示：[handshake.html](diagrams/handshake.html)',
          '- 多文件站点预览：[site/index.html](site/index.html)',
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
          '',
          '````carousel',
          '### 1 · 零知识边界',
          '',
          '浏览器与设备在本地完成 Noise 握手，中转层只看到定长填充密文。',
          '<!-- slide -->',
          '### 2 · 会话密钥派生',
          '',
          '```ts',
          'const session = await handshake(device, { staticKey: keys.privateKey });',
          '```',
          '<!-- slide -->',
          '### 3 · 介质传输上限',
          '',
          '| 格式 | 预览方式 | 上限 |',
          '| --- | --- | --- |',
          '| PDF | 本地渲染 | 30 MiB |',
          '| XLSX | 本地表格 | 20 MiB |',
          '| Draw.io | 隔离沙箱 | 2 MiB |',
          '| GLB / GLTF | WebGL 3D | 50 MiB |',
          '````',
          '',
          '加密帧结构示意：',
          '',
          '```svg',
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 128" width="520" height="128">',
          '  <title>Noise frame layout</title>',
          '  <rect x="12" y="20" width="96" height="52" rx="10" fill="#ede9f7" stroke="#5b4696" stroke-width="1.5"/>',
          '  <text x="60" y="44" text-anchor="middle" font-size="13" fill="#241a3d">Header</text>',
          '  <text x="60" y="60" text-anchor="middle" font-size="11" fill="#5a546a">16 B</text>',
          '  <rect x="120" y="20" width="256" height="52" rx="10" fill="#e6f4ee" stroke="#1f7a53" stroke-width="1.5"/>',
          '  <text x="248" y="44" text-anchor="middle" font-size="13" fill="#133d2b">ChaCha20 Ciphertext</text>',
          '  <text x="248" y="60" text-anchor="middle" font-size="11" fill="#2f6b50">variable payload</text>',
          '  <rect x="388" y="20" width="120" height="52" rx="10" fill="#fef3dc" stroke="#a07013" stroke-width="1.5"/>',
          '  <text x="448" y="44" text-anchor="middle" font-size="13" fill="#4f3506">Poly1305</text>',
          '  <text x="448" y="60" text-anchor="middle" font-size="11" fill="#7c560d">16 B tag</text>',
          '  <line x1="12" y1="88" x2="508" y2="88" stroke="#9b94ad" stroke-width="1" stroke-dasharray="4 4"/>',
          '  <text x="260" y="108" text-anchor="middle" font-size="11">',
          '    <tspan fill="#5b4696">AAD routed</tspan>',
          '    <tspan fill="#7a738c"> · </tspan>',
          '    <tspan fill="#1f7a53">End-to-end encrypted</tspan>',
          '    <tspan fill="#7a738c"> · </tspan>',
          '    <tspan fill="#a07013">Authenticated</tspan>',
          '  </text>',
          '</svg>',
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
      {
        id: 'm-docs-media-tool',
        toolUseId: 'demo-docs-media-1',
        role: 'tool_use',
        content: {
          toolName: 'mcp__cindy__export_briefing',
          input: { target: 'runcindy-docs' },
        },
        createdAt: now - 4 * DAY + 95_000,
      },
      {
        id: 'm-docs-media-result',
        toolUseId: 'demo-docs-media-1',
        role: 'tool_result',
        content: JSON.stringify({
          summary: 'Exported audio briefing and 3D prism model.',
          xdt_audio_tracks: [
            {
              title: 'briefing-summary.wav',
              audioUrl: 'xdt-audio://open?path=%2Fworkspace%2Fruncindy-docs%2Faudio%2Fbriefing-summary.wav',
            },
          ],
          _xdt_model_files: [
            {
              name: 'prism-crystal.glb',
              url: 'xdt-file://open?path=%2Fworkspace%2Fruncindy-docs%2Fassets%2Fprism-crystal.glb',
            },
          ],
        }),
        createdAt: now - 4 * DAY + 96_000,
      },
    ],
  });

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
      createdBySession: { sessionId: 'sess-buddy-clara-main', botId: 'bot-clara' },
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
      id: `runner-studio::${DEMO_PLUGIN_PAGE_SESSION_ID}`,
      sessionId: DEMO_PLUGIN_PAGE_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Release Radar',
      preview: 'Interactive plugin page · 3 / 4 gates passed',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: null,
      model: null,
      source: 'plugin-page',
      pluginSession: { instanceId: 'demo-release-radar', name: 'Release Radar' },
      pluginPageActivityPhase: 'running',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 15 * 60 * 1000,
      updatedAt: now - 14 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [],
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
      createdBySession: { sessionId: 'sess-buddy-dash-main', botId: 'bot-dash' },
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

  for (const [index, groupName] of ['household', 'Nara Release Squad'].entries()) {
    const sessionId = `sess-group-summary-${index + 1}`;
    addRecord({
      thread: {
        id: `runner-studio::${sessionId}`,
        sessionId,
        executorId: 'runner-studio',
        executorName: 'MacBook Pro · Studio',
        executorOnline: !allOffline,
        title: 'Weekly summary',
        preview: index === 0 ? 'Groceries and repairs are done.' : 'Two release blockers left.',
        workingDir: '/workspace/cindy',
        projectDir: '/workspace/cindy',
        projectName: 'cindy',
        createdBySession: {
          sessionId: `sess-group-dash-${index + 1}`,
          botId: 'bot-dash',
          groupName,
        },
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
        createdAt: now - 50 * 60 * 1000,
        updatedAt: now - (40 + index) * 60 * 1000,
      },
      inTurn: false,
      pendingInteractions: [],
      messages: [
        {
          id: `m-group-summary-${index + 1}`,
          role: 'user',
          content: 'Summarize this week for the group.',
          createdAt: now - 50 * 60 * 1000,
        },
      ],
    });
  }

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_AUTO_RESUME_SESSION_ID}`,
      sessionId: DEMO_AUTO_RESUME_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'PR status after auto-resume',
      preview: 'All checks are green. Ready to merge.',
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
      createdAt: now - 8 * 60 * 1000,
      updatedAt: now - 5 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoAutoResumeMessages(now),
  });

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
      createdBySession: { sessionId: 'sess-buddy-cindy-main', botId: 'bot-cindy' },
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
      companionRole: 'canonical',
      source: 'bot',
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
      companionRole: 'routine',
      source: 'bot',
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
      companionRole: 'canonical',
      source: 'bot',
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
        createdAt: now - 11 * HOUR,
      },
      {
        id: 'm-cl-2',
        role: 'assistant',
        content: '账单清单草稿已准备好，待确认金额与发送时间。\n\n- 云服务 3 笔\n- 外包 2 笔\n- 设计工具 4 笔\n\n我会在每张账单到齐后更新这里。',
        createdAt: now - 11 * HOUR + 10_000,
      },
      {
        id: 'm-cl-3',
        role: 'user',
        content: '好，到齐了告诉我，有差异单独说。',
        createdAt: now - 10 * HOUR - 60_000,
      },
      ...[
        '云服务账单已到齐，三笔合计与预算一致。\n\n1. 计算资源：无差异\n2. 对象存储：比上月少 4%\n3. 流量：无差异\n\n下一步等外包账单。',
        '外包账单收到两笔，其中一笔的工时比合同多 3 小时。\n\n- 合同：40 小时\n- 账单：43 小时\n\n已经整理好差异说明，等你看过再发给对方。',
        '设计工具的四笔订阅都核对完了。\n\n有一个席位连续 60 天没有使用，可以在下次续费前取消，每月能省一个席位的费用。',
        '本月清单已经完整：9 笔里 8 笔无差异，1 笔等你确认外包工时。\n\n确认后我就把付款时间排到 25 日。',
      ].flatMap((content, i): RawMessage[] => [
        {
          id: `m-cl-r${i + 1}-ask`,
          role: 'user',
          content: ['云服务的先看。', '接着看外包。', '订阅也过一遍。', '给我一个总结。'][i]!,
          createdAt: now - (9.5 - i * 0.15) * HOUR,
        },
        {
          id: `m-cl-r${i + 1}`,
          role: 'assistant',
          content,
          createdAt: now - (9.5 - i * 0.15) * HOUR + 60_000,
        },
      ]),
    ],
  });

  addRecord({
    thread: {
      id: 'runner-studio::sess-buddy-dash-main',
      sessionId: 'sess-buddy-dash-main',
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Dash',
      preview: 'Canary build passed all 181 suites; ready to promote.',
      workingDir: '/workspace/Buddy Dash',
      projectDir: '/workspace/Buddy Dash',
      projectName: 'Buddy Dash',
      companionId: 'bot-dash',
      companionRole: 'canonical',
      source: 'bot',
      isBuddyThread: true,
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 6 * DAY,
      updatedAt: now - 2 * HOUR,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      ...Array.from({ length: 120 }, (_, i): RawMessage[] => {
        const at = now - (124 - i) * HOUR;
        return [
          {
            id: `m-da-h${i}-ask`,
            role: 'user',
            content: `Hourly canary check #${i + 1}?`,
            createdAt: at,
          },
          {
            id: `m-da-h${i}`,
            role: 'assistant',
            content: `Check #${i + 1}: all suites green, bundle size steady.`,
            createdAt: at + 30_000,
          },
        ];
      }).flat(),
      {
        id: 'm-da-1',
        role: 'user',
        content: 'Check whether tonight’s canary build is green before deployment.',
        createdAt: now - 2 * HOUR - 60_000,
      },
      {
        id: 'm-da-2',
        role: 'assistant',
        content: 'Canary build passed all 181 suites with zero regressions; ready to promote whenever you are.',
        createdAt: now - 2 * HOUR,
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
      createdBySession: { sessionId: 'sess-buddy-cindy-main', botId: 'bot-cindy' },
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

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_GHOST_CARDS_SESSION_ID}`,
      sessionId: DEMO_GHOST_CARDS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'GitHub Actions & PR cards',
      preview: 'Deploy Staging is on job 3 of 4, Release Check hit an E2E failure, and PR #482 is ready.',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      status: 'active',
      pinned: true,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 6 * 60 * 1000,
      updatedAt: now - 5 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoGhostCardsMessages(now),
  });

  addRecord({
    thread: {
      id: `runner-studio::${DEMO_SYSTEM_CARDS_SESSION_ID}`,
      sessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: !allOffline,
      title: 'Cards & Session Controls Showcase',
      preview: 'Goal finished · 6 turns · 4m 12s',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      source: 'cindy-make',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: now - 30 * 60 * 1000,
      updatedAt: now - 2 * 60 * 1000,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: buildDemoSystemCardsMessages(now),
  });

  return { runners, records, orcaWorkersByLead, logs };
}

export function demoSendToSessionRows(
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
