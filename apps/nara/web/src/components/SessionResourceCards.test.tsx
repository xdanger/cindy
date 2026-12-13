// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import type { NaraRuntimeEvent } from '../api';
import { I18nProvider } from '../i18n';
import { NaraLinkNavigationProvider } from './NaraLink';
import { SessionResourceCards } from './SessionResourceCards';
import { useSessionResourceCards } from '../useSessionResourceCards';

const mocks = vi.hoisted(() => {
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
  const listeners = new Set<(event: NaraRuntimeEvent) => void>();
  return {
    listeners,
    remoteResourceManifest: vi.fn(),
    remoteResourceGet: vi.fn(),
    remoteResourceInvoke: vi.fn(),
    subscribeEvents: vi.fn((listener: (event: NaraRuntimeEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    emit: (event: NaraRuntimeEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
});

vi.mock('../api', () => ({
  api: {
    remoteResourceManifest: mocks.remoteResourceManifest,
    remoteResourceGet: mocks.remoteResourceGet,
    remoteResourceInvoke: mocks.remoteResourceInvoke,
    subscribeEvents: mocks.subscribeEvents,
  },
}));

function makeResource(overrides?: Partial<Record<string, unknown>>) {
  return {
    ref: { collectionId: 'make-col', kind: 'make-session', id: 'sess-1' },
    revision: 'rev-1',
    display: {
      title: 'Preview workspace',
      subtitle: 'Ready to inspect',
      status: { label: 'Ready', tone: 'positive' },
    },
    blocks: [
      {
        id: 'controls',
        primitive: 'session-controls',
        fallbackMarkdown: 'Preview workspace\n\nBranch ready on runner.',
        data: { input: 'available', busy: false },
      },
    ],
    links: [
      {
        rel: 'related',
        label: 'Open build thread',
        target: { kind: 'session', sessionId: 'sess-build' },
      },
    ],
    actions: [
      { id: 'restart', label: 'Restart preview', tone: 'primary' },
      {
        id: 'reset',
        label: 'Reset branch',
        tone: 'destructive',
        confirmation: {
          title: 'Reset preview branch?',
          body: 'Discards local tweaks.',
          confirmLabel: 'Confirm reset',
        },
      },
    ],
    ...overrides,
  };
}

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

function Harness({
  deviceId = 'dev-1',
  sessionId = 'sess-1',
  source = 'cindy-make',
  connected = true,
  active = true,
  readOnly = false,
  running = false,
  onNavigate,
  onToast,
}: {
  deviceId?: string;
  sessionId?: string;
  source?: string;
  connected?: boolean;
  active?: boolean;
  readOnly?: boolean;
  running?: boolean;
  onNavigate?: (target: unknown) => void;
  onToast?: (msg: string) => void;
}) {
  const inner = (
    <InnerHarness
      deviceId={deviceId}
      sessionId={sessionId}
      source={source}
      connected={connected}
      active={active}
      readOnly={readOnly}
      running={running}
      onToast={onToast}
    />
  );
  return (
    <I18nProvider>
      <NaraLinkNavigationProvider onNavigate={onNavigate ?? (() => undefined)}>
        {inner}
      </NaraLinkNavigationProvider>
    </I18nProvider>
  );
}

function InnerHarness(props: {
  deviceId?: string;
  sessionId?: string;
  source?: string;
  connected: boolean;
  active: boolean;
  readOnly: boolean;
  running: boolean;
  onToast?: (msg: string) => void;
}) {
  const state = useSessionResourceCards(props);
  return (
    <>
      <span data-testid="blocked" hidden>
        {state.blocked ? 'yes' : 'no'}
      </span>
      <SessionResourceCards state={state} />
    </>
  );
}

function mount(node: ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  activeContainer = container;
  activeRoot = createRoot(container);
  act(() => activeRoot!.render(node));
  return container;
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listeners.clear();
  mocks.remoteResourceManifest.mockResolvedValue({
    protocolVersion: 1,
    collections: [
      { id: 'teammates', resourceKind: 'teammate', placement: 'sidebar' },
      { id: 'make-col', resourceKind: 'make-session', placement: 'session:cindy-make' },
    ],
  });
  mocks.remoteResourceGet.mockResolvedValue(makeResource());
  mocks.remoteResourceInvoke.mockResolvedValue({ result: { ok: true }, effects: [] });
});

afterEach(() => {
  act(() => activeRoot?.unmount());
  activeRoot = null;
  activeContainer?.remove();
  activeContainer = null;
  vi.useRealTimers();
});

describe('SessionResourceCards', () => {
  it('filters manifest by session placement, renders card without manual refresh button, and navigates session links', async () => {
    const onNavigate = vi.fn();
    const container = mount(<Harness onNavigate={onNavigate} />);
    await flushMicrotasks();

    expect(container.textContent).toContain('Preview workspace');
    expect(container.textContent).toContain('Branch ready on runner.');
    expect(container.textContent).not.toContain('Refresh');

    const buttons = [...container.querySelectorAll('button')];
    const linkBtn = buttons.find((b) => b.textContent?.includes('Open build thread'));
    expect(linkBtn).toBeTruthy();
    act(() => linkBtn!.click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate.mock.calls[0]?.[0]).toMatchObject({
      route: { kind: 'threads', threadId: 'dev-1::sess-build' },
    });
  });

  it('invokes direct actions and handles inline confirmation flow', async () => {
    vi.useFakeTimers();
    const onToast = vi.fn();
    mocks.remoteResourceInvoke.mockResolvedValue({
      result: { ok: true },
      effects: [{ kind: 'toast', message: 'Preview restarted' }],
    });
    const container = mount(<Harness onToast={onToast} />);
    await flushMicrotasks();

    const restartBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Restart preview'),
    );
    await act(async () => {
      restartBtn!.click();
      await Promise.resolve();
    });
    expect(mocks.remoteResourceInvoke).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({ collectionId: 'make-col', actionId: 'restart' }),
    );
    expect(onToast).toHaveBeenCalledWith('Preview restarted', 'info');

    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });

    mocks.remoteResourceInvoke.mockClear();
    const resetBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Reset branch'),
    );
    act(() => resetBtn!.click());
    expect(container.textContent).toContain('Reset preview branch?');
    expect(mocks.remoteResourceInvoke).not.toHaveBeenCalled();

    const confirmBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Confirm reset'),
    );
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    expect(mocks.remoteResourceInvoke).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({ collectionId: 'make-col', actionId: 'reset' }),
    );
  });

  it('pauses offline, recovers silently on reconnect, and refreshes on REMOTE_RESOURCE_CHANGED_CHANNEL push', async () => {
    vi.useFakeTimers();
    const container = mount(<Harness connected={false} />);
    await flushMicrotasks();
    expect(container.textContent).toContain('Computer offline');
    expect(mocks.remoteResourceManifest).not.toHaveBeenCalled();

    act(() => activeRoot!.render(<Harness connected={true} />));
    await flushMicrotasks();
    expect(container.textContent).toContain('Preview workspace');
    expect(mocks.remoteResourceGet).toHaveBeenCalledTimes(1);

    mocks.remoteResourceGet.mockResolvedValueOnce(
      makeResource({
        revision: 'rev-2',
        display: { title: 'Preview updated', status: { label: 'Updated', tone: 'positive' } },
      }),
    );
    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: {
            collectionId: 'make-col',
            resourceRefs: [{ collectionId: 'make-col', kind: 'make-session', id: 'sess-1' }],
          },
        },
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Preview updated');
  });

  it('invalidates open confirmation when resource changes underneath and recovers from partial collection failure', async () => {
    vi.useFakeTimers();
    mocks.remoteResourceManifest.mockResolvedValue({
      protocolVersion: 1,
      collections: [
        { id: 'make-col', resourceKind: 'make-session', placement: 'session:cindy-make' },
        { id: 'make-col-2', resourceKind: 'make-extra', placement: 'session:cindy-make' },
      ],
    });
    mocks.remoteResourceGet.mockImplementation(async (_dev: string, req: { ref: { collectionId: string } }) => {
      if (req.ref.collectionId === 'make-col-2') throw new Error('temporary failure');
      return makeResource();
    });

    const container = mount(<Harness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('Unable to sync session state');
    const restartBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Restart preview'),
    );
    expect(restartBtn?.disabled).toBe(true);

    mocks.remoteResourceManifest.mockResolvedValue({
      protocolVersion: 1,
      collections: [{ id: 'make-col', resourceKind: 'make-session', placement: 'session:cindy-make' }],
    });
    mocks.remoteResourceGet.mockResolvedValue(makeResource());
    act(() => activeRoot!.render(<Harness sessionId="sess-2" />));
    mocks.remoteResourceGet.mockResolvedValue(
      makeResource({ ref: { collectionId: 'make-col', kind: 'make-session', id: 'sess-2' } }),
    );
    await flushMicrotasks();

    const resetBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Reset branch'),
    );
    act(() => resetBtn!.click());
    expect(container.textContent).toContain('Reset preview branch?');

    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: {
            collectionId: 'make-col',
            resourceRefs: [{ collectionId: 'make-col', kind: 'make-session', id: 'sess-2' }],
          },
        },
      });
    });
    expect(container.textContent).not.toContain('Reset preview branch?');
  });

  it('hides cleanly without error when channel is not allowed', async () => {
    mocks.remoteResourceManifest.mockRejectedValue(
      Object.assign(new Error('[CHANNEL_NOT_ALLOWED]'), { code: 'CHANNEL_NOT_ALLOWED' }),
    );
    const container = mount(<Harness />);
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="session-resource-cards"]')).toBeNull();
  });

  it('accepts empty display.subtitle without failing or blocking input', async () => {
    mocks.remoteResourceGet.mockResolvedValue(
      makeResource({
        display: {
          title: 'Preview workspace',
          subtitle: '',
          status: { label: 'Running', tone: 'positive' },
        },
        blocks: [
          {
            id: 'controls',
            primitive: 'session-controls',
            fallbackMarkdown: '',
            data: { input: 'available', busy: false },
          },
        ],
      }),
    );
    const container = mount(<Harness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('Preview workspace');
    expect(container.textContent).not.toContain('Unable to sync');
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
  });

  it('retries failed initial manifest discovery silently on poll without navigation', async () => {
    vi.useFakeTimers();
    mocks.remoteResourceManifest
      .mockRejectedValueOnce(new Error('transport timeout'))
      .mockResolvedValueOnce({
        protocolVersion: 1,
        collections: [{ id: 'make-col', resourceKind: 'make-session', placement: 'session:cindy-make' }],
      });
    const container = mount(<Harness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('Unable to sync session state');
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(5_200);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Preview workspace');
    expect(container.textContent).not.toContain('Unable to sync');
  });

  it('does not poll after discovering an empty matching collection list', async () => {
    vi.useFakeTimers();
    mocks.remoteResourceManifest.mockResolvedValue({
      protocolVersion: 1,
      collections: [],
    });
    mount(<Harness />);
    await flushMicrotasks();
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(10_500);
      await Promise.resolve();
    });
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);
  });

  it('clears pendingConfirm permanently when refreshed resource changes revision even with identical actions', async () => {
    vi.useFakeTimers();
    const container = mount(<Harness />);
    await flushMicrotasks();

    const resetBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Reset branch'),
    );
    act(() => resetBtn!.click());
    expect(container.textContent).toContain('Reset preview branch?');

    mocks.remoteResourceGet.mockResolvedValueOnce(makeResource({ revision: 'rev-2' }));
    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: {
            collectionId: 'make-col',
            resourceRefs: [{ collectionId: 'make-col', kind: 'make-session', id: 'sess-1' }],
          },
        },
      });
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Reset preview branch?');
  });

  it('never blocks ordinary non-cindy-make chats before discovery, offline, or when manifest fails', async () => {
    let resolveManifest!: (value: unknown) => void;
    mocks.remoteResourceManifest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveManifest = resolve;
        }),
    );

    const container = mount(<Harness source="desktop" connected={true} />);
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(container.querySelector('[data-testid="session-resource-cards"]')).toBeNull();

    await act(async () => {
      resolveManifest({ protocolVersion: 1, collections: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');

    mocks.remoteResourceManifest.mockRejectedValueOnce(new Error('transport timeout'));
    act(() => activeRoot!.render(<Harness sessionId="sess-sched" source="scheduler" connected={true} />));
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(container.querySelector('[data-testid="session-resource-cards"]')).toBeNull();

    act(() => activeRoot!.render(<Harness sessionId="sess-off" source="desktop" connected={false} />));
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(container.querySelector('[data-testid="session-resource-cards"]')).toBeNull();
  });

  it('activates blocking for non-cindy-make sources immediately after manifest discovers a matching collection', async () => {
    let resolveManifest!: (value: unknown) => void;
    let resolveGet!: (value: unknown) => void;
    mocks.remoteResourceManifest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveManifest = resolve;
        }),
    );
    mocks.remoteResourceGet.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve;
        }),
    );

    const container = mount(<Harness sessionId="sess-custom" source="custom-plugin" connected={true} />);
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');

    await act(async () => {
      resolveManifest({
        protocolVersion: 1,
        collections: [
          { id: 'custom-col', resourceKind: 'custom-session', placement: 'session:custom-plugin' },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('yes');

    await act(async () => {
      resolveGet(
        makeResource({
          ref: { collectionId: 'custom-col', kind: 'custom-session', id: 'sess-custom' },
          blocks: [
            {
              id: 'controls',
              primitive: 'session-controls',
              fallbackMarkdown: 'Ready to inspect.',
              data: { input: 'available', busy: false },
            },
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(container.textContent).toContain('Ready to inspect.');
  });

  it('does not abort, block, or re-fetch manifest/cards when running toggles while still updating on push and session switch', async () => {
    vi.useFakeTimers();
    const container = mount(<Harness running={false} />);
    await flushMicrotasks();

    expect(container.textContent).toContain('Preview workspace');
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);
    expect(mocks.remoteResourceGet).toHaveBeenCalledTimes(1);

    act(() => activeRoot!.render(<Harness running={true} />));
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);
    expect(mocks.remoteResourceGet).toHaveBeenCalledTimes(1);

    act(() => activeRoot!.render(<Harness running={false} />));
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="blocked"]')?.textContent).toBe('no');
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);
    expect(mocks.remoteResourceGet).toHaveBeenCalledTimes(1);

    mocks.remoteResourceGet.mockResolvedValueOnce(
      makeResource({
        revision: 'rev-live',
        display: { title: 'Live updated', status: { label: 'Ready', tone: 'positive' } },
      }),
    );
    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: {
            collectionId: 'make-col',
            resourceRefs: [{ collectionId: 'make-col', kind: 'make-session', id: 'sess-1' }],
          },
        },
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Live updated');
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(1);
    expect(mocks.remoteResourceGet).toHaveBeenCalledTimes(2);

    mocks.remoteResourceGet.mockResolvedValueOnce(
      makeResource({
        ref: { collectionId: 'make-col', kind: 'make-session', id: 'sess-next' },
        display: { title: 'Next session card', status: { label: 'Ready', tone: 'positive' } },
      }),
    );
    act(() => activeRoot!.render(<Harness sessionId="sess-next" running={false} />));
    await flushMicrotasks();
    expect(container.textContent).toContain('Next session card');
    expect(mocks.remoteResourceManifest).toHaveBeenCalledTimes(2);
    expect(mocks.remoteResourceGet).toHaveBeenCalledTimes(3);
  });
});
