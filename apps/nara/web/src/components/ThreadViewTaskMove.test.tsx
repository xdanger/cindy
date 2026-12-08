// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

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
import { ThreadView } from './ThreadView';
import { EMPTY_STREAMING } from '../streamingReconcile';
import { formatNaraUrl } from '../router';
import type { PendingInteractionEntry, RawMessage, RunnerDevice, ThreadTaskMove, UnifiedThread } from '../types';

const THREAD: UnifiedThread = {
  id: 'dev-1::sess-1',
  sessionId: 'sess-1',
  executorId: 'dev-1',
  executorName: 'Laptop',
  executorOnline: true,
  title: 'Moved thread',
  preview: null,
  workingDir: '/work/cindy',
  projectDir: '/work/cindy',
  projectName: 'cindy',
  agentKind: 'cc',
  model: 'opus',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

const STUDIO: RunnerDevice = {
  deviceId: 'dev-2',
  name: 'Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '0.20.0',
  lastSeenAt: 1_000,
  transport: 'agent-net',
  path: null,
  rttMs: null,
  linked: true,
  isSelf: false,
};

const PENDING_QUESTION: PendingInteractionEntry = {
  requestId: 'req-1',
  request: {
    requestId: 'req-1',
    kind: 'ask_user',
    questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
  },
} as unknown as PendingInteractionEntry;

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

function mount(taskMove: ThreadTaskMove | null, opts?: { messages?: RawMessage[]; knownDevices?: RunnerDevice[] }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  activeContainer = container;
  const root = createRoot(container);
  activeRoot = root;
  const onSend = vi.fn(async () => undefined);
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ThreadView
          activeThread={{ ...THREAD, taskMove }}
          featureTabs={[]}
          activeTabId="chat"
          messages={opts?.messages ?? []}
          streaming={EMPTY_STREAMING}
          pendingInteractions={[PENDING_QUESTION]}
          inTurn={false}
          loadingMessages={false}
          knownDevices={opts?.knownDevices ?? [STUDIO]}
          shortcuts={{ sendMessage: 'Enter', closeTab: 'Mod+W' }}
          onSelectTab={() => undefined}
          onCloseTab={() => undefined}
          onSend={onSend}
          onAbort={async () => undefined}
          onResolveInteraction={async () => undefined}
          onArchiveToggle={async () => undefined}
        />
      </I18nProvider>,
    );
  });
  return { container, onSend };
}

function composerBox(container: HTMLElement) {
  return container.querySelector<HTMLElement>('.nara-composer-box');
}

