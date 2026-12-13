// @vitest-environment jsdom
// Basis: the fold must hide a turn's finished phases until asked, yet never hide the phase a run
//   is on or the one it stopped on; live steps under a running fold carry no header of their own.
// Coverage gap: turnFold.test.ts covers which rows fold; nothing covered what the folded row puts
//   on screen in each state.
// Minimal failing input: a running fold with two finished and two current children. Collapsed, the
//   page must hold exactly the two current ones.
// Rhythm strip (2026-12-05): a cluster of ticks opens its phase and the legend's failed entry
//   leads to the failure; before, the strip was a picture and a failed step had to be hunted for.
//   Minimal failing input: a click on the second cluster of a closed fold.
//   A phase that is still reading its steps when another is asked for must not scroll the page
//   to itself afterwards. Minimal failing input: a reveal withdrawn before the read returns.
//   A phase asked for while it runs must still be open when the page lands on it; minimal failing
//   input: the phase ends before its steps are read, and the page landed on a closed header.
// Tier: unit (real component, real rows from the transcript builder)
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
import { buildTranscriptItems } from '../transcriptModel';
import { buildTranscriptRows, type WorkFoldRow } from '../turnFold';
import type { RawMessage } from '../types';
import { ActivityGroup } from './ActivityGroup';
import { TurnFold } from './TurnFold';

const T0 = Date.parse('2026-12-03T10:00:00Z');
const say = (id: string, seconds: number): RawMessage => ({
  id,
  clientId: id,
  role: 'assistant',
  content: `note ${id}`,
  createdAt: T0 + seconds * 1000,
});
const tool = (id: string, seconds: number, open = false, result: unknown = 'ok'): RawMessage[] => [
  {
    id: `${id}-use`,
    toolUseId: id,
    role: 'tool_use',
    content: { toolName: 'Bash', input: { command: `run ${id}` } },
    createdAt: T0 + seconds * 1000,
  },
  ...(open
    ? []
    : [{ id: `${id}-result`, toolUseId: id, role: 'tool_result', content: result, createdAt: T0 + seconds * 1000 + 500 }]),
];
const request: RawMessage = { id: 'u1', clientId: 'u1', role: 'user', content: 'go', createdAt: T0 };

function foldOf(messages: RawMessage[], inTurn: boolean): WorkFoldRow {
  const rows = buildTranscriptRows(buildTranscriptItems(messages, null, inTurn), inTurn);
  const fold = rows.find((row): row is WorkFoldRow => row.kind === 'work');
  if (!fold) throw new Error('fixture produced no fold');
  return fold;
}

