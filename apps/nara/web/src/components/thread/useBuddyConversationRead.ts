import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { buddyReadReports } from '../../buddyReadReports';
import { BuddyLookupContext } from '../../messageLinks';
import { HISTORY_WORK_ROLE } from '../../historyView';
import { parseMessageTimestamp } from '../../messageOrder';
import { findBuddyReadMark } from '../../net/buddies';
import { READ_RECEIPT_DWELL_MS } from '../../readReceipt';
import { asRecord } from '../../record';
import type { DisplayRow } from '../../relayFold';
import { doesUrlTargetThread, type ThreadUrlAnchorContext } from '../../router';
import {
  isUnattendedSwapPending,
  onUserInteractionAfterUnattendedSwap,
} from '../../shellHost';
import type { TranscriptItem } from '../../transcriptModel';
import type { RawMessage, UnifiedThread } from '../../types';
import type { ThreadViewProps } from './types';
import type { useThreadScrollPagination } from './useThreadScrollPagination';

export const FIRST_UNREAD_CONTEXT_PX = 64;
export const FIRST_UNREAD_MAX_OLDER_PAGES = 4;
export const FIRST_UNREAD_DEADLINE_MS = 8_000;

const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

interface BuddyVisit {
  id: number;
  threadId: string;
  settled: boolean;
  seeking: boolean;
  readAt?: number;
  targetKey: string | null;
  placedFresh: boolean;
  bottomRequests: number;
  oldestKey?: string;
  olderPages: number;
  loadingOlder: boolean;
  olderExhausted: boolean;
}

type ReplyItem = Extract<TranscriptItem, { kind: 'assistant' }>;

const WORK_ROLES = new Set(['tool_use', 'tool_result', 'thinking', HISTORY_WORK_ROLE]);

function isCompletedReply(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  const amount = asRecord(meta.turnMoney)?.amount;
  const groupId = asRecord(meta.sourceGroup)?.groupId;
  return (
    meta.turnCompleted === true ||
    (typeof amount === 'number' && amount > 0) ||
    (typeof meta.turnCostUsd === 'number' && meta.turnCostUsd > 0) ||
    meta.turnUsageDetails != null ||
    (typeof groupId === 'string' && groupId.trim() !== '')
  );
}

function countedReplies(messages: readonly RawMessage[]): Array<{ message: RawMessage; at: number }> {
  const replies: Array<{ message: RawMessage; at: number }> = [];
  let workFollows = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const meta = asRecord(message.agentMeta);
    if (WORK_ROLES.has(message.role)) workFollows = true;
    if (message.role === 'user' && !meta?.autoResume && meta?.delivery !== 'steer') workFollows = false;
    if (message.role !== 'assistant' || !message.id) continue;
    if (
      meta &&
      (meta.botPrivateReply ||
        meta.botDirectMessage ||
        meta.autoResume ||
        meta.failedSamplingAttempt ||
        meta.samplingAttemptPending ||
        meta.parentToolUseId ||
        meta.parent_tool_use_id ||
        meta.assistantPhase === 'commentary')
    ) {
      continue;
    }
    if (workFollows && !isCompletedReply(meta)) continue;
    const at = parseMessageTimestamp(message.createdAt);
    if (at !== null) replies.push({ message, at });
  }
  return replies.reverse();
}

export function unreadMayPrecedeLoaded(messages: readonly RawMessage[], readAt: number): boolean {
  const first = countedReplies(messages)[0];
  return !first || first.at > readAt;
}

interface CountedReply {
  key: string;
  at: number;
  foldKey?: string;
}

export function listCountedReplies(
  rows: readonly DisplayRow[],
  messages: readonly RawMessage[],
): CountedReply[] {
  const times = new Map<string, number>();
  for (const { message, at } of countedReplies(messages)) {
    times.set(message.clientId || message.id!, at);
  }
  const replies: CountedReply[] = [];
  const add = (item: ReplyItem, foldKey?: string) => {
    if (item.isLive) return;
    const at = item.clientId
      ? times.get(item.clientId)
      : (times.get(item.key) ?? times.get(item.key.replace(/-\d+$/, '')));
    if (at !== undefined) replies.push({ key: item.key, at, ...(foldKey ? { foldKey } : {}) });
  };
  for (const row of rows) {
    for (const entry of row.kind === 'relay' ? row.rounds.flat() : [row]) {
      if (entry.kind === 'item' && entry.item.kind === 'assistant') {
        add(entry.item, row.kind === 'relay' ? row.key : undefined);
      }
    }
  }
  return replies;
}

function transcriptNodes(el: HTMLElement): Map<string, HTMLElement> {
  const nodes = new Map<string, HTMLElement>();
  for (const node of el.querySelectorAll<HTMLElement>('[data-transcript-key]')) {
    if (node.closest('.nara-fold-section[data-open="false"]')) continue;
    if (node.dataset.transcriptKey) nodes.set(node.dataset.transcriptKey, node);
  }
  return nodes;
}

