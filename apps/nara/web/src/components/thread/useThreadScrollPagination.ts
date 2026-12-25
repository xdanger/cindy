import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { prefersReducedMotion } from '../../frameClock';
import {
  TRANSCRIPT_TRIM_KEEP_MESSAGES,
  TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX,
  TRANSCRIPT_TRIM_MIN_MESSAGES,
  computeOlderLoadThreshold,
  isNearScrollBottom,
  resolveNextNearBottom,
  shouldTrimTranscriptToRecentWindow,
} from '../../responsive';
import { doesUrlTargetThread, type ThreadUrlAnchorContext } from '../../router';
import type { StreamingState } from '../../streamingReconcile';
import type { RawMessage, UnifiedThread } from '../../types';
import type { ThreadViewProps } from './types';

const MAX_AUTO_BACKFILL_PAGES = 5;
const MAX_UNFILLED_VIEWPORT_AUTO_BACKFILL_PAGES = 15;
const MAX_FAILED_AUTO_RETRIES = 3;
const OLDER_RETRY_COOLDOWN_MS = 5_000;
const TOUCH_PULL_OLDER_THRESHOLD_PX = 18;

type BackfillHold = 'positioning' | 'paused';
type OlderLoadResult = Awaited<ReturnType<NonNullable<ThreadViewProps['onLoadOlder']>>>;

interface InFlightOlderLoad {
  threadId: string;
  promise: Promise<OlderLoadResult>;
}

interface PendingPrependAnchor {
  threadId: string;
  mode: 'prepend' | 'revalidate';
  prevScrollHeight: number;
  prevScrollTop: number;
  prevDistanceFromBottom: number;
  wasNearBottom: boolean;
  visibleAnchors: Array<{ key: string; offsetFromContainerTop: number }>;
}

export interface UseThreadScrollPaginationParams {
  mountedRef: MutableRefObject<boolean>;
  activeThreadIdRef: MutableRefObject<string>;
  activeThread: UnifiedThread;
  embedded: boolean;
  urlAnchorContext?: ThreadUrlAnchorContext;
  isChatTabActive: boolean;
  isChatTabActiveRef: MutableRefObject<boolean>;
  messages: RawMessage[];
  messagesRef: MutableRefObject<RawMessage[]>;
  visibleMessagesRef: MutableRefObject<RawMessage[]>;
  unsentLayoutKey: string;
  streaming: StreamingState;
  hasMoreOlder: boolean;
  loadingMessages: boolean;
  canLoadOlderRemote: boolean;
  onLoadOlder?: ThreadViewProps['onLoadOlder'];
  onTrimToRecentWindow?: () => void;
  onRegisterScrollAnchorCapture?: (capture: (() => void) | null) => void;
}

function scrolledInnerBox(target: EventTarget | null, transcript: HTMLElement): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== transcript) {
    if (node.scrollTop > 0) return true;
    node = node.parentElement;
  }
  return false;
}

