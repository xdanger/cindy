// @vitest-environment jsdom
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  type BotGroupMessageView,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import { api } from '../../api';
import { DEMO_TRIP_GROUP_ID, createDemoBotGroups } from '../../dev/demoBotGroups';
import { I18nProvider } from '../../i18n';
import {
  botGroupReadStore,
  botGroupResourceRef,
  buildBotGroupClientDescriptor,
  buildUnifiedBotGroups,
  parseBotGroupChatData,
  writeCachedBotGroupDetail,
} from '../../net/botGroups';
import { groupConversationId, putOutboxEntry } from '../../outbox';
import { invalidateAllAccountStores } from '../../scopedStorage';
import type { RunnerDevice } from '../../types';
import { BotGroupChatView } from './BotGroupChatView';

const ROW = 100;
const DIVIDER = 40;
const VIEW = 400;
const CONTEXT = 48;
const RUNNER: RunnerDevice = {
  deviceId: 'runner-studio',
  name: 'Mac Studio',
  platform: 'darwin',
  online: true,
  remoteControlEnabled: true,
  linked: true,
  rttMs: 18,
};

function message(sequence: number, patch: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return {
    id: `m${sequence}`,
    sequence,
    serverSequence: String(sequence),
    kind: 'message',
    authorKind: 'bot',
    authorBotId: 'bot-clara',
    authorName: 'Clara',
    content: `Message ${sequence}`,
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1_000_000 + sequence,
    ...patch,
  };
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index));

const base = (() => {
  const demo = createDemoBotGroups('default', () => undefined);
  const resource = demo.handleGet('runner-studio', {
    client: buildBotGroupClientDescriptor('en'),
    ref: botGroupResourceRef(DEMO_TRIP_GROUP_ID),
  })!;
  return parseBotGroupChatData(resource.blocks![0]!.data)!;
})();

function group(patch: Partial<BotGroupRemoteChatData>): BotGroupRemoteChatData {
  return { ...base, id: 'g1', lastReplyAt: 1, latestFailureAt: undefined, ...patch };
}

const local = (messages: BotGroupMessageView[]): Partial<BotGroupRemoteChatData> => ({
  serverBacked: false,
  supportsReadReceipts: false,
  supportsLocalReadSync: true,
  readSequence: undefined,
  serverUnread: undefined,
  messages: messages.map(({ serverSequence: _dropped, ...rest }) => rest),
});