export function useBuddyConversationRead(view: {
  activeThread: UnifiedThread;
  embedded: boolean;
  urlAnchorContext?: ThreadUrlAnchorContext;
  isChatTabActive: boolean;
  chatVisible: boolean;
  busy: boolean;
  messages: readonly RawMessage[];
  displayRows: readonly DisplayRow[];
  historyFresh: boolean;
  hasMoreOlder: boolean;
  canLoadOlderRemote: boolean;
  onLoadOlder?: ThreadViewProps['onLoadOlder'];
  scroll: ReturnType<typeof useThreadScrollPagination>;
}): void {
  const { activeThread, chatVisible, busy, displayRows, messages, scroll } = view;
  const { locatingHashTargetRef, scrollRef } = scroll;
  const threadId = activeThread.id;
  const buddies = useContext(BuddyLookupContext);
  const isBuddyChat = !view.embedded && activeThread.isBuddyThread === true;
  const mark = isBuddyChat ? findBuddyReadMark(buddies, threadId) : undefined;
  const viewRef = useRef({ ...view, mark });
  viewRef.current = { ...view, mark };
  const visitSeqRef = useRef(0);
  const visitRef = useRef<BuddyVisit | null>(null);
  const [settledVisit, setSettledVisit] = useState(0);
  const [olderTick, setOlderTick] = useState(0);

  const settle = useCallback((visit: BuddyVisit) => {
    if (visit.settled) return;
    visit.settled = true;
    if (visit.seeking) {
      const now = viewRef.current;
      const unresolved =
        visit.threadId === now.activeThread.id &&
        now.hasMoreOlder &&
        now.messages.length > 0 &&
        unreadMayPrecedeLoaded(now.messages, visit.readAt ?? 0);
      now.scroll.setBackfillHold(unresolved ? 'paused' : null);
    }
    if (visitRef.current === visit) setSettledVisit(visit.id);
  }, []);

  const position = useCallback(() => {
    const visit = visitRef.current;
    const now = viewRef.current;
    if (!visit || visit.settled || visit.threadId !== now.activeThread.id) return;
    const el = now.scroll.scrollRef.current;
    if (!el || !now.isChatTabActive || el.clientHeight <= 0) return;
    const deepLinked =
      now.scroll.locatingHashTargetRef.current ||
      (window.location.hash.startsWith('#msg=') &&
        doesUrlTargetThread(
          window.location.pathname,
          window.location.search,
          now.activeThread,
          now.embedded,
          now.urlAnchorContext,
        ));
    if (deepLinked || now.scroll.bottomRequestsRef.current !== visit.bottomRequests) {
      settle(visit);
      return;
    }
    if (now.mark) {
      visit.readAt = Math.max(
        visit.readAt ?? 0,
        now.mark.lastReadAt,
        buddyReadReports.position(now.mark),
      );
    }
    if (visit.readAt === undefined) return;
    const { readAt } = visit;
    if (readAt <= 0) {
      settle(visit);
      return;
    }
    if (!visit.seeking) {
      visit.seeking = true;
      now.scroll.setBackfillHold('positioning');
    }
    const nodes = transcriptNodes(el);
    const unread = listCountedReplies(now.displayRows, now.messages)
      .filter((reply) => reply.at > readAt)
      .map((reply) => ({ reply, key: nodes.has(reply.key) ? reply.key : reply.foldKey }))
      .find((entry) => entry.key !== undefined && nodes.has(entry.key));
    const targetKey = unread?.key ?? null;
    const freshNow = now.historyFresh && !visit.placedFresh;
    if (
      targetKey !== null &&
      (targetKey !== visit.targetKey || freshNow || now.scroll.nearBottomRef.current)
    ) {
      const offset =
        nodes.get(targetKey)!.getBoundingClientRect().top - el.getBoundingClientRect().top;
      now.scroll.holdReadingPosition(
        el,
        Math.max(0, el.scrollTop + offset - FIRST_UNREAD_CONTEXT_PX),
        { key: targetKey, offsetFromContainerTop: FIRST_UNREAD_CONTEXT_PX },
        targetKey === unread?.reply.key,
      );
    } else if (targetKey === null && visit.targetKey !== null) {
      now.scroll.holdReadingPosition(el, el.scrollHeight, null);
    }
    visit.targetKey = targetKey;
    visit.placedFresh = now.historyFresh;
    if (!now.historyFresh) return;
    const oldestKey = now.messages[0]?.id ?? now.messages[0]?.clientId ?? '';
    if (visit.oldestKey !== undefined && visit.oldestKey !== oldestKey) visit.olderPages += 1;
    visit.oldestKey = oldestKey;
    if (
      !now.hasMoreOlder ||
      !now.canLoadOlderRemote ||
      !now.onLoadOlder ||
      visit.olderExhausted ||
      visit.olderPages >= FIRST_UNREAD_MAX_OLDER_PAGES ||
      now.messages.length === 0 ||
      !unreadMayPrecedeLoaded(now.messages, readAt)
    ) {
      settle(visit);
      return;
    }
    if (visit.loadingOlder) return;
    visit.loadingOlder = true;
    void now
      .onLoadOlder({
        beforeApply: () => now.scroll.captureScrollAnchor(visit.threadId, 'prepend'),
      })
      .then(
        (page) => {
          if (page.failed || page.cacheExhaustedOffline) visit.olderExhausted = true;
          return page.loadedCount > 0 || !page.hasMoreOlder || visit.olderExhausted;
        },
        () => {
          visit.olderExhausted = true;
          return true;
        },
      )
      .then((advanced) => {
        visit.loadingOlder = false;
        if (advanced && visitRef.current === visit) setOlderTick((tick) => tick + 1);
      });
  }, [settle]);

  useLayoutEffect(position, [
    position,
    threadId,
    view.isChatTabActive,
    mark?.lastReadAt,
    messages,
    displayRows,
    view.historyFresh,
    view.hasMoreOlder,
    view.canLoadOlderRemote,
    olderTick,
  ]);

  useEffect(() => {
    if (!isBuddyChat) return;
    visitSeqRef.current += 1;
    const visit: BuddyVisit = {
      id: visitSeqRef.current,
      threadId,
      settled: false,
      seeking: false,
      targetKey: null,
      placedFresh: false,
      bottomRequests: scroll.bottomRequestsRef.current,
      olderPages: 0,
      loadingOlder: false,
      olderExhausted: false,
    };
    visitRef.current = visit;
    const takeOver = (event: Event) => {
      if (scrollRef.current?.contains(event.target as Node | null)) settle(visit);
    };
    const takeOverByKey = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(event.key) || !viewRef.current.chatVisible) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, [contenteditable="true"]')) return;
      settle(visit);
    };
    window.addEventListener('pointerdown', takeOver, { capture: true, passive: true });
    window.addEventListener('click', takeOver, true);
    window.addEventListener('wheel', takeOver, { capture: true, passive: true });
    window.addEventListener('keydown', takeOverByKey, true);
    position();
    return () => {
      window.removeEventListener('pointerdown', takeOver, true);
      window.removeEventListener('click', takeOver, true);
      window.removeEventListener('wheel', takeOver, true);
      window.removeEventListener('keydown', takeOverByKey, true);
      if (visit.seeking && !visit.settled) viewRef.current.scroll.setBackfillHold(null);
      if (visitRef.current === visit) visitRef.current = null;
    };
  }, [isBuddyChat, position, scroll.bottomRequestsRef, scrollRef, settle, threadId]);

  useEffect(() => {
    const visit = visitRef.current;
    if (!isBuddyChat || !view.isChatTabActive || !visit) return;
    const deadline = window.setTimeout(() => settle(visit), FIRST_UNREAD_DEADLINE_MS);
    return () => window.clearTimeout(deadline);
  }, [isBuddyChat, settle, threadId, view.isChatTabActive]);

  const replies = useMemo(
    () => (mark && !busy ? listCountedReplies(displayRows, messages) : []),
    [busy, displayRows, mark, messages],
  );
  const newestReply = replies[replies.length - 1];
  useEffect(() => {
    const visit = visitRef.current;
    const el = scrollRef.current;
    if (!mark || !el || !chatVisible || !newestReply) return;
    if (!visit?.settled || visit.threadId !== threadId) return;
    if (newestReply.at <= Math.max(mark.lastReadAt, buddyReadReports.position(mark))) return;
    const replyOnScreen = () => {
      const node = transcriptNodes(el).get(newestReply.key);
      if (!node) return false;
      const end = node.getBoundingClientRect().bottom;
      const frame = el.getBoundingClientRect();
      return end > frame.top && end <= frame.bottom + 1;
    };
    const isSeen = () =>
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      !isUnattendedSwapPending() &&
      !locatingHashTargetRef.current &&
      el.clientHeight > 0 &&
      replyOnScreen();
    let dwell: number | undefined;
    const check = () => {
      if (!isSeen()) {
        window.clearTimeout(dwell);
        dwell = undefined;
        return;
      }
      if (dwell !== undefined) return;
      dwell = window.setTimeout(() => {
        dwell = undefined;
        if (isSeen()) buddyReadReports.report(mark, newestReply.at);
      }, READ_RECEIPT_DWELL_MS);
    };
    check();
    const stopUnattended = onUserInteractionAfterUnattendedSwap(check);
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    if (el.firstElementChild) resized?.observe(el.firstElementChild);
    el.addEventListener('scroll', check, { passive: true });
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearTimeout(dwell);
      stopUnattended();
      resized?.disconnect();
      el.removeEventListener('scroll', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [
    chatVisible,
    locatingHashTargetRef,
    mark,
    newestReply,
    scrollRef,
    settledVisit,
    threadId,
  ]);
}