describe('TurnFold', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onToggle = vi.fn();

  const render = (row: WorkFoldRow, expanded: boolean) =>
    act(() => {
      root.render(
        <I18nProvider>
          <TurnFold
            row={row}
            expanded={expanded}
            onToggle={onToggle}
            visible
            renderChild={(child, liveTail, reveal) => (
              <div
                data-child={child.item.key}
                data-live-tail={liveTail ? 'true' : undefined}
                data-reveal={reveal ? 'true' : undefined}
              />
            )}
            renderMedia={() => null}
          />
        </I18nProvider>,
      );
    });
  const shownChildren = () =>
    [...container.querySelectorAll<HTMLElement>('[data-child]')].map((el) => el.dataset.child);
  const header = () => container.querySelector<HTMLButtonElement>('.nara-fold-header')!;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    onToggle.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it('shows a finished turn as one line with its duration, and its process only once opened', () => {
    const fold = foldOf([request, say('a', 5), ...tool('t1', 10), say('b', 60), ...tool('t2', 70), say('answer', 125)], false);
    render(fold, false);
    expect(header().textContent).toContain('Worked for 2m 5s');
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(shownChildren()).toEqual([]);

    act(() => header().click());
    expect(onToggle).toHaveBeenCalledWith(fold.key);

    render(fold, true);
    expect(shownChildren()).toEqual(['a', 'act-t1-use', 'b', 'act-t2-use']);
  });

  it('keeps the phase a run is on in view while folded, and marks its steps as headed by the fold', () => {
    const fold = foldOf([request, say('a', 5), ...tool('t1', 10), say('b', 60), ...tool('t2', 70, true)], true);
    render(fold, false);
    // The fixture's messages are stamped hours away from this machine's clock. The header counts
    // from the saved progress (one minute), not from the gap between the two clocks.
    expect(header().textContent).toMatch(/^Working1m/);
    expect(shownChildren()).toEqual(['b', 'act-t2-use']);
    expect(container.querySelectorAll('[data-live-tail]')).toHaveLength(2);

    // Opened by the viewer, every phase shows and the current steps get their own header back.
    render(fold, true);
    expect(shownChildren()).toEqual(['a', 'act-t1-use', 'b', 'act-t2-use']);
    expect(container.querySelectorAll('[data-live-tail]')).toHaveLength(0);
  });

  it('keeps where a turn stopped in view when it ended without a reply', () => {
    const fold = foldOf([request, say('a', 5), ...tool('t1', 10), say('b', 60), ...tool('t2', 70)], false);
    render(fold, false);
    expect(header().textContent).toContain('Worked for');
    expect(shownChildren()).toEqual(['b', 'act-t2-use']);
  });

  it('opens the phase whose cluster is clicked, and leads from the legend to the phase that failed', () => {
    const fold = foldOf(
      [
        request,
        say('a', 5),
        ...tool('t1', 10),
        ...tool('t2', 12),
        say('b', 60),
        ...tool('t3', 70, false, { content: 'boom', is_error: true }),
        ...tool('t4', 72),
        say('answer', 125),
      ],
      false,
    );
    const revealed = () =>
      [...container.querySelectorAll<HTMLElement>('[data-reveal]')].map((el) => el.dataset.child);
    render(fold, false);
    const clusters = container.querySelectorAll<HTMLButtonElement>('button.nara-fold-beat-cluster');
    expect([...clusters].map((cluster) => cluster.children.length)).toEqual([2, 2]);
    expect(clusters[1]!.querySelectorAll('[data-error]')).toHaveLength(1);

    act(() => clusters[0]!.click());
    expect(onToggle).toHaveBeenCalledWith(fold.key);
    render(fold, true);
    expect(revealed()).toEqual(['act-t1-use']);

    // Opened, the first line counts the steps by kind; its failed entry goes to the failure.
    const overview = container.querySelector('.nara-fold-overview')!;
    expect(overview.textContent).toContain('4 steps');
    expect(overview.textContent).toContain('Acting 4');
    onToggle.mockReset();
    act(() => overview.querySelector<HTMLButtonElement>('button')!.click());
    expect(revealed()).toEqual(['act-t3-use']);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('lands on a phase only while it is still the one asked for', async () => {
    vi.useFakeTimers();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      const loads: Array<(result: { messages: RawMessage[]; complete: boolean }) => void> = [];
      const onLoad = vi.fn(
        () => new Promise<{ messages: RawMessage[]; complete: boolean }>((resolve) => void loads.push(resolve)),
      );
      const summary = {
        key: 'h1',
        firstMessageId: 't1-use',
        lastMessageId: 't1-result',
        startedAtMs: T0,
        endedAtMs: T0 + 1000,
        isStreaming: false,
        messageCount: 2,
        toolCount: 1,
        revision: 'r1',
      };
      const done = vi.fn();
      const renderGroup = (reveal?: { nonce: number; done: () => void }) =>
        act(() => {
          root.render(
            <I18nProvider>
              <ActivityGroup
                steps={[]}
                running={false}
                deferredWork={{ key: 'h1', summary }}
                onLoadWorkDetails={onLoad}
                reveal={reveal}
              />
            </I18nProvider>,
          );
        });
      // Asked for, the phase opens and starts reading its steps.
      renderGroup({ nonce: 1, done });
      expect(onLoad).toHaveBeenCalledTimes(1);
      // Another phase is asked for before the read returns: this one must not pull the page back.
      renderGroup();
      await act(async () => {
        loads[0]!({ messages: tool('t1', 10), complete: true });
        await Promise.resolve();
      });
      act(() => void vi.advanceTimersByTime(1000));
      expect(container.querySelectorAll('.nara-activity-item')).toHaveLength(1);
      expect(scrolled).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
      // Asked for again, with its steps already read, it lands once and says so.
      renderGroup({ nonce: 2, done });
      act(() => void vi.advanceTimersByTime(1000));
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      vi.useRealTimers();
    }
  });

  it('keeps a phase open until the page has landed on it, even if the phase ends meanwhile', async () => {
    vi.useFakeTimers();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      let load!: (result: { messages: RawMessage[]; complete: boolean }) => void;
      const onLoad = vi.fn(() => new Promise<{ messages: RawMessage[]; complete: boolean }>((resolve) => void (load = resolve)));
      const summary = {
        key: 'h1',
        firstMessageId: 't1-use',
        lastMessageId: 't1-result',
        startedAtMs: T0,
        endedAtMs: T0 + 1000,
        isStreaming: true,
        messageCount: 2,
        toolCount: 1,
        revision: 'r1',
      };
      const done = vi.fn();
      const renderGroup = (running: boolean) =>
        act(() => {
          root.render(
            <I18nProvider>
              <ActivityGroup
                steps={[]}
                running={running}
                deferredWork={{ key: 'h1', summary }}
                onLoadWorkDetails={onLoad}
                reveal={{ nonce: 1, done }}
              />
            </I18nProvider>,
          );
        });
      renderGroup(true);
      // The phase ends while its steps are still being read: a finished group closes itself, but
      // not one the strip was asked to show.
      renderGroup(false);
      await act(async () => {
        load({ messages: tool('t1', 10, false, { content: 'boom', is_error: true }), complete: true });
        await Promise.resolve();
      });
      act(() => void vi.advanceTimersByTime(1000));
      expect(container.querySelectorAll('[data-step-state="error"]')).toHaveLength(1);
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      vi.useRealTimers();
    }
  });

  it('draws live steps without their own header only while they run', () => {
    const steps = buildTranscriptItems([request, ...tool('t1', 10, true)], null, true).flatMap((item) =>
      item.kind === 'activity' ? item.steps : [],
    );
    const renderGroup = (running: boolean) =>
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup steps={steps} running={running} headless />
          </I18nProvider>,
        );
      });
    renderGroup(true);
    expect(container.querySelector('.nara-activity-header')).toBeNull();
    expect(container.querySelectorAll('.nara-activity-item')).toHaveLength(1);
    renderGroup(false);
    expect(container.querySelector('.nara-activity-header')).not.toBeNull();
  });

  it('marks TurnFold with data-work-row and surfaces unsettled running background tools outside a collapsed fold', () => {
    const fold = foldOf(
      [request, say('a', 5), ...tool('t1', 10, true), say('b', 20), ...tool('t2', 25), say('reply', 30)],
      true,
    );
    expect(fold.openTail).toBe(0);
    expect(fold.hasRunningTools).toBe(true);

    render(fold, false);
    expect(container.querySelector('.nara-fold')?.hasAttribute('data-work-row')).toBe(true);
    expect(container.querySelector('.nara-fold')?.getAttribute('data-work-expanded')).toBeNull();
    const preview = container.querySelector('.nara-fold-running-tools [data-running-tools-preview="true"]');
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain('run t1');
    expect(shownChildren()).toEqual([]);

    render(fold, true);
    expect(container.querySelector('.nara-fold')?.getAttribute('data-work-expanded')).toBe('true');
    expect(container.querySelector('.nara-fold-running-tools')).toBeNull();
    expect(shownChildren()).toEqual(['a', 'act-t1-use', 'b', 'act-t2-use']);
  });

  it('hydrates deferred running-tools preview when hasRunningTools is set without inline lines and clears stale running state on settle', async () => {
    const onLoad = vi.fn(async () => ({ messages: tool('bg1', 10, true), complete: false }));
    const summaryRunning = {
      key: 'h-bg',
      firstMessageId: 'bg1-use',
      lastMessageId: 'bg1-use',
      startedAtMs: T0,
      endedAtMs: T0 + 1000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [],
      messageCount: 1,
      toolCount: 1,
      revision: 'r1',
    };
    const renderActivity = (running: boolean, hasRunningTools: boolean, summary: typeof summaryRunning) =>
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={[]}
              running={running}
              hasRunningTools={hasRunningTools}
              deferredWork={{ key: 'h-bg', summary }}
              onLoadWorkDetails={onLoad}
            />
          </I18nProvider>,
        );
      });

    renderActivity(false, true, summaryRunning);
    await act(async () => {
      await Promise.resolve();
    });
    expect(onLoad).toHaveBeenCalledTimes(1);
    const preview = container.querySelector('[data-running-tools-preview="true"]');
    expect(preview).not.toBeNull();
    expect(preview?.querySelector('[data-step-state="running"]')).not.toBeNull();
    expect(preview?.textContent).toContain('run bg1');

    renderActivity(false, false, { ...summaryRunning, hasRunningTools: false, revision: 'r2' });
    expect(container.querySelector('[data-running-tools-preview="true"]')).toBeNull();

    const headerBtn = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    act(() => headerBtn.click());
    expect(container.querySelectorAll('[data-step-state="running"]')).toHaveLength(0);
  });

  it('reconciles expanded folded work details against authoritative running lines so tools settled outside the detail range stay done', async () => {
    const onLoad = vi.fn(async () => ({
      messages: [
        {
          id: 'bg-a-use',
          clientId: 'bg-a',
          toolUseId: 'bg-a',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'run completed-later' } },
          createdAt: T0 + 1_000,
        },
        {
          id: 'bg-b-use',
          clientId: 'bg-b',
          toolUseId: 'bg-b',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'run still-active' } },
          createdAt: T0 + 2_000,
        },
      ] as RawMessage[],
      complete: true,
    }));
    const summary = {
      key: 'h-reconcile',
      firstMessageId: 'bg-a-use',
      lastMessageId: 'bg-b-use',
      startedAtMs: T0,
      endedAtMs: T0 + 3_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [
        {
          kind: 'tool' as const,
          key: 'bg-b',
          toolName: 'Bash',
          status: 'running' as const,
          descriptor: { kind: 'command' as const, toolName: 'Bash', command: 'run still-active' },
        },
      ],
      messageCount: 2,
      toolCount: 2,
      revision: 'r1',
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-reconcile', summary }}
            onLoadWorkDetails={onLoad}
          />
        </I18nProvider>,
      );
    });

    const headerBtn = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    act(() => headerBtn.click());
    await act(async () => {
      await Promise.resolve();
    });

    const items = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')];
    expect(items).toHaveLength(2);
    expect(items[0]?.getAttribute('data-step-state')).toBe('pending');
    expect(items[1]?.getAttribute('data-step-state')).toBe('running');
  });

  it('keeps earlier concurrent unresolved tools running when folded host running lines hit the preview limit', async () => {
    const mkTool = (id: string, sec: number): RawMessage => ({
      id: `${id}-use`,
      clientId: id,
      toolUseId: id,
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: `run ${id}` } },
      createdAt: T0 + sec * 1_000,
    });
    const mkLine = (key: string) => ({
      kind: 'tool' as const,
      key,
      toolName: 'Bash',
      status: 'running' as const,
      descriptor: { kind: 'command' as const, toolName: 'Bash', command: `run ${key}` },
    });
    const onLoad = vi.fn(async () => ({
      messages: [mkTool('bg-1', 1), mkTool('bg-2', 2), mkTool('bg-3', 3), mkTool('bg-4', 4)],
      complete: true,
    }));
    const summary = {
      key: 'h-trunc',
      firstMessageId: 'bg-1-use',
      lastMessageId: 'bg-4-use',
      startedAtMs: T0,
      endedAtMs: T0 + 5_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [mkLine('bg-2'), mkLine('bg-3'), mkLine('bg-4')],
      messageCount: 4,
      toolCount: 4,
      revision: 'r-trunc',
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-trunc', summary }}
            onLoadWorkDetails={onLoad}
          />
        </I18nProvider>,
      );
    });

    const headerBtn = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    act(() => headerBtn.click());
    await act(async () => {
      await Promise.resolve();
    });

    const states = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map((el) =>
      el.getAttribute('data-step-state'),
    );
    expect(states).toEqual(['running', 'running', 'running', 'running']);
  });

  it('counts pre-dedup split-action preview lines for truncation so an earlier running tool stays running alongside a 3-action tool', async () => {
    const onLoad = vi.fn(async () => ({
      messages: [
        {
          id: 'bg-early-use',
          clientId: 'bg-early',
          toolUseId: 'bg-early',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'pnpm dev' } },
          createdAt: T0 + 1_000,
        },
        {
          id: 'bg-exec-use',
          clientId: 'bg-exec',
          toolUseId: 'bg-exec',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'rg foo && rg bar && pnpm test' } },
          createdAt: T0 + 2_000,
        },
      ] as RawMessage[],
      complete: true,
    }));
    const summary = {
      key: 'h-split-action',
      firstMessageId: 'bg-early-use',
      lastMessageId: 'bg-exec-use',
      startedAtMs: T0,
      endedAtMs: T0 + 4_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [
        {
          kind: 'tool' as const,
          key: 'bg-exec:action:0',
          toolName: 'Bash',
          status: 'done' as const,
          descriptor: { kind: 'command' as const, toolName: 'Bash', command: 'rg foo' },
        },
        {
          kind: 'tool' as const,
          key: 'bg-exec:action:1',
          toolName: 'Bash',
          status: 'running' as const,
          descriptor: { kind: 'command' as const, toolName: 'Bash', command: 'rg bar' },
        },
        {
          kind: 'tool' as const,
          key: 'bg-exec:action:2',
          toolName: 'Bash',
          status: 'running' as const,
          descriptor: { kind: 'command' as const, toolName: 'Bash', command: 'pnpm test' },
        },
      ],
      messageCount: 2,
      toolCount: 2,
      revision: 'r-split',
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-split-action', summary }}
            onLoadWorkDetails={onLoad}
          />
        </I18nProvider>,
      );
    });

    const headerBtn = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    act(() => headerBtn.click());
    await act(async () => {
      await Promise.resolve();
    });

    const states = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map((el) =>
      el.getAttribute('data-step-state'),
    );
    expect(states).toEqual(['running', 'running']);
  });

  it('hydrates deferred running tool preview alongside non-running thinking steps with or without summary.preview', async () => {
    const thinkingStep: ActivityStep = {
      id: 'live-th-1',
      category: 'thinking',
      verb: 'Thought',
      verbKey: 'thought',
      target: 'Waiting for background command',
      monoTarget: false,
      outputText: 'Waiting for background command',
      running: false,
    };
    const runningMsg: RawMessage = {
      id: 'bg-only-use',
      clientId: 'bg-only',
      toolUseId: 'bg-only',
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: 'pnpm deploy', run_in_background: true } },
      createdAt: T0 + 1_000,
    };
    const onLoadPreview = vi.fn(async () => ({ messages: [runningMsg], complete: true }));
    const summaryWithPreview = {
      key: 'h-live-mix-preview',
      firstMessageId: 'bg-only-use',
      lastMessageId: 'bg-only-use',
      startedAtMs: T0,
      endedAtMs: T0 + 2_000,
      isStreaming: false,
      hasRunningTools: true,
      messageCount: 1,
      toolCount: 1,
      revision: 'bg-only-use:1:abc:running:0',
      preview: {
        key: 'running-preview-h-live-mix-preview',
        firstMessageId: 'bg-only-use',
        lastMessageId: 'bg-only-use',
        startedAtMs: T0,
        endedAtMs: T0 + 2_000,
        isStreaming: false,
        hasRunningTools: true,
        messageCount: 1,
        toolCount: 1,
        revision: 'bg-only-use:1:def:running:0',
      },
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[thinkingStep]}
            running={false}
            hasRunningTools
            runningToolsOnly
            deferredWork={{ key: 'h-live-mix-preview', summary: summaryWithPreview }}
            onLoadWorkDetails={onLoadPreview}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onLoadPreview).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('pnpm deploy');

    const onLoadFull = vi.fn(async () => ({ messages: [runningMsg], complete: true }));
    const summaryWithoutPreview = {
      key: 'h-live-mix-full',
      firstMessageId: 'bg-only-use',
      lastMessageId: 'bg-only-use',
      startedAtMs: T0,
      endedAtMs: T0 + 2_000,
      isStreaming: false,
      hasRunningTools: true,
      messageCount: 1,
      toolCount: 1,
      revision: 'bg-only-use:1:abc:running:0',
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[thinkingStep]}
            running={false}
            hasRunningTools
            runningToolsOnly
            deferredWork={{ key: 'h-live-mix-full', summary: summaryWithoutPreview }}
            onLoadWorkDetails={onLoadFull}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onLoadFull).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('pnpm deploy');
  });

  it('settles tools strictly before an uncapped running preview boundary even when lines fill the 3-line display cap', async () => {
    const mkTool = (key: string, idx: number): RawMessage => ({
      id: `${key}-use`,
      clientId: key,
      toolUseId: key,
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: `run ${key}` } },
      createdAt: T0 + idx * 1_000,
    });
    const mkLine = (key: string) => ({
      kind: 'tool' as const,
      key,
      toolName: 'Bash',
      status: 'running' as const,
      descriptor: { kind: 'command' as const, toolName: 'Bash', command: `run ${key}` },
    });

    const onLoadFour = vi.fn(async () => ({
      messages: [mkTool('bg-a', 1), mkTool('bg-b', 2), mkTool('bg-c', 3), mkTool('bg-d', 4)],
      complete: true,
    }));
    const summaryFour = {
      key: 'h-settled-before-full-preview',
      firstMessageId: 'bg-a-use',
      lastMessageId: 'bg-d-use',
      startedAtMs: T0,
      endedAtMs: T0 + 5_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [mkLine('bg-b'), mkLine('bg-c'), mkLine('bg-d')],
      messageCount: 4,
      toolCount: 4,
      revision: 'bg-d-use:4:h1:running:1,2,3',
      preview: {
        key: 'running-preview-h-settled-before-full-preview',
        anchorClientId: 'bg-b',
        firstMessageId: 'bg-b-use',
        lastMessageId: 'bg-d-use',
        startedAtMs: T0 + 2_000,
        endedAtMs: T0 + 5_000,
        isStreaming: false,
        hasRunningTools: true,
        messageCount: 3,
        toolCount: 3,
        revision: 'bg-d-use:3:h2:running:0,1,2',
      },
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-settled-before-full-preview', summary: summaryFour }}
            onLoadWorkDetails={onLoadFour}
          />
        </I18nProvider>,
      );
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-activity-header')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const statesFour = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map(
      (el) => el.getAttribute('data-step-state'),
    );
    expect(statesFour).toEqual(['pending', 'running', 'running', 'running']);

    const onLoadFive = vi.fn(async () => ({
      messages: [
        mkTool('bg-a', 1),
        mkTool('bg-b', 2),
        mkTool('bg-c', 3),
        mkTool('bg-d', 4),
        mkTool('bg-e', 5),
      ],
      complete: true,
    }));
    const summaryFive = {
      key: 'h-four-running-after-settled',
      firstMessageId: 'bg-a-use',
      lastMessageId: 'bg-e-use',
      startedAtMs: T0,
      endedAtMs: T0 + 6_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [mkLine('bg-c'), mkLine('bg-d'), mkLine('bg-e')],
      messageCount: 5,
      toolCount: 5,
      revision: 'bg-e-use:5:h3:running:1,2,3,4',
      preview: {
        key: 'running-preview-h-four-running-after-settled',
        anchorClientId: 'bg-b',
        firstMessageId: 'bg-b-use',
        lastMessageId: 'bg-e-use',
        startedAtMs: T0 + 2_000,
        endedAtMs: T0 + 6_000,
        isStreaming: false,
        hasRunningTools: true,
        messageCount: 4,
        toolCount: 4,
        revision: 'bg-e-use:4:h4:running:0,1,2,3',
      },
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-four-running-after-settled', summary: summaryFive }}
            onLoadWorkDetails={onLoadFive}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const statesFive = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map(
      (el) => el.getAttribute('data-step-state'),
    );
    expect(statesFive).toEqual(['pending', 'running', 'running', 'running', 'running']);

    const onLoadCapped = vi.fn(async () => ({
      messages: [
        mkTool('bg-a', 1),
        mkTool('bg-b', 2),
        mkTool('bg-c', 3),
        mkTool('bg-d', 4),
        mkTool('bg-e', 5),
        mkTool('bg-f', 6),
      ],
      complete: true,
    }));
    const summaryCapped = {
      key: 'h-six-running-capped-preview',
      firstMessageId: 'bg-a-use',
      lastMessageId: 'bg-f-use',
      startedAtMs: T0,
      endedAtMs: T0 + 7_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [mkLine('bg-d'), mkLine('bg-e'), mkLine('bg-f')],
      messageCount: 6,
      toolCount: 6,
      revision: 'bg-f-use:6:h5:running:0,1,2,3,4,5',
      preview: {
        key: 'running-preview-h-six-running-capped-preview',
        anchorClientId: 'bg-b',
        firstMessageId: 'bg-b-use',
        lastMessageId: 'bg-f-use',
        startedAtMs: T0 + 2_000,
        endedAtMs: T0 + 7_000,
        isStreaming: false,
        hasRunningTools: true,
        messageCount: 5,
        toolCount: 5,
        revision: 'bg-f-use:5:h6:running:0,1,2,3,4',
      },
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-six-running-capped-preview', summary: summaryCapped }}
            onLoadWorkDetails={onLoadCapped}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const statesCapped = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map(
      (el) => el.getAttribute('data-step-state'),
    );
    expect(statesCapped).toEqual(['running', 'running', 'running', 'running', 'running', 'running']);
  });

  it('reconciles settled tools inside hydrated lines-less previews and full details using revision running indexes', async () => {
    const toolA: RawMessage = {
      id: 'bg-rev-a-use',
      clientId: 'bg-rev-a',
      toolUseId: 'bg-rev-a',
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: 'pnpm watch' } },
      createdAt: T0 + 1_000,
    };
    const toolB: RawMessage = {
      id: 'bg-rev-b-use',
      clientId: 'bg-rev-b',
      toolUseId: 'bg-rev-b',
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: 'pnpm lint' } },
      createdAt: T0 + 2_000,
    };
    const onLoad = vi.fn(async () => ({
      messages: [toolA, toolB],
      complete: true,
    }));
    const summary = {
      key: 'h-nolines-rev',
      firstMessageId: 'bg-rev-a-use',
      lastMessageId: 'bg-rev-b-use',
      startedAtMs: T0,
      endedAtMs: T0 + 3_000,
      isStreaming: false,
      hasRunningTools: true,
      messageCount: 2,
      toolCount: 2,
      revision: 'bg-rev-b-use:2:h1:running:0',
      preview: {
        key: 'running-preview-h-nolines-rev',
        anchorClientId: 'bg-rev-a',
        firstMessageId: 'bg-rev-a-use',
        lastMessageId: 'bg-rev-b-use',
        startedAtMs: T0,
        endedAtMs: T0 + 3_000,
        isStreaming: false,
        hasRunningTools: true,
        messageCount: 2,
        toolCount: 2,
        revision: 'bg-rev-b-use:2:h2:running:0',
      },
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-nolines-rev', summary }}
            onLoadWorkDetails={onLoad}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain('pnpm watch');
    expect(container.textContent).not.toContain('pnpm lint');

    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-activity-header')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const states = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map((el) =>
      el.getAttribute('data-step-state'),
    );
    expect(states).toEqual(['running', 'pending']);
  });

  it('keeps deduplicated running reads active when host lines collapse below MAX_LIVE_ACTIVITY_STEPS', async () => {
    const read1: RawMessage = {
      id: 'read-1-use',
      clientId: 'read-1',
      toolUseId: 'read-1',
      role: 'tool_use',
      content: { toolName: 'Read', input: { file_path: '/repo/src/app.ts' } },
      createdAt: T0 + 1_000,
    };
    const read2: RawMessage = {
      id: 'read-2-use',
      clientId: 'read-2',
      toolUseId: 'read-2',
      role: 'tool_use',
      content: { toolName: 'Read', input: { file_path: '/repo/src/app.ts' } },
      createdAt: T0 + 2_000,
    };
    const onLoadExact = vi.fn(async () => ({
      messages: [read1, read2],
      complete: true,
    }));
    const summaryExact = {
      key: 'h-dedup-read',
      firstMessageId: 'read-1-use',
      lastMessageId: 'read-2-use',
      startedAtMs: T0,
      endedAtMs: T0 + 3_000,
      isStreaming: false,
      hasRunningTools: true,
      lines: [
        {
          kind: 'tool' as const,
          key: 'read-2',
          toolName: 'Read',
          status: 'running' as const,
          descriptor: { kind: 'read' as const, toolName: 'Read', path: '/repo/src/app.ts' },
        },
      ],
      messageCount: 2,
      toolCount: 2,
      revision: 'read-2-use:2:h1:running:0,1',
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-dedup-read', summary: summaryExact }}
            onLoadWorkDetails={onLoadExact}
          />
        </I18nProvider>,
      );
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-activity-header')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const exactStates = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map(
      (el) => el.getAttribute('data-step-state'),
    );
    expect(exactStates).toEqual(['running', 'running']);

    const onLoadPartial = vi.fn(async () => ({
      messages: [read1, read2],
      complete: false,
      nextCursor: 'c-2',
    }));
    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{
              key: 'h-dedup-read-partial',
              summary: { ...summaryExact, key: 'h-dedup-read-partial', messageCount: 3 },
            }}
            onLoadWorkDetails={onLoadPartial}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const partialStates = [...container.querySelectorAll<HTMLElement>('.nara-activity-item')].map(
      (el) => el.getAttribute('data-step-state'),
    );
    expect(partialStates).toEqual(['running', 'running']);
  });

  it('preserves deferred summary toolCount in the collapsed header after hydrating a partial running preview', async () => {
    const onLoadPreview = vi.fn(async () => ({
      messages: [
        {
          id: 'bg-tail-use',
          clientId: 'bg-tail',
          toolUseId: 'bg-tail',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'pnpm deploy' } },
          createdAt: T0 + 9_000,
        },
      ] as RawMessage[],
      complete: true,
    }));
    const summary = {
      key: 'h-ten-tools-preview',
      firstMessageId: 'bg-1-use',
      lastMessageId: 'bg-tail-use',
      startedAtMs: T0,
      endedAtMs: T0 + 10_000,
      isStreaming: false,
      hasRunningTools: true,
      messageCount: 19,
      toolCount: 10,
      revision: 'bg-tail-use:19:h1:running:18',
      preview: {
        key: 'running-preview-h-ten-tools-preview',
        anchorClientId: 'bg-tail',
        firstMessageId: 'bg-tail-use',
        lastMessageId: 'bg-tail-use',
        startedAtMs: T0 + 9_000,
        endedAtMs: T0 + 10_000,
        isStreaming: false,
        hasRunningTools: true,
        messageCount: 1,
        toolCount: 1,
        revision: 'bg-tail-use:1:h2:running:0',
      },
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={[]}
            running={false}
            hasRunningTools
            deferredWork={{ key: 'h-ten-tools-preview', summary }}
            onLoadWorkDetails={onLoadPreview}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onLoadPreview).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.nara-activity-header-text')?.textContent).toBe('Used 10 tools');
    expect(container.textContent).toContain('pnpm deploy');
  });
});