describe('opening a group with unread messages', () => {
  let container: HTMLDivElement;
  let root: Root;
  let served: Record<string, BotGroupRemoteChatData>;
  let hostReadAt: number | undefined;
  let heldGet: Promise<void> | null;
  let hidden: boolean;
  let resizers: Map<Element, () => void>;
  let extraAbove: number;
  let extraTail: number;
  let listeners: Set<Parameters<typeof api.subscribeEvents>[0]>;
  let reads: Record<string, unknown>[];
  let origScrollTo: PropertyDescriptor | undefined;
  let origScrollIntoView: PropertyDescriptor | undefined;

  const scroller = () => container.querySelector<HTMLElement>('.nara-bg-scroll')!;
  const divider = () => container.querySelector('.nara-bg-unread-divider');
  const afterDivider = () =>
    (divider()?.nextElementSibling as HTMLElement | null)?.dataset.botGroupMsgId;
  const jumpPill = () => container.querySelector<HTMLButtonElement>('.nara-bg-jump-pill');

  const blocks = () =>
    [...container.querySelectorAll<HTMLElement>('.nara-bg-column > *')].filter(
      (el) => el.matches('.nara-bg-unread-divider') || el.dataset.botGroupMsgId,
    );
  const heightOf = (el: HTMLElement) =>
    (el.matches('.nara-bg-unread-divider') ? DIVIDER : ROW) +
    (el === blocks().at(-1) ? extraTail : 0);
  const contentHeight = () =>
    extraAbove + blocks().reduce((total, el) => total + heightOf(el), 0);
  const topOf = (target: Element) => {
    let top = extraAbove;
    for (const el of blocks()) {
      if (el === target) return top;
      top += heightOf(el);
    }
    return top;
  };
  const maxTop = () => Math.max(0, contentHeight() - VIEW);

  const settle = async (ms = 500) => {
    for (let passed = 0; passed < ms; passed += 50) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
  };
  const resize = () =>
    act(() => {
      for (const [el, run] of resizers) if (el.matches('.nara-bg-column')) run();
    });
  const scrollBy = (top: number) =>
    act(() => {
      scroller().scrollTop = top;
      vi.advanceTimersByTime(16);
    });
  const render = (groupId = 'g1', props: { allowMarkRead?: boolean; listReadAt?: number; scope?: string } = {}) =>
    act(() => {
      const [unified] =
        props.listReadAt === undefined
          ? [null]
          : buildUnifiedBotGroups(
              [
                {
                  deviceId: 'runner-studio',
                  deviceName: 'Mac Studio',
                  item: {
                    ref: botGroupResourceRef(groupId),
                    display: { title: 'g', lastReadAt: props.listReadAt },
                    links: [],
                    revision: 'r',
                  },
                  fetchedAt: 1,
                },
              ],
              [RUNNER],
            );
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope={props.scope ?? 'unread-scope'}
            groupId={groupId}
            unifiedGroup={unified ?? null}
            buddies={[]}
            runners={[RUNNER]}
            sendMode="enter"
            isMobile={false}
            allowMarkRead={props.allowMarkRead}
          />
        </I18nProvider>,
      );
    });
  const refresh = async () => {
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'remote-resources-changed',
          data: { deviceId: 'runner-studio', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
        } as Parameters<typeof listener>[0]);
      }
    });
    await settle(200);
  };
  const send = async (text: string) => {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        text,
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(20);
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await settle();
  };
  const setHidden = (next: boolean) =>
    act(() => {
      hidden = next;
      document.dispatchEvent(new Event('visibilitychange'));
    });

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    localStorage.clear();
    invalidateAllAccountStores();
    origScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');
    origScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    served = {};
    hostReadAt = undefined;
    heldGet = null;
    hidden = false;
    extraAbove = 0;
    extraTail = 0;
    reads = [];
    resizers = new Map();
    listeners = new Set();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly run: () => void) {}
        observe(el: Element) {
          resizers.set(el, this.run);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
      hidden ? 'hidden' : 'visible',
    );
    const tops = new WeakMap<Element, number>();
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      return Math.min(tops.get(this) ?? 0, this.matches('.nara-bg-scroll') ? maxTop() : 0);
    });
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (
      this: Element,
      top: number,
    ) {
      const next = Math.max(0, Math.min(top, maxTop()));
      if (next === this.scrollTop) return;
      tops.set(this, next);
      setTimeout(() => this.dispatchEvent(new Event('scroll')), 16);
    });
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.matches('.nara-bg-scroll') ? Math.max(VIEW, contentHeight()) : 0;
    });
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.matches('.nara-bg-scroll') ? VIEW : 0;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      const height = this.matches('.nara-bg-column') ? contentHeight() : 0;
      const isBlock = blocks().includes(this as HTMLElement);
      const top = isBlock ? topOf(this) - scroller().scrollTop : 0;
      const bottom = isBlock
        ? top + heightOf(this as HTMLElement)
        : this.matches('.nara-bg-scroll')
          ? VIEW
          : top + height;
      return { top, bottom, height } as DOMRect;
    });
    Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
      this.scrollTop = (options as ScrollToOptions).top ?? 0;
    } as typeof Element.prototype.scrollTo;
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    });
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_deviceId, req) => {
      const data = served[req.ref.id]!;
      if (heldGet) await heldGet;
      return {
        ref: req.ref,
        revision: '1',
        display: { title: data.name, ...(hostReadAt === undefined ? {} : { lastReadAt: hostReadAt }) },
        blocks: [{ id: 'chat', primitive: BOT_GROUP_CHAT_PRIMITIVE, fallbackMarkdown: '', data }],
      } as unknown as Awaited<ReturnType<typeof api.remoteResourceGet>>;
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if (req.actionId === 'read') reads.push(req.input as Record<string, unknown>);
      return { effects: [] };
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    if (origScrollTo) Object.defineProperty(Element.prototype, 'scrollTo', origScrollTo);
    else delete (Element.prototype as Partial<Element>).scrollTo;
    if (origScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', origScrollIntoView);
    } else {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
    invalidateAllAccountStores();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const unreadGroup = (patch: Partial<BotGroupRemoteChatData> = {}) =>
    group({
      messages: range(1, 30),
      readSequence: '10',
      serverUnread: { count: 20, mentioned: false },
      hasMoreBefore: false,
      ...patch,
    });

  it('lands on the first unread message and marks read only at the end', async () => {
    served.g1 = unreadGroup();
    render();
    await settle();
    expect(afterDivider()).toBe('m11');
    expect(scroller().scrollTop).toBe(10 * ROW - CONTEXT);
    expect(jumpPill()).not.toBeNull();
    await settle(2_000);
    expect(reads).toEqual([]);

    scrollBy(1_500);
    await settle();
    expect(reads).toEqual([]);
    scrollBy(maxTop());
    await settle();
    expect(reads).toEqual([{ messageId: 'm30' }]);
    expect(afterDivider()).toBe('m11');
  });

  it('opens at the end and marks read when nothing is unread', async () => {
    served.g1 = unreadGroup({ readSequence: '30', serverUnread: { count: 0, mentioned: false } });
    render();
    await settle();
    expect(divider()).toBeNull();
    expect(scroller().scrollTop).toBe(maxTop());
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('marks read without a scroll when every unread message fits on screen', async () => {
    served.g1 = unreadGroup({ readSequence: '28', serverUnread: { count: 2, mentioned: false } });
    render();
    await settle();
    expect(afterDivider()).toBe('m29');
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('waits until the end of the last unread message is really on screen', async () => {
    extraTail = 50;
    served.g1 = unreadGroup({ readSequence: '27', serverUnread: { count: 3, mentioned: false } });
    render();
    await settle(2_000);
    expect(afterDivider()).toBe('m28');
    expect(maxTop() - scroller().scrollTop).toBe(38);
    expect(reads).toEqual([]);
    scrollBy(maxTop());
    await settle();
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('lands on the oldest loaded message when the unread ones start before the page', async () => {
    served.g1 = unreadGroup({ messages: range(40, 70), readSequence: '10', hasMoreBefore: true });
    render();
    await settle();
    expect(afterDivider()).toBe('m40');
    expect(scroller().scrollTop).toBe(0);
    expect(reads).toEqual([]);
  });

  it('starts at the top without a divider when the whole group is unread', async () => {
    served.g1 = unreadGroup({ readSequence: '0' });
    render();
    await settle();
    expect(divider()).toBeNull();
    expect(scroller().scrollTop).toBe(0);
    expect(reads).toEqual([]);
  });

  it('puts the divider after messages the reader sent from another device', async () => {
    const messages = range(1, 30);
    messages[10] = message(11, { authorKind: 'user', isSelf: true, authorBotId: 'human-self' });
    served.g1 = unreadGroup({ messages });
    render();
    await settle();
    expect(afterDivider()).toBe('m12');
  });

  it('uses the read time from the host for a local group', async () => {
    served.g1 = group({ ...local(range(1, 30)), hasMoreBefore: false });
    hostReadAt = 1_000_010;
    render('g1', { listReadAt: 1_000_003 });
    await settle();
    expect(afterDivider()).toBe('m11');
    expect(reads).toEqual([]);
    scrollBy(maxTop());
    await settle();
    expect(reads).toEqual([{ at: 1_000_030 }]);
  });

  it('falls back to the listed read time and trusts a newer local one', async () => {
    served.g1 = group({ ...local(range(1, 30)), hasMoreBefore: false });
    served.g2 = { ...served.g1, id: 'g2' };
    render('g1', { listReadAt: 1_000_010 });
    await settle();
    expect(afterDivider()).toBe('m11');
    botGroupReadStore.set('unread-scope', { g2: { lastReadAt: 1_000_020 } });
    render('g2', { listReadAt: 1_000_010 });
    await settle();
    expect(afterDivider()).toBe('m21');
  });

  it('opens a local group with an unknown read time at the end', async () => {
    served.g1 = group({ ...local(range(1, 30)), hasMoreBefore: false });
    hostReadAt = 0;
    render();
    await settle();
    expect(divider()).toBeNull();
    expect(scroller().scrollTop).toBe(maxTop());
  });

  it('keeps the landing spot while late content grows, until the reader scrolls', async () => {
    served.g1 = unreadGroup();
    render();
    await settle();
    resize();
    extraAbove = 250;
    resize();
    expect(scroller().scrollTop).toBe(250 + 10 * ROW - CONTEXT);
    scrollBy(1_500);
    extraAbove = 300;
    resize();
    expect(scroller().scrollTop).toBe(1_500);
    expect(reads).toEqual([]);
  });

  it('moves from the cached end to the first unread message once the host answers', async () => {
    writeCachedBotGroupDetail(
      'unread-scope',
      unreadGroup({ messages: range(1, 12), readSequence: '12', serverUnread: { count: 0, mentioned: false } }),
    );
    served.g1 = unreadGroup({ readSequence: '12' });
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render();
    await settle();
    expect(scroller().scrollTop).toBe(maxTop());
    expect(reads).toEqual([]);
    release();
    await settle();
    expect(afterDivider()).toBe('m13');
    expect(scroller().scrollTop).toBe(12 * ROW - CONTEXT);
    expect(reads).toEqual([]);
  });

  it('goes to the end when the cached unread messages were read elsewhere', async () => {
    writeCachedBotGroupDetail('unread-scope', unreadGroup());
    served.g1 = unreadGroup({ readSequence: '30', serverUnread: { count: 0, mentioned: false } });
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render();
    await settle();
    expect(afterDivider()).toBe('m11');
    release();
    await settle();
    expect(divider()).toBeNull();
    expect(scroller().scrollTop).toBe(maxTop());
  });

  it('continues after the cached messages the reader already went through', async () => {
    writeCachedBotGroupDetail('unread-scope', unreadGroup({ messages: range(1, 20) }));
    served.g1 = unreadGroup();
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render();
    await settle();
    scrollBy(maxTop() - 20);
    release();
    await settle();
    expect(afterDivider()).toBe('m11');
    expect(scroller().scrollTop).toBe(20 * ROW + DIVIDER - CONTEXT);
    expect(reads).toEqual([]);
  });

  it('skips a join notice when continuing after the cached messages', async () => {
    writeCachedBotGroupDetail('unread-scope', unreadGroup({ messages: range(1, 20) }));
    const joined = message(21, {
      kind: 'notice',
      authorKind: 'system',
      noticeCode: 'member-joined',
      authorName: 'Dash',
    });
    served.g1 = unreadGroup({ messages: [...range(1, 20), joined, ...range(22, 30)] });
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render();
    await settle();
    scrollBy(maxTop() - 20);
    release();
    await settle();
    expect(scroller().scrollTop).toBe(20 * ROW + DIVIDER - CONTEXT);
    expect(reads).toEqual([]);
  });

  it('does not move a reader who left the end of the cached messages', async () => {
    writeCachedBotGroupDetail('unread-scope', unreadGroup({ messages: range(1, 20) }));
    served.g1 = unreadGroup();
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render();
    await settle();
    scrollBy(200);
    release();
    await settle();
    expect(scroller().scrollTop).toBe(200);
    expect(jumpPill()).not.toBeNull();
  });

  it('jumps to the latest message on request and marks read', async () => {
    served.g1 = unreadGroup();
    render();
    await settle();
    act(() => jumpPill()!.click());
    scrollBy(maxTop());
    await settle();
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('waits for a hidden tab or a covered view before marking read', async () => {
    served.g1 = unreadGroup({ readSequence: '28', serverUnread: { count: 2, mentioned: false } });
    setHidden(true);
    render('g1', { allowMarkRead: false });
    await settle();
    expect(reads).toEqual([]);
    setHidden(false);
    await settle();
    expect(reads).toEqual([]);
    render('g1', { allowMarkRead: true });
    await settle();
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('leaves the reader at the unread messages when more arrive', async () => {
    served.g1 = unreadGroup();
    render();
    await settle();
    served.g1 = unreadGroup({ messages: range(1, 31) });
    await refresh();
    await settle();
    expect(scroller().scrollTop).toBe(10 * ROW - CONTEXT);
    expect(reads).toEqual([]);
  });

  it('keeps the landing spot when older messages drop off a full page', async () => {
    served.g1 = unreadGroup({ hasMoreBefore: true });
    render();
    await settle();
    served.g1 = unreadGroup({ messages: range(5, 34), hasMoreBefore: true });
    await refresh();
    expect(afterDivider()).toBe('m11');
    expect(scroller().scrollTop).toBe(6 * ROW - CONTEXT);
    served.g1 = unreadGroup({ messages: range(15, 44), hasMoreBefore: true });
    await refresh();
    expect(afterDivider()).toBe('m15');
    expect(scroller().scrollTop).toBe(0);
    served.g1 = unreadGroup({ messages: range(61, 90), hasMoreBefore: true });
    await refresh();
    expect(afterDivider()).toBe('m61');
    expect(scroller().scrollTop).toBe(0);
    expect(reads).toEqual([]);
  });

  it('does not bring the divider back after sending before the host answers', async () => {
    const detail = group({ ...local(range(1, 30)), hasMoreBefore: false });
    writeCachedBotGroupDetail('unread-scope', detail);
    served.g1 = detail;
    hostReadAt = 1_000_010;
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render('g1', { listReadAt: 1_000_010 });
    await settle();
    expect(afterDivider()).toBe('m11');
    await send('Yes please');
    expect(divider()).toBeNull();
    release();
    await settle();
    expect(divider()).toBeNull();
  });

  it('starts over when another account opens the same group', async () => {
    served.g1 = unreadGroup({ readSequence: '30', serverUnread: { count: 0, mentioned: false } });
    render();
    await settle();
    expect(reads).toHaveLength(1);
    writeCachedBotGroupDetail('other-scope', served.g1);
    served.g1 = unreadGroup();
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    const getsBeforeSwitch = vi.mocked(api.remoteResourceGet).mock.calls.length;
    render('g1', { scope: 'other-scope' });
    await settle();
    expect(vi.mocked(api.remoteResourceGet).mock.calls.length - getsBeforeSwitch).toBe(1);
    expect(reads).toHaveLength(1);
    release();
    await settle();
    expect(afterDivider()).toBe('m11');
    expect(scroller().scrollTop).toBe(10 * ROW - CONTEXT);
    expect(reads).toHaveLength(1);
  });

  it('retries a failed load behind cached messages before marking read', async () => {
    const read = { readSequence: '30', serverUnread: { count: 0, mentioned: false } };
    writeCachedBotGroupDetail('unread-scope', unreadGroup(read));
    served.g1 = unreadGroup(read);
    const answer = vi.mocked(api.remoteResourceGet).getMockImplementation()!;
    vi.mocked(api.remoteResourceGet).mockRejectedValue(new Error('timed out'));
    render();
    await settle();
    expect(reads).toEqual([]);
    vi.mocked(api.remoteResourceGet).mockImplementation(answer);
    await settle(3_500);
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('handles each group on its own when switching', async () => {
    served.g1 = unreadGroup();
    served.g2 = unreadGroup({ id: 'g2', readSequence: '30', serverUnread: { count: 0, mentioned: false } });
    render('g1');
    await settle();
    render('g2');
    await settle();
    expect(divider()).toBeNull();
    expect(scroller().scrollTop).toBe(maxTop());
    render('g1');
    await settle();
    expect(afterDivider()).toBe('m11');
    expect(scroller().scrollTop).toBe(10 * ROW - CONTEXT);
    expect(reads).toEqual([{ messageId: 'm30' }]);
  });

  it('goes to the end and clears the divider after sending', async () => {
    served.g1 = unreadGroup();
    render();
    await settle();
    await send('Yes please');
    expect(container.textContent).toContain('Yes please');
    expect(divider()).toBeNull();
    expect(scroller().scrollTop).toBe(maxTop());
    expect(reads.at(-1)).toEqual({ messageId: 'm30' });
  });

  it('does not treat a column shrink clamp before host reply as a manual scroll', async () => {
    writeCachedBotGroupDetail(
      'unread-scope',
      unreadGroup({ messages: range(1, 12), readSequence: '12', serverUnread: { count: 0, mentioned: false } }),
    );
    served.g1 = unreadGroup({ readSequence: '12' });
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    extraAbove = 200;
    render();
    await settle();
    resize();
    expect(scroller().scrollTop).toBe(maxTop());

    extraAbove = 0;
    resize();
    act(() => {
      scroller().dispatchEvent(new Event('scroll'));
    });

    release();
    await settle();
    expect(afterDivider()).toBe('m13');
    expect(scroller().scrollTop).toBe(12 * ROW - CONTEXT);
    expect(reads).toEqual([]);
  });

  it('does not treat async smooth scroll animation frames as a manual scroll', async () => {
    const smoothSteps: Array<() => void> = [];
    Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
      const opts = typeof options === 'object' ? options : { top: options, behavior: 'auto' as const };
      const target = Math.max(0, Math.min(opts?.top ?? 0, maxTop()));
      if (opts?.behavior === 'smooth') {
        const start = this.scrollTop;
        const mid = Math.round((start + target) / 2);
        smoothSteps.push(() => {
          this.scrollTop = mid;
        });
        smoothSteps.push(() => {
          this.scrollTop = target;
        });
      } else {
        this.scrollTop = target;
      }
    } as typeof Element.prototype.scrollTo;

    served.g1 = unreadGroup({ readSequence: '30', serverUnread: { count: 0, mentioned: false } });
    render();
    await settle();
    reads = [];

    extraTail = 200;
    served.g1 = unreadGroup({
      messages: range(1, 31),
      readSequence: '30',
      serverUnread: { count: 1, mentioned: false },
    });
    await refresh();
    expect(smoothSteps.length).toBeGreaterThanOrEqual(2);
    act(() => {
      smoothSteps.shift()!();
      vi.advanceTimersByTime(16);
    });
    expect(jumpPill()).toBeNull();
    while (smoothSteps.length > 0) {
      act(() => {
        smoothSteps.shift()!();
        vi.advanceTimersByTime(16);
      });
    }
    await settle();
    expect(jumpPill()).toBeNull();
    expect(reads.at(-1)).toEqual({ messageId: 'm31' });

    act(() => {
      root.unmount();
      root = createRoot(container);
    });
    invalidateAllAccountStores();
    reads = [];
    extraTail = 200;
    writeCachedBotGroupDetail(
      'unread-scope',
      unreadGroup({ messages: range(1, 12), readSequence: '12', serverUnread: { count: 0, mentioned: false } }),
    );
    served.g1 = unreadGroup({ readSequence: '12' });
    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    render();
    await settle();
    expect(scroller().scrollTop).toBe(maxTop());

    act(() => {
      putOutboxEntry('unread-scope', groupConversationId('g1'), {
        clientId: 'other-tab-send',
        state: 'waiting',
        createdAt: 1_000_050,
        text: 'queued from another tab',
        attachments: [],
        deviceId: 'runner-studio',
        reason: '',
        group: {
          mentions: { all: false, botIds: [] },
          trackedMentions: [],
          quote: null,
          afterSequence: 12,
          placedAfter: 12,
        },
      });
    });
    await settle(60);
    expect(smoothSteps.length).toBeGreaterThanOrEqual(2);
    while (smoothSteps.length > 0) {
      act(() => {
        smoothSteps.shift()!();
        vi.advanceTimersByTime(16);
      });
    }
    expect(jumpPill()).toBeNull();
    extraTail = 0;
    release();
    await settle();
    expect(afterDivider()).toBe('m13');
    expect(scroller().scrollTop).toBe(12 * ROW - CONTEXT);
    expect(reads).toEqual([]);

    act(() => jumpPill()!.click());
    expect(smoothSteps.length).toBeGreaterThanOrEqual(2);
    act(() => {
      smoothSteps.shift()!();
      vi.advanceTimersByTime(16);
    });
    expect(jumpPill()).toBeNull();
    scrollBy(Math.max(0, scroller().scrollTop - 300));
    expect(jumpPill()).not.toBeNull();
    expect(reads).toEqual([]);

    act(() => {
      root.unmount();
      root = createRoot(container);
    });
    invalidateAllAccountStores();
    reads = [];
    smoothSteps.length = 0;
    extraTail = 200;
    writeCachedBotGroupDetail(
      'unread-scope',
      unreadGroup({ messages: range(1, 12), readSequence: '12', serverUnread: { count: 0, mentioned: false } }),
    );
    served.g1 = unreadGroup({ readSequence: '12' });
    let releaseInterrupted = () => {};
    heldGet = new Promise((resolve) => (releaseInterrupted = resolve));
    render();
    await settle();

    act(() => {
      putOutboxEntry('unread-scope', groupConversationId('g1'), {
        clientId: 'other-tab-send-2',
        state: 'waiting',
        createdAt: 1_000_051,
        text: 'queued before interrupt',
        attachments: [],
        deviceId: 'runner-studio',
        reason: '',
        group: {
          mentions: { all: false, botIds: [] },
          trackedMentions: [],
          quote: null,
          afterSequence: 12,
          placedAfter: 12,
        },
      });
    });
    await settle(60);
    expect(smoothSteps.length).toBeGreaterThanOrEqual(2);
    act(() => {
      smoothSteps.shift()!();
      vi.advanceTimersByTime(16);
    });
    const interruptedTop = scroller().scrollTop;
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(jumpPill()).not.toBeNull();
    extraTail = 0;
    releaseInterrupted();
    await settle();
    expect(scroller().scrollTop).toBe(interruptedTop);
    expect(reads).toEqual([]);
  });

  it('hides the previous group immediately on the first frame when switching groups', async () => {
    served.g1 = unreadGroup({ id: 'g1', name: 'Group One', messages: range(1, 5), readSequence: '5', serverUnread: { count: 0, mentioned: false } });
    served.g2 = unreadGroup({ id: 'g2', name: 'Group Two', messages: range(1, 5), readSequence: '5', serverUnread: { count: 0, mentioned: false } });
    const frames: Array<{ title: string | null | undefined; rows: number }> = [];
    const renderProfiled = (groupId: string) =>
      act(() => {
        root.render(
          <Profiler
            id="bot-group"
            onRender={() => {
              frames.push({
                title: container.querySelector('.nara-bg-header-title')?.textContent,
                rows: container.querySelectorAll('[data-bot-group-msg-id]').length,
              });
            }}
          >
            <I18nProvider>
              <BotGroupChatView
                authenticated
                accountScope="unread-scope"
                groupId={groupId}
                unifiedGroup={null}
                buddies={[]}
                runners={[RUNNER]}
                sendMode="enter"
                isMobile={false}
              />
            </I18nProvider>
          </Profiler>,
        );
      });

    renderProfiled('g1');
    await settle();
    expect(container.querySelector('.nara-bg-header-title')?.textContent).toBe('Group One');
    expect(container.querySelectorAll('[data-bot-group-msg-id]')).toHaveLength(5);

    let release = () => {};
    heldGet = new Promise((resolve) => (release = resolve));
    frames.length = 0;
    renderProfiled('g2');
    expect(frames[0]).toEqual({ title: 'g2', rows: 0 });
    expect(container.querySelector('.nara-bg-header-title')?.textContent).toBe('g2');
    expect(container.querySelectorAll('[data-bot-group-msg-id]')).toHaveLength(0);

    release();
    await settle();
    expect(container.querySelector('.nara-bg-header-title')?.textContent).toBe('Group Two');
    expect(container.querySelectorAll('[data-bot-group-msg-id]')).toHaveLength(5);
  });

  it('resets ResizeObserver height when switching accounts on the same group', async () => {
    served.g1 = unreadGroup({ readSequence: '30', serverUnread: { count: 0, mentioned: false } });
    render('g1', { scope: 'acct-a' });
    await settle();
    resize();
    expect(scroller().scrollTop).toBe(maxTop());

    served.g1 = unreadGroup({ messages: range(1, 10), readSequence: '10', serverUnread: { count: 0, mentioned: false } });
    render('g1', { scope: 'acct-b' });
    await settle();
    const scrollToSpy = vi.spyOn(Element.prototype, 'scrollTo');
    resize();
    expect(scrollToSpy).toHaveBeenCalledWith({ top: contentHeight(), behavior: 'auto' });
  });
});