export function useThreadScrollPagination({
  mountedRef,
  activeThreadIdRef,
  activeThread,
  embedded,
  urlAnchorContext,
  isChatTabActive,
  isChatTabActiveRef,
  messages,
  messagesRef,
  visibleMessagesRef,
  unsentLayoutKey,
  streaming,
  hasMoreOlder,
  loadingMessages,
  canLoadOlderRemote,
  onLoadOlder,
  onTrimToRecentWindow,
  onRegisterScrollAnchorCapture,
}: UseThreadScrollPaginationParams) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [autoBackfillPaused, setAutoBackfillPaused] = useState(false);
  const [backfillHeld, setBackfillHeld] = useState(false);
  const backfillHoldRef = useRef<BackfillHold | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hasScrolledThreadRef = useRef<string | null>(null);
  const hasInitialMsgHash =
    typeof window !== 'undefined' &&
    window.location.hash.startsWith('#msg=') &&
    doesUrlTargetThread(
      window.location.pathname,
      window.location.search,
      activeThread,
      embedded,
      urlAnchorContext,
    );
  const nearBottomRef = useRef(!hasInitialMsgHash);
  const locatingHashTargetRef = useRef(hasInitialMsgHash);
  const lastScrollTopRef = useRef(0);
  const upwardScrollTravelRef = useRef(0);
  const smoothScrollingToBottomRef = useRef(false);
  const anchoredMessagesRef = useRef<RawMessage[] | null>(null);
  const clearProgrammaticScrollRafRef = useRef<number | null>(null);
  const pendingPrependAnchorRef = useRef<PendingPrependAnchor | null>(null);
  const readAnchorRef = useRef<{
    key: string;
    offsetFromContainerTop: number;
    fallbackKey?: string;
    fallbackOffsetFromContainerTop?: number;
  } | null>(null);
  const olderLoadInFlightRef = useRef(false);
  const inFlightOlderLoadRef = useRef<InFlightOlderLoad | null>(null);
  const autoBackfillCountRef = useRef(0);
  const touchPullStartYRef = useRef<number | null>(null);
  const failedAutoRetryCountRef = useRef(0);
  const offlineCacheExhaustedRef = useRef(false);
  const olderRetryAfterRef = useRef(0);
  const olderRetryTimerRef = useRef<number | null>(null);
  const ignoreProgrammaticScrollRef = useRef(false);
  const activeThreadRef = useRef(activeThread);
  activeThreadRef.current = activeThread;
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;
  const urlAnchorContextRef = useRef(urlAnchorContext);
  urlAnchorContextRef.current = urlAnchorContext;
  const hasMoreOlderRef = useRef(hasMoreOlder);
  hasMoreOlderRef.current = hasMoreOlder;
  const loadingMessagesRef = useRef(loadingMessages);
  loadingMessagesRef.current = loadingMessages;
  const messagesLengthRef = useRef(messages.length);
  messagesLengthRef.current = messages.length;
  const bottomRequestsRef = useRef(0);
  const lastFollowTrimCheckedMessagesRef = useRef<RawMessage[] | null>(null);
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const onTrimToRecentWindowRef = useRef(onTrimToRecentWindow);
  onTrimToRecentWindowRef.current = onTrimToRecentWindow;

  const clearOlderRetryTimer = useCallback(() => {
    if (olderRetryTimerRef.current !== null) {
      window.clearTimeout(olderRetryTimerRef.current);
      olderRetryTimerRef.current = null;
    }
  }, []);

  const clearProgrammaticScrollRaf = useCallback(() => {
    if (clearProgrammaticScrollRafRef.current !== null) {
      window.cancelAnimationFrame(clearProgrammaticScrollRafRef.current);
      clearProgrammaticScrollRafRef.current = null;
    }
  }, []);

  const setScrollTopProgrammatically = useCallback(
    (el: HTMLDivElement, nextTop: number) => {
      smoothScrollingToBottomRef.current = false;
      upwardScrollTravelRef.current = 0;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const clamped = Math.max(0, Math.min(nextTop, maxTop));
      if (Math.abs(clamped - el.scrollTop) < 0.5) {
        if (Math.abs(el.scrollTop - lastScrollTopRef.current) >= 0.5) {
          ignoreProgrammaticScrollRef.current = true;
          clearProgrammaticScrollRaf();
          clearProgrammaticScrollRafRef.current = window.requestAnimationFrame(() => {
            clearProgrammaticScrollRafRef.current = null;
            ignoreProgrammaticScrollRef.current = false;
          });
        }
        lastScrollTopRef.current = el.scrollTop;
        return;
      }
      ignoreProgrammaticScrollRef.current = true;
      el.scrollTop = clamped;
      lastScrollTopRef.current = el.scrollTop;
      clearProgrammaticScrollRaf();
      clearProgrammaticScrollRafRef.current = window.requestAnimationFrame(() => {
        clearProgrammaticScrollRafRef.current = null;
        ignoreProgrammaticScrollRef.current = false;
      });
    },
    [clearProgrammaticScrollRaf],
  );

  const captureScrollAnchor = useCallback(
    (threadId: string, mode: 'prepend' | 'revalidate') => {
      const currentEl = scrollRef.current;
      if (!currentEl || activeThreadIdRef.current !== threadId) return;
      const containerRect = currentEl.getBoundingClientRect();
      const visibleAnchors: Array<{ key: string; offsetFromContainerTop: number }> = [];
      if (containerRect.height > 0) {
        const nodes = currentEl.querySelectorAll<HTMLElement>('[data-transcript-key]');
        for (const node of nodes) {
          const key = node.dataset.transcriptKey;
          if (!key) continue;
          const rect = node.getBoundingClientRect();
          if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
            visibleAnchors.push({
              key,
              offsetFromContainerTop: rect.top - containerRect.top,
            });
          } else if (visibleAnchors.length > 0 && rect.top >= containerRect.bottom) {
            break;
          }
        }
      }
      const prevDistanceFromBottom = Math.max(
        0,
        currentEl.scrollHeight - currentEl.scrollTop - currentEl.clientHeight,
      );
      pendingPrependAnchorRef.current = {
        threadId,
        mode,
        prevScrollHeight: currentEl.scrollHeight,
        prevScrollTop: currentEl.scrollTop,
        prevDistanceFromBottom,
        wasNearBottom: nearBottomRef.current,
        visibleAnchors,
      };
    },
    [activeThreadIdRef],
  );

  const measureRetainedTailHeight = useCallback(
    (el: HTMLDivElement): number => {
      const allMessages = messagesRef.current;
      if (allMessages.length <= TRANSCRIPT_TRIM_MIN_MESSAGES) return 0;
      const retainedMessages = new Set(
        allMessages.slice(allMessages.length - TRANSCRIPT_TRIM_KEEP_MESSAGES),
      );
      const retainedBaseKeys = new Set<string>();
      const vis = visibleMessagesRef.current;
      for (let i = 0; i < vis.length; i += 1) {
        const m = vis[i]!;
        if (!retainedMessages.has(m)) continue;
        retainedBaseKeys.add(m.id || m.clientId || `msg-${i}`);
      }
      if (retainedBaseKeys.size === 0) return 0;
      const containerRect = el.getBoundingClientRect();
      if (containerRect.height <= 0) return 0;
      const matchesRetained = (rawKey: string): boolean => {
        const base = rawKey.startsWith('act-') ? rawKey.slice(4) : rawKey;
        if (retainedBaseKeys.has(base)) return true;
        const lastDash = base.lastIndexOf('-');
        if (lastDash > 0 && /^\d+$/.test(base.slice(lastDash + 1))) {
          return retainedBaseKeys.has(base.slice(0, lastDash));
        }
        return false;
      };
      for (const node of el.querySelectorAll<HTMLElement>('[data-transcript-key]')) {
        const key = node.dataset.transcriptKey;
        if (!key || !matchesRetained(key)) continue;
        const nodeRect = node.getBoundingClientRect();
        const offsetFromContentTop = el.scrollTop + (nodeRect.top - containerRect.top);
        return Math.max(0, el.scrollHeight - offsetFromContentTop);
      }
      return 0;
    },
    [messagesRef, visibleMessagesRef],
  );

  const maybeTrimToRecentWindow = useCallback(
    (el: HTMLDivElement, opts: { nearBottom: boolean; scrolledUp: boolean }) => {
      if (
        !opts.nearBottom ||
        opts.scrolledUp ||
        olderLoadInFlightRef.current ||
        locatingHashTargetRef.current ||
        messagesLengthRef.current <= TRANSCRIPT_TRIM_MIN_MESSAGES
      ) {
        return;
      }
      const minSafeScrollTop =
        computeOlderLoadThreshold(el.clientHeight) + TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX;
      if (el.scrollTop <= minSafeScrollTop) {
        return;
      }
      const retainedTailHeight = measureRetainedTailHeight(el);
      if (
        !shouldTrimTranscriptToRecentWindow({
          messageCount: messagesLengthRef.current,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          retainedTailHeight,
          nearBottom: opts.nearBottom,
          scrolledUp: opts.scrolledUp,
          olderLoadInFlight: olderLoadInFlightRef.current,
        })
      ) {
        return;
      }
      captureScrollAnchor(activeThreadIdRef.current, 'revalidate');
      onTrimToRecentWindowRef.current?.();
    },
    [activeThreadIdRef, captureScrollAnchor, measureRetainedTailHeight],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      bottomRequestsRef.current += 1;
      const el = scrollRef.current;
      if (!el) return;
      nearBottomRef.current = true;
      setShowScrollToBottom(false);
      const reducedMotion = prefersReducedMotion();
      const effectiveBehavior: ScrollBehavior =
        behavior === 'smooth' && !reducedMotion ? 'smooth' : 'auto';
      if (effectiveBehavior === 'smooth' && typeof el.scrollTo === 'function') {
        smoothScrollingToBottomRef.current = true;
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      } else {
        smoothScrollingToBottomRef.current = false;
        setScrollTopProgrammatically(el, el.scrollHeight);
        maybeTrimToRecentWindow(el, { nearBottom: true, scrolledUp: false });
      }
    },
    [maybeTrimToRecentWindow, setScrollTopProgrammatically],
  );

  const holdReadingPosition = useCallback(
    (
      el: HTMLDivElement,
      top: number,
      anchor: { key: string; offsetFromContainerTop: number } | null,
      followAtEnd = true,
    ) => {
      const scrollable = el.scrollHeight - el.clientHeight;
      const atEnd = scrollable - top <= 2;
      nearBottomRef.current = atEnd && followAtEnd;
      readAnchorRef.current = nearBottomRef.current ? null : anchor;
      hasScrolledThreadRef.current = activeThreadIdRef.current;
      setScrollTopProgrammatically(el, top);
      setShowScrollToBottom(!atEnd && scrollable > 120);
    },
    [activeThreadIdRef, setScrollTopProgrammatically],
  );

  const startTrackedOlderLoad = useCallback(
    (
      targetThreadId: string,
    ): {
      promise: Promise<OlderLoadResult>;
      isCurrent: () => boolean;
    } | null => {
      const loader = onLoadOlderRef.current;
      if (!loader) return null;
      olderLoadInFlightRef.current = true;
      let settledAsOwner = false;
      const entry: InFlightOlderLoad = {
        threadId: targetThreadId,
        promise: null as unknown as Promise<OlderLoadResult>,
      };
      const tracked = loader({
        beforeApply: () => {
          captureScrollAnchor(targetThreadId, 'prepend');
        },
      }).finally(() => {
        if (inFlightOlderLoadRef.current === entry) {
          settledAsOwner = true;
          inFlightOlderLoadRef.current = null;
          olderLoadInFlightRef.current = false;
        }
      });
      entry.promise = tracked;
      inFlightOlderLoadRef.current = entry;
      return {
        promise: tracked,
        isCurrent: () => settledAsOwner,
      };
    },
    [captureScrollAnchor],
  );

  const maybeTriggerLoadOlder = useCallback(
    (trigger: 'scroll' | 'auto') => {
      if (!isChatTabActiveRef.current) return;
      if (!hasMoreOlderRef.current || loadingMessagesRef.current) return;
      if (olderLoadInFlightRef.current || offlineCacheExhaustedRef.current) return;
      if (messagesLengthRef.current === 0) return;
      const hold = backfillHoldRef.current;
      if (hold === 'positioning' || (hold === 'paused' && trigger === 'auto')) return;
      if (!onLoadOlderRef.current) return;
      if (Date.now() < olderRetryAfterRef.current) return;

      const el = scrollRef.current;
      if (!el) return;
      const isUnfilledViewport = el.scrollHeight <= el.clientHeight + 2;
      const autoBackfillCap = isUnfilledViewport
        ? MAX_UNFILLED_VIEWPORT_AUTO_BACKFILL_PAGES
        : MAX_AUTO_BACKFILL_PAGES;
      if (trigger === 'auto' && autoBackfillCountRef.current >= autoBackfillCap) {
        setAutoBackfillPaused(true);
        return;
      }
      const threshold = computeOlderLoadThreshold(el.clientHeight);
      if (el.scrollTop > threshold) return;

      const targetThreadId = activeThreadIdRef.current;
      clearOlderRetryTimer();
      backfillHoldRef.current = null;
      setBackfillHeld(false);
      setAutoBackfillPaused(false);
      if (trigger === 'auto') {
        autoBackfillCountRef.current += 1;
      }

      const started = startTrackedOlderLoad(targetThreadId);
      if (!started) return;
      void started.promise.then(
        (res) => {
          if (!started.isCurrent() || activeThreadIdRef.current !== targetThreadId) return;
          if (res.cancelled) {
            if (trigger === 'auto' && autoBackfillCountRef.current > 0) {
              autoBackfillCountRef.current -= 1;
            }
            return;
          }
          if (res.cacheExhaustedOffline) {
            offlineCacheExhaustedRef.current = true;
            setAutoBackfillPaused(true);
          }
          if (res.failed) {
            if (trigger === 'auto' && autoBackfillCountRef.current > 0) {
              autoBackfillCountRef.current -= 1;
            }
            olderRetryAfterRef.current = Date.now() + OLDER_RETRY_COOLDOWN_MS;
            if (failedAutoRetryCountRef.current < MAX_FAILED_AUTO_RETRIES) {
              failedAutoRetryCountRef.current += 1;
              clearOlderRetryTimer();
              olderRetryTimerRef.current = window.setTimeout(() => {
                olderRetryTimerRef.current = null;
                if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
                  maybeTriggerLoadOlder('auto');
                }
              }, OLDER_RETRY_COOLDOWN_MS);
            } else {
              setAutoBackfillPaused(true);
            }
            return;
          }
          failedAutoRetryCountRef.current = 0;
          if (res.loadedCount > 0 && res.hasMoreOlder) {
            window.requestAnimationFrame(() => {
              if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
                maybeTriggerLoadOlder('auto');
              }
            });
          } else if (!res.hasMoreOlder) {
            setAutoBackfillPaused(false);
          }
        },
        () => undefined,
      );
    },
    [activeThreadIdRef, clearOlderRetryTimer, isChatTabActiveRef, mountedRef, startTrackedOlderLoad],
  );

  const loadOlderForHold = useCallback(
    (
      threadId: string,
    ): {
      joined: boolean;
      promise: Promise<OlderLoadResult>;
    } | null => {
      if (activeThreadIdRef.current !== threadId) return null;
      const existing = inFlightOlderLoadRef.current;
      if (existing && existing.threadId === threadId) {
        return { joined: true, promise: existing.promise };
      }
      if (!hasMoreOlderRef.current || loadingMessagesRef.current || olderLoadInFlightRef.current) {
        return null;
      }
      clearOlderRetryTimer();
      const started = startTrackedOlderLoad(threadId);
      return started ? { joined: false, promise: started.promise } : null;
    },
    [activeThreadIdRef, clearOlderRetryTimer, startTrackedOlderLoad],
  );

  const setBackfillHold = useCallback(
    (hold: BackfillHold | null) => {
      const previous = backfillHoldRef.current;
      backfillHoldRef.current = hold;
      setBackfillHeld(hold === 'paused');
      if (previous === null || hold !== null) return;
      const threadId = activeThreadIdRef.current;
      window.requestAnimationFrame(() => {
        if (mountedRef.current && activeThreadIdRef.current === threadId) {
          maybeTriggerLoadOlder('auto');
        }
      });
    },
    [activeThreadIdRef, maybeTriggerLoadOlder, mountedRef],
  );

  const triggerManualLoadOlder = useCallback(() => {
    if (!hasMoreOlderRef.current || loadingMessagesRef.current || olderLoadInFlightRef.current) {
      return;
    }
    autoBackfillCountRef.current = 0;
    failedAutoRetryCountRef.current = 0;
    olderRetryAfterRef.current = 0;
    offlineCacheExhaustedRef.current = false;
    clearOlderRetryTimer();
    setAutoBackfillPaused(false);
    maybeTriggerLoadOlder('scroll');
  }, [clearOlderRetryTimer, maybeTriggerLoadOlder]);

  const triggerGestureLoadOlder = useCallback(() => {
    if (!hasMoreOlderRef.current || loadingMessagesRef.current || olderLoadInFlightRef.current) {
      return;
    }
    if (offlineCacheExhaustedRef.current || Date.now() < olderRetryAfterRef.current) return;
    autoBackfillCountRef.current = 0;
    setAutoBackfillPaused(false);
    maybeTriggerLoadOlder('scroll');
  }, [maybeTriggerLoadOlder]);

  const handleTranscriptWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (e.deltaY >= 0) return;
      const el = scrollRef.current;
      if (!el || el.scrollTop > 1 || scrolledInnerBox(e.target, el)) return;
      if (!hasMoreOlderRef.current || olderLoadInFlightRef.current || loadingMessagesRef.current) {
        return;
      }
      triggerGestureLoadOlder();
    },
    [triggerGestureLoadOlder],
  );

  const handleTranscriptTouchStart = useCallback((e: ReactTouchEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || el.scrollTop > 1 || e.touches.length !== 1 || scrolledInnerBox(e.target, el)) {
      touchPullStartYRef.current = null;
      return;
    }
    touchPullStartYRef.current = e.touches[0]?.clientY ?? null;
  }, []);

  const handleTranscriptTouchMove = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      const startY = touchPullStartYRef.current;
      if (startY === null || e.touches.length !== 1) return;
      const el = scrollRef.current;
      if (!el || el.scrollTop > 1) {
        touchPullStartYRef.current = null;
        return;
      }
      const currentY = e.touches[0]?.clientY ?? startY;
      if (currentY - startY >= TOUCH_PULL_OLDER_THRESHOLD_PX) {
        touchPullStartYRef.current = null;
        triggerGestureLoadOlder();
      }
    },
    [triggerGestureLoadOlder],
  );

  const handleTranscriptTouchEnd = useCallback(() => {
    touchPullStartYRef.current = null;
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (
      ignoreProgrammaticScrollRef.current &&
      Math.abs(el.scrollTop - lastScrollTopRef.current) < 1.5
    ) {
      ignoreProgrammaticScrollRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    ignoreProgrammaticScrollRef.current = false;
    const prevScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;

    const { nearBottom, scrolledUp, atBottom, upwardTravelPx } = resolveNextNearBottom({
      prevNearBottom: nearBottomRef.current,
      prevScrollTop,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      prevUpwardTravelPx: upwardScrollTravelRef.current,
    });
    upwardScrollTravelRef.current = upwardTravelPx;
    if (smoothScrollingToBottomRef.current) {
      if (scrolledUp || atBottom) {
        smoothScrollingToBottomRef.current = false;
      } else {
        nearBottomRef.current = true;
        return;
      }
    }
    nearBottomRef.current = nearBottom;
    if (nearBottom) {
      readAnchorRef.current = null;
    } else {
      const containerRect = el.getBoundingClientRect();
      if (containerRect.height > 0) {
        const nodes = el.querySelectorAll<HTMLElement>('[data-transcript-key]');
        const isLeaf = (idx: number): boolean =>
          !(idx + 1 < nodes.length && nodes[idx]!.contains(nodes[idx + 1]!));
        let lo = 0;
        let hi = nodes.length - 1;
        let firstVisible: { node: HTMLElement; key: string; top: number } | null = null;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          let probe = mid;
          let probeRect: DOMRect | null = null;
          while (probe <= hi) {
            if (isLeaf(probe) && nodes[probe]!.dataset.transcriptKey) {
              const rect = nodes[probe]!.getBoundingClientRect();
              if (rect.height > 0 || rect.width > 0) {
                probeRect = rect;
                break;
              }
            }
            probe += 1;
          }
          if (!probeRect) {
            hi = mid - 1;
            continue;
          }
          if (probeRect.bottom > containerRect.top) {
            firstVisible = {
              node: nodes[probe]!,
              key: nodes[probe]!.dataset.transcriptKey!,
              top: probeRect.top,
            };
            hi = mid - 1;
          } else {
            lo = probe + 1;
          }
        }
        if (firstVisible && firstVisible.top < containerRect.bottom) {
          const parentAnchor = firstVisible.node.parentElement?.closest<HTMLElement>(
            '[data-transcript-key]',
          );
          const fallbackKey = parentAnchor?.dataset.transcriptKey;
          const fallbackOffsetFromContainerTop =
            parentAnchor && fallbackKey
              ? parentAnchor.getBoundingClientRect().top - containerRect.top
              : undefined;
          readAnchorRef.current = {
            key: firstVisible.key,
            offsetFromContainerTop: firstVisible.top - containerRect.top,
            ...(fallbackKey && fallbackOffsetFromContainerTop !== undefined
              ? { fallbackKey, fallbackOffsetFromContainerTop }
              : {}),
          };
        } else {
          readAnchorRef.current = null;
        }
      } else {
        readAnchorRef.current = null;
      }
    }
    setShowScrollToBottom(!nearBottom && el.scrollHeight - el.clientHeight > 120);
    autoBackfillCountRef.current = 0;
    failedAutoRetryCountRef.current = 0;
    maybeTrimToRecentWindow(el, { nearBottom, scrolledUp });
    const scrolledDown = el.scrollTop > prevScrollTop + 1;
    const scrolledByUser =
      backfillHoldRef.current === null || el.scrollTop < prevScrollTop;
    if (!scrolledDown && scrolledByUser) {
      maybeTriggerLoadOlder('scroll');
    }
  }, [maybeTriggerLoadOlder, maybeTrimToRecentWindow]);

  const handleReplyResized = useCallback(
    (block: HTMLElement, grewBy: number) => {
      const el = scrollRef.current;
      if (!el || !isChatTabActiveRef.current || locatingHashTargetRef.current) return;
      if (nearBottomRef.current) {
        setScrollTopProgrammatically(el, el.scrollHeight);
        return;
      }
      if (grewBy === 0) return;
      const wasAbove =
        block.getBoundingClientRect().bottom - grewBy <= el.getBoundingClientRect().top;
      if (wasAbove) setScrollTopProgrammatically(el, el.scrollTop + grewBy);
    },
    [isChatTabActiveRef, setScrollTopProgrammatically],
  );

  const resetForThreadSwitch = useCallback(
    (threadId: string) => {
      const hasDeepLink =
        typeof window !== 'undefined' &&
        window.location.hash.startsWith('#msg=') &&
        doesUrlTargetThread(
          window.location.pathname,
          window.location.search,
          activeThreadRef.current,
          embeddedRef.current,
          urlAnchorContextRef.current,
        );
      nearBottomRef.current = true;
      locatingHashTargetRef.current = hasDeepLink;
      lastScrollTopRef.current = 0;
      upwardScrollTravelRef.current = 0;
      smoothScrollingToBottomRef.current = false;
      anchoredMessagesRef.current = null;
      lastFollowTrimCheckedMessagesRef.current = null;
      pendingPrependAnchorRef.current = null;
      readAnchorRef.current = null;
      olderLoadInFlightRef.current = false;
      inFlightOlderLoadRef.current = null;
      autoBackfillCountRef.current = 0;
      backfillHoldRef.current = null;
      setBackfillHeld(false);
      setAutoBackfillPaused(false);
      touchPullStartYRef.current = null;
      failedAutoRetryCountRef.current = 0;
      offlineCacheExhaustedRef.current = false;
      olderRetryAfterRef.current = 0;
      clearOlderRetryTimer();
      clearProgrammaticScrollRaf();
      ignoreProgrammaticScrollRef.current = false;
      setShowScrollToBottom(false);
      if (!isChatTabActiveRef.current) return;
      const el = scrollRef.current;
      if (el) {
        setScrollTopProgrammatically(el, el.scrollHeight);
        hasScrolledThreadRef.current = threadId;
      }
    },
    [
      clearOlderRetryTimer,
      clearProgrammaticScrollRaf,
      isChatTabActiveRef,
      setScrollTopProgrammatically,
    ],
  );

  useLayoutEffect(() => {
    resetForThreadSwitch(activeThread.id);
  }, [activeThread.id, resetForThreadSwitch]);

  useEffect(() => {
    if (!onRegisterScrollAnchorCapture) return;
    onRegisterScrollAnchorCapture(() => {
      if (!isChatTabActiveRef.current) return;
      captureScrollAnchor(activeThreadIdRef.current, 'revalidate');
    });
    return () => {
      onRegisterScrollAnchorCapture(null);
    };
  }, [activeThreadIdRef, captureScrollAnchor, isChatTabActiveRef, onRegisterScrollAnchorCapture]);

  const unsentLayoutKeyRef = useRef(unsentLayoutKey);
  if (unsentLayoutKeyRef.current !== unsentLayoutKey) {
    unsentLayoutKeyRef.current = unsentLayoutKey;
    if (isChatTabActiveRef.current && !pendingPrependAnchorRef.current) {
      captureScrollAnchor(activeThread.id, 'revalidate');
    }
  }

  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current;
    if (!anchor) return;
    pendingPrependAnchorRef.current = null;
    if (anchor.threadId !== activeThread.id || !isChatTabActiveRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const prevTop = el.scrollTop;
    let nextTop = prevTop;
    const shouldStickToBottom =
      smoothScrollingToBottomRef.current ||
      (anchor.wasNearBottom &&
        (anchor.prevScrollHeight <= el.clientHeight || anchor.prevDistanceFromBottom <= 2));
    if (shouldStickToBottom) {
      nextTop = Math.max(0, el.scrollHeight - el.clientHeight);
      nearBottomRef.current = true;
    } else {
      let anchoredByVisibleItem = false;
      if (anchor.visibleAnchors.length > 0) {
        const containerRect = el.getBoundingClientRect();
        if (containerRect.height > 0) {
          const nodesByKey = new Map<string, HTMLElement>();
          for (const node of el.querySelectorAll<HTMLElement>('[data-transcript-key]')) {
            const key = node.dataset.transcriptKey;
            if (key) nodesByKey.set(key, node);
          }
          for (const candidate of anchor.visibleAnchors) {
            const node = nodesByKey.get(candidate.key);
            if (!node) continue;
            const newOffset = node.getBoundingClientRect().top - containerRect.top;
            const shift = newOffset - candidate.offsetFromContainerTop;
            nextTop = Math.max(0, prevTop + shift);
            anchoredByVisibleItem = true;
            break;
          }
        }
      }
      if (!anchoredByVisibleItem && anchor.mode === 'prepend') {
        const delta = el.scrollHeight - anchor.prevScrollHeight;
        if (delta !== 0) {
          nextTop = Math.max(0, anchor.prevScrollTop + delta);
        }
      }
      nearBottomRef.current = anchor.wasNearBottom
        ? isNearScrollBottom(nextTop, el.clientHeight, el.scrollHeight)
        : false;
      anchoredMessagesRef.current = messages;
    }
    setScrollTopProgrammatically(el, nextTop);
    setShowScrollToBottom(!nearBottomRef.current && el.scrollHeight - el.clientHeight > 120);
  }, [activeThread.id, isChatTabActiveRef, messages, setScrollTopProgrammatically, unsentLayoutKey]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let prevHeight = el.clientHeight;
    let prevWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      const nextWidth = el.clientWidth;
      if (nextHeight === prevHeight && nextWidth === prevWidth) return;
      const widthChanged = nextWidth !== prevWidth;
      prevHeight = nextHeight;
      prevWidth = nextWidth;
      if (!isChatTabActive || locatingHashTargetRef.current) return;
      if (nearBottomRef.current) {
        setScrollTopProgrammatically(el, Math.max(0, el.scrollHeight - nextHeight));
        setShowScrollToBottom(false);
        return;
      }
      const anchor = readAnchorRef.current;
      if (!widthChanged || !anchor) return;
      const nodes = el.querySelectorAll<HTMLElement>('[data-transcript-key]');
      let matched: HTMLElement | null = null;
      let fallbackMatched: HTMLElement | null = null;
      for (const node of nodes) {
        const key = node.dataset.transcriptKey;
        if (key === anchor.key) {
          matched = node;
          break;
        }
        if (anchor.fallbackKey && !fallbackMatched && key === anchor.fallbackKey) {
          fallbackMatched = node;
        }
      }
      const targetNode = matched ?? fallbackMatched;
      const targetOffset = matched
        ? anchor.offsetFromContainerTop
        : anchor.fallbackOffsetFromContainerTop;
      if (!targetNode || targetOffset === undefined) return;
      const containerTop = el.getBoundingClientRect().top;
      const newOffset = targetNode.getBoundingClientRect().top - containerTop;
      const shift = newOffset - targetOffset;
      if (Math.abs(shift) >= 1) {
        setScrollTopProgrammatically(el, Math.max(0, el.scrollTop + shift));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeThread.id, isChatTabActive, setScrollTopProgrammatically]);

  useEffect(() => {
    if (canLoadOlderRemote) {
      offlineCacheExhaustedRef.current = false;
      olderRetryAfterRef.current = 0;
      failedAutoRetryCountRef.current = 0;
      setAutoBackfillPaused(false);
      clearOlderRetryTimer();
    }
  }, [canLoadOlderRemote, clearOlderRetryTimer]);

  useEffect(() => {
    if (!hasMoreOlder) {
      setAutoBackfillPaused(false);
      if (backfillHoldRef.current === 'paused') {
        backfillHoldRef.current = null;
        setBackfillHeld(false);
      }
    }
  }, [hasMoreOlder]);

  useEffect(() => {
    if (!isChatTabActive || !hasMoreOlder || loadingMessages || messages.length === 0) return;
    const rafId = window.requestAnimationFrame(() => {
      if (mountedRef.current) {
        maybeTriggerLoadOlder('auto');
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    activeThread.id,
    isChatTabActive,
    hasMoreOlder,
    loadingMessages,
    messages.length,
    canLoadOlderRemote,
    maybeTriggerLoadOlder,
    mountedRef,
  ]);

  useLayoutEffect(() => {
    if (!isChatTabActiveRef.current || locatingHashTargetRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    if (anchoredMessagesRef.current === messages) return;
    if (nearBottomRef.current) {
      setScrollTopProgrammatically(el, el.scrollHeight);
      hasScrolledThreadRef.current = activeThread.id;
    }
  }, [
    activeThread.id,
    isChatTabActiveRef,
    messages,
    streaming.text,
    streaming.thinking,
    streaming.tools.length,
    streaming.timeline?.length,
    setScrollTopProgrammatically,
  ]);

  useEffect(() => {
    if (anchoredMessagesRef.current === messages) {
      anchoredMessagesRef.current = null;
      return;
    }
    if (!isChatTabActiveRef.current || locatingHashTargetRef.current) return;
    const el = scrollRef.current;
    if (!el || !nearBottomRef.current) return;
    if (lastFollowTrimCheckedMessagesRef.current !== messages) {
      lastFollowTrimCheckedMessagesRef.current = messages;
      maybeTrimToRecentWindow(el, { nearBottom: true, scrolledUp: false });
    }
  }, [activeThread.id, isChatTabActiveRef, messages, maybeTrimToRecentWindow, unsentLayoutKey]);

  useEffect(() => {
    if (
      !isChatTabActive ||
      locatingHashTargetRef.current ||
      hasScrolledThreadRef.current === activeThread.id
    ) {
      return;
    }
    if (
      typeof window !== 'undefined' &&
      window.location.hash.startsWith('#msg=') &&
      doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      )
    ) {
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    setScrollTopProgrammatically(el, el.scrollHeight);
    hasScrolledThreadRef.current = activeThread.id;
  }, [activeThread.id, isChatTabActive, setScrollTopProgrammatically]);

  return {
    scrollRef,
    nearBottomRef,
    locatingHashTargetRef,
    hasScrolledThreadRef,
    anchoredMessagesRef,
    bottomRequestsRef,
    showScrollToBottom,
    autoBackfillPaused: autoBackfillPaused || backfillHeld,
    setBackfillHold,
    loadOlderForHold,
    clearOlderRetryTimer,
    clearProgrammaticScrollRaf,
    setScrollTopProgrammatically,
    scrollToBottom,
    holdReadingPosition,
    captureScrollAnchor,
    triggerManualLoadOlder,
    handleTranscriptWheel,
    handleTranscriptTouchStart,
    handleTranscriptTouchMove,
    handleTranscriptTouchEnd,
    handleTranscriptScroll,
    handleReplyResized,
    resetForThreadSwitch,
  };
}

export function useScrollFollowTail({
  scroll,
  messagesRef,
  isChatTabActive,
  inTurn,
  newestTailPendingSendId,
  trailingTurnRow,
  providerGuidance,
}: {
  scroll: ReturnType<typeof useThreadScrollPagination>;
  messagesRef: MutableRefObject<RawMessage[]>;
  isChatTabActive: boolean;
  inTurn?: boolean;
  newestTailPendingSendId: string | null;
  trailingTurnRow: 'retrying' | 'waiting' | 'pulse' | null;
  providerGuidance?: string;
}) {
  const {
    scrollRef,
    nearBottomRef,
    locatingHashTargetRef,
    anchoredMessagesRef,
    scrollToBottom,
    setScrollTopProgrammatically,
  } = scroll;
  useLayoutEffect(() => {
    if (newestTailPendingSendId && nearBottomRef.current) scrollToBottom('auto');
  }, [nearBottomRef, newestTailPendingSendId, scrollToBottom]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !isChatTabActive || locatingHashTargetRef.current) return;
    if (anchoredMessagesRef.current === messagesRef.current) return;
    if (nearBottomRef.current) setScrollTopProgrammatically(el, el.scrollHeight);
  }, [
    anchoredMessagesRef,
    inTurn,
    isChatTabActive,
    locatingHashTargetRef,
    messagesRef,
    nearBottomRef,
    scrollRef,
    setScrollTopProgrammatically,
    trailingTurnRow,
    providerGuidance,
  ]);
}
