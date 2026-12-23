import { useCallback, useEffect, useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { api } from './api';
import {
  parseTurnChangeSetDetail,
  parseTurnChangeSetSummary,
  unwrapGitReviewRemoteResponse,
  type TurnChangeSetDetail,
  type TurnChangeSetSummary,
} from './net/gitReview';
import { asRecord } from './record';
import type { TurnChangeAction } from './workspace/turnChangeAction';
import { makeThreadKey } from './threadKey';
import { readRemotePush } from './net/remoteEvents';

export interface TurnChangeSetsController {
  summaries: readonly TurnChangeSetSummary[];
  detailsById: Readonly<Record<string, TurnChangeSetDetail>>;
  loadingDetailById: Readonly<Record<string, boolean>>;
  detailErrorById: Readonly<Record<string, boolean>>;
  loadDetail: (changeSetId: string) => Promise<TurnChangeSetDetail | null>;
  applyAction: (changeSetId: string, action: TurnChangeAction) => Promise<void>;
}

const EMPTY_SUMMARIES: readonly TurnChangeSetSummary[] = [];
const EMPTY_DETAILS: Readonly<Record<string, TurnChangeSetDetail>> = {};
const EMPTY_LOADING: Readonly<Record<string, boolean>> = {};
const EMPTY_ERRORS: Readonly<Record<string, boolean>> = {};
const LIST_RETRY_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

function isUnsupportedChannelError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY') return true;
  return /CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|not registered|No handler/i.test(String(error));
}

function sameChangeSetSummaryVersion(
  a: TurnChangeSetSummary,
  b: TurnChangeSetSummary,
): boolean {
  return (
    a.completedAt === b.completedAt &&
    a.state === b.state &&
    a.workspaceState === b.workspaceState &&
    a.fileCount === b.fileCount &&
    a.additions === b.additions &&
    a.deletions === b.deletions &&
    a.files.length === b.files.length
  );
}

async function listTurnChangeSets(
  deviceId: string,
  sessionId: string,
): Promise<TurnChangeSetSummary[]> {
  const raw = await api.gitReviewRemoteOp(deviceId, {
    op: 'turn-list',
    payload: { sessionId },
  });
  const unwrapped = await unwrapGitReviewRemoteResponse<unknown>(raw);
  if (!Array.isArray(unwrapped)) return [];
  return unwrapped
    .map(parseTurnChangeSetSummary)
    .filter((item): item is TurnChangeSetSummary => item !== null);
}

async function getTurnChangeSet(
  deviceId: string,
  sessionId: string,
  changeSetId: string,
): Promise<TurnChangeSetDetail | null> {
  const raw = await api.gitReviewRemoteOp(deviceId, {
    op: 'turn-get',
    payload: { sessionId, ids: [changeSetId] },
  });
  const unwrapped = await unwrapGitReviewRemoteResponse<unknown>(raw);
  if (Array.isArray(unwrapped)) {
    const parsed = unwrapped
      .map(parseTurnChangeSetDetail)
      .filter((item): item is TurnChangeSetDetail => item !== null);
    return parsed.find((item) => item.id === changeSetId) ?? parsed[0] ?? null;
  }
  return parseTurnChangeSetDetail(unwrapped);
}

