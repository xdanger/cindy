import {
  resolvePluginPageListActivity,
  type RemoteSessionListSessionLike,
} from '@cindy/maker-shared/session-list';
import { resolveThreadWaitingOn } from './net/threadAggregator/normalize';
import type { UnifiedThread } from './types';

export type PluginPageActivityPhase = NonNullable<
  RemoteSessionListSessionLike['pluginPageActivityPhase']
>;

const PHASES: ReadonlySet<unknown> = new Set<PluginPageActivityPhase>([
  'idle',
  'running',
  'needs-interaction',
  'completed',
  'error',
]);

export function parsePluginPageActivityPhase(value: unknown): PluginPageActivityPhase | undefined {
  return PHASES.has(value) ? (value as PluginPageActivityPhase) : undefined;
}

export function isPluginPageThread(thread: Pick<UnifiedThread, 'source'>): boolean {
  return thread.source === 'plugin-page';
}

export function hasRunningTurn(thread: Pick<UnifiedThread, 'running' | 'source'>): boolean {
  return thread.running && !isPluginPageThread(thread);
}

export function withoutRunningPluginPagePhase<
  T extends { pluginPageActivityPhase?: PluginPageActivityPhase },
>(thread: T): T {
  if (thread.pluginPageActivityPhase !== 'running') return thread;
  const next = { ...thread };
  delete next.pluginPageActivityPhase;
  return next;
}

export type PluginPageAttentionPhase = 'running' | 'needs-interaction';

export function pluginPageAttentionPhase(
  thread: UnifiedThread,
): PluginPageAttentionPhase | undefined {
  const projected = projectPluginPageThread(thread);
  if (projected === thread) return undefined;
  return projected.running ? 'running' : 'needs-interaction';
}

const baseByProjection = new WeakMap<UnifiedThread, UnifiedThread>();

export function pluginPageBaseThread(thread: UnifiedThread): UnifiedThread {
  return baseByProjection.get(thread) ?? thread;
}

export function projectPluginPageThread(thread: UnifiedThread): UnifiedThread {
  if (!thread.pluginPageActivityPhase || thread.status !== 'active') return thread;
  const phase = resolvePluginPageListActivity(
    {
      id: thread.sessionId,
      source: thread.source,
      preview: thread.preview,
      pluginPageActivityPhase: thread.pluginPageActivityPhase,
    },
    null,
  )?.phase;
  const running = phase === 'running' && thread.executorOnline;
  const waiting = phase === 'needs-interaction';
  if (!running && !waiting) return thread;
  const { hasError: _hasError, ...rest } = thread;
  const projected: UnifiedThread = {
    ...rest,
    running,
    needsYou: waiting,
    unreadAttention: false,
    pendingInteractionCount: 0,
    waitingOn: waiting
      ? 'user'
      : thread.waitingOn === 'user'
        ? resolveThreadWaitingOn(thread, false)
        : thread.waitingOn,
  };
  baseByProjection.set(projected, pluginPageBaseThread(thread));
  return projected;
}

export function projectPluginPageThreads(threads: readonly UnifiedThread[]): UnifiedThread[] {
  return threads.map(projectPluginPageThread);
}
