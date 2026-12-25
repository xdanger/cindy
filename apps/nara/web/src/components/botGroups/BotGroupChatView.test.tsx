// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import { api } from '../../api';
import { formatBotGroupSelectionQuotes } from '@cindy/maker-shared/botGroupChat';
import { useGroupSelectionQuotes, type UpdateGroupSelectionQuotes } from '../../groupSelectionQuotes';
import { groupConversationId, listOutbox } from '../../outbox';
import { reconcileGroupSends, type PendingBotGroupSend } from '../../groupOutbox';
import {
  DEMO_HOUSEHOLD_GROUP_ID,
  DEMO_HOUSEHOLD_MSG_4_ID,
  DEMO_SQUAD_GROUP_ID,
  createDemoBotGroups,
} from '../../dev/demoBotGroups';
import { I18nProvider } from '../../i18n';
import { loadLocaleCatalog } from '../../i18n/core';
import {
  botGroupResourceRef,
  buildUnifiedBotGroups,
  type BotGroupHostEntry,
} from '../../net/botGroups';
import {
  beginAccountStoreSignOut,
  bumpInvalidationGeneration,
  endAccountStoreSignOut,
  invalidateAccountStores,
  invalidateAllAccountStores,
} from '../../scopedStorage';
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

function markDemoGroupsRead(demo: ReturnType<typeof createDemoBotGroups>): void {
  const client = { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' };
  const read = (groupId: string, input: Record<string, unknown>) =>
    demo.handleInvoke('runner-studio', {
      client,
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: botGroupResourceRef(groupId),
      actionId: 'read',
      input,
    });
  read(DEMO_HOUSEHOLD_GROUP_ID, { messageId: DEMO_HOUSEHOLD_MSG_4_ID });
  read(DEMO_SQUAD_GROUP_ID, { at: Date.now() });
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
  let origScrollTo: PropertyDescriptor | undefined;
  let origScrollIntoView: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    invalidateAllAccountStores();
    origScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');
    origScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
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
    if (origScrollTo) Object.defineProperty(Element.prototype, 'scrollTo', origScrollTo);
    else delete (Element.prototype as Partial<Element>).scrollTo;
    if (origScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', origScrollIntoView);
    } else {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
    invalidateAllAccountStores();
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
          throw new Error('Group is busy');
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
      act(() => failed()[index]!.querySelector<HTMLButtonElement>('.nara-outbox-marker.is-failed')!.click());
    const choose = async (label: string, index = 0) => {
      openMenu(index);
      await act(async () => {
        [...document.querySelectorAll<HTMLButtonElement>('.nara-outbox-menu [role="menuitem"]')]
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

    const [unconfirmed] = listOutbox('test-scope-retry', groupConversationId(DEMO_HOUSEHOLD_GROUP_ID));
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
    expect(listOutbox('test-scope-retry', groupConversationId(DEMO_HOUSEHOLD_GROUP_ID))).toEqual([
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
      rejectDeferredSend?.(new Error('Group is busy'));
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
      rejectDeferredSend?.(new Error('Group is busy'));
    });
    await flushUi(4);
    await choose('Delete');
    expect(failed()).toHaveLength(0);
    expect(composer().value).toBe('');
    demo.dispose();
  });

  it('adds selected text to its own group draft, sends it as a quote and restores it after a failure', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) =>
      demo.handleGet(deviceId, req),
    );
    const squadData = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_SQUAD_GROUP_ID),
    })!.blocks[0]!.data as { messages: Array<{ authorName: string }> };
    squadData.messages[0]!.authorName = '';
    squadData.messages[1]!.authorName = '';
    const householdData = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!.blocks[0]!.data as { messages: Array<{ authorName: string }> };
    householdData.messages[0]!.authorName = '';
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) => {
      if (req.actionId !== 'send') return demo.handleInvoke(deviceId, req);
      sent.push(req.input as Record<string, unknown>);
      if (sent.length === 1) throw new Error('Group is busy');
      return demo.handleInvoke(deviceId, req);
    });
    const rect = { left: 10, top: 10, right: 90, bottom: 30, width: 80, height: 20, x: 10, y: 10 };
    const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    Object.defineProperty(Range.prototype, 'getClientRects', { value: () => [rect], configurable: true });
    onTestFinished(() => {
      if (originalRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRects);
      else delete (Range.prototype as Partial<Range>).getClientRects;
    });

    const renderGroup = async (groupId: string) => {
      act(() => {
        root.render(
          <I18nProvider>
            <BotGroupChatView
              authenticated
              accountScope="test-scope-snippet"
              selfName="Account Name"
              groupId={groupId}
              unifiedGroup={null}
              buddies={[]}
              runners={[makeRunner()]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
      });
      await flushUi(6);
    };
    const body = (text: string) =>
      [...container.querySelectorAll<HTMLElement>('[data-selection-quote-author]')].find((el) =>
        el.textContent?.includes(text),
      )!;
    const select = (from: Node, to: Node) => {
      const range = document.createRange();
      range.setStart(from, 0);
      range.setEnd(to, to.childNodes.length);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(130);
      });
      vi.useRealTimers();
    };
    const addButton = () =>
      document.querySelector<HTMLButtonElement>('.nara-selection-btn[aria-label="Add to chat"]');
    const chips = () =>
      [...container.querySelectorAll('.nara-bg-composer-snippets .nara-bg-composer-quote')].map(
        (chip) => chip.textContent,
      );
    const composer = () => container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea')!;
    const type = async (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), value);
        composer().setSelectionRange(value.length, value.length);
        composer().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flushUi(2);
    };
    const send = async () => {
      act(() => container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click());
      await flushUi(5);
    };

    await renderGroup(DEMO_HOUSEHOLD_GROUP_ID);
    const received = [...container.querySelectorAll('.nara-bg-quote-block.is-snippet')];
    expect(received.map((el) => el.querySelector('.nara-bg-quote-author')?.textContent)).toEqual(['Cindy', 'Alex Chen']);
    expect(container.querySelector('.nara-bg-column')!.textContent).not.toContain('> Cindy');
    expect(received[1]!.textContent).not.toContain('16:00');
    act(() => received[1]!.querySelector('button')!.click());
    expect(received[1]!.textContent).toContain('16:00 @Clara');

    select(received[0]!, received[0]!);
    expect(document.querySelector('.nara-selection-toolbar')).not.toBeNull();
    expect(addButton()).toBeNull();

    select(body('Weekend grocery run'), body('Weekend grocery run'));
    act(() => addButton()!.click());
    select(body('Looks great!'), body('Checked!'));
    act(() => addButton()!.click());
    await flushUi(2);
    expect(chips()).toHaveLength(4);
    expect(chips()[0]).toContain('Maya Lin');
    expect(chips()[0]).toContain('@Cindy can you organize');
    expect(chips().slice(1).map((chip) => /^(Alex Chen|Maya Lin|Clara)/.exec(chip!)?.[0])).toEqual([
      'Alex Chen', 'Maya Lin', 'Clara',
    ]);
    const remove = (index: number) =>
      act(() =>
        container
          .querySelectorAll<HTMLButtonElement>('.nara-bg-composer-snippets .nara-bg-composer-quote-close')
          [index]!.click(),
      );
    remove(3);
    remove(2);
    remove(1);
    expect(chips()).toHaveLength(1);

    await renderGroup(DEMO_SQUAD_GROUP_ID);
    expect(chips()).toEqual([]);
    select(body('Prep the Nara'), body('Prep the Nara'));
    act(() => addButton()!.click());
    await flushUi(2);
    expect(chips()).toHaveLength(1);
    expect(chips()[0]).toContain('Account Name');
    expect(body('Ran the preflight').dataset.selectionQuoteAuthor).toBe('Dash');
    act(() => invalidateAccountStores('test-scope-snippet', { onlyIfStale: true }));
    expect(chips()).toHaveLength(1);
    act(() => invalidateAccountStores('another-scope'));
    expect(chips()).toHaveLength(1);
    await renderGroup(DEMO_HOUSEHOLD_GROUP_ID);
    expect(chips()).toHaveLength(1);

    act(() => container.querySelector<HTMLButtonElement>('button.nara-bg-msg-action-btn')!.click());
    await type('@Clara agreed');
    await send();
    const expected = formatBotGroupSelectionQuotes(
      [{ authorName: 'Maya Lin', text: 'Weekend grocery run is tomorrow morning — @Cindy can you organize what we still need?' }],
      '@Clara agreed',
    );
    expect(sent[0]).toMatchObject({
      text: expected,
      mentions: { botIds: ['bot-clara'] },
      quote: { messageId: expect.any(String) },
    });
    expect(chips()).toEqual([]);
    const failed = () => container.querySelector<HTMLElement>('.nara-bg-msg.is-failed');
    expect(failed()!.querySelector('.is-snippet')?.textContent).toContain('@Cindy can you organize');
    expect(failed()!.querySelector('.nara-bg-plain-text')?.textContent).toBe('@Clara agreed');

    act(() => failed()!.querySelector<HTMLButtonElement>('.nara-outbox-marker.is-failed')!.click());
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('.nara-outbox-menu [role="menuitem"]')]
        .find((item) => item.textContent === 'Edit')!
        .click();
    });
    await flushUi(3);
    expect(failed()).toBeNull();
    expect(composer().value).toBe('@Clara agreed');
    expect(chips()).toHaveLength(1);
    expect(container.querySelector('.nara-dock > .nara-bg-composer-quote')).not.toBeNull();

    await type('x'.repeat(7_990));
    expect(container.querySelector('.nara-bg-slowmode-pill.is-over')?.textContent).toContain('8000');
    expect(container.querySelector<HTMLButtonElement>('.nara-send-circle')!.disabled).toBe(true);
    await type('@Clara agreed');
    await send();
    expect(sent[1]).toEqual({ ...sent[0], clientId: expect.any(String) });

    select(body('Weekend grocery run'), body('Weekend grocery run'));
    act(() => addButton()!.click());
    await flushUi(2);
    await send();
    expect(sent[2]!.text).toBe(formatBotGroupSelectionQuotes(
      [{ authorName: 'Maya Lin', text: 'Weekend grocery run is tomorrow morning — @Cindy can you organize what we still need?' }],
      '',
    ));
    expect(sent[2]!.mentions).toMatchObject({ all: false, botIds: [] });

    await renderGroup(DEMO_SQUAD_GROUP_ID);
    expect(chips()).toHaveLength(1);
    bumpInvalidationGeneration('test-scope-snippet');
    act(() => invalidateAccountStores('test-scope-snippet', { onlyIfStale: true }));
    expect(chips()).toEqual([]);
    demo.dispose();
  });

  it.each([
    ['while the account is still signing out', true],
    ['after sign-out advanced the generation', false],
  ])('does not bring snippets back when a send fails %s', async (_when, signingOut) => {
    const scope = `test-scope-sign-out-${signingOut}`;
    const demo = createDemoBotGroups('default', () => undefined);
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) =>
      demo.handleGet(deviceId, req),
    );
    let rejectSend: (err: Error) => void = () => undefined;
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) =>
      req.actionId === 'send'
        ? new Promise((_resolve, reject) => { rejectSend = reject; })
        : demo.handleInvoke(deviceId, req),
    );
    let updateQuotes!: UpdateGroupSelectionQuotes;
    function Probe() {
      updateQuotes = useGroupSelectionQuotes(scope, DEMO_HOUSEHOLD_GROUP_ID).update;
      return null;
    }
    const render = async () => {
      act(() => {
        root.render(
          <I18nProvider>
            <Probe />
            <BotGroupChatView
              authenticated
              accountScope={scope}
              groupId={DEMO_HOUSEHOLD_GROUP_ID}
              unifiedGroup={null}
              buddies={[]}
              runners={[makeRunner()]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
      });
      await flushUi(6);
    };
    const chips = () => container.querySelectorAll('.nara-bg-composer-snippets .nara-bg-composer-quote');
    const snippet = { authorName: 'Maya Lin', text: 'private words' };

    await render();
    act(() => updateQuotes(() => [snippet]));
    expect(chips()).toHaveLength(1);
    act(() => container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click());
    await flushUi(2);
    expect(chips()).toHaveLength(0);

    if (signingOut) beginAccountStoreSignOut(scope);
    else bumpInvalidationGeneration(scope);
    act(() => invalidateAccountStores(scope));
    await act(async () => rejectSend(new Error('RPC timeout')));
    await flushUi(3);
    expect(listOutbox(scope, groupConversationId(DEMO_HOUSEHOLD_GROUP_ID))).toEqual([]);
    if (signingOut) {
      act(() => updateQuotes(() => [snippet]));
      endAccountStoreSignOut(scope);
    }

    act(() => root.render(null));
    await render();
    expect(chips()).toHaveLength(0);
    act(() => updateQuotes(() => [snippet]));
    expect(chips()).toHaveLength(1);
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

  it('shows thread replies and shared replies under the right author and follows refreshes', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    const listeners = new Set<Parameters<typeof api.subscribeEvents>[0]>();
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    });
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) =>
      demo.handleInvoke(deviceId, req),
    );
    const resource = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!;
    const data = resource.blocks[0]!.data as unknown as BotGroupRemoteChatData;
    let messages = data.messages;
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async () => ({
      ...resource,
      blocks: [{ ...resource.blocks[0]!, data: { ...data, messages } }],
    } as unknown as typeof resource));
    const refresh = async () => {
      act(() => {
        for (const listener of listeners) {
          listener({
            type: 'remote-resources-changed',
            data: { deviceId: 'runner-studio', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
          } as Parameters<typeof listener>[0]);
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await flushUi(4);
    };
    act(() => {
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope="test-scope-threads"
            groupId={DEMO_HOUSEHOLD_GROUP_ID}
            unifiedGroup={null}
            buddies={[]}
            runners={[makeRunner()]}
            sendMode="enter"
            isMobile={false}
          />
        </I18nProvider>,
      );
    });
    await flushUi(6);

    const rootId = messages[0]!.id;
    const preview = () => container.querySelector(`[data-thread-preview="${rootId}"]`);
    const rows = () =>
      [...(preview()?.querySelectorAll('.nara-bg-thread-reply') ?? [])].map((row) => [
        row.querySelector('.nara-bg-thread-author')?.textContent,
        row.querySelector('.nara-bg-thread-body')?.textContent?.replace(/\s+/g, ' '),
      ]);
    expect(preview()!.querySelector('.nara-bg-thread-head')!.textContent).toBe(
      '4 replies@you2 new replies',
    );
    expect(rows()).toEqual([
      ['Clara', expect.stringContaining('oat milk')],
      ['Maya Lin', 'fridge-shelf.jpg+1'],
    ]);
    expect(preview()!.querySelectorAll('button')).toHaveLength(1);
    expect(preview()!.closest('[data-selection-quote-author]')).toBeNull();
    expect(preview()!.querySelector('[data-selection-quote-author]')).toBeNull();

    const shareRow = container.querySelector('[data-bot-group-msg-id="hg-msg-share"]')!;
    const shared = shareRow.querySelector<HTMLElement>('[data-selection-quote-author]')!;
    expect(shared.dataset.selectionQuoteAuthor).toBe('Clara');
    expect(shared.querySelector('strong')?.textContent).toBe('17:00');
    expect(shareRow.textContent).toContain('Shared a thread reply from Clara');
    expect(shareRow.textContent).not.toContain('↪');
    expect(shareRow.querySelector('[aria-label="Quote"]')).toBeNull();

    const [first, share, ...rest] = data.messages;
    const claraReply = first!.threadPreview!.replies[0]!;
    messages = [
      {
        ...first!,
        deleted: true,
        content: '',
        replyCount: 1,
        threadUnread: { count: 0, mentioned: true },
        threadPreview: {
          replies: [
            {
              ...claraReply,
              id: 'edited',
              authorName: 'Clara (Alex)',
              text: 'Buy **oats** ~~~cindy-ui {"version":1,"seq":1,"op":"create","id":"r","kind":"row"} {"seq":2,"op":"create","id":"s","kind":"stat","parent":"r","props":{"label":"Pantry","value":2}}~~~ today',
            },
          ],
        },
      },
      { ...share!, threadShare: { ...share!.threadShare!, status: 'loading', authorName: '', content: '' } },
      ...rest,
    ];
    await refresh();
    expect(preview()!.querySelector('.nara-bg-thread-head')!.textContent).toBe('1 reply');
    expect(rows()).toEqual([['Clara (Alex)', 'Buy oats Pantry: 2 today']]);
    expect(preview()!.parentElement!.textContent).toContain('Message deleted');
    const loadingRow = container.querySelector('[data-bot-group-msg-id="hg-msg-share"]')!;
    expect(loadingRow.textContent).not.toContain('pharmacy');
    expect(loadingRow.querySelector('[role="status"]')).not.toBeNull();
    expect(loadingRow.querySelector('[data-selection-quote-author]')).toBeNull();

    const button = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) =>
        el.textContent?.includes(label),
      );
    const sendButton = (label: string) =>
      [
        '```cindy-ui',
        `{"version":1,"seq":1,"op":"create","id":"b","kind":"button","props":{"label":"${label}","send":"hi"}}`,
        '```',
      ].join('\n');
    messages = [
      first!,
      { ...share!, threadShare: { ...share!.threadShare!, content: sendButton('Shared action') } },
      { ...rest[0]!, content: sendButton('Own action') },
      ...rest.slice(1),
    ];
    await refresh();
    expect(button('Own action')!.disabled).toBe(false);
    expect(button('Shared action')!.disabled).toBe(true);

    messages = [
      { ...first!, replyCount: 0 },
      { ...share!, threadShare: { ...share!.threadShare!, status: 'unavailable', content: '' } },
      ...rest,
    ];
    await refresh();
    expect(preview()).toBeNull();
    expect(container.querySelector('[data-bot-group-msg-id="hg-msg-share"]')!.textContent).toContain(
      'Original reply unavailable',
    );
    demo.dispose();
  });

  it('sends a chosen option to the buddy that offered it unless the option names another', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    const invoke = vi
      .spyOn(api, 'remoteResourceInvoke')
      .mockImplementation(async (deviceId, req) => demo.handleInvoke(deviceId, req));
    const resource = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!;
    const data = resource.blocks[0]!.data as unknown as BotGroupRemoteChatData;
    const clara = data.members.find((member) => member.botId === 'bot-clara')!;
    const cindy = data.members.find((member) => member.assistant)!;
    const sam = (botId: string) => ({ ...clara, botId, name: 'Sam' });
    const alexBot = { ...clara, botId: 'bot-alex', name: 'Alex' };
    const pausedBot = { ...clara, botId: 'bot-paused', name: 'PausedBot', status: 'paused' as const };
    const members = [...data.members, sam('bot-sam-1'), sam('bot-sam-2'), alexBot, pausedBot];
    const base = data.messages[0]!;
    const option = (id: string, send: string, from: Partial<typeof base>) => ({
      ...base,
      id,
      replyCount: 0,
      threadPreview: undefined,
      ...from,
      content: [
        '```cindy-ui',
        JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'b', kind: 'button', props: { label: id, send } }),
        '```',
      ].join('\n'),
    });
    const fromClara = { authorKind: 'bot', authorBotId: clara.botId } as const;
    const messages = [
      option('plain', 'Option B', fromClara),
      option('named', `@${cindy.name} please check`, fromClara),
      option('departed', '@Dash please check', fromClara),
      option('paused', '@PausedBot please check', fromClara),
      option('self-mention', '@Alex Chen please check', fromClara),
      option('address', 'Mail home@example.com about @types/node', fromClara),
      option('ambiguous', '@Sam please check', fromClara),
      option('everyone', '@all dinner is ready', fromClara),
      option('assistant', 'Option A', { authorKind: 'bot', authorBotId: cindy.botId }),
      option('gone', 'Option C', { authorKind: 'bot', authorBotId: 'bot-gone' }),
    ];
    const show = async (scope: string, assistantEnabled: boolean) => {
      vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
        ...resource,
        blocks: [
          { ...resource.blocks[0]!, data: { ...data, members, messages, supportsGroupAssistant: true, assistantEnabled } },
        ],
      } as unknown as typeof resource);
      act(() => {
        root.render(
          <I18nProvider>
            <BotGroupChatView
              key={scope}
              authenticated
              accountScope={scope}
              groupId={DEMO_HOUSEHOLD_GROUP_ID}
              unifiedGroup={null}
              buddies={[]}
              runners={[makeRunner()]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
      });
      await flushUi(6);
    };
    await show('test-scope-options', true);

    const mentionsAfter = async (label: string) => {
      invoke.mockClear();
      act(() => {
        [...container.querySelectorAll<HTMLButtonElement>('button')]
          .find((el) => el.textContent?.includes(label))!
          .click();
      });
      await flushUi(6);
      const request = invoke.mock.calls.map(([, req]) => req).find((req) => req.actionId === 'send');
      return (request?.input as { mentions?: unknown } | undefined)?.mentions;
    };
    expect(await mentionsAfter('plain')).toEqual({ all: false, botIds: [clara.botId] });
    expect(await mentionsAfter('named')).toEqual({ all: false, botIds: [cindy.botId] });
    expect(await mentionsAfter('departed')).toEqual({ all: false, botIds: [] });
    expect(await mentionsAfter('paused')).toEqual({ all: false, botIds: [] });
    expect(await mentionsAfter('self-mention')).toEqual({ all: false, botIds: [] });
    expect(await mentionsAfter('address')).toEqual({ all: false, botIds: [clara.botId] });
    expect(await mentionsAfter('ambiguous')).toEqual({ all: false, botIds: [] });
    expect(await mentionsAfter('everyone')).toEqual({ all: true, botIds: [] });
    expect(await mentionsAfter('assistant')).toEqual({ all: false, botIds: [cindy.botId] });
    expect(await mentionsAfter('gone')).toEqual({ all: false, botIds: [] });

    await show('test-scope-options-off', false);
    expect(await mentionsAfter('named')).toEqual({ all: false, botIds: [] });
    expect(await mentionsAfter('assistant')).toEqual({ all: false, botIds: [] });
    demo.dispose();
  });

  it('keeps the bottom in view when content grows only for a reader who is there', async () => {
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: () => void) {}
        observe(el: Element) {
          observers.set(el, this.callback);
        }
        disconnect() {}
      },
    );
    onTestFinished(() => vi.unstubAllGlobals());
    const demo = createDemoBotGroups('default', () => undefined);
    markDemoGroupsRead(demo);
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) =>
      demo.handleGet(deviceId, req),
    );
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) =>
      demo.handleInvoke(deviceId, req),
    );
    act(() => {
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope="test-scope-resize"
            groupId={DEMO_HOUSEHOLD_GROUP_ID}
            unifiedGroup={null}
            buddies={[]}
            runners={[makeRunner()]}
            sendMode="enter"
            isMobile={false}
          />
        </I18nProvider>,
      );
    });
    await flushUi(6);
    const scroller = container.querySelector<HTMLElement>('.nara-bg-scroll')!;
    const column = container.querySelector<HTMLElement>('.nara-bg-column')!;
    let height = 1_000;
    vi.spyOn(column, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect);
    Object.defineProperty(scroller, 'scrollHeight', { get: () => height });
    Object.defineProperty(scroller, 'clientHeight', { value: 400 });
    const scrollTo = vi.mocked(Element.prototype.scrollTo);
    const resizeTo = (next: number) => {
      scrollTo.mockClear();
      height = next;
      act(() => observers.get(column)!());
    };
    const jump = () => container.querySelector('.nara-bg-jump-pill');

    resizeTo(1_000);
    resizeTo(1_100);
    expect(scrollTo).toHaveBeenCalledWith({ top: 1_100, behavior: 'auto' });

    scroller.scrollTop = 700;
    resizeTo(1_050);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(jump()).toBeNull();

    scroller.scrollTop = 100;
    act(() => void scroller.dispatchEvent(new Event('scroll')));
    resizeTo(1_300);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(jump()).not.toBeNull();
    demo.dispose();
  });

  it('resets ResizeObserver height and pending smooth tail scroll when switching to a shorter group', async () => {
    vi.useFakeTimers();
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: () => void) {}
        observe(el: Element) {
          observers.set(el, this.callback);
        }
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    const demo = createDemoBotGroups('default', () => undefined);
    markDemoGroupsRead(demo);
    const listeners = new Set<Parameters<typeof api.subscribeEvents>[0]>();
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    });
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    let extraHouseholdMsg = false;
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) => {
      const res = demo.handleGet(deviceId, req)!;
      if (!extraHouseholdMsg || req.ref.id !== DEMO_HOUSEHOLD_GROUP_ID) return res;
      const data = res.blocks[0]!.data as unknown as BotGroupRemoteChatData;
      return {
        ...res,
        blocks: [
          {
            ...res.blocks[0]!,
            data: {
              ...data,
              messages: [
                ...data.messages,
                {
                  id: 'tail-new-msg',
                  sequence: 9999,
                  kind: 'message',
                  authorKind: 'bot',
                  authorBotId: 'bot-clara',
                  authorName: 'Clara',
                  content: 'Fresh message before switch',
                  mentions: { all: false, botIds: [] },
                  noticeCode: null,
                  planId: null,
                  files: [],
                  attachments: [],
                  createdAt: Date.now(),
                },
              ],
            },
          },
        ],
      } as unknown as typeof res;
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) =>
      demo.handleInvoke(deviceId, req),
    );
    const renderGroup = async (groupId: string) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <BotGroupChatView
              authenticated
              accountScope="test-scope-switch-resize"
              groupId={groupId}
              unifiedGroup={null}
              buddies={[]}
              runners={[makeRunner()]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
        await vi.advanceTimersByTimeAsync(100);
      });
    };

    await renderGroup(DEMO_HOUSEHOLD_GROUP_ID);
    const scroller = container.querySelector<HTMLElement>('.nara-bg-scroll')!;
    const column = container.querySelector<HTMLElement>('.nara-bg-column')!;
    let height = 2_000;
    vi.spyOn(column, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect);
    Object.defineProperty(scroller, 'scrollHeight', { get: () => height });
    Object.defineProperty(scroller, 'clientHeight', { value: 400 });
    const scrollTo = vi.mocked(Element.prototype.scrollTo);

    act(() => observers.get(column)!());
    extraHouseholdMsg = true;
    await act(async () => {
      for (const listener of listeners) {
        listener({
          type: 'remote-resources-changed',
          data: { deviceId: 'runner-studio', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
        } as Parameters<typeof listener>[0]);
      }
      await vi.advanceTimersByTimeAsync(250);
    });
    scroller.scrollTop = 0;

    height = 1_000;
    await renderGroup(DEMO_SQUAD_GROUP_ID);
    scrollTo.mockClear();
    act(() => observers.get(column)!());
    expect(scrollTo).toHaveBeenCalledWith({ top: 1_000, behavior: 'auto' });
    expect(container.querySelector('.nara-bg-jump-pill')).toBeNull();
    demo.dispose();
  });

  it('does not match a different member by name when authorBotId does not match', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    const baseRes = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!;
    const data = baseRes.blocks[0]!.data as unknown as BotGroupRemoteChatData;
    const claraMember = data.members.find((m) => m.name === 'Clara')!;
    claraMember.displayName = 'Clara Current';
    const message: BotGroupRemoteChatData['messages'][number] = {
      id: 'departed-bot-msg',
      sequence: 9100,
      kind: 'message',
      authorKind: 'bot',
      authorBotId: 'bot-departed-clara',
      authorName: 'Clara',
      content: 'Message from departed bot',
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: Date.now(),
    };
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ...baseRes,
      blocks: [{ ...baseRes.blocks[0]!, data: { ...data, messages: [...data.messages, message] } }],
    } as unknown as typeof baseRes);

    act(() => {
      root.render(
        <I18nProvider>
          <BotGroupChatView
            authenticated
            accountScope="test-scope-author-id"
            groupId={DEMO_HOUSEHOLD_GROUP_ID}
            unifiedGroup={null}
            buddies={[]}
            runners={[makeRunner()]}
            sendMode="enter"
            isMobile={false}
          />
        </I18nProvider>,
      );
    });
    await flushUi(6);

    const departedRow = container.querySelector('[data-bot-group-msg-id="departed-bot-msg"]')!;
    const authorBtn = departedRow.querySelector<HTMLButtonElement>('.nara-bg-author-name')!;
    expect(authorBtn.textContent).toBe('Clara');
    expect(authorBtn.disabled).toBe(true);
    demo.dispose();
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

  it('renders legacy prefixed runtime failure notices as error banners and localizes fallback buddy label and attachment size', async () => {
    await loadLocaleCatalog('de');
    localStorage.setItem('nara_locale', 'de');
    const demo = createDemoBotGroups('default', () => undefined);
    const baseRes = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'de' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!;
    const block = baseRes.blocks[0]!.data as {
      messages: Array<{
        id: string;
        sequence: number;
        kind: string;
        authorKind: string;
        authorBotId: string | null;
        authorName: string;
        content: string;
        mentions: { all: boolean; botIds: string[] };
        noticeCode: string | null;
        planId: string | null;
        files: unknown[];
        attachments: unknown[];
        createdAt: number;
      }>;
    };
    block.messages.push(
      {
        id: 'legacy-failure-notice',
        sequence: 9001,
        kind: 'notice',
        authorKind: 'system',
        authorBotId: 'bot-clara',
        authorName: 'Clara',
        content: 'cindy-runtime-error:RATE_LIMITED',
        mentions: { all: false, botIds: [] },
        noticeCode: 'member-failed',
        planId: null,
        files: [],
        attachments: [],
        createdAt: Date.now(),
      },
      {
        id: 'fallback-bot-msg',
        sequence: 9002,
        kind: 'message',
        authorKind: 'bot',
        authorBotId: null,
        authorName: '',
        content: 'Attachment attached',
        mentions: { all: false, botIds: [] },
        noticeCode: null,
        planId: null,
        files: [],
        attachments: [
          {
            id: 'att-fallback-1',
            name: 'notes.bin',
            category: 'file',
            size: 1536,
            url: '',
          },
        ],
        createdAt: Date.now() + 1000,
      },
    );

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
            accountScope="test-scope-legacy-notice"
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
    await flushUi(8);

    const noticeEl = container.querySelector('[data-bot-group-msg-id="legacy-failure-notice"]');
    expect(noticeEl?.classList.contains('nara-bg-notice')).toBe(true);
    expect(noticeEl?.classList.contains('is-error')).toBe(true);

    const fallbackMsg = container.querySelector('[data-bot-group-msg-id="fallback-bot-msg"]');
    expect(fallbackMsg?.querySelector('.nara-bg-attach-chip-size')?.textContent).toBe('1,5 KB');
    expect(fallbackMsg?.querySelector('.nara-bg-author-name')?.textContent).not.toBe('Buddy');
    demo.dispose();
  });

  describe('mention picker', () => {
    const base = { avatar: '', avatarColor: 'teal', status: 'active' } as const;
    const members: BotGroupRemoteChatData['members'] = [
      { ...base, botId: 'me', actorKind: 'human', name: 'Alex Chen', isSelf: true, role: 'owner' },
      { ...base, botId: 'group', actorKind: 'bot', name: 'Cindy', displayName: 'Cindy', assistant: true },
      { ...base, botId: 'mine', actorKind: 'bot', name: 'Cindy (Alex Chen)', displayName: 'Cindy', ownerName: 'Alex Chen', isOwned: true },
      { ...base, botId: 'hers', actorKind: 'bot', name: 'Cindy (张敏)', displayName: 'Cindy', ownerName: '张敏', isOwned: false },
      { ...base, botId: 'zhang', actorKind: 'human', name: '张敏', displayName: '张敏' },
      { ...base, botId: 'uncle', actorKind: 'human', name: '伟叔', nickname: '伟叔', displayName: 'Robert Wei' },
      { ...base, botId: 'acme', actorKind: 'human', name: 'Sam', displayName: 'Sam', orgName: 'Acme', showOrgName: true },
      { ...base, botId: 'sam-2', actorKind: 'human', name: 'Sam', displayName: 'Sam' },
      { ...base, botId: 'sam-3', actorKind: 'human', name: 'Sam', displayName: 'Sam' },
      ...Array.from({ length: 20 }, (_, i) => ({
        ...base, botId: `guest-${i}`, actorKind: 'human' as const, name: `Guest ${i}`,
      })),
    ];
    const textarea = () => container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea')!;
    const rows = () => [...container.querySelectorAll<HTMLButtonElement>('.nara-bg-mention-item')];
    const rowName = (item: Element) =>
      item.querySelector('.nara-bg-mention-item-name')?.firstChild?.textContent;
    const names = () => rows().map(rowName);
    const row = (name: string) =>
      rows().find((item) => rowName(item) === name)!;
    const active = () => rows().find((item) => item.getAttribute('aria-selected') === 'true')!;
    const activeName = () => rowName(active());
    const type = async (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), value);
        textarea().setSelectionRange(value.length, value.length);
        textarea().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flushUi(2);
    };
    const press = (key: string) =>
      act(() => {
        textarea().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    const pick = async (name: string) => {
      act(() => {
        row(name).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
      await flushUi(2);
    };

    async function open(
      patch: (data: BotGroupRemoteChatData) => Partial<BotGroupRemoteChatData> = () => ({}),
    ) {
      const demo = createDemoBotGroups('default', () => undefined);
      onTestFinished(() => demo.dispose());
      const resource = demo.handleGet('runner-studio', {
        client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
        ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
      })!;
      const data = resource.blocks[0]!.data as unknown as BotGroupRemoteChatData;
      let current = { ...data, members, messages: [], ...patch(data) };
      const listeners = new Set<Parameters<typeof api.subscribeEvents>[0]>();
      vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
      vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      });
      vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
      vi.spyOn(api, 'remoteResourceGet').mockImplementation(
        async () =>
          ({
            ...resource,
            blocks: [{ ...resource.blocks[0]!, data: current }],
          }) as unknown as typeof resource,
      );
      const sent: Array<{ text: string; mentions: { botIds: string[] } }> = [];
      vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (deviceId, req) => {
        if (req.actionId === 'send') sent.push(req.input as (typeof sent)[number]);
        return demo.handleInvoke(deviceId, req);
      });
      act(() => {
        root.render(
          <I18nProvider>
            <BotGroupChatView
              authenticated
              accountScope="test-scope-mentions"
              groupId={DEMO_HOUSEHOLD_GROUP_ID}
              unifiedGroup={null}
              buddies={[]}
              runners={[makeRunner()]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
      });
      await flushUi(6);
      const push = async (next: Partial<BotGroupRemoteChatData>) => {
        current = { ...current, ...next };
        await act(async () => {
          for (const listener of listeners) {
            listener({
              type: 'remote-resources-changed',
              data: { deviceId: 'runner-studio', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
            } as Parameters<typeof listener>[0]);
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
        await flushUi(4);
      };
      return { sent, push, message: data.messages[0]! };
    }

    it('tells same-named members apart and sends the mention to the one picked', async () => {
      const { sent } = await open();
      expect(container.querySelector('.nara-bg-members-trigger-count')?.textContent).toBe('29');
      await type('@');
      expect(names()).toEqual(
        expect.arrayContaining(['Cindy', 'Cindy (Alex Chen)', 'Cindy (张敏)', '伟叔', 'Sam · Acme', 'Guest 19']),
      );
      expect(row('Cindy (Alex Chen)').textContent).toContain('My buddy');
      expect(row('Cindy (张敏)').textContent).not.toContain('My buddy');

      for (const [name, botId] of [
        ['Cindy', 'group'],
        ['Cindy (Alex Chen)', 'mine'],
        ['Cindy (张敏)', 'hers'],
        ['伟叔', 'uncle'],
        ['Sam · Acme', 'acme'],
        ['Guest 19', 'guest-19'],
      ] as const) {
        await type('@');
        await pick(name);
        expect(textarea().value).toBe(`@${name} `);
        expect(rows()).toHaveLength(0);
        await type(`@${name} hello`);
        press('Enter');
        await flushUi(4);
        expect(sent.at(-1)).toMatchObject({ text: `@${name} hello`, mentions: { botIds: [botId] } });
        expect(
          [...container.querySelectorAll('.nara-bg-mention-token')].at(-1)?.textContent,
        ).toBe(`@${name}`);
      }

      await type('@Sam');
      const twins = rows().filter((item) => rowName(item) === 'Sam');
      expect(twins).toHaveLength(2);
      act(() => {
        twins[1]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
      await flushUi(2);
      press('Enter');
      await flushUi(4);
      expect(sent.at(-1)?.mentions.botIds).toEqual(['sam-3']);
    });

    it('finds members by pinyin, original name and buddy owner', async () => {
      await open();
      await type('@zhangmin');
      await vi.waitFor(() => expect(names()).toEqual(['张敏', 'Cindy (张敏)']));
      await type('@ws');
      expect(names()).toEqual(['伟叔']);
      expect(rows()[0]!.textContent).toContain('Robert Wei');
      await type('@robert w');
      expect(names()).toEqual(['伟叔']);
      await type('@alex chen');
      expect(names()).toEqual(['Cindy (Alex Chen)']);
    });

    it('names authors, members and mention labels the way the list does', async () => {
      const { message } = await open((data) => ({
        messages: [
          { ...data.messages[0]!, id: 'from-hers', authorKind: 'bot', authorBotId: 'hers', authorName: 'Cindy (张敏)' },
          { ...data.messages[0]!, id: 'from-uncle', sequence: 9, authorBotId: 'uncle', authorName: '伟叔' },
        ],
      }));
      expect(message).toBeDefined();
      const author = (id: string) =>
        container.querySelector<HTMLButtonElement>(`[data-bot-group-msg-id="${id}"] .nara-bg-author-name`)!;
      expect(author('from-hers').textContent).toBe('Cindy (张敏)');
      expect(author('from-uncle').textContent).toBe('伟叔');
      act(() => author('from-hers').click());
      expect(textarea().value).toBe('@Cindy (张敏) ');
      act(() => container.querySelector<HTMLButtonElement>('.nara-bg-members-trigger')!.click());
      const listed = [...container.querySelectorAll('.nara-bg-member-name')].map((el) => el.textContent);
      expect(listed).toEqual(expect.arrayContaining(['Cindy (张敏)', 'Sam · Acme', '伟叔Robert Wei']));
    });

    it('keeps the keyboard choice in view and on the same member when the order changes', async () => {
      const { push, message } = await open();
      await type('@');
      const scrolled = vi.mocked(Element.prototype.scrollIntoView);
      scrolled.mockClear();
      for (let i = 0; i < 40 && activeName() !== 'Guest 3'; i += 1) press('ArrowDown');
      expect(activeName()).toBe('Guest 3');
      expect(scrolled.mock.contexts.at(-1)).toBe(active());
      expect(scrolled).toHaveBeenLastCalledWith({ block: 'nearest' });

      const saidBy = (guest: number) => ({
        messages: [{ ...message, id: `fresh-${guest}`, authorBotId: `guest-${guest}`, authorName: `Guest ${guest}`, mentions: { all: false, botIds: [] }, content: 'hi', threadPreview: undefined, quote: undefined }],
      });
      scrolled.mockClear();
      await push(saidBy(7));
      expect(scrolled.mock.contexts.at(-1)).toBe(active());
      expect(names()[0]).toBe('Guest 7');
      expect(rows()[0]!.textContent).toContain('Recent');
      expect(activeName()).toBe('Guest 3');

      const list = container.querySelector('.nara-bg-mention-popover')!;
      list.scrollTop = 120;
      scrolled.mockClear();
      await push({ name: 'household again' });
      expect(list.scrollTop).toBe(120);
      expect(scrolled).not.toHaveBeenCalled();

      act(() => {
        row('Guest 5').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      });
      expect(activeName()).toBe('Guest 3');
      const move = new MouseEvent('mousemove', { bubbles: true });
      Object.defineProperty(move, 'movementY', { value: 2 });
      act(() => {
        row('Guest 5').dispatchEvent(move);
      });
      expect(activeName()).toBe('Guest 5');
      expect(scrolled).not.toHaveBeenCalled();
      press('Enter');
      await flushUi(2);
      expect(textarea().value).toBe('@Guest 5 ');

      await type('');
      await type('@');
      expect(active()).toBe(rows()[0]);
      const reopened = container.querySelector('.nara-bg-mention-popover')!;
      reopened.scrollTop = 120;
      await push({ name: 'household once more' });
      expect(reopened.scrollTop).toBe(120);
      expect(activeName()).toBe('Guest 7');
      await push(saidBy(9));
      expect(names()[0]).toBe('Guest 9');
      expect(activeName()).toBe('Guest 7');
    });

    it('loads avatars of a long list only once their rows come into view', async () => {
      const seen = new Map<Element, () => void>();
      let observerInstances = 0;
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(
            private readonly notify: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void,
          ) {
            observerInstances += 1;
          }
          observe(target: Element) {
            seen.set(target, () => this.notify([{ isIntersecting: true, target }]));
          }
          unobserve(target: Element) {
            seen.delete(target);
          }
          disconnect() {
            seen.clear();
          }
        },
      );
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      await open(() => ({
        members: members.map((member) => ({
          ...member,
          avatarUrl: `https://example.com/${member.botId}.png`,
        })),
      }));
      await type('@');
      const images = () => container.querySelectorAll('.nara-bg-mention-popover img').length;
      expect(rows().length).toBeGreaterThan(28);
      expect(images()).toBeLessThanOrEqual(16);
      expect(observerInstances).toBe(1);
      const before = images();
      act(() => seen.get(row('Guest 19').querySelector('.nara-bg-list-avatar')!)!());
      expect(images()).toBe(before + 1);
      expect(row('Guest 19').querySelector('img')).not.toBeNull();

      expect(row('Guest 18').querySelector('img')).toBeNull();
      await type('@Guest 18');
      expect(row('Guest 18').querySelector('img')).not.toBeNull();
    });

    it('reuses shared member-mention insertion for org suffixes, deduplication, and selection replacement', async () => {
      const { sent } = await open();
      const openMembersAndClick = (title: string) => {
        act(() => container.querySelector<HTMLButtonElement>('.nara-bg-members-trigger')!.click());
        const target = [...container.querySelectorAll<HTMLButtonElement>('.nara-bg-member-row')].find(
          (el) => el.getAttribute('title') === title,
        )!;
        act(() => target.click());
      };

      openMembersAndClick('@Sam · Acme');
      expect(textarea().value).toBe('@Sam · Acme ');

      openMembersAndClick('@Sam · Acme');
      expect(textarea().value).toBe('@Sam · Acme ');

      press('Enter');
      await flushUi(4);
      expect(sent.at(-1)).toMatchObject({ text: '@Sam · Acme', mentions: { botIds: ['acme'] } });

      await type('hello target world');
      act(() => {
        textarea().setSelectionRange(6, 12);
        textarea().dispatchEvent(new Event('select', { bubbles: true }));
      });
      openMembersAndClick('@Sam · Acme');
      expect(textarea().value).toBe('hello @Sam · Acme world');

      await type('@Sam');
      expect(rows().length).toBeGreaterThan(0);
      act(() => container.querySelector<HTMLButtonElement>('.nara-bg-members-trigger')!.click());
      const sameNamedSams = [
        ...container.querySelectorAll<HTMLButtonElement>('.nara-bg-member-row'),
      ].filter((el) => el.getAttribute('title') === '@Sam');
      expect(sameNamedSams).toHaveLength(2);
      act(() => sameNamedSams[1]!.click());
      expect(textarea().value).toBe('@Sam');
      expect(rows()).toHaveLength(0);
      await type('@Sa');
      expect(rows().length).toBeGreaterThan(0);
      await type('@Sam');
      act(() => container.querySelector<HTMLButtonElement>('.nara-bg-members-trigger')!.click());
      const sameNamedSamsAgain = [
        ...container.querySelectorAll<HTMLButtonElement>('.nara-bg-member-row'),
      ].filter((el) => el.getAttribute('title') === '@Sam');
      act(() => sameNamedSamsAgain[1]!.click());
      expect(rows()).toHaveLength(0);
      press('Enter');
      await flushUi(4);
      expect(sent.at(-1)).toMatchObject({ text: '@Sam', mentions: { botIds: ['sam-3'] } });
    });

    it('does not fold deleted member-joined notices and keeps single join dividers unnumbered', async () => {
      const { message } = await open((data) => {
        const join = (
          id: string,
          sequence: number,
          authorName: string,
          extra: Partial<typeof data.messages[number]> = {},
        ) => ({
          ...data.messages[0]!,
          id,
          sequence,
          kind: 'notice' as const,
          authorKind: 'system' as const,
          authorBotId: null,
          authorName,
          content: '',
          noticeCode: 'member-joined' as const,
          threadPreview: undefined,
          quote: undefined,
          ...extra,
        });
        return {
          messages: [
            join('j1', 1, 'Alice'),
            join('j2', 2, 'Bob'),
            join('j3', 3, 'Carol'),
            join('j-del', 4, 'DeletedUser', { deleted: true }),
            join('j4', 5, 'Dave'),
            join('j-empty', 6, '', { content: 'External guest arrived' }),
          ],
        };
      });
      expect(message).toBeDefined();
      const dividers = [...container.querySelectorAll<HTMLElement>('.nara-bg-divider')];
      const labels = dividers.map((el) => el.textContent?.trim());
      expect(labels).toContain('Alice, Bob and 1 more joined');
      expect(labels).toContain('Dave joined');
      expect(labels).toContain('External guest arrived');
      expect(labels.join(' ')).not.toContain('DeletedUser');
      const deletedRow = container.querySelector('[data-bot-group-msg-id="j-del"]');
      expect(deletedRow?.textContent).toContain('deleted');
      const unnumberedJoinDividers = dividers.filter(
        (el) => !el.dataset.botGroupMsgId && (el.textContent?.includes('joined') || el.textContent?.includes('External guest arrived')),
      );
      expect(unnumberedJoinDividers).toHaveLength(3);
    });
  });

  it('clears quote, draft text, and slowmode cooldown when switching accounts on the same group', async () => {
    const demo = createDemoBotGroups('default', () => undefined);
    onTestFinished(() => demo.dispose());
    vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline-test'));
    const baseRes = demo.handleGet('runner-studio', {
      client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE], locale: 'en' },
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    })!;
    const baseData = baseRes.blocks[0]!.data as unknown as BotGroupRemoteChatData;
    const slowData: BotGroupRemoteChatData = {
      ...baseData,
      supportsSlowmode: true,
      slowmodeSeconds: 30,
      members: baseData.members.map((m) => (m.isSelf ? { ...m, role: 'member' as const } : m)),
      messages: baseData.messages.map((m) => ({ ...m, isSelf: false })),
    };
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ...baseRes,
      blocks: [{ ...baseRes.blocks[0]!, data: slowData }],
    } as unknown as typeof baseRes);
    vi.spyOn(api, 'remoteResourceInvoke').mockResolvedValue({ effects: [] });

    const renderScope = async (scope: string) => {
      act(() => {
        root.render(
          <I18nProvider>
            <BotGroupChatView
              authenticated
              accountScope={scope}
              groupId={DEMO_HOUSEHOLD_GROUP_ID}
              unifiedGroup={null}
              buddies={[]}
              runners={[makeRunner()]}
              sendMode="enter"
              isMobile={false}
            />
          </I18nProvider>,
        );
      });
      await flushUi(6);
    };

    await renderScope('account-a');
    const textarea = () => container.querySelector<HTMLTextAreaElement>('textarea.nara-bg-textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea(),
        'First send',
      );
      textarea().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushUi(2);
    act(() => {
      textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flushUi(4);
    expect(container.querySelector('.nara-bg-slowmode-pill')).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('button.nara-bg-msg-action-btn')!.click());
    expect(container.querySelector('.nara-bg-composer-quote')).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea(),
        'Unsent draft for A',
      );
      textarea().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushUi(2);
    expect(textarea().value).toBe('Unsent draft for A');

    await renderScope('account-b');
    expect(textarea().value).toBe('');
    expect(container.querySelector('.nara-bg-composer-quote')).toBeNull();
    expect(container.querySelector('.nara-bg-slowmode-pill')).toBeNull();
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
