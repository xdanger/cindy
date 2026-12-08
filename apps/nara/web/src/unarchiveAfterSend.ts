import { isSharedTaskPeer } from '@cindy/device-link';
import type { UnifiedThread } from './types';

export type UnarchiveCandidate = Pick<
  UnifiedThread,
  'id' | 'executorId' | 'status' | 'orcaRole' | 'source'
> &
  Partial<Pick<UnifiedThread, 'orcaRemoteLead'>>;

export function shouldUnarchiveAfterSend(thread: UnarchiveCandidate | null | undefined): boolean {
  if (!thread || thread.status !== 'archived') return false;
  if (thread.orcaRole === 'worker' || thread.source === 'bot') return false;
  if (thread.orcaRemoteLead) return false;
  return !isSharedTaskPeer(thread.executorId);
}

export interface UnarchiveAfterSendDeps {
  readThread: (threadId: string) => UnarchiveCandidate | null;
  writeActive: (threadId: string) => Promise<void>;
  onActive: (threadId: string) => void;
  onSettled: (thread: UnarchiveCandidate) => void;
}

export function createUnarchiveAfterSend(deps: UnarchiveAfterSendDeps) {
  const inFlight = new Map<string, Promise<void>>();
  const userChanges = new Map<string, number>();
  const revisionOf = (threadId: string) => userChanges.get(threadId) ?? 0;

  const unarchiveOnce = async (
    threadId: string,
    snapshot: UnarchiveCandidate,
    revisionAtSend: number,
    stillCurrent: () => boolean,
  ): Promise<void> => {
    if (!stillCurrent() || !shouldUnarchiveAfterSend(snapshot)) return;
    const known = deps.readThread(threadId) ?? snapshot;
    const superseded = () => !stillCurrent() || revisionOf(threadId) !== revisionAtSend;
    if (!shouldUnarchiveAfterSend(known) || superseded()) return;
    try {
      await deps.writeActive(threadId);
      if (!superseded()) deps.onActive(threadId);
    } catch {
      return;
    } finally {
      deps.onSettled(known);
    }
  };

  return {
    revisionOf,
    noteUserArchiveChange(threadId: string): Promise<void> {
      userChanges.set(threadId, revisionOf(threadId) + 1);
      return inFlight.get(threadId) ?? Promise.resolve();
    },
    afterSendAccepted(
      snapshot: UnarchiveCandidate,
      revisionAtSend: number,
      stillCurrent: () => boolean = () => true,
    ): Promise<void> {
      const threadId = snapshot.id;
      const run = (inFlight.get(threadId) ?? Promise.resolve()).then(() =>
        unarchiveOnce(threadId, snapshot, revisionAtSend, stillCurrent),
      );
      inFlight.set(threadId, run);
      void run.finally(() => {
        if (inFlight.get(threadId) === run) inFlight.delete(threadId);
      });
      return run;
    },
  };
}
