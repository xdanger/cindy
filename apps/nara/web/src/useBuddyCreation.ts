import { useEffect, useMemo, useRef, useState } from 'react';
import {
  creationTarget,
  invitationStage,
  memberId,
  type CreationKind,
  type CreationTarget,
} from './net/buddyCreation';
import { retryBuddyInvitation } from './net/buddySettings';
import type { BuddyProfile, RunnerDevice } from './types';
import { makeThreadKey } from './threadKey';

export interface CreationActions {
  buddy: boolean;
  group: boolean;
  open: (kind: CreationKind) => void;
}
export type NewConversation = {
  kind: CreationKind;
  deviceId: string;
  id: string;
  name: string;
  avatar?: string;
};
export function useBuddyCreation(
  scope: string,
  locale: string,
  runners: RunnerDevice[],
  buddies: BuddyProfile[],
  viewingThreadId: string | null,
  onReady: () => void,
) {
  const [kind, setKind] = useState<CreationKind | null>(null);
  const [targets, setTargets] = useState<CreationTarget[]>([]);
  const [created, setCreated] = useState<BuddyProfile[]>([]);
  const [unseen, setUnseen] = useState<string[]>([]);
  const [stages, setStages] = useState<Record<string, 'preparing' | 'failed'>>({});
  const notify = useRef(onReady);
  notify.current = onReady;
  const online = JSON.stringify(
    runners
      .filter((r) => r.online && r.remoteControlEnabled)
      .map((r) => r.deviceId)
      .sort(),
  );
  useEffect(() => {
    setKind(null);
    setCreated([]);
    setUnseen([]);
    setStages({});
    setTargets([]);
  }, [scope]);
  useEffect(() => {
    if (!scope) return;
    const ids = JSON.parse(online) as string[];
    let disposed = false;
    let timer: number;
    setTargets((prev) => prev.filter((t) => ids.includes(t.deviceId)));
    const probe = async () => {
      const results = await Promise.allSettled(ids.map((id) => creationTarget(id, locale)));
      if (disposed) return;
      setTargets(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])));
      if (results.some((r) => r.status === 'rejected')) timer = window.setTimeout(probe, 30000);
    };
    void probe();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [scope, online, locale]);
  useEffect(() => {
    setCreated((prev) =>
      prev.some((b) => buddies.some((row) => row.id === b.id))
        ? prev.filter((b) => !buddies.some((row) => row.id === b.id))
        : prev,
    );
  }, [buddies]);
  useEffect(() => {
    if (!viewingThreadId || !unseen.length) return;
    const seen = buddies.find((b) => b.canonicalThreadId === viewingThreadId);
    if (seen && unseen.includes(seen.id)) setUnseen((prev) => prev.filter((id) => id !== seen.id));
  }, [buddies, viewingThreadId, unseen]);
  const roster = useMemo(() => {
    const registered = created.length
      ? [...buddies, ...created.filter((b) => !buddies.some((row) => row.id === b.id))]
      : buddies;
    return unseen.length
      ? registered.map((b) =>
          b.canonicalThreadId && unseen.includes(b.id) && b.canonicalThreadId !== viewingThreadId
            ? { ...b, needsYou: true }
            : b,
        )
      : registered;
  }, [created, buddies, unseen, viewingThreadId]);
  const awaiting = JSON.stringify(
    roster
      .filter((b) => !b.canonicalSessionId && b.executorOnline)
      .map((b) => [b.id, b.executorId, b.botId]),
  );
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!scope) return;
    let disposed = false;
    const timers = new Set<number>();
    const items = JSON.parse(awaiting) as string[][];
    setStages((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => items.some(([id]) => id === key))),
    );
    for (const [id, deviceId, botId] of items) {
      let failures = 0;
      let tracking = unseen.includes(id);
      const check = async () => {
        const stage = await invitationStage(deviceId, botId, locale).catch(() => null);
        if (disposed) return;
        if (stage === 'preparing' || stage === 'failed')
          setStages((prev) => (prev[id] === stage ? prev : { ...prev, [id]: stage }));
        if (stage === 'failed') return;
        if (stage === 'preparing') tracking = true;
        if (stage === 'ready') notify.current();
        if (stage === null || stage === 'ready') failures++;
        else failures = 0;
        if (!tracking && stage === null && failures >= 3) return;
        const timer = window.setTimeout(
          () => {
            timers.delete(timer);
            void check();
          },
          Math.min(30000, 2000 * 2 ** Math.min(failures, 4)),
        );
        timers.add(timer);
      };
      void check();
    }
    return () => {
      disposed = true;
      timers.forEach((timer) => clearTimeout(timer));
    };
  }, [awaiting, scope, locale, retry, unseen]);
  const register = (result: NewConversation) => {
    const { deviceId, id: botId, name, avatar } = result;
    const id = makeThreadKey(deviceId, botId);
    const buddy: BuddyProfile = {
      id,
      botId,
      executorId: deviceId,
      executorName: runners.find((r) => r.deviceId === deviceId)?.name ?? deviceId,
      executorOnline: true,
      name,
      avatar: avatar ?? null,
      avatarColor: null,
      description: null,
      status: 'active',
      canonicalSessionId: null,
      canonicalThreadId: null,
      sessionIds: [],
      running: false,
      needsYou: false,
      lastActivityAt: Date.now(),
    };
    setUnseen((prev) => [...prev.filter((key) => key !== id), id]);
    setCreated((prev) => [...prev.filter((b) => b.id !== id), buddy]);
    setStages((prev) => ({ ...prev, [id]: 'preparing' }));
    notify.current();
    return buddy;
  };
  const actions = useMemo<CreationActions>(
    () => ({
      buddy: targets.some((t) => t.buddy),
      group: targets.some((t) => t.group && buddies.some((b) => memberId(b, t.deviceId))),
      open: setKind,
    }),
    [targets, buddies],
  );
  return {
    kind,
    targets,
    stages,
    actions,
    register,
    roster,
    close: () => setKind(null),
    retry: async (b: BuddyProfile) => {
      await retryBuddyInvitation(b.executorId, b.botId, locale);
      setStages((prev) => ({ ...prev, [b.id]: 'preparing' }));
      setRetry((v) => v + 1);
    },
  };
}
