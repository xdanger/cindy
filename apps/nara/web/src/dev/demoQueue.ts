import type { UnsentInputMutation } from '@cindy/device-link';
import { readAgentInputTailRecovery } from '@cindy/maker-shared/agent-input-projection';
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
      queued(
        'demo-queued-changelog',
        '再把这次改动整理进 CHANGELOG：按新增、修复、性能三类分组，每条附上对应的 PR 编号和一句话说明，涉及配置变更的条目单独标注需要用户手动迁移的步骤。',
      ),
      queued('demo-queued-tag', '最后打一个 v0.9.0-rc.1 的预发布 tag。'),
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

export function applyDemoQueueMove(
  projection: Record<string, unknown>,
  clientId: string,
  targetIndex: number,
): Record<string, unknown> {
  const queue = Array.isArray(projection.pendingQueue)
    ? (projection.pendingQueue as Array<{ clientId: string }>)
    : [];
  const from = queue.findIndex((item) => item.clientId === clientId);
  if (from < 0) return projection;
  const next = [...queue];
  const [entry] = next.splice(from, 1);
  const insertAt = Math.max(0, Math.min(targetIndex, queue.length)) - (from < targetIndex ? 1 : 0);
  if (!entry || insertAt === from) return projection;
  next.splice(insertAt, 0, entry);
  const snapshot = projection.queueSnapshot as { host: string; sequence: number } | undefined;
  return {
    ...projection,
    pendingQueue: next,
    ...(snapshot ? { queueSnapshot: { host: snapshot.host, sequence: snapshot.sequence + 1 } } : {}),
  };
}

function buildDemoRetryQueue(
  projection: Record<string, unknown>,
  retryText: string,
  targetClientId: string | undefined,
  nextSequence: number,
): unknown[] {
  const pendingQueue = Array.isArray(projection.pendingQueue) ? projection.pendingQueue : [];
  const recovery =
    projection.recovery && typeof projection.recovery === 'object'
      ? (projection.recovery as Record<string, unknown>)
      : null;
  const recoveryItem =
    recovery?.kind === 'active-turn' && recovery.item && typeof recovery.item === 'object'
      ? (recovery.item as Record<string, unknown>)
      : null;
  if (recoveryItem && typeof recoveryItem.clientId === 'string' && recoveryItem.clientId.trim().length > 0) {
    const replayClientId = `${recoveryItem.clientId.trim()}-retry-${nextSequence}`;
    const chatMessage =
      recoveryItem.chatMessage && typeof recoveryItem.chatMessage === 'object'
        ? { ...(recoveryItem.chatMessage as Record<string, unknown>), clientId: replayClientId }
        : undefined;
    return [
      {
        ...recoveryItem,
        clientId: replayClientId,
        ...(chatMessage ? { chatMessage } : {}),
      },
      ...pendingQueue,
    ];
  }
  if (pendingQueue.length > 0) {
    const alreadyQueued =
      !targetClientId ||
      pendingQueue.some(
        (entry) =>
          Boolean(entry) &&
          typeof entry === 'object' &&
          (entry as { clientId?: unknown }).clientId === targetClientId,
      );
    return alreadyQueued
      ? [...pendingQueue]
      : [queued(`${targetClientId}-retry-${nextSequence}`, retryText), ...pendingQueue];
  }
  const recoveryClientId =
    typeof recovery?.clientId === 'string' && recovery.clientId.trim().length > 0
      ? recovery.clientId.trim()
      : undefined;
  return [queued(`${recoveryClientId ?? targetClientId ?? 'demo'}-retry-${nextSequence}`, retryText)];
}

export function applyDemoTailRecovery(
  projection: Record<string, unknown>,
  kind: 'retry' | 'clear',
  expectedTailRecoveryId: string | undefined,
): Record<string, unknown> {
  const retryText = typeof projection.errorRetryText === 'string' ? projection.errorRetryText.trim() : '';
  const recoveryRec =
    projection.recovery && typeof projection.recovery === 'object'
      ? (projection.recovery as Record<string, unknown>)
      : null;
  const pendingQueue = Array.isArray(projection.pendingQueue) ? projection.pendingQueue : [];
  const head = pendingQueue[0];
  const headClientId =
    head && typeof head === 'object' ? (head as { clientId?: unknown }).clientId : undefined;
  const isCurrentQueueHead =
    recoveryRec?.kind === 'queue-head' &&
    typeof recoveryRec.clientId === 'string' &&
    recoveryRec.clientId.length > 0 &&
    headClientId === recoveryRec.clientId;
  if (
    kind === 'retry' &&
    (!retryText || (recoveryRec?.kind === 'queue-head' && !isCurrentQueueHead))
  ) {
    return projection;
  }
  const current = readAgentInputTailRecovery(projection.tailRecovery);
  if (expectedTailRecoveryId !== undefined && current?.id !== expectedTailRecoveryId) {
    return projection;
  }
  const {
    tailRecovery: _tailRecovery,
    errorPersistId: _errorPersistId,
    autoResumePending: _autoResumePending,
    usageLimitWait: _usageLimitWait,
    networkRecoveryWait: _networkRecoveryWait,
    recovery,
    ...rest
  } = projection;
  const keepQueueHeadRecovery = kind === 'clear' && isCurrentQueueHead;
  const snapshot = projection.queueSnapshot as { host: string; sequence: number } | undefined;
  const nextSequence = snapshot ? snapshot.sequence + 1 : 1;
  return {
    ...rest,
    ...(keepQueueHeadRecovery ? { recovery } : {}),
    ...(kind === 'retry'
      ? {
          pendingQueue: buildDemoRetryQueue(
            projection,
            retryText,
            current?.targetClientId,
            nextSequence,
          ),
        }
      : {}),
    error: null,
    errorRetryText: keepQueueHeadRecovery ? projection.errorRetryText : null,
    ...(snapshot ? { queueSnapshot: { host: snapshot.host, sequence: nextSequence } } : {}),
  };
}
