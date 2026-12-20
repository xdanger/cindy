import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { findRelayFoldKeyForClientId, type RelayFoldRow } from '../../relayFold';
import {
  NARA_HASH_ANCHOR_JUMP_EVENT,
  doesUrlTargetThread,
  formatNaraUrl,
  parseNaraUrl,
  type NaraRoute,
  type ThreadUrlAnchorContext,
} from '../../router';
import { findWorkFoldKeyForClientId, type TranscriptRow } from '../../turnFold';
import type { UnifiedThread } from '../../types';
import { useInternalLinkNavigator } from '../NaraLink';
import type { TimelineRow } from '../../unsentInputs';
import type { ThreadViewProps } from './types';
import type { useThreadScrollPagination } from './useThreadScrollPagination';

export interface UseMessageDeepLinkParams {
  activeThread: UnifiedThread;
  embedded: boolean;
  urlAnchorContext?: ThreadUrlAnchorContext;
  isChatTabActive: boolean;
  covered: boolean;
  loadingMessages: boolean;
  transcriptItemsLength: number;
  expandedWorkKeys: ReadonlySet<string>;
  setExpandedWorkKeys: Dispatch<SetStateAction<ReadonlySet<string>>>;
  transcriptRowsRef: MutableRefObject<readonly TranscriptRow[]>;
  displayRowsRef: MutableRefObject<readonly (TimelineRow | RelayFoldRow)[]>;
  scroll: ReturnType<typeof useThreadScrollPagination>;
  onLoadMessageAroundClientId?: ThreadViewProps['onLoadMessageAroundClientId'];
}

