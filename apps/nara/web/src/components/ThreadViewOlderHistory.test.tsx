// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

import { I18nProvider } from '../i18n';
import { NaraLinkNavigationProvider, type InternalLinkNavigator } from './NaraLink';
import { ThreadView } from './ThreadView';
import {
  NARA_HASH_ANCHOR_JUMP_EVENT,
  writeRouteToHistory,
  type ThreadUrlAnchorContext,
} from '../router';
import { EMPTY_STREAMING } from '../streamingReconcile';
import { HISTORY_WORK_ROLE } from '../historyView';
import type { RawMessage, UnifiedThread } from '../types';

const THREAD: UnifiedThread = {
  id: 'dev-1::sess-1',
  sessionId: 'sess-1',
  executorId: 'dev-1',
  executorName: 'siena',
  executorOnline: true,
  title: 'Long tool-heavy thread',
  preview: null,
  workingDir: '/work/cindy',
  projectDir: '/work/cindy',
  projectName: 'cindy',
  agentKind: 'acp',
  model: 'gemini-4-neon',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

function makeAssistant(id: string, text: string, createdAt: number): RawMessage {
  return { id, clientId: `c-${id}`, role: 'assistant', content: text, createdAt };
}

function makeDeferredWork(
  id: string,
  toolCount: number,
  opts?: { revision?: string; contentRevision?: string; running?: boolean },
): RawMessage {
  return {
    id,
    clientId: `nara-history-work:work-${id}`,
    role: HISTORY_WORK_ROLE,
    createdAt: new Date(1_000_000).toISOString(),
    content: {
      kind: 'history_work',
      key: `work-${id}`,
      summary: {
        key: `work-${id}`,
        firstMessageId: id,
        lastMessageId: `${id}-end`,
        startedAtMs: 1_000_000,
        endedAtMs: 1_125_000,
        isStreaming: opts?.running ?? false,
        messageCount: toolCount * 2,
        toolCount,
        revision: opts?.revision ?? `rev-${id}`,
        ...(opts?.contentRevision ? { contentRevision: opts.contentRevision } : {}),
      },
    },
  };
}

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeContainer?.remove();
  activeContainer = null;
  vi.restoreAllMocks();
});

function mountThreadView(props: {
  messages: RawMessage[];
  activeTabId?: string;
  inTurn?: boolean;
  covered?: boolean;
  urlAnchorContext?: ThreadUrlAnchorContext;
  hasMoreOlder?: boolean;
  onNavigateInternal?: InternalLinkNavigator;
  onLoadOlder?: () => Promise<{ loadedCount: number; hasMoreOlder: boolean; failed?: boolean }>;
  onLoadMessageAroundClientId?: (
    clientId: string,
  ) => Promise<{ found: boolean; exhausted: boolean; failed?: boolean }>;
  onLoadWorkDetails?: (
    ref: { key: string; revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  activeContainer = container;
  const root = createRoot(container);
  activeRoot = root;

  const renderWith = (override = props) => {
    const view = (
      <ThreadView
        activeThread={THREAD}
        featureTabs={
          override.activeTabId && override.activeTabId !== 'chat'
            ? [{ id: override.activeTabId, kind: 'files', title: 'Files' }]
            : []
        }
        activeTabId={override.activeTabId ?? 'chat'}
        messages={override.messages}
        streaming={EMPTY_STREAMING}
        pendingInteractions={[]}
        inTurn={override.inTurn ?? false}
        covered={override.covered ?? false}
        urlAnchorContext={override.urlAnchorContext}
        loadingMessages={false}
        hasMoreOlder={override.hasMoreOlder ?? false}
        loadingOlder={false}
        canLoadOlderRemote={true}
        onLoadOlder={override.onLoadOlder}
        onLoadMessageAroundClientId={override.onLoadMessageAroundClientId}
        onLoadWorkDetails={override.onLoadWorkDetails}
        shortcuts={{ sendMessage: 'Enter', closeTab: 'Mod+W' }}
        onSelectTab={() => undefined}
        onCloseTab={() => undefined}
        onSend={async () => undefined}
        onAbort={async () => undefined}
      />
    );
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          {override.onNavigateInternal ? (
            <NaraLinkNavigationProvider onNavigate={override.onNavigateInternal}>
              {view}
            </NaraLinkNavigationProvider>
          ) : (
            view
          )}
        </I18nProvider>,
      );
    });
  };

  renderWith(props);
  return { container, rerender: renderWith };
}

