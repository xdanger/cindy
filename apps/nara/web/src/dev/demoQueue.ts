import type { UnsentInputMutation } from '@cindy/device-link';
import type { RawMessage } from '../types';

export const DEMO_QUEUE_SESSION_ID = 'sess-queue';

const MIN = 60 * 1000;

const persisted = (text: string) => JSON.stringify({ text });

const queued = (clientId: string, text: string) => ({
  clientId,
  text,
  persistedContent: persisted(text),
  chatMessage: { clientId, role: 'user', content: text },
});

export function buildDemoQueueMessages(now: number): RawMessage[] {
  return [
    {
      id: 'm-queue-1',
      clientId: 'm-queue-1',
      role: 'user',
      content: '在 build-runner 上跑一遍完整的端到端测试，跑完告诉我结果。',
      createdAt: now - 30 * MIN,
    },
    {
      id: 'm-queue-2',
      role: 'assistant',
      content: '已在 `build-runner` 后台启动 `pnpm test:e2e`，命令结束后会自动继续汇报。',
      createdAt: now - 29 * MIN,
    },
    {
      id: 'm-queue-3',
      clientId: 'm-queue-3',
      role: 'user',
      content: '先看一下 lint 有没有新增告警。',
      createdAt: now - 12 * MIN,
    },
    {
      id: 'm-queue-4',
      role: 'assistant',
      content: '`pnpm lint` 没有新增告警，端到端测试仍在后台运行。',
      createdAt: now - 11 * MIN,
    },
  ];
}

export function buildDemoQueueProjection(now: number): Record<string, unknown> {
  return {
    sessionId: DEMO_QUEUE_SESSION_ID,
    pendingQueue: [
      queued(
        'remote-exec-bg:demo-e2e',
        '[UI_ACTION_TRIGGER]Background command bg_1 completed (exit code 0).',
      ),
      queued('demo-queued-readme', '测试通过后顺便更新 README 的安装步骤。'),
    ],
    unsentInputs: [
      {
        generation: 'demo-gen-flaky',
        receivedAt: now - 20 * MIN,
        item: queued('demo-unsent-flaky', '如果有不稳定的用例，先标记出来再重跑一次。'),
      },
      {
        generation: 'demo-gen-report',
        receivedAt: now - 5 * MIN,
        item: queued('demo-unsent-report', '跑完把耗时最长的 5 个用例列成表格。'),
      },
    ],
    queuePaused: false,
    turnInProgress: false,
    queueSnapshot: { host: 'demo', sequence: 1 },
  };
}

export function applyDemoUnsentMutation(
  projection: Record<string, unknown>,
  mutation: UnsentInputMutation,
): Record<string, unknown> {
  const unsent = Array.isArray(projection.unsentInputs)
    ? (projection.unsentInputs as Array<{ generation: string; item: { clientId: string } }>)
    : [];
  const entry = unsent.find(
    (candidate) =>
      candidate.item.clientId === mutation.clientId && candidate.generation === mutation.generation,
  );
  if (!entry) return projection;
  const snapshot = projection.queueSnapshot as { host: string; sequence: number } | undefined;
  const pendingQueue = Array.isArray(projection.pendingQueue) ? projection.pendingQueue : [];
  return {
    ...projection,
    unsentInputs: unsent.filter((candidate) => candidate !== entry),
    pendingQueue: mutation.action === 'retry' ? [...pendingQueue, entry.item] : pendingQueue,
    ...(snapshot ? { queueSnapshot: { host: snapshot.host, sequence: snapshot.sequence + 1 } } : {}),
  };
}
