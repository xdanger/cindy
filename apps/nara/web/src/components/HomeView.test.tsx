// @vitest-environment jsdom
// Basis: Home shows what needs the user, what is running and what is next, with a composer slot.
// Coverage gap: Home had no component test, and its sections decide what the user sees first.
// Minimal failing input: a waiting task must outrank a finished one and never repeat under Running.
// Tier: unit
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { RunnerDevice, UnifiedThread } from '../types';
import { HomeView } from './HomeView';

function thread(id: string, overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: `mac::${id}`,
    sessionId: id,
    title: id,
    executorId: 'mac',
    executorName: 'Mac',
    executorOnline: true,
    preview: `${id} preview`,
    status: 'active',
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    projectName: 'cindy',
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as UnifiedThread;
}

const DEVICE = {
  deviceId: 'mac',
  name: 'Mac',
  platform: 'darwin',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  linked: true,
  rttMs: 10,
} as RunnerDevice;

describe('HomeView', () => {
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

  function render(props: Partial<ComponentProps<typeof HomeView>> = {}) {
    const handlers = {
      onNewThread: vi.fn(),
      onOpenThread: vi.fn(),
      onOpenSchedule: vi.fn(),
      onOpenAutomations: vi.fn(),
      onOpenRunners: vi.fn(),
    };
    const composerSlotRef = { current: null as HTMLDivElement | null };
    act(() =>
      root.render(
        <I18nProvider>
          <HomeView
            threads={[]}
            schedules={[]}
            runners={[DEVICE]}
            onlineRunnerCount={1}
            composerSlotRef={composerSlotRef}
            canCreateThread
            buddies={[]}
            {...handlers}
            {...props}
          />
        </I18nProvider>,
      ),
    );
    return { ...handlers, composerSlotRef };
  }

  const cards = (section: string) =>
    [...container.querySelectorAll(`[aria-label="${section}"] .nara-desk-card-title`)].map(
      (node) => node.textContent,
    );

  it('ranks waiting before errors and finished tasks, and keeps Recent out of the way', () => {
    const { onOpenThread } = render({
      threads: [
        thread('finished', { needsYou: true, updatedAt: 9_000 }),
        thread('broken', { needsYou: true, hasError: true, updatedAt: 8_000 }),
        thread('waiting', { needsYou: true, running: true, waitingOn: 'user', updatedAt: 1_500 }),
        thread('working', { running: true }),
        thread('quiet'),
        thread('gone', { status: 'archived', needsYou: true }),
      ],
    });
    expect(cards('Need you')).toEqual(['waiting', 'broken', 'finished']);
    expect(cards('Running')).toEqual(['working']);
    expect(cards('Recent')).toEqual([]);

    act(() => container.querySelector<HTMLElement>('.nara-desk-card')!.click());
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'waiting' }));
  });

  it('falls back to recent tasks when nothing needs attention', () => {
    render({ threads: [thread('older'), thread('newer', { updatedAt: 5_000 })] });
    expect(cards('Recent')).toEqual(['newer', 'older']);
  });

  it('offers a composer slot only while a device can take the task', () => {
    expect(render().composerSlotRef.current).not.toBeNull();
    const offline = render({ canCreateThread: false, onlineRunnerCount: 0 });
    expect(offline.composerSlotRef.current).toBeNull();
    act(() => container.querySelector<HTMLElement>('.nara-pill-secondary')!.click());
    expect(offline.onOpenRunners).toHaveBeenCalledOnce();
  });
});