describe('ThreadView older history recovery and lazy work-details expansion', () => {
  // Basis: When collapsed activity blocks leave the transcript shorter than the viewport,
  // no `scroll` event can fire after auto-backfill pauses, previously deadlocking older history.
  // Gap: ThreadView must expose a manual load-older button after auto-backfill pauses AND
  // respond to upward wheel gestures at scrollTop=0 even without scrollable overflow.
  // Minimal failing input: Short viewport-fitting transcript with hasMoreOlder=true after auto-backfill hits its cap.
  // Tier: fast jsdom component
  it('recovers older-message loading via manual button and upward wheel when viewport has no scrollbar', async () => {
    let calls = 0;
    const onLoadOlder = vi.fn(async () => {
      calls += 1;
      return { loadedCount: 1, hasMoreOlder: true };
    });

    // Run rAF callbacks synchronously within controlled ticks so auto-backfill settles predictably.
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const { container } = mountThreadView({
      messages: [makeAssistant('m-1', 'Latest reply', 2_000)],
      hasMoreOlder: true,
      onLoadOlder,
    });

    const scrollEl = container.querySelector('.nara-thread-scroll') as HTMLDivElement;
    expect(scrollEl).not.toBeNull();
    Object.defineProperty(scrollEl, 'clientHeight', { value: 800, configurable: true });
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 240, configurable: true });
    Object.defineProperty(scrollEl, 'scrollTop', { value: 0, writable: true, configurable: true });

    // Drain auto-backfill frames until the unfilled-viewport cap pauses auto-backfill.
    for (let i = 0; i < 20 && rafQueue.length > 0; i += 1) {
      const cb = rafQueue.shift()!;
      await act(async () => {
        cb(i * 16);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(calls).toBe(15);
    const loadOlderBtn = container.querySelector('.nara-load-older-btn') as HTMLButtonElement | null;
    expect(loadOlderBtn).not.toBeNull();
    expect(loadOlderBtn?.textContent).toBe('Load earlier messages');

    // Clicking the manual button resets the auto-backfill counter and loads another page.
    await act(async () => {
      loadOlderBtn?.click();
      await Promise.resolve();
    });
    expect(calls).toBe(16);

    // Upward wheel gesture at scrollTop=0 also triggers older loading without a scroll event.
    await act(async () => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      await Promise.resolve();
    });
    expect(calls).toBe(17);

    const innerBox = document.createElement('div');
    Object.defineProperty(innerBox, 'scrollTop', { value: 40, configurable: true });
    const innerText = document.createElement('p');
    innerBox.appendChild(innerText);
    scrollEl.appendChild(innerBox);
    await act(async () => {
      innerText.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      await Promise.resolve();
    });
    innerBox.remove();
    expect(calls).toBe(17);
  });

  // Basis: Deferred work groups from `local-db:messages:view` load their full steps on demand when expanded.
  // Gap: Clicking a collapsed deferred ActivityGroup must invoke onLoadWorkDetails, retry on failure,
  // and render hydrated steps plus the detailed summary once loaded.
  // Minimal failing input: One deferred work message where first expand fails and retry succeeds with Read tool rows.
  // Tier: fast jsdom component
  it('expands a deferred ActivityGroup on demand via onLoadWorkDetails with retry on failure', async () => {
    let attempt = 0;
    const onLoadWorkDetails = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('temporary timeout');
      return {
        messages: [
          {
            id: 'raw-1',
            role: 'tool_use',
            toolUseId: 'call-read-1',
            content: { toolName: 'Read', input: { file_path: '/work/shell.ts' } },
            createdAt: 1_000_000,
          },
          {
            id: 'raw-2',
            role: 'tool_result',
            toolUseId: 'call-read-1',
            content: 'file body',
            createdAt: 1_000_500,
          },
        ],
        complete: true,
      };
    });

    const { container } = mountThreadView({
      messages: [makeDeferredWork('m-work', 12), makeAssistant('m-end', 'Done', 1_200_000)],
      hasMoreOlder: false,
      onLoadWorkDetails,
    });

    const headerBtn = container.querySelector('.nara-activity-header') as HTMLButtonElement | null;
    expect(headerBtn).not.toBeNull();
    expect(headerBtn?.textContent).toContain('Used 12 tools');

    // First click triggers load and shows inline retry on error.
    await act(async () => {
      headerBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);
    const retryBtn = container.querySelector('.nara-activity-retry-btn') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();

    // Clicking retry hydrates the steps and updates the summary label.
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('shell.ts');
    expect(headerBtn?.textContent).toContain('Read 1 file');
  });

  it('reaches an open group through the memoized row when only its contentRevision changes', async () => {
    const seen: Array<string | undefined> = [];
    const onLoadWorkDetails = async (ref: { contentRevision?: string }) => {
      seen.push(ref.contentRevision);
      return { messages: [], complete: true, nextCursor: null };
    };
    const page = (contentRevision: string) => ({
      messages: [makeDeferredWork('m-memo', 3, { revision: 'rev-1', contentRevision })],
      onLoadWorkDetails,
    });
    const { container, rerender } = mountThreadView(page('c-1'));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-activity-header')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      rerender(page('c-1'));
      rerender(page('c-2'));
      await Promise.resolve();
    });
    expect(seen).toEqual(['c-1', 'c-2']);
  });

  // Basis: Collapsing an expanding ActivityGroup or hiding the chat tab must abort in-flight work-details paging,
  // truncated detail responses must resume from `nextCursor` on retry, and live revision bumps must not abort an in-flight read.
  // Gap: Verify abort on collapse + tab hide, continuation cursor resume, and single-in-flight revision coalescing.
  // Minimal failing input: Expand -> collapse (aborts), re-expand with nextCursor -> retry passes after=nextCursor,
  // live revision bump while loading finishes first then fetches latest revision, hiding tab aborts in-flight read.
  // Tier: fast jsdom component
  it('aborts on collapse/tab-hide, resumes truncated work-details via nextCursor, and lets live reads finish before refreshing', async () => {
    let capturedSignal: AbortSignal | undefined;
    let rejectFirst: ((err: unknown) => void) | undefined;
    const seenAfters: Array<string | undefined> = [];
    let callCount = 0;
    const onLoadWorkDetails = vi.fn(
      (_ref: { key: string; revision?: string }, opts?: { signal?: AbortSignal; after?: string }) => {
        callCount += 1;
        capturedSignal = opts?.signal;
        seenAfters.push(opts?.after);
        if (callCount === 1) {
          return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>(
            (_resolve, reject) => {
              rejectFirst = reject;
            },
          );
        }
        if (callCount === 2) {
          return Promise.resolve({
            messages: [
              {
                id: 'raw-p1',
                role: 'tool_use',
                toolUseId: 'call-partial',
                content: { toolName: 'Read', input: { file_path: '/work/partial.ts' } },
                createdAt: 1_000_000,
              },
            ],
            complete: false,
            nextCursor: 'cur-50',
          });
        }
        return Promise.resolve({
          messages: [
            {
              id: 'raw-p2',
              role: 'tool_result',
              toolUseId: 'call-partial',
              content: 'resumed body',
              createdAt: 1_000_500,
            },
          ],
          complete: true,
          nextCursor: null,
        });
      },
    );

    const { container } = mountThreadView({
      messages: [makeDeferredWork('m-work-abort', 50), makeAssistant('m-end', 'Done', 1_200_000)],
      hasMoreOlder: false,
      onLoadWorkDetails,
    });

    const headerBtn = container.querySelector('.nara-activity-header') as HTMLButtonElement;
    await act(async () => {
      headerBtn.click();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Collapsing while loading aborts the signal immediately.
    await act(async () => {
      headerBtn.click();
      await Promise.resolve();
    });
    expect(capturedSignal?.aborted).toBe(true);
    await act(async () => {
      rejectFirst?.(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });

    // Re-expanding with an incomplete prefix renders hydrated rows AND exposes retry.
    await act(async () => {
      headerBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('partial.ts');
    const retryBtn = container.querySelector('.nara-activity-retry-btn') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();

    // Clicking Retry resumes from `cur-50` instead of restarting from page 1.
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(3);
    expect(seenAfters).toEqual([undefined, undefined, 'cur-50']);
    expect(container.querySelector('.nara-activity-retry-btn')).toBeNull();

    // Now verify live revision coalescing and tab-visibility abort on a running group.
    let resolveLive1!: (v: { messages: RawMessage[]; complete: boolean; nextCursor: null }) => void;
    let liveSignal1: AbortSignal | undefined;
    let liveSignal2: AbortSignal | undefined;
    const seenRevs: Array<string | undefined> = [];
    const onLoadLive = vi.fn(
      (ref: { key: string; revision?: string }, opts?: { signal?: AbortSignal }) => {
        seenRevs.push(ref.revision);
        if (seenRevs.length === 1) {
          liveSignal1 = opts?.signal;
          return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>((resolve) => {
            resolveLive1 = resolve;
          });
        }
        liveSignal2 = opts?.signal;
        return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>(() => undefined);
      },
    );

    const liveMounted = mountThreadView({
      messages: [makeDeferredWork('m-live', 5, { revision: 'rev-1', running: true })],
      activeTabId: 'chat',
      inTurn: true,
      onLoadWorkDetails: onLoadLive,
    });
    const liveHeader = liveMounted.container.querySelector('.nara-activity-header') as HTMLButtonElement;
    await act(async () => {
      liveHeader.click();
      await Promise.resolve();
    });
    expect(seenRevs).toEqual(['rev-1']);
    expect(liveSignal1?.aborted).toBe(false);

    // Live patches arrive while rev-1 is in flight: must NOT abort rev-1.
    liveMounted.rerender({
      messages: [makeDeferredWork('m-live', 7, { revision: 'rev-3', running: true })],
      activeTabId: 'chat',
      inTurn: true,
      onLoadWorkDetails: onLoadLive,
    });
    expect(liveSignal1?.aborted).toBe(false);
    expect(seenRevs).toEqual(['rev-1']);

    // Once rev-1 finishes, one follow-up fetch runs for rev-3.
    await act(async () => {
      resolveLive1({ messages: [], complete: true, nextCursor: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seenRevs).toEqual(['rev-1', 'rev-3']);
    expect(liveSignal2?.aborted).toBe(false);

    // Switching away from the chat tab (`visible=false`) aborts the in-flight read immediately.
    liveMounted.rerender({
      messages: [makeDeferredWork('m-live', 7, { revision: 'rev-3', running: true })],
      activeTabId: 'files',
      inTurn: true,
      onLoadWorkDetails: onLoadLive,
    });
    expect(liveSignal2?.aborted).toBe(true);

    // Initial mount on a legacy `history-view-v1` host (no `lines`, only `summary.preview`)
    // must NOT cancel its preview fetch in the reset effect and must render the preview rows.
    let previewSignal: AbortSignal | undefined;
    const onLoadPreview = vi.fn(
      async (_ref: { key: string }, opts?: { signal?: AbortSignal }) => {
        previewSignal = opts?.signal;
        return {
          messages: [
            {
              id: 'prev-1',
              role: 'tool_use',
              toolUseId: 'call-prev',
              content: { toolName: 'Read', input: { file_path: '/repo/preview.ts' } },
              createdAt: 1_000_000,
            },
          ],
          complete: true,
          nextCursor: null,
        };
      },
    );
    const previewWorkMsg: RawMessage = {
      id: 'm-prev',
      clientId: 'nara-history-work:work-m-prev',
      role: HISTORY_WORK_ROLE,
      createdAt: new Date(1_000_000).toISOString(),
      content: {
        kind: 'history_work',
        key: 'work-m-prev',
        summary: {
          key: 'work-m-prev',
          firstMessageId: 'm-prev',
          lastMessageId: 'm-prev-end',
          startedAtMs: 1_000_000,
          endedAtMs: 1_005_000,
          isStreaming: true,
          messageCount: 6,
          toolCount: 3,
          revision: 'rev-prev-1',
          preview: {
            key: 'work-m-prev:preview',
            firstMessageId: 'prev-1',
            lastMessageId: 'prev-2',
            startedAtMs: 1_000_000,
            endedAtMs: 1_005_000,
            isStreaming: true,
            messageCount: 2,
            toolCount: 1,
            revision: 'rev-prev-tail',
          },
        },
      },
    };
    const previewMounted = mountThreadView({
      messages: [previewWorkMsg],
      activeTabId: 'chat',
      inTurn: true,
      onLoadWorkDetails: onLoadPreview,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadPreview).toHaveBeenCalledTimes(1);
    expect(previewSignal?.aborted).toBe(false);
    expect(previewMounted.container.textContent).toContain('preview.ts');
  });

  // Test value:
  // - Production entry & observable result: `ThreadView` + `writeRouteToHistory` re-scrolls to a `#msg=` message on repeat clicks without duplicating history entries, and ignores `#msg=` URL transitions targeting a different thread so the outgoing thread never paginates older history.
  // - Bug basis: Re-clicking a `#msg=` link in the same thread was a no-op after scrolling away, and clicking `threadB#msg=...` from thread A fired `hashchange` before React swapped threads.
  // - Coverage gap: Existing `ThreadView` tests did not exercise `#msg=` repeat jumps or cross-thread `#msg=` URL guards.
  // - Minimal failing input: Clicking `/threads/dev-1/sess-1#msg=c-m-1` twice, then navigating to `/threads/dev-1/sess-2#msg=c-other` while `sess-1` is still mounted.
  // - Tier: unit
  it('flashes the moved question card when a #msg= link targets its hidden reply', () => {
    const replyClientId = 'question-reply:answered:async-question:a:0:d';
    const prevHref = window.location.pathname + window.location.search + window.location.hash;
    window.history.replaceState(null, '', `/threads/dev-1/sess-1#msg=${encodeURIComponent(replyClientId)}`);
    const prevScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const { container } = mountThreadView({
        messages: [
          { id: 'u-1', clientId: 'c-u-1', role: 'user', content: 'Plan the release', createdAt: 1_000 },
          {
            id: 'ask-1',
            role: 'ask_user',
            createdAt: 1_100,
            content: {
              requestId: 'async-question:a:0',
              questions: [{ id: 'q1', question: 'Ship it?' }],
              status: 'answered',
              answers: { q1: 'Yes, see https://github.com/acme/app/pull/12' },
            },
          },
          makeAssistant('m-1', 'Here is the proposal.', 1_200),
          {
            id: 'reply-1',
            clientId: replyClientId,
            role: 'user',
            content: 'Ship it?\nYes, see https://github.com/acme/app/pull/12',
            createdAt: 1_300,
          },
        ],
      });
      const target = container.querySelector<HTMLElement>(
        `[data-message-client-id="${replyClientId}"]`,
      );
      expect(target?.classList.contains('nara-tcard-anchor')).toBe(true);
      expect(target?.classList.contains('is-hash-target')).toBe(true);
      expect(target?.querySelector('a')?.getAttribute('href')).toBe('https://github.com/acme/app/pull/12');
      expect(container.querySelector('.nara-msg-user-row[data-message-client-id^="question-reply:"]')).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = prevScrollIntoView;
      window.history.replaceState(null, '', prevHref);
    }
  });

  it('re-scrolls on repeat #msg= jumps and skips anchor pagination when URL targets another thread', async () => {
    const prevHref = window.location.pathname + window.location.search + window.location.hash;
    window.history.replaceState(null, '', '/threads/dev-1/sess-1#msg=c-m-1');
    const scrollIntoView = vi.fn();
    const prevScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    const onLoadMessageAroundClientId = vi.fn(async () => ({ found: false, exhausted: true }));
    const onNavigateInternal = vi.fn();

    vi.useFakeTimers();
    try {
      const initialMessages = [makeAssistant('m-1', 'Jump back to [this reply](#msg=c-m-1)', 2_000)];
      // While the pane is hidden behind a compact worker overlay (`covered=true`), defer scrolling until visible.
      const { container, rerender } = mountThreadView({
        messages: initialMessages,
        covered: true,
        onNavigateInternal,
        onLoadMessageAroundClientId,
      });
      expect(scrollIntoView).not.toHaveBeenCalled();

      rerender({
        messages: initialMessages,
        covered: false,
        onNavigateInternal,
        onLoadMessageAroundClientId,
      });

      const msgNode = container.querySelector<HTMLElement>('[data-message-client-id="c-m-1"]');
      expect(msgNode).not.toBeNull();
      expect(msgNode?.classList.contains('is-hash-target')).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(onLoadMessageAroundClientId).not.toHaveBeenCalled();

      // Re-clicking within 1.8s cancels the previous highlight timeout and re-scrolls without pushing history.
      vi.advanceTimersByTime(1500);
      const pushSpy = vi.spyOn(window.history, 'pushState');
      await act(async () => {
        writeRouteToHistory(
          { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-1' },
          false,
          null,
          { hash: '#msg=c-m-1' },
        );
      });
      expect(pushSpy).not.toHaveBeenCalled();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(500);
      expect(msgNode?.classList.contains('is-hash-target')).toBe(true);
      vi.advanceTimersByTime(1400);
      expect(msgNode?.classList.contains('is-hash-target')).toBe(false);

      // Direct explicit-jump event (e.g. re-clicking `<a href="#msg=c-m-1">`) also re-scrolls.
      await act(async () => {
        window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(3);

      // Entering a worker overlay clears the Lead anchor even while `covered=true`,
      // so pressing Back to the same Lead `#msg=` URL scrolls to it again once uncovered.
      await act(async () => {
        window.history.replaceState(null, '', '/threads/dev-1/sess-1?worker=w-1');
        window.dispatchEvent(new Event('popstate'));
      });
      rerender({
        messages: initialMessages,
        covered: true,
        onNavigateInternal,
        onLoadMessageAroundClientId,
      });
      await act(async () => {
        window.history.replaceState(null, '', '/threads/dev-1/sess-1#msg=c-m-1');
        window.dispatchEvent(new Event('popstate'));
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
      rerender({
        messages: initialMessages,
        covered: false,
        onNavigateInternal,
        onLoadMessageAroundClientId,
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(4);

      // Bare `#msg=` links render the owning thread's canonical URL in `href` (so Copy Link / Cmd-click stay scoped)
      // and plain-clicking inside the Lead pane while `?worker=w-1` is in the URL routes to the Lead thread.
      window.history.replaceState(null, '', '/threads/dev-1/sess-1?worker=w-1');
      const bareHashLink = container.querySelector<HTMLAnchorElement>(
        'a[href="/threads/dev-1/sess-1#msg=c-m-1"]',
      );
      expect(bareHashLink).not.toBeNull();
      await act(async () => {
        bareHashLink!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      });
      expect(onNavigateInternal).toHaveBeenCalledWith({
        route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-1' },
        hash: '#msg=c-m-1',
        href: '/threads/dev-1/sess-1#msg=c-m-1',
      });

      // Clicking `#msg=` on Buddy home (`/buddies/cindy`) must navigate to the canonical thread-specific URL.
      onNavigateInternal.mockClear();
      window.history.replaceState(null, '', '/buddies/cindy');
      rerender({
        messages: initialMessages,
        covered: false,
        urlAnchorContext: { buddyRouteIds: ['buddy:cindy'] },
        onNavigateInternal,
        onLoadMessageAroundClientId,
      });
      const buddyHashLink = container.querySelector('a[href$="#msg=c-m-1"]');
      expect(buddyHashLink?.getAttribute('href')).toBe('/buddies/cindy/threads/dev-1/sess-1#msg=c-m-1');
      await act(async () => {
        buddyHashLink!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      });
      expect(onNavigateInternal).toHaveBeenCalledWith({
        route: { kind: 'buddy', buddyId: 'buddy:cindy', threadId: 'dev-1::sess-1' },
        hash: '#msg=c-m-1',
        href: '/buddies/cindy/threads/dev-1/sess-1#msg=c-m-1',
      });

      // Navigating to a different thread with an unseen `#msg=` anchor must NOT trigger pagination on `sess-1`.
      await act(async () => {
        writeRouteToHistory(
          { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-2' },
          false,
          null,
          { hash: '#msg=c-missing-on-source' },
        );
        await Promise.resolve();
      });
      expect(onLoadMessageAroundClientId).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      Element.prototype.scrollIntoView = prevScrollIntoView;
      window.history.replaceState(null, '', prevHref || '/');
    }
  });
});