describe('ThreadView task moved to another computer', () => {
  it('keeps a task that never moved writable', () => {
    const { container } = mount(null);
    expect(container.querySelector('.nara-task-move-notice')).toBeNull();
    expect(composerBox(container)?.classList.contains('is-task-moved')).toBe(false);
    expect(container.querySelector('.nara-interactions-wrap')).not.toBeNull();
  });

  it('replaces the composer with a read-only notice linking to the destination thread', () => {
    const { container } = mount({ state: 'moved', deviceId: 'dev-2', deviceName: 'Studio', sessionId: 'sess-9' });
    const notice = container.querySelector('.nara-task-move-notice');
    expect(notice?.textContent).toContain('Continues on Studio');
    expect(notice?.classList.contains('is-moving')).toBe(false);
    const link = notice?.querySelector<HTMLAnchorElement>('a');
    expect(link?.getAttribute('href')).toBe(
      formatNaraUrl({ kind: 'threads', statusMode: 'active', threadId: 'dev-2::sess-9' }),
    );
    expect(link?.getAttribute('aria-label')).toBe('Open on Studio');
    expect(composerBox(container)?.classList.contains('is-task-moved')).toBe(true);
    expect(container.querySelector('.nara-interactions-wrap')).toBeNull();
  });

  it('shows the notice without a link when the destination computer is unknown here', () => {
    const { container } = mount(
      { state: 'moved', deviceId: 'dev-unknown', deviceName: null, sessionId: 'sess-9' },
      { knownDevices: [] },
    );
    const notice = container.querySelector('.nara-task-move-notice');
    expect(notice?.textContent).toContain('Continues on another computer');
    expect(notice?.querySelector('a')).toBeNull();
    expect(composerBox(container)?.classList.contains('is-task-moved')).toBe(true);
  });

  it('shows a quiet in-progress notice while the move is underway', () => {
    const { container } = mount({ state: 'moving', deviceId: 'dev-2', deviceName: 'Studio', sessionId: 'sess-9' });
    const notice = container.querySelector('.nara-task-move-notice');
    expect(notice?.classList.contains('is-moving')).toBe(true);
    expect(notice?.textContent).toContain('Moving to Studio');
    expect(notice?.querySelector('a')).toBeNull();
    expect(composerBox(container)?.classList.contains('is-task-moved')).toBe(true);
  });

  it('renders the move divider in the transcript', () => {
    const { container } = mount(null, {
      messages: [
        {
          id: 'move',
          role: 'assistant',
          content: '',
          agentMeta: { taskMove: { direction: 'in', from: 'Laptop', to: 'Studio', model: { from: 'opus', to: 'sonnet' } } },
        },
      ],
    });
    const divider = container.querySelector('.nara-task-move-divider');
    expect(divider?.getAttribute('role')).toBe('separator');
    expect(divider?.getAttribute('aria-label')).toBe('Moved from Laptop to Studio');
    expect(divider?.querySelector('.nara-task-move-divider-label')?.textContent).toBe('Moved from Laptop to Studio');
    expect(divider?.querySelector('button')).toBeNull();
    expect([...(divider?.querySelectorAll('.nara-task-move-divider-device') ?? [])].map((node) => node.textContent)).toEqual([
      'Laptop',
      'Studio',
    ]);
    expect(divider?.textContent).toContain('opus isn’t available here, so it continues on sonnet');
  });

  it('renders engine, model and context dividers and a fallback notice on the sent message', () => {
    const route = { agentKind: 'pi', model: 'qwen', providerId: 'xd', agentDeviceId: null };
    const { container } = mount(null, {
      messages: [
        {
          id: 'sw',
          clientId: 'switch-1',
          role: 'agent_switch',
          content: { fromAgentKind: 'claude-code', toAgentKind: 'pi', toModel: 'qwen' },
        },
        {
          id: 'u1',
          role: 'user',
          content: 'Go on',
          agentMeta: { dispatchRoute: { ...route, selected: { ...route, model: 'kimi' } } },
        },
        { id: 'mc', role: 'assistant', content: '', agentMeta: { modelChange: { fromModel: 'qwen', toModel: 'kimi', modelOnly: true } } },
        { id: 'cr', role: 'assistant', content: '', agentMeta: { contextRebuild: { reason: 'context-overflow' } } },
      ],
    });
    expect([...container.querySelectorAll('.nara-route-divider')].map((node) => node.getAttribute('aria-label'))).toEqual([
      'Switched from Claude Code to Pi · qwen',
      'qwen → kimi',
      'Context reorganized, continuing',
    ]);
    expect(container.textContent).not.toContain('fromAgentKind');
    expect(container.querySelector('.nara-route-divider')?.getAttribute('data-message-client-id')).toBe('switch-1');
    const userRow = container.querySelector('.nara-msg-user-row');
    expect(userRow?.querySelector('.nara-dispatch-notice')?.textContent).toBe(
      'This message uses Pi · xd · qwen; Pi · xd · kimi is not ready.',
    );
  });

  it('shows the whole move label when the truncated line is pressed', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('nara-task-move-divider-device') ? 120 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('nara-task-move-divider-device') ? 60 : 0;
    });
    const { container } = mount(null, {
      messages: [
        {
          id: 'move',
          role: 'assistant',
          content: '',
          agentMeta: { taskMove: { direction: 'in', from: 'MacBook Pro · Studio', to: 'Linux Build Box' } },
        },
      ],
    });
    const label = container.querySelector<HTMLButtonElement>('button.nara-task-move-divider-label');
    expect(label?.getAttribute('title')).toBe('Moved from MacBook Pro · Studio to Linux Build Box');
    expect(container.querySelector('.nara-task-move-divider')?.getAttribute('role')).toBeNull();
    expect(label?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      label!.click();
    });
    expect(label?.getAttribute('aria-expanded')).toBe('true');
    expect(label?.classList.contains('is-expanded')).toBe(true);
    expect(label?.textContent).toBe('Moved from MacBook Pro · Studio to Linux Build Box');
  });
});
