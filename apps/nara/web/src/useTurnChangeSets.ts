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
import { readRemotePush } from './net/remoteEvents';

export interface TurnChangeSetsController {
  summaries: readonly TurnChangeSetSummary[];
  detailsById: Readonly<Record<string, TurnChangeSetDetail>>;
  loadingDetailId: string | null;
  detailErrorById: Readonly<Record<string, boolean>>;
  loadDetail: (changeSetId: string) => Promise<TurnChangeSetDetail | null>;
}

const EMPTY_SUMMARIES: readonly TurnChangeSetSummary[] = [];
const EMPTY_DETAILS: Readonly<Record<string, TurnChangeSetDetail>> = {};
const EMPTY_ERRORS: Readonly<Record<string, boolean>> = {};
const LIST_RETRY_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

function isUnsupportedChannelError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY') return true;
  return /CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|not registered|No handler/i.test(String(error));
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
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const inFlightDetailRef = useRef(new Map<string, Promise<TurnChangeSetDetail | null>>());
  const detailGenRef = useRef(new Map<string, number>());
  const recoverListRef = useRef<(() => void) | null>(null);
  const prevRunningRef = useRef(running);

  useEffect(() => {
    inFlightDetailRef.current.clear();
    detailGenRef.current.clear();
    recoverListRef.current = null;
    setLoadingDetailId(null);
    if (!canQuery || !sessionId) {
      setState({ scopeKey, summaries: [], detailsById: {}, detailErrorById: {} });
      return;
    }

    let cancelled = false;
    let listLoaded = false;
    let listUnsupported = false;
    let listInFlight = false;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const pushedDuringLoad = new Map<string, TurnChangeSetSummary>();

    const isVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const scheduleRetry = () => {
      if (cancelled || listLoaded || listUnsupported || !isVisible()) return;
      if (retryAttempt >= LIST_RETRY_BACKOFF_MS.length) return;
      clearRetryTimer();
      const delay = LIST_RETRY_BACKOFF_MS[retryAttempt]!;
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void fetchList();
      }, delay);
    };

    const fetchList = async () => {
      if (cancelled || listLoaded || listUnsupported || listInFlight || !isVisible()) return;
      listInFlight = true;
      clearRetryTimer();
      try {
        const summaries = await listTurnChangeSets(deviceId, sessionId);
        if (cancelled || scopeRef.current !== scopeKey) return;
        listLoaded = true;
        retryAttempt = 0;
        const mergedById = new Map<string, TurnChangeSetSummary>();
        for (const item of summaries) {
          mergedById.set(item.id, item);
        }
        for (const [id, pushed] of pushedDuringLoad) {
          const existing = mergedById.get(id);
          if (!existing || pushed.completedAt >= existing.completedAt) {
            mergedById.set(id, pushed);
          }
        }
        setState((prev) => ({
          scopeKey,
          summaries: [...mergedById.values()],
          detailsById: prev.scopeKey === scopeKey ? prev.detailsById : {},
          detailErrorById: prev.scopeKey === scopeKey ? prev.detailErrorById : {},
        }));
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
                summaries: [...pushedDuringLoad.values()],
                detailsById: {},
                detailErrorById: {},
              },
        );
        scheduleRetry();
      } finally {
        listInFlight = false;
      }
    };

    recoverListRef.current = () => {
      if (cancelled || listLoaded || listUnsupported || !isVisible()) return;
      retryAttempt = 0;
      clearRetryTimer();
      void fetchList();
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

    void fetchList();

    const off = api.subscribeEvents((event) => {
      if (cancelled || event.type !== 'remote-push') return;
      const push = readRemotePush(event.data);
      if (
        !push ||
        push.kind !== 'turn-change-set-updated' ||
        push.deviceId !== deviceId ||
        push.sessionId !== sessionId
      ) {
        return;
      }
      const nextSummary = parseTurnChangeSetSummary(push.summary);
      if (!nextSummary) return;
      const prevPushed = pushedDuringLoad.get(nextSummary.id);
      if (!prevPushed || nextSummary.completedAt >= prevPushed.completedAt) {
        pushedDuringLoad.set(nextSummary.id, nextSummary);
      }
      const detailKey = `${scopeKey}\u0000${nextSummary.id}`;
      detailGenRef.current.set(detailKey, (detailGenRef.current.get(detailKey) ?? 0) + 1);
      inFlightDetailRef.current.delete(detailKey);
      setLoadingDetailId((cur) => (cur === nextSummary.id ? null : cur));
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

      const expectedGen = detailGenRef.current.get(inFlightKey) ?? 0;
      const isCurrent = () =>
        scopeRef.current === scopeKey &&
        (detailGenRef.current.get(inFlightKey) ?? 0) === expectedGen;

      setLoadingDetailId(changeSetId);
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
            setLoadingDetailId((cur) => (cur === changeSetId ? null : cur));
          }
        });

      inFlightDetailRef.current.set(inFlightKey, req);
      return req;
    },
    [canQuery, deviceId, scopeKey, sessionId, state.detailsById, state.scopeKey],
  );

  const sameScope = state.scopeKey === scopeKey;
  return {
    summaries: sameScope ? state.summaries : EMPTY_SUMMARIES,
    detailsById: sameScope ? state.detailsById : EMPTY_DETAILS,
    loadingDetailId,
    detailErrorById: sameScope ? state.detailErrorById : EMPTY_ERRORS,
    loadDetail,
  };
}
