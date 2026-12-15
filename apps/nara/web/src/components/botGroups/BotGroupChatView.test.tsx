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
import { DEMO_HOUSEHOLD_GROUP_ID, createDemoBotGroups } from '../../dev/demoBotGroups';
import { I18nProvider } from '../../i18n';
import {
  botGroupResourceRef,
  buildUnifiedBotGroups,
  type BotGroupHostEntry,
} from '../../net/botGroups';
import type { BuddyProfile, RunnerDevice } from '../../types';
import { BuddySidebar } from '../BuddySidebar';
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

describe('BuddySidebar and BotGroupChatView', () => {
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

  it('interleaves buddies and group chats by activity and triggers group selection', () => {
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
          <BuddySidebar
            buddies={[makeBuddy('buddy:cindy', 'Cindy', now - 30_000)]}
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

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('button.nara-buddy-row'));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('household');
    expect(rows[0]?.textContent).toContain('Clara: Checked thermostat');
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
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (deviceId, req) =>
      demo.handleGet(deviceId, req),
    );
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
});
