import type { RawMessage } from '../types';

export const DEMO_PLUGIN_ROWS_SESSION_ID = 'sess-plugin-rows';
export const DEMO_PLUGIN_PAGE_SESSION_ID = 'sess-plugin-page';
export const DEMO_FAILED_ATTEMPTS_SESSION_ID = 'sess-failed-attempts';

const tool = (
  id: string,
  createdAt: number,
  toolName: string,
  input: Record<string, unknown>,
  result: unknown,
): RawMessage[] => [
  { id: `${id}-use`, clientId: `${id}-use`, toolUseId: id, role: 'tool_use', content: { toolName, input }, createdAt },
  {
    id: `${id}-result`,
    clientId: `${id}-result`,
    toolUseId: id,
    role: 'tool_result',
    content: typeof result === 'string' ? result : JSON.stringify(result),
    createdAt: createdAt + 2_000,
  },
];

const weatherApp = {
  version: 1,
  serverId: 'weather-server',
  serverRevision: 'r3',
  resourceUri: 'ui://weather/forecast',
  tool: {
    name: 'show_forecast',
    title: 'Show forecast',
    inputSchema: { type: 'object' },
    _meta: { 'cindy/plugin': { name: 'Weather Board', source: { kind: 'third-party' } } },
  },
  arguments: { city: 'Hangzhou', days: 3 },
  result: {
    content: [
      { type: 'text', text: '杭州 · 未来三天\n周二 晴 18°/9°\n周三 多云 16°/10°\n周四 小雨 13°/9°' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ],
  },
};

const kanbanApp = {
  version: 1,
  serverId: 'kanban-local',
  serverRevision: 'dev',
  resourceUri: 'ui://kanban/board',
  tool: {
    name: 'open_board',
    inputSchema: { type: 'object' },
    _meta: { 'cindy/custom-mcp': { name: 'Team Kanban' } },
  },
  arguments: { board: 'launch' },
  result: { content: [{ type: 'text', text: '3 cards in Doing · 1 blocked' }] },
};

export function buildDemoPluginRowsMessages(now: number): RawMessage[] {
  const t0 = now - 18 * 60 * 1000;
  return [
    {
      id: 'm-pl-user',
      clientId: 'm-pl-user',
      role: 'user',
      content: '用视频插件做一段 5 秒的小猫追激光点，再把杭州天气卡片和看板发我。',
      createdAt: t0,
    },
    { id: 'm-pl-1', clientId: 'm-pl-1', role: 'assistant', content: '先确认视频插件能做什么。', createdAt: t0 + 4_000 },
    ...tool('pl-info', t0 + 6_000, 'mcp__cindy__ghost_info', { ghost_id: 'seedance' }, {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, ghost: { id: 'seedance', name: 'Seedance Video', tools: ['generate_video'] } }),
        },
      ],
    }),
    ...tool(
      'pl-call-1',
      t0 + 12_000,
      'mcp__cindy__ghost_call',
      { ghost_id: 'seedance', tool: 'generate_video', args: { prompt: 'a kitten chasing a laser dot', seconds: 5 } },
      { ok: true, result: { text: 'Video ready: kitten-laser.mp4' } },
    ),
    { id: 'm-pl-2', clientId: 'm-pl-2', role: 'assistant', content: '再把封面缩成方图。', createdAt: t0 + 70_000 },
    ...tool(
      'pl-call-2',
      t0 + 72_000,
      'mcp__cindy__ghost_call',
      { ghost_id: '_ns__local__image-tools', tool: 'resize', args: { width: 512, height: 512 } },
      { ok: true, result: { text: 'cover-512.png' } },
    ),
    {
      id: 'm-pl-answer',
      clientId: 'm-pl-answer',
      role: 'assistant',
      content: '视频和方形封面都做好了，下面是天气卡片和看板。',
      createdAt: t0 + 90_000,
      agentMeta: { turnCompleted: true },
    },
    {
      id: 'm-pl-weather',
      clientId: 'm-pl-weather',
      role: 'assistant',
      content: JSON.stringify({ mcpApp: weatherApp }),
      createdAt: t0 + 92_000,
      agentMeta: { mcpApp: true },
    },
    {
      id: 'm-pl-kanban',
      clientId: 'm-pl-kanban',
      role: 'assistant',
      content: JSON.stringify({ mcpApp: kanbanApp }),
      createdAt: t0 + 94_000,
      agentMeta: { mcpApp: true },
    },
  ];
}

const failedAttempt = (attempt: number) => ({
  failedSamplingAttempt: { threadId: 'demo-thread', turnId: 'demo-turn', attempt, itemId: `demo-item-${attempt}` },
  turnCompleted: false,
});

export function buildDemoFailedAttemptsMessages(now: number): RawMessage[] {
  const t0 = now - 9 * 60 * 1000;
  return [
    {
      id: 'm-fa-user',
      clientId: 'm-fa-user',
      role: 'user',
      content: '总结一下这次发布要注意的三件事。',
      createdAt: t0,
    },
    {
      id: 'm-fa-1',
      clientId: 'm-fa-1',
      role: 'assistant',
      content: '## 发布注意事项\n\n1. 先确认数据库迁移',
      createdAt: t0 + 6_000,
      agentMeta: failedAttempt(1),
    },
    {
      id: 'm-fa-2',
      clientId: 'm-fa-2',
      role: 'assistant',
      content: '## 发布注意事项\n\n1. 先确认数据库迁移已在预发跑过；\n2. 灰度',
      createdAt: t0 + 14_000,
      agentMeta: failedAttempt(2),
    },
    {
      id: 'm-fa-answer',
      clientId: 'm-fa-answer',
      role: 'assistant',
      content:
        '## 发布注意事项\n\n1. 先确认数据库迁移已在预发跑过，并备好回滚脚本；\n2. 灰度从 5% 开始，盯住错误率和 p95 延迟；\n3. 发布后一小时内保留值班，更新公告同步发出。',
      createdAt: t0 + 25_000,
      agentMeta: { turnCompleted: true },
    },
  ];
}
