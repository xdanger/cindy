// @vitest-environment jsdom
import { act, useLayoutEffect, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearAccountCaches } from '../accountCacheReset';
import { buddyReadReports } from '../buddyReadReports';
import { I18nProvider } from '../i18n';
import { BuddyLookupContext } from '../messageLinks';
import { formatNaraUrl } from '../router';
import { EMPTY_STREAMING } from '../streamingReconcile';
import type { BuddyProfile, RawMessage, UnifiedThread } from '../types';
import {
  FIRST_UNREAD_CONTEXT_PX,
  FIRST_UNREAD_DEADLINE_MS,
  listCountedReplies,
} from './thread/useBuddyConversationRead';
import { ThreadView } from './ThreadView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROW = 200;
const VIEW = 600;
const HOST_T0 = 1_000_000_000_000;

function makeThread(sessionId: string, isBuddyThread = true): UnifiedThread {
  return {
    id: `dev-1::${sessionId}`,
    sessionId,
    executorId: 'dev-1',
    executorName: 'siena',
    executorOnline: true,
    title: 'Clara',
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1,
    updatedAt: 2,
    isBuddyThread,
  };
}

const CLARA = makeThread('clara');
const DASH = makeThread('dash');

function replies(from: number, to: number): RawMessage[] {
  return Array.from({ length: to - from + 1 }, (_, i) => [
    {
      id: `u${from + i}`,
      clientId: `u${from + i}`,
      role: 'user',
      content: `Ask ${from + i}`,
      createdAt: HOST_T0 + (from + i) * 1000 - 500,
    },
    {
      id: `r${from + i}`,
      clientId: `r${from + i}`,
      role: 'assistant',
      content: `Reply ${from + i}`,
      createdAt: HOST_T0 + (from + i) * 1000,
    },
  ]).flat();
}

const readThrough = (reply: number) => HOST_T0 + reply * 1000;

function buddyFor(thread: UnifiedThread, lastReadAt?: number): BuddyProfile {
  return {
    id: `dev-1::${thread.sessionId}`,
    botId: thread.sessionId,
    executorId: 'dev-1',
    executorName: 'siena',
    executorOnline: true,
    name: 'Clara',
    description: null,
    avatar: null,
    avatarColor: null,
    status: 'active',
    canonicalSessionId: thread.sessionId,
    canonicalThreadId: thread.id,
    sessionIds: [thread.sessionId],
    lastActivityAt: 0,
    running: false,
    needsYou: false,
    ...(lastReadAt !== undefined
      ? {
          readMarks: [
            { executorId: 'dev-1', botId: thread.sessionId, threadId: thread.id, lastReadAt },
          ],
        }
      : {}),
  };
}

type Props = Partial<ComponentProps<typeof ThreadView>> & { readAt?: number; extra?: ReactNode };

let rowHeight = ROW;
let root: Root;
let container: HTMLDivElement;
let report: ReturnType<typeof vi.spyOn>;

const scroller = () => container.querySelector<HTMLDivElement>('.nara-thread-scroll')!;
const rowsOf = (el: Element) => [...el.querySelectorAll<HTMLElement>('[data-transcript-key]')];
const topOf = (clientId: string) => {
  const node = rowsOf(scroller()).find((row) => row.dataset.messageClientId === clientId);
  return node ? node.getBoundingClientRect().top : null;
};
const fromBottom = () => scroller().scrollHeight - scroller().scrollTop - VIEW;

function draw({ readAt, extra, ...props }: Props) {
  const thread = props.activeThread ?? CLARA;
  root.render(
    <I18nProvider initialLocale="en">
      <BuddyLookupContext.Provider value={[buddyFor(thread, readAt)]}>
        <ThreadView
          activeThread={thread}
          featureTabs={[]}
          activeTabId="chat"
          messages={[]}
          streaming={EMPTY_STREAMING}
          pendingInteractions={[]}
          inTurn={false}
          loadingMessages={false}
          historyFresh
          canLoadOlderRemote
          shortcuts={{ sendMessage: 'Enter', closeTab: 'Mod+W' }}
          onSelectTab={() => undefined}
          onCloseTab={() => undefined}
          onSend={async () => undefined}
          onAbort={async () => undefined}
          {...props}
        />
        {extra}
      </BuddyLookupContext.Provider>
    </I18nProvider>,
  );
}

async function render(props: Props) {
  await act(async () => {
    draw(props);
  });
}