export function useTurnChangeSets({
  deviceId,
  sessionId,
  enabled,
  running = false,
}: {
  deviceId: string;
  sessionId: string | null | undefined;
  enabled: boolean;
  running?: boolean;
}): TurnChangeSetsController {
  const scopeKey = `${deviceId}\u0000${sessionId ?? ''}`;
  const canQuery = Boolean(enabled && deviceId && sessionId && !isSharedTaskPeer(deviceId));

  const [state, setState] = useState<{
    scopeKey: string;
    summaries: TurnChangeSetSummary[];
    detailsById: Record<string, TurnChangeSetDetail>;
    detailErrorById: Record<string, boolean>;
  }>({
    scopeKey,
    summaries: [],
    detailsById: {},
    detailErrorById: {},
  });
  const [loadingDetailById, setLoadingDetailById] = useState<Record<string, boolean>>({});
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const inFlightDetailRef = useRef(new Map<string, Promise<TurnChangeSetDetail | null>>());
  const detailGenRef = useRef(new Map<string, number>());
  const effectTokenRef = useRef(0);
  const recoverListRef = useRef<(() => void) | null>(null);
  const prevRunningRef = useRef(running);

  useEffect(() => {
    effectTokenRef.current += 1;
    inFlightDetailRef.current.clear();
    detailGenRef.current.clear();
    recoverListRef.current = null;
    setLoadingDetailById({});
    if (!canQuery || !sessionId) {
      setState({ scopeKey, summaries: [], detailsById: {}, detailErrorById: {} });
      return;
    }

    let cancelled = false;
    let listLoaded = false;
    let listUnsupported = false;
    let listInFlight = false;
    let refreshQueued = false;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const initialPushes = new Map<string, TurnChangeSetSummary>();
    let activeFetchPushes: Map<string, TurnChangeSetSummary> | null = null;
    let lastCommittedById = new Map<string, TurnChangeSetSummary>();

    const isVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const scheduleRetry = (forceRefresh: boolean) => {
      if (cancelled || listUnsupported || !isVisible()) return;
      if (!forceRefresh && listLoaded) return;
      if (retryAttempt >= LIST_RETRY_BACKOFF_MS.length) return;
      clearRetryTimer();
      const delay = LIST_RETRY_BACKOFF_MS[retryAttempt]!;
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void fetchList(forceRefresh);
      }, delay);
    };

    const fetchList = async (forceRefresh = false) => {
      if (cancelled || listUnsupported || listInFlight || !isVisible()) return;
      if (!forceRefresh && listLoaded) return;
      listInFlight = true;
      clearRetryTimer();
      const wasLoaded = listLoaded;
      const inFlightPushes = new Map<string, TurnChangeSetSummary>();
      activeFetchPushes = inFlightPushes;
      try {
        const summaries = await listTurnChangeSets(deviceId, sessionId);
        if (cancelled || scopeRef.current !== scopeKey) return;
        listLoaded = true;
        retryAttempt = 0;
        const mergedById = new Map<string, TurnChangeSetSummary>();
        for (const item of summaries) {
          mergedById.set(item.id, item);
        }
        if (!wasLoaded) {
          for (const [id, pushed] of initialPushes) {
            const existing = mergedById.get(id);
            if (!existing || pushed.completedAt >= existing.completedAt) {
              mergedById.set(id, pushed);
            }
          }
          initialPushes.clear();
        }
        for (const [id, pushed] of inFlightPushes) {
          const existing = mergedById.get(id);
          if (!existing || pushed.completedAt >= existing.completedAt) {
            mergedById.set(id, pushed);
          }
        }
        const invalidatedIds = new Set<string>();
        for (const [id, prevSummary] of lastCommittedById) {
          const nextSummary = mergedById.get(id);
          if (!nextSummary || !sameChangeSetSummaryVersion(prevSummary, nextSummary)) {
            invalidatedIds.add(id);
            const detailKey = `${scopeKey}\u0000${id}`;
            detailGenRef.current.set(detailKey, (detailGenRef.current.get(detailKey) ?? 0) + 1);
            inFlightDetailRef.current.delete(detailKey);
          }
        }
        lastCommittedById = mergedById;
        if (invalidatedIds.size > 0) {
          setLoadingDetailById((cur) => {
            let changed = false;
            const next = { ...cur };
            for (const id of invalidatedIds) {
              if (next[id]) {
                delete next[id];
                changed = true;
              }
            }
            return changed ? next : cur;
          });
        }
        setState((prev) => {
          const prevDetails = prev.scopeKey === scopeKey ? prev.detailsById : {};
          const prevErrors = prev.scopeKey === scopeKey ? prev.detailErrorById : {};
          let nextDetails = prevDetails;
          let nextErrors = prevErrors;
          if (invalidatedIds.size > 0) {
            nextDetails = { ...prevDetails };
            nextErrors = { ...prevErrors };
            for (const id of invalidatedIds) {
              delete nextDetails[id];
              delete nextErrors[id];
            }
          }
          return {
            scopeKey,
            summaries: [...mergedById.values()],
            detailsById: nextDetails,
            detailErrorById: nextErrors,
          };
        });
      } catch (error) {
        if (cancelled || scopeRef.current !== scopeKey) return;
        if (isUnsupportedChannelError(error)) {
          listUnsupported = true;
        }
        setState((prev) =>
          prev.scopeKey === scopeKey
            ? prev
            : {
                scopeKey,
                summaries: [...initialPushes.values()],
                detailsById: {},
                detailErrorById: {},
              },
        );
        scheduleRetry(forceRefresh);
      } finally {
        if (activeFetchPushes === inFlightPushes) {
          activeFetchPushes = null;
        }
        listInFlight = false;
        if (refreshQueued && !cancelled && !listUnsupported && isVisible()) {
          refreshQueued = false;
          void fetchList(true);
        }
      }
    };

    recoverListRef.current = () => {
      if (cancelled || listUnsupported || !isVisible()) return;
      retryAttempt = 0;
      clearRetryTimer();
      if (listInFlight) {
        refreshQueued = true;
        return;
      }
      void fetchList(true);
    };

    const onVisibilityChange = () => {
      if (isVisible()) {
        recoverListRef.current?.();
      } else {
        clearRetryTimer();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    void fetchList(false);

    const off = api.subscribeEvents((event) => {
      if (cancelled || event.type !== 'remote-push') return;
      const push = readRemotePush(event.data);
      if (!push || push.deviceId !== deviceId || push.sessionId !== sessionId) {
        return;
      }
      if (push.kind === 'session-patched' && push.hasClearedAt) {
        initialPushes.clear();
        activeFetchPushes?.clear();
        lastCommittedById.clear();
        const keysToBump = new Set<string>();
        for (const key of inFlightDetailRef.current.keys()) {
          if (key.startsWith(`${scopeKey}\u0000`)) {
            keysToBump.add(key);
            inFlightDetailRef.current.delete(key);
          }
        }
        for (const key of detailGenRef.current.keys()) {
          if (key.startsWith(`${scopeKey}\u0000`)) {
            keysToBump.add(key);
          }
        }
        for (const key of keysToBump) {
          detailGenRef.current.set(key, (detailGenRef.current.get(key) ?? 0) + 1);
        }
        setLoadingDetailById({});
        setState({ scopeKey, summaries: [], detailsById: {}, detailErrorById: {} });
        recoverListRef.current?.();
        return;
      }
      if (push.kind === 'messages-deleted') {
        recoverListRef.current?.();
        return;
      }
      if (push.kind !== 'turn-change-set-updated') {
        return;
      }
      const nextSummary = parseTurnChangeSetSummary(push.summary);
      if (!nextSummary) return;
      if (!listLoaded) {
        const prevPushed = initialPushes.get(nextSummary.id);
        if (!prevPushed || nextSummary.completedAt >= prevPushed.completedAt) {
          initialPushes.set(nextSummary.id, nextSummary);
        }
      }
      if (activeFetchPushes) {
        const prevInFlight = activeFetchPushes.get(nextSummary.id);
        if (!prevInFlight || nextSummary.completedAt >= prevInFlight.completedAt) {
          activeFetchPushes.set(nextSummary.id, nextSummary);
        }
      }
      lastCommittedById.set(nextSummary.id, nextSummary);
      const detailKey = `${scopeKey}\u0000${nextSummary.id}`;
      detailGenRef.current.set(detailKey, (detailGenRef.current.get(detailKey) ?? 0) + 1);
      inFlightDetailRef.current.delete(detailKey);
      setLoadingDetailById((cur) => {
        if (!cur[nextSummary.id]) return cur;
        const next = { ...cur };
        delete next[nextSummary.id];
        return next;
      });
      setState((prev) => {
        const baseSummaries = prev.scopeKey === scopeKey ? prev.summaries : [];
        const baseDetails = prev.scopeKey === scopeKey ? { ...prev.detailsById } : {};
        const baseErrors = prev.scopeKey === scopeKey ? { ...prev.detailErrorById } : {};
        delete baseDetails[nextSummary.id];
        delete baseErrors[nextSummary.id];
        const idx = baseSummaries.findIndex((item) => item.id === nextSummary.id);
        const nextList =
          idx >= 0
            ? baseSummaries.map((item, i) => (i === idx ? nextSummary : item))
            : [...baseSummaries, nextSummary];
        return {
          scopeKey,
          summaries: nextList,
          detailsById: baseDetails,
          detailErrorById: baseErrors,
        };
      });
    });

    return () => {
      effectTokenRef.current += 1;
      cancelled = true;
      clearRetryTimer();
      recoverListRef.current = null;
      off();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [canQuery, deviceId, sessionId, scopeKey]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;
    if (wasRunning && !running && canQuery) {
      recoverListRef.current?.();
    }
  }, [running, canQuery]);

  const loadDetail = useCallback(
    async (changeSetId: string): Promise<TurnChangeSetDetail | null> => {
      if (!canQuery || !sessionId || !changeSetId) return null;
      const existing = state.scopeKey === scopeKey ? state.detailsById[changeSetId] : undefined;
      if (existing) return existing;
      const inFlightKey = `${scopeKey}\u0000${changeSetId}`;
      const existingPromise = inFlightDetailRef.current.get(inFlightKey);
      if (existingPromise) return existingPromise;

      const expectedEffectToken = effectTokenRef.current;
      const expectedGen = detailGenRef.current.get(inFlightKey) ?? 0;
      const isCurrent = () =>
        effectTokenRef.current === expectedEffectToken &&
        scopeRef.current === scopeKey &&
        (detailGenRef.current.get(inFlightKey) ?? 0) === expectedGen;

      setLoadingDetailById((cur) => (cur[changeSetId] ? cur : { ...cur, [changeSetId]: true }));
      setState((prev) =>
        prev.scopeKey === scopeKey && prev.detailErrorById[changeSetId]
          ? {
              ...prev,
              detailErrorById: {
                ...prev.detailErrorById,
                [changeSetId]: false,
              },
            }
          : prev,
      );
      const req = getTurnChangeSet(deviceId, sessionId, changeSetId)
        .then((detail) => {
          if (!isCurrent()) return null;
          if (detail) {
            setState((prev) => ({
              scopeKey,
              summaries: prev.scopeKey === scopeKey ? prev.summaries : [],
              detailsById: {
                ...(prev.scopeKey === scopeKey ? prev.detailsById : {}),
                [changeSetId]: detail,
              },
              detailErrorById: {
                ...(prev.scopeKey === scopeKey ? prev.detailErrorById : {}),
                [changeSetId]: false,
              },
            }));
          } else {
            setState((prev) => ({
              scopeKey,
              summaries: prev.scopeKey === scopeKey ? prev.summaries : [],
              detailsById: prev.scopeKey === scopeKey ? prev.detailsById : {},
              detailErrorById: {
                ...(prev.scopeKey === scopeKey ? prev.detailErrorById : {}),
                [changeSetId]: true,
              },
            }));
          }
          return detail;
        })
        .catch(() => {
          if (!isCurrent()) return null;
          setState((prev) => ({
            scopeKey,
            summaries: prev.scopeKey === scopeKey ? prev.summaries : [],
            detailsById: prev.scopeKey === scopeKey ? prev.detailsById : {},
            detailErrorById: {
              ...(prev.scopeKey === scopeKey ? prev.detailErrorById : {}),
              [changeSetId]: true,
            },
          }));
          return null;
        })
        .finally(() => {
          if (inFlightDetailRef.current.get(inFlightKey) === req) {
            inFlightDetailRef.current.delete(inFlightKey);
            setLoadingDetailById((cur) => {
              if (!cur[changeSetId]) return cur;
              const next = { ...cur };
              delete next[changeSetId];
              return next;
            });
          }
        });

      inFlightDetailRef.current.set(inFlightKey, req);
      return req;
    },
    [canQuery, deviceId, scopeKey, sessionId, state.detailsById, state.scopeKey],
  );

  const applyAction = useCallback(
    async (changeSetId: string, action: TurnChangeAction): Promise<void> => {
      if (!canQuery || !sessionId) throw new Error('UNSUPPORTED_CAPABILITY');
      const commit = (summary: TurnChangeSetSummary) => {
        if (scopeRef.current !== scopeKey) return;
        setState((prev) =>
          prev.scopeKey === scopeKey
            ? {
                ...prev,
                summaries: prev.summaries.map((item) => (item.id === summary.id ? summary : item)),
              }
            : prev,
        );
      };
      try {
        const raw = await api.applyTurnChangeSet(makeThreadKey(deviceId, sessionId), changeSetId, action);
        const summary = parseTurnChangeSetSummary(asRecord(raw)?.summary);
        if (summary) commit(summary);
        else recoverListRef.current?.();
      } catch (error) {
        const reached = action === 'undo' ? 'undone' : 'applied';
        const latest = await listTurnChangeSets(deviceId, sessionId).then(
          (items) => items.find((item) => item.id === changeSetId),
          () => undefined,
        );
        if (latest) commit(latest);
        if (latest?.workspaceState !== reached) throw error;
      }
    },
    [canQuery, deviceId, scopeKey, sessionId],
  );

  const sameScope = state.scopeKey === scopeKey;
  return {
    summaries: sameScope ? state.summaries : EMPTY_SUMMARIES,
    detailsById: sameScope ? state.detailsById : EMPTY_DETAILS,
    loadingDetailById: sameScope ? loadingDetailById : EMPTY_LOADING,
    detailErrorById: sameScope ? state.detailErrorById : EMPTY_ERRORS,
    loadDetail,
    applyAction,
  };
}
