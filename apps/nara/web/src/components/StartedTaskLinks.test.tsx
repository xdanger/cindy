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

import { I18nProvider } from '../i18n';
import { ArchivedThreadLookupContext, BuddyLookupContext, KnownThreadLookupContext } from '../messageLinks';
import type { StartedTask } from '../startedTaskReceipt';
import { buildTranscriptItems, type TranscriptItem } from '../transcriptModel';
import type { BuddyProfile, UnifiedThread } from '../types';
import { StartedTaskLinks } from './StartedTaskLinks';
import { TranscriptItemRow } from './thread/TranscriptItemRow';

const task = (patch: Partial<StartedTask> = {}): StartedTask => ({
  sessionId: 'sess-b',
  deviceId: null,
  taskLink: null,
  title: 'From receipt',
  created: false,
  ...patch,
});

const thread = (patch: Partial<UnifiedThread> = {}): UnifiedThread =>
  ({
    id: 'dev-mac::sess-b',
    sessionId: 'sess-b',
    executorId: 'dev-mac',
    executorOnline: true,
    title: 'Live title',
    status: 'active',
    running: false,
    needsYou: false,
    ...patch,
  }) as UnifiedThread;

describe('Threads a reply handed work to', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(
    tasks: StartedTask[],
    known: UnifiedThread[] = [],
    archived: string[] = [],
    executorId = 'dev-mac',
    buddies: BuddyProfile[] = [],
  ) {
    const byId = new Map(known.map((entry) => [entry.id, entry]));
    act(() => {
      root.render(
        <I18nProvider>
          <ArchivedThreadLookupContext.Provider value={(id) => archived.includes(id)}>
            <BuddyLookupContext.Provider value={buddies}>
              <KnownThreadLookupContext.Provider value={(id) => byId.get(id)}>
                <StartedTaskLinks tasks={tasks} executorId={executorId} />
              </KnownThreadLookupContext.Provider>
            </BuddyLookupContext.Provider>
          </ArchivedThreadLookupContext.Provider>
        </I18nProvider>,
      );
    });
  }

  const rows = () =>
    [...container.querySelectorAll('.nara-started-task')].map((row) => ({
      text: row.textContent,
      href: row.querySelector('a')?.getAttribute('href') ?? null,
      status: row.querySelector('.nara-started-task-icon')?.getAttribute('aria-label') ?? null,
    }));

  it('links a loaded thread by its live title and state', () => {
    render([task()], [thread({ running: true })]);
    expect(rows()).toEqual([{ text: 'Handed toLive title', href: '/threads/dev-mac/sess-b', status: 'Running' }]);
  });

  it('prefers the active online buddy host for migrated canonical session links', () => {
    const buddies: BuddyProfile[] = [
      {
        id: 'old-mac::tap',
        botId: 'tap',
        executorId: 'old-mac',
        executorName: 'Old Mac',
        executorOnline: false,
        name: 'Tap',
        description: null,
        avatar: null,
        avatarColor: null,
        status: 'active',
        canonicalSessionId: 'sess-b',
        canonicalThreadId: 'old-mac::sess-b',
        sessionIds: ['sess-b'],
        lastActivityAt: 100,
        running: false,
        needsYou: false,
      },
      {
        id: 'new-mini::tap',
        botId: 'tap',
        executorId: 'new-mini',
        executorName: 'New Mini',
        executorOnline: true,
        name: 'Tap',
        description: null,
        avatar: null,
        avatarColor: null,
        status: 'active',
        canonicalSessionId: 'sess-b',
        canonicalThreadId: 'new-mini::sess-b',
        sessionIds: ['sess-b'],
        lastActivityAt: 200,
        running: false,
        needsYou: false,
      },
    ];
    render(
      [task({ deviceId: 'old-mac', taskLink: 'cindy://session/sess-b?device=old-mac' })],
      [
        thread({ id: 'old-mac::sess-b', executorId: 'old-mac', executorOnline: false, title: 'Stale title' }),
        thread({ id: 'new-mini::sess-b', executorId: 'new-mini', executorOnline: true, running: true, title: 'Active title' }),
      ],
      [],
      'old-mac',
      buddies,
    );
    expect(rows()).toEqual([
      { text: 'Handed toActive title', href: '/threads/new-mini/sess-b', status: 'Running' },
    ]);
  });

  it('keeps following the thread as its state and its device come and go', () => {
    render([task()], [thread({ needsYou: true, running: true })]);
    expect(rows()[0]?.status).toBe('Waiting for you');
    render([task()], [thread({ executorOnline: false, running: true })]);
    expect(rows()[0]?.status).toBeNull();
    render([task()], [thread({})]);
    expect(rows()[0]?.status).toBe('Idle');
  });

  it('still links a thread that is not loaded yet or is gone, by the title the send returned', () => {
    render([task({ created: true }), task({ sessionId: 'sess-c', title: null })]);
    expect(rows()).toEqual([
      { text: 'StartedFrom receipt', href: '/threads/dev-mac/sess-b', status: null },
      { text: 'Handed toUntitled thread', href: '/threads/dev-mac/sess-c', status: null },
    ]);
  });

  it('opens an archived thread in the archive without claiming a state', () => {
    render([task()], [thread({ running: true })], ['dev-mac::sess-b']);
    expect(rows()[0]).toMatchObject({ href: '/threads/dev-mac/sess-b?archived=1', status: null });
  });

  it('opens a thread on another computer where it runs', () => {
    render(
      [
        task({ taskLink: 'cindy://session/sess-l?device=dev-linux' }),
        task({ sessionId: 'dev-mini::sess-m' }),
        task({ sessionId: 'sess-n', deviceId: 'dev-pi' }),
      ],
      [thread({ id: 'dev-linux::sess-l', sessionId: 'sess-l', executorId: 'dev-linux', title: 'On Linux', running: true })],
    );
    expect(rows()).toEqual([
      { text: 'Handed toOn Linux', href: '/threads/dev-linux/sess-l', status: 'Running' },
      { text: 'Handed toFrom receipt', href: '/threads/dev-mini/sess-m', status: null },
      { text: 'Handed toFrom receipt', href: '/threads/dev-pi/sess-n', status: null },
    ]);
  });

  it('shows a target it cannot address as text', () => {
    render([task({ sessionId: 'dev-mac::' })]);
    expect(rows()).toEqual([{ text: 'Handed toFrom receipt', href: null, status: null }]);
  });

  it('sits under the reply text, above its actions', () => {
    const item = buildTranscriptItems([
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Handed off.', createdAt: 1_000 },
    ])[0] as Extract<TranscriptItem, { kind: 'assistant' }>;
    act(() => {
      root.render(
        <I18nProvider>
          <TranscriptItemRow
            item={item}
            executorId="dev-mac"
            executorOnline
            visible
            showActionBar
            onPreviewImage={() => {}}
            startedTasks={[task()]}
          />
        </I18nProvider>,
      );
    });
    const reply = container.querySelector('.nara-msg-assistant');
    const children = [...(reply?.children ?? [])].map((child) => child.className);
    const links = children.findIndex((name) => name.includes('nara-started-tasks'));
    expect(links).toBeGreaterThan(0);
    expect(children.findIndex((name) => name.includes('nara-msg-action'))).toBeGreaterThan(links);
  });
});
