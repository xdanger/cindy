import type { SubagentRun, SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';
import type { RawMessage } from '../types';
import type { DemoThreadRecord } from './demoSeed';

export const DEMO_AGENTS_SESSION_ID = 'sess-agents';
export const DEMO_AGENTS_THREAD_ID = `runner-studio::${DEMO_AGENTS_SESSION_ID}`;
export const DEMO_WORKFLOW_TASK_ID = 'demo-workflow-audit';
const FAILED_IMAGE_ID = 'c4'.repeat(32);
const LIVE_STEP_MS = 3_500;
const MINUTE = 60_000;

const HISTORY: ReadonlyArray<readonly [prompt: string, answer: string]> = [
  ['先把设置页现有的入口列一遍，标出哪些在手机上点不到。', '一共 14 个入口，其中「快捷键」「设备」和「模型」在 380px 宽度下被挤出了可视区域。'],
  ['为什么快捷键页在平板上会横向滚动？', '表格的第二列写死了 `min-width: 320px`，加上内边距后超过了容器。改成 `minmax(0, 1fr)` 就好。'],
  ['改掉，顺便看看其他页有没有同样的写法。', '已改。另外两处在 `ProviderUsageView` 和 `DevicesView`，一起处理了。'],
  ['深色模式下分割线太亮。', '分割线用了正文的边框色，换成 `--nara-border` 后对比度从 2.1 降到 1.4，安静多了。'],
  ['切换开关的点击区域够大吗？', '不够：视觉尺寸 36×20，实际点击区域也是 36×20。我把整行变成了点击区域，高度 44px。'],
  ['导航的选中态跟悬停态分不清。', '选中态改用更重的字重和常驻底色，悬停只变底色，两者可以同时出现而不冲突。'],
  ['把「默认模型」放到最前面。', '已移动。它是打开设置后最常改的一项，过去三十天占了 41% 的点击。'],
  ['语言列表里文言为什么有两个？', '一个是简体，一个是繁体，内容来自两份独立的词条文件。列表里已经分别标注。'],
  ['离线的时候这些设置还能改吗？', '本机设置可以。设备上的设置需要设备在线，所以离线时开关会变灰，悬停能看到原因。'],
  ['加载时先闪一下默认值，再跳成真实值。', '根因是首屏用了静态默认值。现在先读本地缓存，没有缓存时显示占位，不再跳变。'],
  ['写个测试盯住这个行为。', '已加：缓存命中时首帧就是真实值；缓存缺失时首帧没有开关。两条都通过。'],
  ['搜索设置能不能支持拼音首字母？', '可以，不过要多带 30 KB 的对照表。建议先用英文关键词别名覆盖最常搜的十几项。'],
  ['先按别名做。', '别名表已加好，搜「yy」会命中「语言」，搜「ms」会命中「模型」。'],
  ['手机上返回按钮离拇指太远。', '改为支持左缘右滑返回，顶部的返回按钮保留。'],
  ['保存失败时用户能看到什么？', '开关会退回原值，并在这一行下面出现一句话和「重试」。不会弹窗打断。'],
  ['把所有页面都截一遍图，我要对比。', '已截 28 张：14 个页面，明暗各一。放在 `.nara/shots` 目录下。'],
];

const BATCH_IDS = [`m-ag-h${HISTORY.length - 1}-u`, `m-ag-h${HISTORY.length - 1}-u2`] as const;

const PROMPT =
  '分三路并行检查设置页：一路查无障碍，一路查窄屏布局，一路查文案。汇总后直接修，最后出一张前后对比图。';

function historyMessages(now: number): RawMessage[] {
  const start = now - (HISTORY.length + 2) * 22 * MINUTE;
  return HISTORY.flatMap(([prompt, answer], index): RawMessage[] => {
    const at = start + index * 22 * MINUTE;
    const id = `m-ag-h${index}`;
    return [
      { id: `${id}-u`, clientId: `${id}-u`, role: 'user', content: prompt, createdAt: at },
      ...(index === HISTORY.length - 1
        ? [{ id: BATCH_IDS[1], clientId: BATCH_IDS[1], role: 'user' as const, content: '明暗两种主题都要。', createdAt: at + 1_000 }]
        : []),
      { id: `${id}-s`, clientId: `${id}-s`, role: 'assistant', content: '我先看相关代码。', createdAt: at + 4_000 },
      ...['Read', 'Grep', 'Edit'].flatMap((toolName, step): RawMessage[] => {
        const toolUseId = `call-${id}-${step}`;
        const input =
          toolName === 'Grep'
            ? { pattern: 'settings', path: 'apps/nara/web/src' }
            : { file_path: `/workspace/cindy/apps/nara/web/src/components/settings/Section${index}.tsx` };
        return [
          { id: `${id}-t${step}`, toolUseId, role: 'tool_use', content: { toolName, input }, createdAt: at + 8_000 + step * 6_000 },
          { id: `${id}-r${step}`, toolUseId, role: 'tool_result', content: 'ok', createdAt: at + 11_000 + step * 6_000 },
        ];
      }),
      {
        id: `${id}-a`,
        clientId: `${id}-a`,
        role: 'assistant',
        content: `${answer}\n\n改动只涉及这一处，相邻页面的样式没有变化。相关测试已经跑过。`,
        createdAt: at + 40_000,
        agentMeta: { turnCompleted: true },
      },
    ];
  });
}

function latestTurn(now: number): RawMessage[] {
  const at = now - 9 * MINUTE;
  const agent = (id: string, description: string, offset: number): RawMessage => ({
    id: `m-ag-${id}`,
    toolUseId: `call-ag-${id}`,
    role: 'tool_use',
    content: {
      toolName: 'Agent',
      input: { description, subagent_type: 'general-purpose', prompt: AGENT_TASKS[id] ?? description },
    },
    createdAt: at + offset,
  });
  return [
    { id: 'm-ag-user', clientId: 'm-ag-user', role: 'user', content: PROMPT, createdAt: at },
    {
      id: 'm-ag-say',
      clientId: 'm-ag-say',
      role: 'assistant',
      content: '三路检查互不依赖，我同时开三个 Subagent，回来后再统一修。',
      createdAt: at + 5_000,
    },
    agent('a11y', '检查设置页无障碍', 8_000),
    agent('narrow', '检查窄屏布局', 9_000),
    agent('copy', '检查设置页文案', 10_000),
    {
      id: 'm-ag-a11y-result',
      toolUseId: 'call-ag-a11y',
      role: 'tool_result',
      content: '4 个问题：3 个开关缺少名称，1 处焦点丢失。',
      createdAt: at + 4 * MINUTE,
    },
    {
      id: 'm-ag-copy-result',
      toolUseId: 'call-ag-copy',
      role: 'tool_result',
      content: { content: '网络中断，检查没有完成。', is_error: true },
      createdAt: at + 5 * MINUTE,
    },
    {
      id: 'm-ag-image',
      toolUseId: 'call-ag-image',
      role: 'tool_use',
      content: { toolName: 'generate_image', input: { prompt: '设置页改版前后对比，左旧右新' } },
      createdAt: at + 6 * MINUTE,
    },
    {
      id: 'm-ag-image-result',
      toolUseId: 'call-ag-image',
      role: 'tool_result',
      content: JSON.stringify({
        kind: 'generation',
        text: '图片已生成，但没有送达。',
        native_image_delivery: { state: 'failed', id: FAILED_IMAGE_ID },
      }),
      createdAt: at + 7 * MINUTE,
    },
    {
      id: 'm-ag-answer',
      clientId: 'm-ag-answer',
      role: 'assistant',
      content: '无障碍问题已修好。窄屏检查还在进行，文案那一路因为网络中断没有完成，我稍后重跑。',
      createdAt: at + 8 * MINUTE,
      agentMeta: { turnCompleted: true },
    },
  ];
}

const AGENT_TASKS: Record<string, string> = {
  a11y: '检查 `apps/nara/web/src/components/settings` 下每个页面的无障碍：\n\n- 每个控件是否有可读的名称\n- 焦点顺序是否与视觉顺序一致\n- 打开和关闭弹窗后焦点去了哪里\n\n只报告问题和位置，不要改代码。',
  narrow: '在 320、360、380 三种宽度下检查设置页，找出横向溢出、被截断的文字和小于 40px 的点击区域。逐页给出结论。',
  copy: '通读设置页的英文与简体中文文案，找出解释过长、前后用词不一致的地方。',
};

export function buildDemoAgentsRecord(now: number, online: boolean): DemoThreadRecord {
  return {
    thread: {
      id: DEMO_AGENTS_THREAD_ID,
      sessionId: DEMO_AGENTS_SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: online,
      title: 'Review the settings screens with subagents',
      preview: '窄屏检查还在进行，文案那一路稍后重跑。',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      projectName: 'cindy',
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
      createdAt: now - 7 * 60 * MINUTE,
      updatedAt: now - MINUTE,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [...historyMessages(now), ...latestTurn(now)],
  };
}

interface ScriptLine {
  role: SubagentTranscriptEntry['role'];
  text: string;
  tool?: string;
  input?: Record<string, unknown>;
  result?: string;
  isError?: boolean;
}

const read = (file: string): ScriptLine => ({
  role: 'tool',
  text: '',
  tool: 'Read',
  input: { file_path: `apps/nara/web/src/components/settings/${file}` },
  result: `1  import { useI18n } from '../../i18n';\n2  \n3  export function ${file.replace('.tsx', '')}() {`,
});
const bash = (command: string, result: string, isError = false): ScriptLine => ({
  role: 'tool',
  text: '',
  tool: 'Bash',
  input: { command },
  result,
  isError,
});

const A11Y_SCRIPT: ScriptLine[] = [
  { role: 'parent', text: AGENT_TASKS.a11y! },
  { role: 'subagent', text: '先把所有设置页读一遍，记录每个控件的名称来源。' },
  read('GeneralSettings.tsx'),
  read('ModelSettings.tsx'),
  read('ShortcutSettings.tsx'),
  read('DeviceSettings.tsx'),
  bash('rg -n "role=\\"switch\\"" apps/nara/web/src/components/settings', '7 matches in 4 files'),
  { role: 'subagent', text: '7 个开关里有 3 个没有名称。再验证弹窗关闭后的焦点。' },
  bash('pnpm --filter @cindy/nara exec vitest run settingsFocus', '1 failed | 6 passed', true),
  {
    role: 'subagent',
    text: '4 个问题：\n\n1. `GeneralSettings` 的「发送快捷键」开关没有名称。\n2. `ModelSettings` 的「快速模式」开关没有名称。\n3. `DeviceSettings` 的「允许远程桌面」开关没有名称。\n4. 关闭「重命名设备」弹窗后，焦点落到了页面顶部，应回到触发它的按钮。',
  },
];

const COPY_SCRIPT: ScriptLine[] = [
  { role: 'parent', text: AGENT_TASKS.copy! },
  bash('rg -c "settings\\." apps/nara/web/src/i18n/en.ts', '212'),
  bash('git fetch origin nara', 'fatal: unable to access remote: Could not resolve host', true),
];

const NARROW_SCRIPT: ScriptLine[] = [
  { role: 'parent', text: AGENT_TASKS.narrow! },
  { role: 'subagent', text: '从 320px 开始逐页检查。' },
  bash('pnpm --filter @cindy/nara shot --width 320 --route /settings', 'saved settings-320.png'),
  read('ProviderUsageView.tsx'),
  { role: 'subagent', text: '用量图的横轴标签在 320px 下互相重叠，已记录。继续看设备页。' },
  read('DeviceSettings.tsx'),
  bash('pnpm --filter @cindy/nara shot --width 320 --route /settings/devices', 'saved devices-320.png'),
  read('DeviceRow.tsx'),
  { role: 'subagent', text: '设备页没有溢出，但「移除」按钮的点击区域只有 28px 高。' },
  bash('pnpm --filter @cindy/nara shot --width 360 --route /settings', 'saved settings-360.png'),
  bash('pnpm --filter @cindy/nara shot --width 380 --route /settings', 'saved settings-380.png'),
  {
    role: 'subagent',
    text: '2 个问题：用量图横轴标签在 320px 下重叠；设备页「移除」按钮点击区域偏小。其余页面在三种宽度下都正常。',
  },
];

const NARROW_HEAD_START = 5;

function transcriptOf(script: readonly ScriptLine[], from: number, visible = script.length): SubagentTranscriptEntry[] {
  let sequence = 0;
  return script.slice(0, visible).flatMap((line, index): SubagentTranscriptEntry[] => {
    const occurredAt = from + index * 9_000;
    if (line.role !== 'tool') {
      sequence += 1;
      return [{ id: `e${index}`, sequence, role: line.role, content: line.text, occurredAt }];
    }
    sequence += 2;
    const base = { role: 'tool' as const, toolName: line.tool, toolCallId: `t${index}` };
    return [
      { ...base, id: `e${index}`, sequence: sequence - 1, content: '', toolPhase: 'start', toolInputJson: JSON.stringify(line.input), occurredAt },
      { ...base, id: `e${index}r`, sequence, content: line.result ?? '', toolPhase: 'end', ...(line.isError ? { isError: true } : {}), occurredAt: occurredAt + 2_000 },
    ];
  });
}

const REWIND_FILES: Record<string, { filesChanged: string[]; insertions: number; deletions: number }> = {
  'm-ag-user': {
    filesChanged: [
      '/workspace/cindy/apps/nara/web/src/components/settings/GeneralSettings.tsx',
      '/workspace/cindy/apps/nara/web/src/components/settings/ModelSettings.tsx',
      '/workspace/cindy/apps/nara/web/src/components/settings/DeviceSettings.tsx',
      '/workspace/cindy/apps/nara/web/src/components/ActionModal.tsx',
      '/workspace/cindy/apps/nara/web/src/i18n/en.ts',
      '/workspace/cindy/apps/nara/web/src/i18n/locales/zh-CN.ts',
    ],
    insertions: 48,
    deletions: 17,
  },
};

const text = (message: RawMessage): string => (typeof message.content === 'string' ? message.content : '');
const keyOf = (message: RawMessage): string => String(message.clientId ?? message.id);

export interface DemoAgentsPorts {
  now: () => number;
  recordOf: (deviceId: string, sessionId: string) => DemoThreadRecord | undefined;
  push: (deviceId: string, channel: string, payload: unknown) => void;
  error: (message: string, code: string) => Error;
}

const CHANNELS = new Set([
  'local-db:subagent-runs:list',
  'local-db:subagent-runs:detail',
  'local-db:subagent-runs:transcript',
  'local-db:messages:nav-index',
  'maker:rewind:preview',
  'maker:rewind:commit',
  'maker:images:retry',
  'maker:get-workflow-progress',
]);

export function createDemoAgents(ports: DemoAgentsPorts) {
  const bornAt = ports.now();
  let liveSteps = NARROW_HEAD_START;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let imageRetried = false;

  const tick = (deviceId: string) => {
    if (timer !== null || liveSteps >= NARROW_SCRIPT.length) return;
    timer = setTimeout(() => {
      timer = null;
      liveSteps += 1;
      ports.push(deviceId, 'local-db:subagent-runs:changed', {
        sessionId: DEMO_AGENTS_SESSION_ID,
        runId: 'demo-run-narrow',
      });
    }, LIVE_STEP_MS);
  };

  const run = (id: string, patch: Partial<SubagentRun>): SubagentRun => ({
    id: `demo-run-${id}`,
    parentSessionId: DEMO_AGENTS_SESSION_ID,
    provider: 'claude-code',
    logicalAgentId: `demo-run-${id}`,
    parentToolUseId: `call-ag-${id}`,
    identityAliases: [],
    providerRunIds: [],
    status: 'completed',
    model: 'claude-sonnet-5-6',
    capabilities: {
      viewActivity: true,
      viewReturnedResult: true,
      viewFullTranscript: true,
      resume: false,
      steer: false,
      stop: false,
      parentContext: 'none',
    },
    startedAt: bornAt,
    updatedAt: bornAt,
    ...patch,
  });

  const runs = (): SubagentRun[] => {
    const live = liveSteps < NARROW_SCRIPT.length;
    const narrowStart = bornAt - 95_000;
    return [
      run('narrow', {
        title: '检查窄屏布局',
        status: live ? 'running' : 'completed',
        summary: live ? '正在逐页截图' : '2 个问题，其余页面正常',
        startedAt: narrowStart,
        updatedAt: ports.now(),
        usage: { totalTokens: 21_400 + liveSteps * 2_600, toolUses: liveSteps },
        ...(live ? {} : { endedAt: ports.now() }),
      }),
      run('a11y', {
        title: '检查设置页无障碍',
        summary: '4 个问题：3 个开关缺少名称，1 处焦点丢失',
        startedAt: bornAt - 8 * MINUTE,
        updatedAt: bornAt - 5 * MINUTE,
        endedAt: bornAt - 5 * MINUTE,
        usage: { totalTokens: 48_200, toolUses: 6, durationMs: 3 * MINUTE + 12_000 },
      }),
      run('copy', {
        title: '检查设置页文案',
        status: 'failed',
        summary: '网络中断',
        startedAt: bornAt - 8 * MINUTE,
        updatedAt: bornAt - 7 * MINUTE,
        endedAt: bornAt - 7 * MINUTE,
        usage: { totalTokens: 9_300, toolUses: 2, durationMs: 54_000 },
      }),
      ...['对比旧版设置导航', '统计设置项点击量', '整理快捷键冲突'].map((title, index) =>
        run(`old-${index}`, {
          title,
          parentToolUseId: undefined,
          startedAt: bornAt - (90 + index * 40) * MINUTE,
          updatedAt: bornAt - (84 + index * 40) * MINUTE,
          endedAt: bornAt - (84 + index * 40) * MINUTE,
          usage: { totalTokens: 18_000 + index * 4_100, toolUses: 5 + index, durationMs: 4 * MINUTE },
        }),
      ),
    ];
  };

  const transcript = (id: string): SubagentTranscriptEntry[] => {
    if (id === 'demo-run-a11y') return transcriptOf(A11Y_SCRIPT, bornAt - 8 * MINUTE);
    if (id === 'demo-run-copy') return transcriptOf(COPY_SCRIPT, bornAt - 8 * MINUTE);
    if (id === 'demo-run-narrow') return transcriptOf(NARROW_SCRIPT, bornAt - 95_000, liveSteps);
    return transcriptOf(
      [
        { role: 'parent', text: runs().find((entry) => entry.id === id)?.title ?? '' },
        read('SettingsNav.tsx'),
        { role: 'subagent', text: '已完成，结论写在返回结果里。' },
      ],
      bornAt - 90 * MINUTE,
    );
  };

  const matching = (alias: unknown): SubagentRun | undefined =>
    runs().find((entry) => entry.id === alias || entry.parentToolUseId === alias);

  const workflow = () => {
    const passed = Math.floor((ports.now() - bornAt) / 6_000);
    const labels = ['通用', '模型', '快捷键', '设备', '语言'];
    const review = labels.map((label, index) => {
      const state = passed > index ? 'done' : passed + 2 > index ? 'running' : 'queued';
      return {
        label: `审阅 · ${label}`,
        state,
        phaseIndex: 0,
        phaseTitle: '审阅',
        ...(state === 'running' ? { lastToolSummary: `Read ${label}设置` } : {}),
        ...(state === 'done' ? { durationMs: 38_000 + index * 7_000 } : {}),
      };
    });
    const verifying = passed >= labels.length;
    const verified = passed > labels.length + 2;
    return {
      runId: 'wf-demo-audit',
      workflowName: 'settings-audit',
      status: verified ? 'completed' : 'running',
      phases: [
        { index: 0, title: '审阅', detail: '每个设置页一个 Agent' },
        { index: 1, title: '核实', detail: '复查每条结论' },
      ],
      agents: [
        ...review,
        ...(verifying
          ? [{ label: '核实结论', state: verified ? 'done' : 'running', phaseIndex: 1, ...(verified ? { durationMs: 21_000 } : {}) }]
          : []),
      ],
    };
  };

  const locate = (deviceId: string, sessionId: string, clientId: string) => {
    const rec = ports.recordOf(deviceId, sessionId);
    if (!rec) throw ports.error('Session not found', 'NOT_FOUND');
    const index = rec.messages.findIndex((message) => keyOf(message) === clientId || message.id === clientId);
    if (index < 0 || rec.messages[index]!.role !== 'user') {
      throw ports.error('Message not found', 'NOT_FOUND');
    }
    return { rec, index };
  };

  const invoke = async (deviceId: string, channel: string, args: unknown[]): Promise<unknown> => {
    const request = (args[0] ?? {}) as { sessionId?: string; cursor?: string; limit?: number; runIdOrAlias?: string };
    switch (channel) {
      case 'local-db:subagent-runs:list': {
        const own = request.sessionId === DEMO_AGENTS_SESSION_ID && ports.recordOf(deviceId, DEMO_AGENTS_SESSION_ID);
        if (own) tick(deviceId);
        return { supported: true, runs: own ? runs() : [], nextCursor: null, changePush: true };
      }
      case 'local-db:subagent-runs:detail': {
        const found = matching(request.runIdOrAlias);
        return {
          supported: true,
          run: found
            ? {
                ...found,
                activity: [],
                transcriptRevision: `${found.id}:${found.id === 'demo-run-narrow' ? liveSteps : 0}`,
              }
            : null,
        };
      }
      case 'local-db:subagent-runs:transcript': {
        const found = matching(request.runIdOrAlias);
        const all = found ? transcript(found.id) : [];
        const from = Number(request.cursor ?? 0);
        const to = Math.min(all.length, from + (request.limit ?? 25));
        return {
          supported: true,
          entries: all.slice(from, to),
          nextCursor: to < all.length ? String(to) : null,
          tailCursor: String(to),
        };
      }
      case 'local-db:messages:nav-index': {
        const rec = ports.recordOf(deviceId, String(args[0] ?? ''));
        const opts = (args[1] ?? {}) as { limit?: number; before?: { id: string } };
        const own = (rec?.messages ?? []).filter((message) => message.role === 'user' && text(message));
        const end = opts.before ? own.findIndex((message) => keyOf(message) === opts.before!.id) : own.length;
        const start = Math.max(0, end - (opts.limit ?? 200));
        return {
          entries: own.slice(start, end).map((message) => ({
            id: keyOf(message),
            sender: 'user',
            isOwn: !message.agentMeta?.origin && !message.agentMeta?.sharedTaskAuthor,
            preview: text(message).slice(0, 200),
          })),
          hasMore: start > 0,
          nextCursor: start > 0 ? { id: keyOf(own[start]!) } : null,
          clearedAtMs: 0,
        };
      }
      case 'maker:rewind:preview': {
        const { rec, index } = locate(deviceId, String(args[0] ?? ''), String(args[1] ?? ''));
        if (rec.inTurn) throw ports.error('Session is running', 'SESSION_RUNNING');
        await new Promise((resolve) => setTimeout(resolve, 350));
        const target = keyOf(rec.messages[index]!);
        const files = REWIND_FILES[target];
        const queuedBatchMessages = BATCH_IDS.some((id) => id === target)
          ? rec.messages
              .filter((message) => BATCH_IDS.some((id) => id === keyOf(message)))
              .map((message) => ({ clientId: keyOf(message), content: text(message) }))
          : undefined;
        return files
          ? { canRewind: true, ...files }
          : { canRewind: true, conversationOnly: true, filesChanged: [], insertions: 0, deletions: 0, queuedBatchMessages };
      }
      case 'maker:rewind:commit': {
        const sessionId = String(args[0] ?? '');
        const target = String(args[1] ?? '');
        const first = target === BATCH_IDS[1] ? BATCH_IDS[0] : target;
        const { rec, index } = locate(deviceId, sessionId, first);
        const opts = (args[2] ?? {}) as { requireLatestUser?: boolean };
        if (opts.requireLatestUser && rec.messages.slice(index + 1).some((message) => message.role === 'user')) {
          throw ports.error('A newer message exists', 'REWIND_TARGET_NOT_LATEST');
        }
        await new Promise((resolve) => setTimeout(resolve, 450));
        const clientIds = rec.messages.splice(index).map(keyOf);
        if (!opts.requireLatestUser) {
          ports.push(deviceId, 'local-db:messages:deleted', { sessionId, clientId: args[1], clientIds });
        }
        return { ok: true };
      }
      case 'maker:images:retry': {
        await new Promise((resolve) => setTimeout(resolve, 900));
        if (!imageRetried) {
          imageRetried = true;
          throw ports.error('Image upload failed', 'UPLOAD_FAILED');
        }
        return { ok: true };
      }
      case 'maker:get-workflow-progress':
        return args[1] === DEMO_WORKFLOW_TASK_ID ? workflow() : null;
      default:
        return null;
    }
  };

  return {
    owns: (channel: string) => CHANNELS.has(channel),
    invoke,
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