export function useMessageDeepLink({
  activeThread,
  embedded,
  urlAnchorContext,
  isChatTabActive,
  covered,
  loadingMessages,
  transcriptItemsLength,
  expandedWorkKeys,
  setExpandedWorkKeys,
  transcriptRowsRef,
  displayRowsRef,
  scroll,
  onLoadMessageAroundClientId,
}: UseMessageDeepLinkParams) {
  const { scrollRef, nearBottomRef, locatingHashTargetRef, hasScrolledThreadRef } = scroll;
  const hashOpenedFoldRef = useRef<string | null>(null);
  const [urlHash, setUrlHash] = useState(() =>
    typeof window !== 'undefined' &&
    doesUrlTargetThread(
      window.location.pathname,
      window.location.search,
      activeThread,
      embedded,
      urlAnchorContext,
    )
      ? window.location.hash
      : '',
  );
  const [hashJumpSeq, setHashJumpSeq] = useState(0);
  const lastAnchoredHashRef = useRef<string | null>(null);
  const fetchedAnchorHashRef = useRef<string | null>(null);
  const anchorFetchInFlightRef = useRef<string | null>(null);
  const anchorContinuationTimerRef = useRef<number | null>(null);
  const hashHighlightTimerRef = useRef<{ timer: number; node: HTMLElement } | null>(null);
  const activeAnchorKeyRef = useRef<string | null>(null);
  const [anchorBatchSeq, setAnchorBatchSeq] = useState(0);
  const onLoadMessageAroundClientIdRef = useRef(onLoadMessageAroundClientId);
  onLoadMessageAroundClientIdRef.current = onLoadMessageAroundClientId;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncHash = (forceJump = false) => {
      const targeted = doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      );
      const next = targeted ? window.location.hash : '';
      const nextKey = `${activeThread.id}::${next}`;
      if (forceJump && next.startsWith('#msg=')) {
        lastAnchoredHashRef.current = null;
        fetchedAnchorHashRef.current = null;
      }
      if (next.startsWith('#msg=') && lastAnchoredHashRef.current !== nextKey) {
        locatingHashTargetRef.current = true;
        nearBottomRef.current = false;
      } else {
        locatingHashTargetRef.current = false;
      }
      setUrlHash(next);
      if (forceJump && next.startsWith('#msg=')) {
        setHashJumpSeq((seq) => seq + 1);
      }
    };
    const onUrlChange = () => syncHash(false);
    const onExplicitJump = () => syncHash(true);
    syncHash(false);
    window.addEventListener('hashchange', onUrlChange);
    window.addEventListener('popstate', onUrlChange);
    window.addEventListener(NARA_HASH_ANCHOR_JUMP_EVENT, onExplicitJump);
    return () => {
      window.removeEventListener('hashchange', onUrlChange);
      window.removeEventListener('popstate', onUrlChange);
      window.removeEventListener(NARA_HASH_ANCHOR_JUMP_EVENT, onExplicitJump);
    };
  }, [
    activeThread.id,
    activeThread.executorId,
    activeThread.sessionId,
    activeThread.orcaLeadSessionId,
    activeThread.orcaRemoteLead?.leadDeviceId,
    activeThread.orcaRemoteLead?.leadSessionId,
    embedded,
    locatingHashTargetRef,
    nearBottomRef,
    urlAnchorContext,
  ]);

  useEffect(() => {
    return () => {
      if (anchorContinuationTimerRef.current !== null) {
        window.clearTimeout(anchorContinuationTimerRef.current);
        anchorContinuationTimerRef.current = null;
      }
      if (hashHighlightTimerRef.current) {
        window.clearTimeout(hashHighlightTimerRef.current.timer);
        hashHighlightTimerRef.current.node.classList.remove('is-hash-target');
        hashHighlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !isChatTabActive) return;
    if (!urlHash.startsWith('#msg=')) {
      activeAnchorKeyRef.current = null;
      locatingHashTargetRef.current = false;
      lastAnchoredHashRef.current = null;
      fetchedAnchorHashRef.current = null;
      if (anchorContinuationTimerRef.current !== null) {
        window.clearTimeout(anchorContinuationTimerRef.current);
        anchorContinuationTimerRef.current = null;
      }
      return;
    }
    if (covered) return;
    const anchorKey = `${activeThread.id}::${urlHash}`;
    activeAnchorKeyRef.current = anchorKey;
    if (lastAnchoredHashRef.current === anchorKey) {
      locatingHashTargetRef.current = false;
      return;
    }
    let targetClientId = '';
    try {
      targetClientId = decodeURIComponent(urlHash.slice('#msg='.length));
    } catch {
      locatingHashTargetRef.current = false;
      lastAnchoredHashRef.current = anchorKey;
      return;
    }
    if (!targetClientId) {
      locatingHashTargetRef.current = false;
      return;
    }
    locatingHashTargetRef.current = true;
    nearBottomRef.current = false;
    if (loadingMessages) return;
    const container = scrollRef.current;
    if (!container) return;
    const nodes = container.querySelectorAll<HTMLElement>('[data-message-client-id]');
    for (const node of nodes) {
      if (node.dataset.messageClientId === targetClientId) {
        lastAnchoredHashRef.current = anchorKey;
        hasScrolledThreadRef.current = activeThread.id;
        locatingHashTargetRef.current = false;
        anchorFetchInFlightRef.current = null;
        nearBottomRef.current = false;
        if (anchorContinuationTimerRef.current !== null) {
          window.clearTimeout(anchorContinuationTimerRef.current);
          anchorContinuationTimerRef.current = null;
        }
        const reveal = () => {
          if (!node.isConnected || activeAnchorKeyRef.current !== anchorKey) return;
          if (hashHighlightTimerRef.current) {
            window.clearTimeout(hashHighlightTimerRef.current.timer);
            hashHighlightTimerRef.current.node.classList.remove('is-hash-target');
            hashHighlightTimerRef.current = null;
          }
          node.scrollIntoView({ behavior: 'smooth', block: 'center' });
          node.classList.remove('is-hash-target');
          void node.offsetWidth;
          node.classList.add('is-hash-target');
          const timer = window.setTimeout(() => {
            node.classList.remove('is-hash-target');
            if (hashHighlightTimerRef.current?.timer === timer) {
              hashHighlightTimerRef.current = null;
            }
          }, 1800);
          hashHighlightTimerRef.current = { timer, node };
        };
        const revealToggle = node.matches('[data-message-origin="scheduler"], [data-message-origin="auto-resume"]')
          ? node.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle[aria-expanded="false"]')
          : null;
        const closedAgentBox = node.matches('[data-message-origin="agent"]')
          ? node.querySelector<HTMLElement>(':scope > .nara-msg-agent-box[hidden]')
          : null;
        if (revealToggle) {
          revealToggle.click();
        }
        closedAgentBox?.dispatchEvent(new Event('beforematch'));
        if (hashOpenedFoldRef.current === anchorKey) {
          hashOpenedFoldRef.current = null;
          window.setTimeout(reveal, 340);
        } else if (revealToggle || closedAgentBox) {
          window.requestAnimationFrame(reveal);
        } else {
          reveal();
        }
        return;
      }
    }
    const holdingFoldKey = [
      findRelayFoldKeyForClientId(displayRowsRef.current, targetClientId, expandedWorkKeys),
      findWorkFoldKeyForClientId(transcriptRowsRef.current, targetClientId),
    ].find((key) => key !== null && !expandedWorkKeys.has(key));
    if (holdingFoldKey) {
      hashOpenedFoldRef.current = anchorKey;
      setExpandedWorkKeys((prev) => new Set(prev).add(holdingFoldKey));
      return;
    }
    if (
      activeThread.executorOnline &&
      onLoadMessageAroundClientIdRef.current &&
      fetchedAnchorHashRef.current !== anchorKey &&
      anchorFetchInFlightRef.current === null
    ) {
      if (anchorContinuationTimerRef.current !== null) {
        window.clearTimeout(anchorContinuationTimerRef.current);
        anchorContinuationTimerRef.current = null;
      }
      fetchedAnchorHashRef.current = anchorKey;
      anchorFetchInFlightRef.current = anchorKey;
      void onLoadMessageAroundClientIdRef
        .current(activeThread.id, targetClientId)
        .then((status) => {
          if (anchorFetchInFlightRef.current !== anchorKey) return;
          anchorFetchInFlightRef.current = null;
          if (activeAnchorKeyRef.current !== anchorKey) {
            if (activeAnchorKeyRef.current) {
              setAnchorBatchSeq((n) => n + 1);
            }
            return;
          }
          if (status === 'more') {
            fetchedAnchorHashRef.current = null;
            if (anchorContinuationTimerRef.current !== null) {
              window.clearTimeout(anchorContinuationTimerRef.current);
            }
            anchorContinuationTimerRef.current = window.setTimeout(() => {
              anchorContinuationTimerRef.current = null;
              if (activeAnchorKeyRef.current === anchorKey) {
                setAnchorBatchSeq((n) => n + 1);
              }
            }, 0);
          } else if (status === 'found') {
            setAnchorBatchSeq((n) => n + 1);
          } else {
            locatingHashTargetRef.current = false;
          }
        })
        .catch(() => {
          if (anchorFetchInFlightRef.current === anchorKey) {
            anchorFetchInFlightRef.current = null;
            if (activeAnchorKeyRef.current && activeAnchorKeyRef.current !== anchorKey) {
              setAnchorBatchSeq((n) => n + 1);
            } else {
              locatingHashTargetRef.current = false;
            }
          }
        });
    } else if (
      anchorFetchInFlightRef.current === null &&
      (fetchedAnchorHashRef.current === anchorKey || !activeThread.executorOnline)
    ) {
      locatingHashTargetRef.current = false;
    }
  }, [
    activeThread.id,
    activeThread.executorOnline,
    anchorBatchSeq,
    covered,
    displayRowsRef,
    hashJumpSeq,
    hasScrolledThreadRef,
    isChatTabActive,
    loadingMessages,
    locatingHashTargetRef,
    nearBottomRef,
    scrollRef,
    setExpandedWorkKeys,
    transcriptItemsLength,
    transcriptRowsRef,
    urlHash,
    expandedWorkKeys,
  ]);

  const navigateInternal = useInternalLinkNavigator();
  const resolveOwnThreadRoute = useCallback((): NaraRoute => {
    const currentRoute =
      typeof window !== 'undefined'
        ? parseNaraUrl(window.location.pathname, window.location.search)
        : ({ kind: 'root' } as const);
    if (embedded) {
      const leadThreadId =
        urlAnchorContext?.leadThreadId ??
        (currentRoute.kind === 'threads' || currentRoute.kind === 'buddy'
          ? currentRoute.threadId
          : undefined);
      const workerId = urlAnchorContext?.workerRouteIds?.[0] ?? activeThread.sessionId;
      if (currentRoute.kind === 'buddy' && leadThreadId) {
        return { kind: 'buddy', buddyId: currentRoute.buddyId, threadId: leadThreadId, workerId };
      }
      if (leadThreadId) {
        return {
          kind: 'threads',
          statusMode: currentRoute.kind === 'threads' ? currentRoute.statusMode : 'active',
          threadId: leadThreadId,
          workerId,
        };
      }
      return {
        kind: 'threads',
        statusMode: activeThread.status === 'archived' ? 'archived' : 'active',
        threadId: activeThread.id,
      };
    }
    if (currentRoute.kind === 'buddy') {
      return {
        kind: 'buddy',
        buddyId: currentRoute.buddyId,
        threadId: currentRoute.threadId ?? activeThread.id,
      };
    }
    return {
      kind: 'threads',
      statusMode: activeThread.status === 'archived' ? 'archived' : 'active',
      threadId: activeThread.id,
    };
  }, [activeThread.id, activeThread.sessionId, activeThread.status, embedded, urlAnchorContext]);

  const resolveThreadHashHref = useCallback(
    (hash: string): string | null => {
      const trimmedHash = hash.trim();
      if (!trimmedHash.startsWith('#msg=')) return null;
      const search = typeof window !== 'undefined' ? window.location.search : '';
      return `${formatNaraUrl(resolveOwnThreadRoute(), search)}${trimmedHash}`;
    },
    [resolveOwnThreadRoute],
  );

  const handleThreadHashNavigate = useCallback(
    (hash: string) => {
      if (typeof window === 'undefined') return;
      const trimmedHash = hash.trim();
      if (!trimmedHash.startsWith('#msg=')) return;
      const currentRoute = parseNaraUrl(window.location.pathname, window.location.search);
      const urlHasThreadId =
        (currentRoute.kind === 'threads' || currentRoute.kind === 'buddy') &&
        Boolean(currentRoute.threadId);
      const targetsThisThread = doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      );
      if (targetsThisThread && (urlHasThreadId || !navigateInternal)) {
        if (window.location.hash === trimmedHash) {
          window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
        } else {
          window.location.hash = trimmedHash;
        }
        return;
      }
      if (!navigateInternal) return;
      const targetRoute = resolveOwnThreadRoute();
      const targetHref = `${formatNaraUrl(targetRoute, window.location.search)}${trimmedHash}`;
      navigateInternal({ route: targetRoute, hash: trimmedHash, href: targetHref });
    },
    [activeThread, embedded, navigateInternal, resolveOwnThreadRoute, urlAnchorContext],
  );

  return {
    navigateInternal,
    resolveThreadHashHref,
    handleThreadHashNavigate,
  };
}
