// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
} from '@cindy/maker-shared/botGroupChat';
import { api } from '../../api';
import { groupConversationId, listFailedSends } from '../../failedSends';
import { reconcileGroupSends, type PendingBotGroupSend } from '../../useBotGroupChat';
import {
  DEMO_HOUSEHOLD_GROUP_ID,
  DEMO_SQUAD_GROUP_ID,
  createDemoBotGroups,
} from '../../dev/demoBotGroups';
import { I18nProvider } from '../../i18n';
import {
  botGroupResourceRef,
  buildUnifiedBotGroups,
  type BotGroupHostEntry,
} from '../../net/botGroups';
import type { BuddyProfile, RunnerDevice } from '../../types';
import { BuddyStrip } from '../BuddyStrip';
import { BotGroupChatView } from './BotGroupChatView';

function makeRunner(): RunnerDevice {
  return {
    deviceId: 'runner-studio',
    name: 'Mac Studio',
    platform: 'darwin',
    online: true,
    remoteControlEnabled: true,
    linked: true,
    rttMs: 18,
  };
}

function makeBuddy(id: string, name: string, lastActivityAt: number): BuddyProfile {
  return {
    id,
    botId: id === 'buddy:cindy' ? 'cindy-default' : id,
    executorId: 'runner-studio',
    executorName: 'Mac Studio',
    executorOnline: true,
    name,
    description: 'Always here',
    avatar: 'cindy://avatar/preset/cindy',
    avatarColor: 'amber',
    status: 'active',
    canonicalSessionId: `sess-${id}`,
    canonicalThreadId: `runner-studio::sess-${id}`,
    sessionIds: [`sess-${id}`],
    lastActivityAt,
    running: false,
    needsYou: false,
  };
}

