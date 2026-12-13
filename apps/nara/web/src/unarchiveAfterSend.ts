import { isSharedTaskPeer } from '@cindy/device-link';
import { KeyedSerialQueue } from './asyncPrimitives';
import {
  isAuthoritativeSessionNotFoundError,
  type ThreadSessionLookupResult,
} from './net/channelErrors';
import { asTimestamp } from './net/threadAggregator/normalize';
import { parseOrcaRemoteLead, parseThreadKey } from './threadKey';
import type { UnifiedThread } from './types';

export type UnarchiveCandidate = Pick<
  UnifiedThread,
  'id' | 'executorId' | 'status' | 'orcaRole' | 'source'
> &
  Partial<Pick<UnifiedThread, 'orcaRemoteLead' | 'archivedAt' | 'updatedAt'>>;

export interface ConfirmedActivePatch {
  status: 'active';
  archivedAt: string | null;
  updatedAt?: number;
}

export function shouldUnarchiveAfterSend(thread: UnarchiveCandidate | null | undefined): boolean {
  if (!thread || thread.status !== 'archived') return false;
  if (thread.orcaRole === 'worker' || thread.source === 'bot') return false;
  if (thread.orcaRemoteLead) return false;
  return !isSharedTaskPeer(thread.executorId);
}

export interface UnarchiveAfterSendDeps {
  readThread: (threadId: string) => UnarchiveCandidate | null;
  readRemoteSession: (threadId: string) => Promise<ThreadSessionLookupResult>;
  onActive: (threadId: string, patch: ConfirmedActivePatch) => void;
  onDeleted: (thread: UnarchiveCandidate) => void;
  onReseed: (thread: UnarchiveCandidate) => void;
}

export function createUnarchiveAfterSend(deps: UnarchiveAfterSendDeps) {
  const queue = new KeyedSerialQueue<string>();
  const userChanges = new Map<string, number>();
  const revisionOf = (threadId: string) => userChanges.get(threadId) ?? 0;

  const reconcileOnce = async (
    threadId: string,
    snapshot: UnarchiveCandidate,
    revisionAtSend: number,
    stillCurrent: () => boolean,
  ): Promise<void> => {
    if (!stillCurrent() || !shouldUnarchiveAfterSend(snapshot)) return;
    const existing = deps.readThread(threadId);
    const known = existing ?? snapshot;
    const superseded = () => !stillCurrent() || revisionOf(threadId) !== revisionAtSend;
    if (!shouldUnarchiveAfterSend(known) || superseded()) return;
    const expectedSessionId = parseThreadKey(threadId)?.sessionId ?? null;
    try {
      const lookup = await deps.readRemoteSession(threadId);
      if (superseded()) return;
      const currentRow = deps.readThread(threadId);
      if (currentRow !== null && currentRow.status !== 'archived') {
        return;
      }
      if (lookup.status === 'missing') {
        deps.onDeleted(known);
        deps.onReseed(known);
        return;
      }
      if (lookup.status === 'deleted') {
        const remoteId = typeof lookup.session.id === 'string' ? lookup.session.id : null;
        if (expectedSessionId === null || remoteId === null || remoteId === expectedSessionId) {
          deps.onDeleted(known);
        }
        deps.onReseed(known);
        return;
      }
      if (lookup.status !== 'found') {
        deps.onReseed(known);
        return;
      }
      const session = lookup.session;
      const remoteId = typeof session.id === 'string' ? session.id : null;
      const remoteOrcaRole = typeof session.orcaRole === 'string' ? session.orcaRole : null;
      const remoteSource = typeof session.source === 'string' ? session.source : null;
      const remoteLead = parseOrcaRemoteLead(session.orcaRemoteLead);
      if (
        (expectedSessionId !== null && remoteId !== expectedSessionId) ||
        session.status !== 'active' ||
        remoteOrcaRole === 'worker' ||
        remoteSource === 'bot' ||
        remoteLead !== null
      ) {
        deps.onReseed(known);
        return;
      }
      const archivedAt =
        typeof session.archivedAt === 'string' && session.archivedAt.trim()
          ? session.archivedAt
          : null;
      const updatedAt = asTimestamp(session.updatedAt, 0);
      const patch: ConfirmedActivePatch = {
        status: 'active',
        archivedAt,
        ...(updatedAt > 0 ? { updatedAt } : {}),
      };
      deps.onActive(threadId, patch);
      if (existing === null) {
        deps.onReseed(known);
      }
    } catch (error) {
      if (superseded()) return;
      if (isAuthoritativeSessionNotFoundError(error)) {
        deps.onDeleted(known);
      }
      deps.onReseed(known);
    }
  };

  return {
    revisionOf,
    noteUserArchiveChange(threadId: string): Promise<void> {
      userChanges.set(threadId, revisionOf(threadId) + 1);
      return Promise.resolve();
    },
    afterSendAccepted(
      snapshot: UnarchiveCandidate,
      revisionAtSend: number,
      stillCurrent: () => boolean = () => true,
    ): Promise<void> {
      return queue.enqueue(snapshot.id, () =>
        reconcileOnce(snapshot.id, snapshot, revisionAtSend, stillCurrent),
      );
    },
  };
}