beforeEach(() => {
  rowHeight = ROW;
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('nara-thread-scroll') ? VIEW : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('nara-thread-scroll') ? rowsOf(this).length * rowHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const el = this.closest<HTMLElement>('.nara-thread-scroll');
    if (!el) return new DOMRect(0, 0, 0, 0);
    if (el === this) return new DOMRect(0, 0, 800, VIEW);
    const index = rowsOf(el).indexOf(this);
    return index < 0
      ? new DOMRect(0, 0, 0, 0)
      : new DOMRect(0, index * rowHeight - el.scrollTop, 800, rowHeight);
  });
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  report = vi.spyOn(buddyReadReports, 'report').mockImplementation(() => undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
  clearAccountCaches();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('opening a buddy chat', () => {
  it('lands on the first unread reply with context above and does not count it as read', async () => {
    await render({ messages: replies(1, 12), readAt: readThrough(6) });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).not.toHaveBeenCalled();
  });

  it('lands on the latest message when everything is read, or no read position is known', async () => {
    await render({ messages: replies(1, 12), readAt: readThrough(12) });
    expect(fromBottom()).toBe(0);
    await render({ activeThread: DASH, messages: replies(1, 12) });
    expect(fromBottom()).toBe(0);
    await render({ messages: replies(1, 12), readAt: 0 });
    expect(fromBottom()).toBe(0);
  });

  it('leaves ordinary tasks at the latest message', async () => {
    await render({
      activeThread: makeThread('task', false),
      messages: replies(1, 12),
      readAt: readThrough(6),
    });
    expect(fromBottom()).toBe(0);
  });

  it('reports the newest reply once the user is at the end of a finished chat', async () => {
    await render({ messages: replies(1, 12), readAt: readThrough(6), inTurn: true });
    scroller().scrollTop = scroller().scrollHeight - VIEW;
    await act(async () => {
      scroller().dispatchEvent(new Event('scroll', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(report).not.toHaveBeenCalled();
    await render({ messages: replies(1, 12), readAt: readThrough(6) });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ botId: 'clara' }),
      readThrough(12),
    );
  });

  it('does not report from a hidden, unfocused or covered chat', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await render({ messages: replies(1, 2), readAt: readThrough(1) });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    visibility.mockReturnValue('visible');
    await render({ messages: replies(1, 2), readAt: readThrough(1), covered: true });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).not.toHaveBeenCalled();
    await render({ messages: replies(1, 2), readAt: readThrough(1) });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('repositions when fresh history replaces a stale cached page', async () => {
    await render({ messages: replies(1, 6), readAt: readThrough(6), historyFresh: false });
    expect(fromBottom()).toBe(0);
    await render({ messages: replies(1, 12), readAt: readThrough(6), historyFresh: true });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('keeps the position while a reply streams in and when later replies arrive', async () => {
    await render({ messages: replies(1, 12), readAt: readThrough(6), inTurn: true });
    await render({
      messages: replies(1, 12),
      readAt: readThrough(6),
      inTurn: true,
      streaming: { ...EMPTY_STREAMING, text: 'Working on it' },
    });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
    await render({ messages: replies(1, 13), readAt: readThrough(6) });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('holds the first unread reply when it fitted at the end of the cached page', async () => {
    await render({ messages: replies(1, 7), readAt: readThrough(6), historyFresh: false });
    expect(fromBottom()).toBe(0);
    await render({ messages: replies(1, 12), readAt: readThrough(6), historyFresh: true });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).not.toHaveBeenCalled();
  });

  it('positions before first paint on mount and on buddy thread switch', async () => {
    const layoutTops: Array<number | null> = [];
    function LayoutProbe({ clientId, tag }: { clientId: string; tag: string }) {
      useLayoutEffect(() => {
        layoutTops.push(topOf(clientId));
      }, [clientId, tag]);
      return null;
    }

    await render({
      messages: replies(1, 12),
      readAt: readThrough(6),
      extra: <LayoutProbe clientId="r7" tag="mount" />,
    });
    expect(layoutTops[0]).toBe(FIRST_UNREAD_CONTEXT_PX);

    await render({
      activeThread: DASH,
      messages: replies(1, 12),
      readAt: readThrough(4),
      extra: <LayoutProbe clientId="r5" tag="switch" />,
    });
    expect(layoutTops[layoutTops.length - 1]).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('skips private replies and subagent parentUuid replies when looking for the first unread one', async () => {
    const messages = replies(1, 12).map((message) => {
      if (message.id === 'r7') return { ...message, agentMeta: { botPrivateReply: true } };
      if (message.id === 'r8') return { ...message, agentMeta: { parentUuid: 'toolu_01ABCDEF' } };
      if (message.id === 'r9') {
        return { ...message, agentMeta: { parentUuid: '4f1c9a7e-3b2d-4c8a-9e5f-1a2b3c4d5e6f' } };
      }
      return message;
    });
    await render({ messages, readAt: readThrough(6) });
    expect(topOf('r9')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it.each(['tool_use', 'thinking', 'nara_history_work'])(
    'counts narration before %s work only when it closed its turn, as the host does',
    (role) => {
      const message = (id: string, messageRole: string, at: number, agentMeta?: Record<string, unknown>) =>
        ({ id, clientId: id, role: messageRole, content: id, createdAt: at, agentMeta }) as RawMessage;
      const counted = (messages: RawMessage[]) => {
        const rows = messages
          .filter((item) => item.role === 'assistant')
          .map((item) => ({ kind: 'item', item: { kind: 'assistant', key: item.id, clientId: item.id } }));
        return listCountedReplies(rows as never, messages).map((reply) => reply.key);
      };
      const turn = (meta?: Record<string, unknown>) => [
        message('narration', 'assistant', 1, meta),
        message('work', role, 2),
        message('answer', 'assistant', 3),
      ];
      expect(counted(turn())).toEqual(['answer']);
      expect(counted(turn({ turnCompleted: true }))).toEqual(['narration', 'answer']);
      const next = (meta?: Record<string, unknown>) => {
        const [first, ...rest] = turn();
        return [first!, message('ask', 'user', 1.5, meta), ...rest];
      };
      expect(counted(next())).toEqual(['narration', 'answer']);
      expect(counted(next({ delivery: 'steer' }))).toEqual(['answer']);
    },
  );

  it('does not report a private reply or tool activity after the last read reply', async () => {
    const messages: RawMessage[] = [
      ...replies(1, 2),
      {
        id: 'private',
        clientId: 'private',
        role: 'assistant',
        content: 'Note',
        createdAt: readThrough(3),
        agentMeta: { botPrivateReply: true },
      },
    ];
    await render({ messages, readAt: readThrough(2) });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).not.toHaveBeenCalled();
  });

  it('does not report a last reply that is still below the fold', async () => {
    rowHeight = 40;
    await render({ messages: replies(1, 14), readAt: readThrough(6) });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
    expect(fromBottom()).toBeGreaterThan(0);
    expect(fromBottom()).toBeLessThan(120);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).not.toHaveBeenCalled();
  });

  it('measures again when fresh history adds rows above the target', async () => {
    await render({ messages: replies(5, 14), readAt: readThrough(6), historyFresh: false });
    await render({ messages: replies(1, 14), readAt: readThrough(6), historyFresh: true });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('follows a newer read position that arrives while history is loading', async () => {
    await render({ messages: replies(1, 12), readAt: readThrough(1), historyFresh: false });
    await render({ messages: replies(1, 12), readAt: readThrough(6), historyFresh: false });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
    await render({ messages: replies(1, 12), readAt: readThrough(12), historyFresh: true });
    expect(fromBottom()).toBe(0);
  });

  it('finds an unread reply made of text blocks without a client id', async () => {
    const messages = replies(1, 12).map((message): RawMessage =>
      message.id === 'r7'
        ? { ...message, clientId: undefined, content: [{ type: 'text', text: 'Reply 7' }] }
        : message,
    );
    await render({ messages, readAt: readThrough(6) });
    const target = rowsOf(scroller()).find((row) => row.dataset.transcriptKey?.startsWith('r7'));
    expect(target?.getBoundingClientRect().top).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('waits for the chat tab before spending the opening window', async () => {
    const files = [{ id: 'files', kind: 'files' as const, title: 'Files' }];
    const props = { messages: replies(1, 12), readAt: readThrough(6), featureTabs: files };
    await render({ ...props, activeTabId: 'files' });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    });
    await act(() => vi.advanceTimersByTimeAsync(FIRST_UNREAD_DEADLINE_MS + 1_000));
    await render(props);
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('restarts the dwell when the page is hidden in between', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const show = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
    };
    await render({ messages: replies(1, 2), readAt: readThrough(1) });
    show('hidden');
    await act(() => vi.advanceTimersByTimeAsync(180));
    show('visible');
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(report).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('does not report while a message link is still loading its target', async () => {
    const url = formatNaraUrl({ kind: 'buddy', buddyId: 'dev-1::clara', threadId: CLARA.id }, '');
    window.history.replaceState(null, '', `${url}#msg=older`);
    await render({
      messages: replies(1, 2),
      readAt: readThrough(1),
      hasMoreOlder: true,
      onLoadMessageAroundClientId: () => new Promise(() => undefined),
    });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(report).not.toHaveBeenCalled();
  });

  it('lets a scroll made before the target loads win', async () => {
    await render({ messages: replies(1, 6), readAt: readThrough(6), historyFresh: false });
    act(() => {
      scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
    });
    await render({ messages: replies(1, 12), readAt: readThrough(6), historyFresh: true });
    expect(topOf('r7')).not.toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('stays put when the read position arrives after the opening window', async () => {
    await render({ messages: replies(1, 12) });
    await act(() => vi.advanceTimersByTimeAsync(FIRST_UNREAD_DEADLINE_MS));
    await render({ messages: replies(1, 12), readAt: readThrough(6) });
    expect(fromBottom()).toBe(0);
  });

  it('leaves a message link in charge of the position', async () => {
    const url = formatNaraUrl({ kind: 'buddy', buddyId: 'dev-1::clara', threadId: CLARA.id }, '');
    window.history.replaceState(null, '', `${url}#msg=r9`);
    const prevDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    const reveal = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: reveal,
    });
    onTestFinished(() => {
      if (prevDesc) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', prevDesc);
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    });
    await render({ messages: replies(1, 12), readAt: readThrough(6) });
    expect(reveal).toHaveBeenCalled();
    expect(topOf('r7')).not.toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('still lands on the first unread reply when a #msg= hash targets another thread', async () => {
    const otherUrl = formatNaraUrl({ kind: 'buddy', buddyId: 'dev-1::dash', threadId: DASH.id }, '');
    window.history.replaceState(null, '', `${otherUrl}#msg=r9`);
    await render({ messages: replies(1, 12), readAt: readThrough(6) });
    expect(topOf('r7')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('keeps deep-linked transcripts free of spurious auto-backfill while preserving upward older-history loading', async () => {
    const url = formatNaraUrl({ kind: 'buddy', buddyId: 'dev-1::clara', threadId: CLARA.id }, '');
    window.history.replaceState(null, '', `${url}#msg=r9`);
    const prevDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    const reveal = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: reveal,
    });
    onTestFinished(() => {
      if (prevDesc) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', prevDesc);
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    });
    const onLoadOlder = vi.fn(async () => ({ loadedCount: 2, hasMoreOlder: true }));
    await render({
      messages: replies(1, 12),
      readAt: readThrough(6),
      hasMoreOlder: true,
      onLoadOlder,
    });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(reveal).toHaveBeenCalled();
    expect(onLoadOlder).not.toHaveBeenCalled();

    scroller().scrollTop = 0;
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it('measures a new visit from where the last one was read, not from a stale roster', async () => {
    report.mockRestore();
    buddyReadReports.sync(buddyFor(CLARA, readThrough(1)).readMarks!, new Set());
    await render({ messages: replies(1, 2), readAt: readThrough(1) });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await render({ activeThread: DASH, messages: replies(1, 12), readAt: readThrough(12) });
    await render({ messages: replies(1, 12), readAt: readThrough(1) });
    expect(topOf('r3')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  async function openPaged(readAt: number) {
    const pages = { oldest: 36 };
    const pending: Array<() => void> = [];
    const onLoadOlder = vi.fn(
      (opts?: { beforeApply?: () => void }) =>
        new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
          pending.push(() => {
            opts?.beforeApply?.();
            pages.oldest -= 5;
            resolve({ loadedCount: 10, hasMoreOlder: pages.oldest > 1 });
          });
        }),
    );
    const show = () =>
      render({
        messages: replies(pages.oldest, 40),
        readAt,
        hasMoreOlder: pages.oldest > 1,
        onLoadOlder,
      });
    await show();
    const deliver = async () => {
      const next = pending.shift();
      if (!next) return false;
      pending.length = 0;
      next();
      await show();
      return true;
    };
    return { pages, deliver };
  }

  it('loads older pages until the read boundary is found', async () => {
    const history = await openPaged(readThrough(28));
    expect(topOf('r36')).not.toBeNull();
    await history.deliver();
    await history.deliver();
    expect(history.pages.oldest).toBe(26);
    expect(topOf('r29')).toBe(FIRST_UNREAD_CONTEXT_PX);
  });

  it('settles on the oldest loaded unread reply after four pages', async () => {
    const history = await openPaged(readThrough(1));
    for (let page = 0; page < 4; page += 1) await history.deliver();
    expect(history.pages.oldest).toBe(16);
    const target = topOf('r16');
    expect(target).toBeLessThanOrEqual(ROW);
    await history.deliver();
    expect(topOf('r16')).toBe(target);
  });

  it('does not spend older-page budget when fresh history shifts messages[0] without paging', async () => {
    const onLoadOlder = vi.fn(async () => ({ loadedCount: 2, hasMoreOlder: true }));
    let oldest = 40;
    const propsFor = (historyFresh: boolean): Props => ({
      messages: replies(oldest, 45),
      readAt: readThrough(1),
      historyFresh,
      hasMoreOlder: true,
      onLoadOlder: async (opts) => {
        const result = await onLoadOlder();
        opts?.beforeApply?.();
        oldest -= 5;
        draw(propsFor(true));
        return result;
      },
    });
    await render(propsFor(false));
    oldest = 38;
    await render(propsFor(true));
    expect(onLoadOlder).toHaveBeenCalledTimes(4);
  });

  it('gives up without moving again when an older page cannot be loaded', async () => {
    const onLoadOlder = vi.fn(async () => ({ loadedCount: 0, hasMoreOlder: true, failed: true }));
    await render({
      messages: replies(20, 40),
      readAt: readThrough(5),
      hasMoreOlder: true,
      onLoadOlder,
    });
    const top = scroller().scrollTop;
    await render({ messages: replies(20, 41), readAt: readThrough(5), hasMoreOlder: true, onLoadOlder });
    expect(scroller().scrollTop).toBe(top);
  });

  describe('older pages next to the automatic backfill', () => {
    const frames = async (ms: number) => {
      const end = Date.now() + ms;
      const stop = setTimeout(() => undefined, ms);
      try {
        while (Date.now() < end) {
          await act(() => vi.advanceTimersToNextTimerAsync());
        }
      } finally {
        clearTimeout(stop);
      }
    };

    async function openTop(readAt: number | undefined, load: 'pages' | 'fails', isBuddyThread = true) {
      const activeThread = isBuddyThread ? CLARA : makeThread('task', false);
      const pages = { oldest: 200 };
      const topProps = (): Props => ({
        activeThread,
        messages: replies(pages.oldest, 201),
        readAt,
        hasMoreOlder: true,
        onLoadOlder,
      });
      const show = () => render(topProps());
      const onLoadOlder = vi.fn(async (opts?: { beforeApply?: () => void }) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (load === 'fails') return { loadedCount: 0, hasMoreOlder: true, failed: true };
        opts?.beforeApply?.();
        pages.oldest -= 1;
        draw(topProps());
        return { loadedCount: 2, hasMoreOlder: true };
      });
      await show();
      return { onLoadOlder, show };
    }
    const button = () => container.querySelector<HTMLButtonElement>('.nara-load-older-btn');

    it('stops at four pages until the user asks for more', async () => {
      const { onLoadOlder } = await openTop(readThrough(1), 'pages');
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(4);
      expect(button()).not.toBeNull();
      await act(async () => button()!.click());
      await frames(1_000);
      expect(onLoadOlder.mock.calls.length).toBeGreaterThan(4);
    });

    it('stops after a failed page, also across a reconnect', async () => {
      const { onLoadOlder, show } = await openTop(readThrough(1), 'fails');
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      await render({
        messages: replies(200, 201),
        readAt: readThrough(1),
        hasMoreOlder: true,
        onLoadOlder,
        canLoadOlderRemote: false,
      });
      await show();
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      expect(button()).not.toBeNull();
      act(() => {
        scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
        scroller().scrollTop -= 40;
        scroller().dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      expect(onLoadOlder).toHaveBeenCalledTimes(2);
    });

    it('hands back to the automatic backfill once the boundary is loaded', async () => {
      rowHeight = 100;
      const { onLoadOlder } = await openTop(readThrough(200), 'pages');
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(4);
    });

    it('leaves the automatic backfill of ordinary tasks and unmarked chats alone', async () => {
      rowHeight = 100;
      const task = await openTop(readThrough(1), 'pages', false);
      await frames(20_000);
      expect(task.onLoadOlder).toHaveBeenCalledTimes(4);
      const unmarked = await openTop(undefined, 'pages');
      await frames(20_000);
      expect(unmarked.onLoadOlder).toHaveBeenCalledTimes(4);
    });

    it('does not start a duplicate older load when takeover settles while a buddy page is in flight', async () => {
      let resolvePage!: (value: { loadedCount: number; hasMoreOlder: boolean }) => void;
      const onLoadOlder = vi.fn(
        () =>
          new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
            resolvePage = resolve;
          }),
      );
      await render({
        messages: replies(200, 201),
        readAt: readThrough(1),
        hasMoreOlder: true,
        onLoadOlder,
      });
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      act(() => {
        scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
      });
      await frames(100);
      expect(button()).not.toBeNull();
      await act(async () => button()!.click());
      await frames(100);
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvePage({ loadedCount: 2, hasMoreOlder: true });
      });
      await render({
        messages: replies(199, 201),
        readAt: readThrough(1),
        hasMoreOlder: true,
        onLoadOlder,
      });
      await act(async () => button()!.click());
      expect(onLoadOlder).toHaveBeenCalledTimes(2);
    });

    it('clears a paused buddy hold when hasMoreOlder turns false so later trimming is not stuck paused', async () => {
      const { onLoadOlder } = await openTop(readThrough(1), 'pages');
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(4);
      expect(button()).not.toBeNull();

      await render({
        messages: replies(196, 201),
        readAt: readThrough(1),
        hasMoreOlder: false,
        onLoadOlder,
      });
      expect(button()).toBeNull();

      await render({
        messages: replies(199, 201),
        readAt: readThrough(1),
        hasMoreOlder: true,
        onLoadOlder,
      });
      expect(button()).toBeNull();
    });

    it('resumes buddy unread paging without spending budget when a joined or active load is cancelled', async () => {
      let resolveCancelled!: (value: {
        loadedCount: number;
        hasMoreOlder: boolean;
        cancelled: boolean;
      }) => void;
      let oldest = 200;
      const topProps = (readAt: number | undefined, historyFresh: boolean): Props => ({
        messages: replies(oldest, 201),
        readAt,
        historyFresh,
        hasMoreOlder: true,
        onLoadOlder,
      });
      const onLoadOlder = vi.fn((opts?: { beforeApply?: () => void }) => {
        if (onLoadOlder.mock.calls.length === 1) {
          return new Promise<{ loadedCount: number; hasMoreOlder: boolean; cancelled: boolean }>(
            (resolve) => {
              resolveCancelled = resolve;
            },
          );
        }
        return new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
          setTimeout(() => {
            opts?.beforeApply?.();
            oldest -= 1;
            draw(topProps(readThrough(1), true));
            resolve({ loadedCount: 2, hasMoreOlder: true });
          }, 20);
        });
      });

      await render(topProps(undefined, false));
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      await render(topProps(readThrough(1), true));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      oldest = 198;
      await act(async () => {
        draw(topProps(readThrough(1), true));
        resolveCancelled({ loadedCount: 0, hasMoreOlder: true, cancelled: true });
      });
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(5);
    });

    it('keeps the four-page cap across joined pages and background revalidation', async () => {
      let oldest = 200;
      let activeThread = CLARA;
      const resolvers: Array<(value: { loadedCount: number; hasMoreOlder: boolean }) => void> = [];
      const topProps = (readAt: number | undefined, historyFresh: boolean): Props => ({
        activeThread,
        messages: replies(oldest, 201),
        readAt,
        historyFresh,
        hasMoreOlder: true,
        onLoadOlder,
      });
      const onLoadOlder = vi.fn((opts?: { beforeApply?: () => void }) => {
        if (onLoadOlder.mock.calls.length === 1) {
          return new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
            resolvers.push((value) => {
              if (value.loadedCount > 0) {
                opts?.beforeApply?.();
                oldest -= 1;
                draw(topProps(readThrough(1), true));
              }
              resolve(value);
            });
          });
        }
        return new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
          setTimeout(() => {
            opts?.beforeApply?.();
            oldest -= 1;
            draw(topProps(readThrough(1), true));
            resolve({ loadedCount: 2, hasMoreOlder: true });
          }, 20);
        });
      });

      await render(topProps(undefined, false));
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      await render(topProps(readThrough(1), true));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvers[0]!({ loadedCount: 2, hasMoreOlder: true });
      });
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(4);

      activeThread = DASH;
      oldest = 200;
      onLoadOlder.mockClear();
      resolvers.length = 0;
      await render(topProps(readThrough(1), true));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      oldest = 199;
      await render(topProps(readThrough(1), true));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvers[0]!({ loadedCount: 2, hasMoreOlder: true });
      });
      await frames(20_000);
      expect(onLoadOlder).toHaveBeenCalledTimes(4);
    });

    it('keeps a revisited thread pagination lock when an older visit request settles late', async () => {
      const resolvers: Array<(value: { loadedCount: number; hasMoreOlder: boolean }) => void> = [];
      const onLoadOlder = vi.fn(
        () =>
          new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
            resolvers.push(resolve);
          }),
      );
      await render({
        activeThread: CLARA,
        messages: replies(200, 201),
        readAt: readThrough(1),
        hasMoreOlder: true,
        onLoadOlder,
      });
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      await render({
        activeThread: DASH,
        messages: replies(1, 12),
        readAt: readThrough(12),
      });
      await render({
        activeThread: CLARA,
        messages: replies(200, 201),
        readAt: readThrough(1),
        hasMoreOlder: true,
        onLoadOlder,
      });
      expect(onLoadOlder).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolvers[0]!({ loadedCount: 0, hasMoreOlder: true });
      });
      act(() => {
        scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
      });
      await frames(100);
      expect(button()).not.toBeNull();
      await act(async () => button()!.click());
      expect(onLoadOlder).toHaveBeenCalledTimes(2);
    });
  });

  describe('with exchanges folded into one line', () => {
    const relayed = (from: number, to: number) =>
      replies(from, to).map((message): RawMessage =>
        message.role === 'user'
          ? { ...message, agentMeta: { origin: { kind: 'session', senderSessionTitle: 'CI' } } }
          : message,
      );
    const head = () => container.querySelector<HTMLButtonElement>('.nara-relay-fold-head');
    const endUser: RawMessage = {
      id: 'end',
      clientId: 'end',
      role: 'user',
      content: 'Thanks',
      createdAt: readThrough(12) + 500,
    };
    const headTop = () => head()!.getBoundingClientRect().top;

    it('lands on the fold holding the first unread reply and stays there when it is opened', async () => {
      const props = {
        messages: [...replies(1, 4), ...relayed(5, 8), ...replies(9, 14)],
        readAt: readThrough(5),
      };
      await render({ ...props, historyFresh: false });
      expect(headTop()).toBe(FIRST_UNREAD_CONTEXT_PX);
      expect(head()!.getAttribute('aria-expanded')).toBe('false');
      expect(head()!.textContent).toContain('4');
      await act(async () => head()!.click());
      expect(head()!.getAttribute('aria-expanded')).toBe('true');
      expect(topOf('r6')).not.toBeNull();
      await render({ ...props, historyFresh: true });
      expect(headTop()).toBe(FIRST_UNREAD_CONTEXT_PX);
    });

    it('prefers the fold over later exchanges that are still in view', async () => {
      await render({ messages: [...replies(1, 4), ...relayed(5, 12)], readAt: readThrough(6) });
      expect(topOf('r12')).not.toBeNull();
      expect(topOf('r7')).toBeNull();
      expect(headTop()).toBeGreaterThanOrEqual(FIRST_UNREAD_CONTEXT_PX);
      expect(headTop()).toBeLessThan(VIEW);
    });

    it('does not count a fully folded tail as read until its newest reply is opened', async () => {
      const props = {
        messages: [...replies(1, 8), ...relayed(9, 12), endUser],
        readAt: readThrough(8),
      };
      await render(props);
      expect(headTop()).toBeLessThan(VIEW);
      await act(() => vi.advanceTimersByTimeAsync(FIRST_UNREAD_DEADLINE_MS));
      expect(report).not.toHaveBeenCalled();
      await act(async () => head()!.click());
      await act(async () => {
        scroller().scrollTop = scroller().scrollHeight - VIEW;
        scroller().dispatchEvent(new Event('scroll', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(report).toHaveBeenLastCalledWith(expect.anything(), readThrough(12));
    });
  });
});