async function flushUi(ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe('BuddyStrip and BotGroupChatView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('interleaves buddies and group chats by incoming reply time and triggers group selection', () => {
    const now = Date.now();
    const runner = makeRunner();
    const entries: BotGroupHostEntry[] = [
      {
        deviceId: 'runner-studio',
        deviceName: 'Mac Studio',
        item: {
          ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
          display: {
            title: 'household',
            subtitle: 'Cindy、Clara',
            preview: 'Clara: Checked thermostat',
            timestamp: now - 10_000,
            lastReplyAt: now - 10_000,
            lastReadAt: now - 60_000,
          },
          links: [
            {
              rel: BOT_GROUP_MEMBER_LINK_REL,
              target: {
                kind: 'resource',
                ref: { collectionId: 'teammates', kind: 'bot', id: 'cindy-default' },
              },
              label: 'Cindy',
            },
            {
              rel: BOT_GROUP_MEMBER_LINK_REL,
              target: {
                kind: 'resource',
                ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-clara' },
              },
              label: 'Clara',
            },
          ],
          revision: 'r1',
        },
        fetchedAt: now,
      },
    ];
    const groups = buildUnifiedBotGroups(entries, [runner]);
    const onSelectGroup = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <BuddyStrip tasks={new Map()} query="" isMobile={false}
            buddies={[{ ...makeBuddy('buddy:cindy', 'Cindy', now), lastReplyAt: now - 30_000 }]}
            botGroups={groups}
            threads={[]}
            activeBuddyId={null}
            activeGroupId={null}
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={() => undefined}
            onSelectBuddy={() => undefined}
            onSelectGroup={onSelectGroup}
          />
        </I18nProvider>,
      );
    });

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('button.nara-strip-item'));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('household');
    expect(rows[0]?.classList.contains('group')).toBe(true);
    expect(rows[1]?.textContent).toContain('Cindy');

    act(() => {
      rows[0]!.click();
    });
    expect(onSelectGroup).toHaveBeenCalledTimes(1);
    expect(onSelectGroup.mock.calls[0]?.[0]?.id).toBe(DEMO_HOUSEHOLD_GROUP_ID);
  });

  it('loads group messages, opens members popover, supports @mention picker, and sends a message', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    let releaseRefresh: (() => void) | undefined;
    const refresh = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let holdRefresh = false;
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) => {
      if (holdRefresh) await refresh;
      return demo.handleGet(deviceId, req);
    });
    const invokeSpy = vi
      .spyOn(api, 'remoteResourceInvoke')
      .mockImplementation(async (deviceId, req) => demo.handleInvoke(deviceId, req));

    const runner = makeRunner();
    const listRes = demo.handleList('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      limit: 200,
    });
    const unified = buildUnifiedBotGroups(
      listRes.items.map((item) => ({
        deviceId: 'runner-studio',
        deviceName: 'Mac Studio',
        item,
        fetchedAt: Date.now(),
      })),
      [runner],
    );
    const household = unified.find((g) => g.id === DEMO_HOUSEHOLD_GROUP_ID)!;

    act(() => {
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope="test-scope"
            groupId={DEMO_HOUSEHOLD_GROUP_ID}
            unifiedGroup={household}
            buddies={[]}
            runners={[runner]}
            sendMode="enter"
            isMobile={false}
          />
        </I18nProvider>,
      );
    });

    await flushUi(6);
    expect(container.textContent).toContain('Weekend grocery run');
    expect(container.querySelector('.nara-bg-older-note')).not.toBeNull();

    const membersBtn = container.querySelector<HTMLButtonElement>('button.nara-bg-members-trigger');
    expect(membersBtn).not.toBeNull();
    act(() => {
      membersBtn!.click();
    });
    expect(container.querySelector('.nara-bg-members-popover')).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('button.nara-bg-msg-action-btn')!.click());
    vi.spyOn(api, 'uploadAttachment').mockResolvedValue({
      id: 'test-file', name: 'coffee.txt', originalName: 'coffee.txt', ext: 'txt',
      mimeType: 'text/plain', category: 'text', path: '/coffee.txt', sha256: 'abc', size: 5,
    });
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['beans'], 'coffee.txt')] });
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })); });
    holdRefresh = true;
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea');
    expect(textarea).not.toBeNull();

    const setValue = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setValue.call(textarea, '@Cin');
      textarea!.selectionStart = 4;
      textarea!.selectionEnd = 4;
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushUi(3);
    expect(container.querySelector('.nara-bg-mention-popover')).not.toBeNull();

    act(() => {
      textarea!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flushUi(2);
    expect(textarea!.value).toContain('@Cindy ');

    act(() => {
      setValue.call(textarea, '@Cindy bring coffee');
      textarea!.selectionStart = 19;
      textarea!.selectionEnd = 19;
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushUi(2);
    act(() => {
      textarea!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flushUi(6);

    const pending = container.querySelector('.nara-bg-msg.is-pending.is-acked');
    expect(pending?.querySelector('.nara-bg-quote-block')).toBeTruthy();
    expect(pending?.querySelector('.nara-bg-attachments')?.textContent).toContain('coffee.txt');
    expect(pending?.querySelector('.nara-bg-mention-token')?.textContent).toContain('Cindy');
    await act(async () => { releaseRefresh?.(); });
    await flushUi(2);
    expect(container.querySelector('.nara-bg-msg.is-pending')).toBeNull();
    expect(pending?.isConnected).toBe(true);
    expect(pending?.textContent).toContain('bring coffee');
    expect(
      invokeSpy.mock.calls.some(
        ([, req]) =>
          req.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID &&
          req.resourceRef?.kind === BOT_GROUP_REMOTE_RESOURCE_KIND &&
          req.actionId === 'send',
      ),
    ).toBe(true);
    demo.dispose();
  });

  it('keeps failed messages in their own group and resends with the same quote and id', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) =>
      demo.handleGet(deviceId, req),
    );

    const sentInputs: Array<Record<string, unknown>> = [];
    let sendCallIndex = 0;
    let rejectDeferredSend: ((err: Error) => void) | null = null;
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) => {
      if (req.actionId === 'send') {
        sendCallIndex += 1;
        sentInputs.push((req.input as Record<string, unknown>) ?? {});
        if (sendCallIndex === 1) {
          throw Object.assign(new Error('no response after first socket write'), { code: 'INVOKE_TIMEOUT', inFlight: true });
        }
        if (sendCallIndex === 2) {
          return demo.handleInvoke(deviceId, req);
        }
        return new Promise((_resolve, reject) => {
          rejectDeferredSend = reject;
        });
      }
      return demo.handleInvoke(deviceId, req);
    });

    const runner = makeRunner();
    const listRes = demo.handleList('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      limit: 200,
    });
    const unified = buildUnifiedBotGroups(
      listRes.items.map((item) => ({
        deviceId: 'runner-studio',
        deviceName: 'Mac Studio',
        item,
        fetchedAt: Date.now(),
      })),
      [runner],
    );
    const household = unified.find((g) => g.id === DEMO_HOUSEHOLD_GROUP_ID)!;
    const squad = unified.find((g) => g.id === DEMO_SQUAD_GROUP_ID)!;

    const renderGroup = (groupId: string, unifiedGroup: typeof household) => {
      act(() => {
        root.render(
          <I18nProvider>
            <BotGroupChatView
              authenticated
              accountScope="test-scope-retry"
              groupId={groupId}
              unifiedGroup={unifiedGroup}
              buddies={[]}
              runners={[runner]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
      });
    };

    renderGroup(DEMO_HOUSEHOLD_GROUP_ID, household);
    await flushUi(6);

    const quoteBtn = container.querySelector<HTMLButtonElement>('button.nara-bg-msg-action-btn');
    expect(quoteBtn).not.toBeNull();
    act(() => {
      quoteBtn!.click();
    });
    await flushUi(2);
    expect(container.querySelector('.nara-bg-composer-quote')).not.toBeNull();

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setValue.call(textarea, 'Quoted retry message');
      textarea.selectionStart = 20;
      textarea.selectionEnd = 20;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushUi(2);
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flushUi(6);

    const failed = () => [...container.querySelectorAll<HTMLElement>('.nara-bg-msg.is-failed')];
    const openMenu = (index = 0) =>
      act(() => failed()[index]!.querySelector<HTMLButtonElement>('.nara-send-failed-btn')!.click());
    const choose = async (label: string, index = 0) => {
      openMenu(index);
      await act(async () => {
        [...document.querySelectorAll<HTMLButtonElement>('.nara-send-failed-menu [role="menuitem"]')]
          .find((item) => item.textContent === label)!
          .click();
      });
      await flushUi(4);
    };
    const composer = () => container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea')!;
    const type = async (value: string, send: boolean) => {
      act(() => {
        setValue.call(composer(), value);
        composer().setSelectionRange(value.length, value.length);
        composer().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flushUi(2);
      if (!send) return;
      act(() => {
        composer().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        );
      });
      await flushUi(2);
    };

    expect(textarea.value).toBe('');
    expect(container.querySelector('.nara-bg-composer-quote')).toBeNull();
    expect(container.querySelector('.nara-bg-action-error')).toBeNull();
    expect(failed()).toHaveLength(1);
    expect(failed()[0]!.querySelector('.nara-bg-quote-block')).not.toBeNull();
    expect(failed()[0]!.textContent).toContain('Quoted retry message');

    const [unconfirmed] = listFailedSends('test-scope-retry', groupConversationId(DEMO_HOUSEHOLD_GROUP_ID));
    await demo.handleInvoke('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: { kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: DEMO_HOUSEHOLD_GROUP_ID },
      actionId: 'send',
      input: { ...sentInputs[0], clientId: 'same-words-from-another-tab' },
    });
    renderGroup(DEMO_SQUAD_GROUP_ID, squad);
    await flushUi(4);
    renderGroup(DEMO_HOUSEHOLD_GROUP_ID, household);
    await flushUi(6);
    expect(
      [...container.querySelectorAll('.nara-bg-msg:not(.is-failed)')].some((row) =>
        row.textContent?.includes('Quoted retry message'),
      ),
    ).toBe(true);
    expect(failed()).toHaveLength(1);
    expect(listFailedSends('test-scope-retry', groupConversationId(DEMO_HOUSEHOLD_GROUP_ID))).toEqual([
      unconfirmed,
    ]);

    await choose('Resend');
    expect(failed()).toHaveLength(0);
    expect(sentInputs).toHaveLength(2);
    expect(sentInputs[0]?.clientId).toBe(sentInputs[1]?.clientId);
    expect(sentInputs[0]?.quote).toEqual(sentInputs[1]?.quote);

    await type('Group A pending draft', true);
    renderGroup(DEMO_SQUAD_GROUP_ID, squad);
    await flushUi(4);
    act(() => {
      rejectDeferredSend?.(new Error('RPC timeout'));
    });
    await flushUi(4);
    expect(failed()).toHaveLength(0);
    expect(composer().value).toBe('');

    renderGroup(DEMO_HOUSEHOLD_GROUP_ID, household);
    await flushUi(4);
    expect(failed().map((row) => row.querySelector('.nara-bg-plain-text')?.textContent)).toEqual([
      'Group A pending draft',
    ]);
    expect(composer().value).toBe('');

    await type('newer words', false);
    await choose('Edit');
    expect(failed()).toHaveLength(0);
    expect(composer().value).toBe('Group A pending draft\nnewer words');

    await type('Drop me', true);
    act(() => {
      rejectDeferredSend?.(new Error('RPC timeout'));
    });
    await flushUi(4);
    await choose('Delete');
    expect(failed()).toHaveLength(0);
    expect(composer().value).toBe('');
    demo.dispose();
  });

  it('omits manual refresh button on initial load error and renders interactive file links', async () => {
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceGet').mockRejectedValue(new Error('network error'));

    const runner = makeRunner();
    act(() => {
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope="test-scope-err"
            groupId="33333333-3333-4333-8333-333333333333"
            unifiedGroup={null}
            buddies={[]}
            runners={[runner]}
            sendMode="enter"
            isMobile={false}
          />
        </I18nProvider>,
      );
    });
    await flushUi(6);

    const errState = container.querySelector('.nara-bg-error-state');
    expect(errState).not.toBeNull();
    expect(errState!.querySelector('button')).toBeNull();
  });

  it('renders non-image group attachments as interactive controls when URL is available', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    const baseRes = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!;
    const rep = baseRes.blocks.find((r) => r.primitive === BOT_GROUP_CHAT_PRIMITIVE)!;
    const data = rep.data as { messages: Array<Record<string, unknown>> };
    const firstMsg = data.messages[0]!;
    firstMsg.attachments = [
      {
        id: 'att-pdf-1',
        name: 'receipt.pdf',
        category: 'file',
        size: 2048,
        url: 'https://example.com/receipt.pdf',
      },
    ];

    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue(baseRes);

    const runner = makeRunner();
    act(() => {
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope="test-scope-files"
            groupId={DEMO_HOUSEHOLD_GROUP_ID}
            unifiedGroup={null}
            buddies={[]}
            runners={[runner]}
            sendMode="enter"
            isMobile={false}
          />
        </I18nProvider>,
      );
    });
    await flushUi(6);

    const fileLink = container.querySelector<HTMLAnchorElement>('a.nara-msg-attach-chip');
    expect(fileLink).not.toBeNull();
    expect(fileLink!.getAttribute('href')).toBe('https://example.com/receipt.pdf');
    expect(fileLink!.textContent).toContain('receipt.pdf');
    demo.dispose();
  });
});

