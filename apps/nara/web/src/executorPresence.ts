import { createContext, useContext } from 'react';
import type { BuddyProfile, RunnerDevice } from './types';

export const PRESENCE_CHECK_GRACE_MS = 20_000;

export type ExecutorPresence = 'online' | 'checking' | 'offline';

export interface PresenceCheck {
  readonly epoch: number;
  readonly expired: boolean;
  readonly offline: ReadonlySet<string>;
  readonly online: ReadonlySet<string>;
  readonly listedOnline: ReadonlySet<string> | null;
}

export const INITIAL_PRESENCE_CHECK: PresenceCheck = {
  epoch: 0,
  expired: false,
  offline: new Set(),
  online: new Set(),
  listedOnline: null,
};

export function resetPresenceCheck(prev: PresenceCheck): PresenceCheck {
  return { ...INITIAL_PRESENCE_CHECK, epoch: prev.epoch + 1, offline: new Set(), online: new Set() };
}

export function restartPresenceCheck(prev: PresenceCheck): PresenceCheck {
  if (!prev.expired && prev.listedOnline === null && prev.online.size === 0) return prev;
  return {
    epoch: prev.expired ? prev.epoch + 1 : prev.epoch,
    expired: false,
    offline: prev.offline,
    online: new Set(),
    listedOnline: null,
  };
}

export function expirePresenceCheck(prev: PresenceCheck, epoch: number): PresenceCheck {
  return prev.epoch === epoch && !prev.expired ? { ...prev, expired: true } : prev;
}

function sameSet(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function applyEvidence(
  prev: PresenceCheck,
  evidence: ReadonlyArray<readonly [string, boolean]>,
  complete: boolean,
): PresenceCheck {
  const offline = new Set(prev.offline);
  const online = new Set(prev.online);
  const listedOnline = complete ? new Set<string>() : prev.listedOnline ? new Set(prev.listedOnline) : null;
  for (const [deviceId, connectable] of evidence) {
    if (connectable) {
      offline.delete(deviceId);
      online.add(deviceId);
      listedOnline?.add(deviceId);
    } else {
      offline.add(deviceId);
      online.delete(deviceId);
      listedOnline?.delete(deviceId);
    }
  }
  if (complete) {
    for (const deviceId of online) if (!listedOnline!.has(deviceId)) online.delete(deviceId);
  }
  if (sameSet(offline, prev.offline) && sameSet(online, prev.online) && sameSet(listedOnline, prev.listedOnline)) {
    return prev;
  }
  return { ...prev, offline, online, listedOnline };
}

export function notePresence(prev: PresenceCheck, deviceId: string, connectable: boolean): PresenceCheck {
  return applyEvidence(prev, [[deviceId, connectable]], false);
}

export function noteDirectory(
  prev: PresenceCheck,
  runners: readonly Pick<RunnerDevice, 'deviceId' | 'online' | 'remoteControlEnabled'>[],
  complete: boolean,
): PresenceCheck {
  return applyEvidence(
    prev,
    runners.map((r) => [r.deviceId, Boolean(r.online && r.remoteControlEnabled)] as const),
    complete,
  );
}

export function newerPresenceEvidence(
  recent: ReadonlyMap<string, { epoch: number; online: boolean; remoteControlEnabled?: boolean }>,
  sinceEpoch: number,
): Pick<RunnerDevice, 'deviceId' | 'online' | 'remoteControlEnabled'>[] {
  const evidence: Pick<RunnerDevice, 'deviceId' | 'online' | 'remoteControlEnabled'>[] = [];
  for (const [deviceId, snap] of recent) {
    if (snap.epoch <= sinceEpoch) continue;
    evidence.push({ deviceId, online: snap.online, remoteControlEnabled: snap.remoteControlEnabled !== false });
  }
  return evidence;
}

export function resolveExecutorPresence(
  check: PresenceCheck,
  executorId: string,
  executorOnline: boolean,
): ExecutorPresence {
  if (executorOnline) return 'online';
  if (check.offline.has(executorId)) return 'offline';
  if (check.listedOnline && !check.listedOnline.has(executorId)) return 'offline';
  if (check.online.has(executorId)) return 'checking';
  return check.expired ? 'offline' : 'checking';
}

export type ExecutorPresenceResolver = (executorId: string, executorOnline: boolean) => ExecutorPresence;

export function resolveBuddyPresence(
  resolve: ExecutorPresenceResolver,
  buddy: Pick<BuddyProfile, 'executorId' | 'executorOnline' | 'memberKeys'>,
): ExecutorPresence {
  if (buddy.executorOnline) return 'online';
  const members = buddy.memberKeys?.length ? buddy.memberKeys : [{ executorId: buddy.executorId }];
  return members.some((m) => resolve(m.executorId, false) === 'checking') ? 'checking' : 'offline';
}


const settledPresence: ExecutorPresenceResolver = (_executorId, executorOnline) =>
  executorOnline ? 'online' : 'offline';

export const ExecutorPresenceContext = createContext<ExecutorPresenceResolver>(settledPresence);

export function useExecutorPresence(): ExecutorPresenceResolver {
  return useContext(ExecutorPresenceContext);
}
