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
}: {
  deviceId: string;
  sessionId: string | null | undefined;
  enabled: boolean;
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

  useEffect(() => {
    inFlightDetailRef.current.clear();
    setLoadingDetailId(null);
    if (!canQuery || !sessionId) {
      setState({ scopeKey, summaries: [], detailsById: {}, detailErrorById: {} });
      return;
    }

    let cancelled = false;
    const pushedDuringLoad = new Map<string, TurnChangeSetSummary>();
    void listTurnChangeSets(deviceId, sessionId)
      .then((summaries) => {
        if (cancelled || scopeRef.current !== scopeKey) return;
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
      })
      .catch(() => {
        if (cancelled || scopeRef.current !== scopeKey) return;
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
      });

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
      off();
    };
  }, [canQuery, deviceId, sessionId, scopeKey]);

  const loadDetail = useCallback(
    async (changeSetId: string): Promise<TurnChangeSetDetail | null> => {
      if (!canQuery || !sessionId || !changeSetId) return null;
      const existing = state.scopeKey === scopeKey ? state.detailsById[changeSetId] : undefined;
      if (existing) return existing;
      const inFlightKey = `${scopeKey}\u0000${changeSetId}`;
      const existingPromise = inFlightDetailRef.current.get(inFlightKey);
      if (existingPromise) return existingPromise;

      setLoadingDetailId(changeSetId);
      const req = getTurnChangeSet(deviceId, sessionId, changeSetId)
        .then((detail) => {
          if (scopeRef.current === scopeKey && detail) {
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
          } else if (scopeRef.current === scopeKey && !detail) {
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
          if (scopeRef.current === scopeKey) {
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
          return null;
        })
        .finally(() => {
          inFlightDetailRef.current.delete(inFlightKey);
          setLoadingDetailId((cur) => (cur === changeSetId ? null : cur));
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