it('matches a retry once despite clock skew, missing quote metadata and identical messages', () => {
  const send: PendingBotGroupSend = {
    clientId: 'a', afterSequence: 7, acked: true,
    message: {
      id: 'pending:a', sequence: 8, kind: 'message', authorKind: 'user', authorName: 'Alex',
      authorBotId: null, content: 'hello', createdAt: 100000, mentions: { all: false, botIds: [] },
      attachments: [], files: [], planId: null, noticeCode: null,
      quote: { messageId: 'q', authorName: 'Alex', authorKind: 'user', excerpt: 'hi',
        attachmentCount: 0, attachmentName: null, sequence: 1 },
    },
  };
  const old = { ...send.message, id: 'old', sequence: 7 };
  const echo = { ...send.message, id: 'real', createdAt: 1000, quote: undefined };
  const second = { ...send, clientId: 'b', message: { ...send.message, id: 'pending:b' } };
  const waiting = reconcileGroupSends({ pendingSends: [send, second], messageKeys: new Map() }, [old]);
  expect(waiting.pendingSends).toHaveLength(2);
  const delivered = reconcileGroupSends(waiting, [old, echo]);
  expect(delivered.pendingSends).toEqual([second]);
  expect(reconcileGroupSends({ ...delivered, pendingSends: [send] }, [echo]).pendingSends).toEqual([]);
});
