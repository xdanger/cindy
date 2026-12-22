// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPrRef } from '@cindy/maker-shared';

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
import type { ThreadPrEntry } from '../prStatus';
import type { ThreadSidebarFile } from '../threadSidebarFiles';
import { RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY } from '../threadSidebarUsage';
import type { UnifiedThread } from '../types';
import { ThreadRightSidebar } from './ThreadRightSidebar';
import type { ThreadSidebarUsageInput } from './ThreadUsageSection';

const baseThread: UnifiedThread = {
  id: 'dev-1::sess-1',
  sessionId: 'sess-1',
  executorId: 'dev-1',
  executorName: 'Mac Studio',
  executorOnline: true,
  title: 'Right sidebar test',
  status: 'active',
  running: false,
  needsYou: false,
  workingDir: '/Users/dev/work/cindy',
  projectDir: '/Users/dev/work/cindy-main',
  updatedAt: 1_700_000_000_000,
  tags: [{ id: 't1', name: 'Nara', color: 'blue' }],
};

const samplePr: ThreadPrEntry = {
  ref: {
    id: 'ref-700',
    sessionId: 'sess-1',
    owner: 'rukhub',
    repo: 'ruk.ai',
    prNumber: 700,
    url: 'https://github.com/rukhub/ruk.ai/pull/700',
    firstSeenAt: 100,
    lastSeenAt: 200,
  } as SessionPrRef,
  status: {
    ok: true,
    owner: 'rukhub',
    repo: 'ruk.ai',
    prNumber: 700,
    status: 'open',
    title: 'feat(cli): make ruk update self-update',
    htmlUrl: 'https://github.com/rukhub/ruk.ai/pull/700',
    branch: 'feat/self-update',
    baseBranch: 'main',
    unresolvedCount: 0,
    checks: { total: 6, failed: 0, passed: 5, pending: 1, skipped: 0 },
  },
};

const sampleFiles: ThreadSidebarFile[] = [
  {
    key: '/Users/dev/work/cindy/src/app.tsx',
    openPath: '/Users/dev/work/cindy/src/app.tsx',
    displayPath: 'src/app.tsx',
    fileName: 'app.tsx',
    dirPath: 'src',
    ext: 'tsx',
    source: 'git',
    status: 'modified',
    additions: 14,
    deletions: 3,
    category: 'document',
  },
  {
    key: '/Users/dev/work/cindy/src/old.ts',
    openPath: '/Users/dev/work/cindy/src/old.ts',
    displayPath: 'src/old.ts',
    fileName: 'old.ts',
    dirPath: 'src',
    ext: 'ts',
    source: 'git',
    status: 'deleted',
    additions: 0,
    deletions: 9,
    category: 'document',
  },
];

describe('ThreadRightSidebar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it('renders PRs, aggregated files, and session details on desktop, and opens clickable files', () => {
    const onOpenFile = vi.fn();
    const onClose = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadRightSidebar
            id="rside-1"
            isMobile={false}
            open={true}
            width={300}
            resizing={false}
            thread={baseThread}
            executorPresence="online"
            modelLabel="Claude Opus"
            permissionLabel="Auto"
            prEntries={[samplePr]}
            files={sampleFiles}
            mediaContext={{
              executorId: 'dev-1',
              executorOnline: true,
              workingDir: '/Users/dev/work/cindy',
              projectDir: '/Users/dev/work/cindy-main',
              sessionId: 'sess-1',
            }}
            onOpenFile={onOpenFile}
            onClose={onClose}
            onStartResize={vi.fn()}
            onResetWidth={vi.fn()}
            onResizerKeyDown={vi.fn()}
            triggerRef={{ current: null }}
          />
        </I18nProvider>,
      );
    });

    const aside = container.querySelector<HTMLElement>('aside#rside-1')!;
    expect(aside).not.toBeNull();
    expect(aside.querySelectorAll('.nara-pr-card')).toHaveLength(1);
    expect(aside.querySelector('.nara-pr-card-id')!.textContent).toBe('#700');

    const fileButtons = aside.querySelectorAll<HTMLButtonElement>('button.nara-rside-file-row');
    expect(fileButtons).toHaveLength(1);
    expect(aside.querySelectorAll('.nara-rside-file-row.is-static')).toHaveLength(1);
    act(() => fileButtons[0]!.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    expect(aside.textContent).toContain('/Users/dev/work/cindy');
    expect(aside.textContent).toContain('/Users/dev/work/cindy-main');
    expect(aside.textContent).toContain('Mac Studio');
    expect(aside.textContent).toContain('Claude Opus');
    expect(aside.textContent).toContain('Auto');
    expect(aside.textContent).toContain('Nara');
  });

  it('closes the mobile drawer after opening a file and hides empty sections cleanly', () => {
    const onOpenFile = vi.fn();
    const onClose = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadRightSidebar
            id="rside-mobile"
            isMobile={true}
            open={true}
            width={300}
            resizing={false}
            thread={baseThread}
            executorPresence="online"
            modelLabel={null}
            permissionLabel={null}
            prEntries={[]}
            files={sampleFiles}
            mediaContext={{
              executorId: 'dev-1',
              executorOnline: true,
              workingDir: '/Users/dev/work/cindy',
              sessionId: 'sess-1',
            }}
            onOpenFile={onOpenFile}
            onClose={onClose}
            onStartResize={vi.fn()}
            onResetWidth={vi.fn()}
            onResizerKeyDown={vi.fn()}
            triggerRef={{ current: null }}
          />
        </I18nProvider>,
      );
    });

    const drawer = document.querySelector<HTMLElement>('aside#rside-mobile')!;
    expect(drawer).not.toBeNull();
    expect(drawer.querySelector('.nara-pr-panel')).toBeNull();
    const fileBtn = drawer.querySelector<HTMLButtonElement>('button.nara-rside-file-row')!;
    act(() => fileBtn.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows omitted file count note when turn summaries are truncated', () => {
    const renderOmitted = (omittedFileCount: number) => act(() => {
      root.render(
        <I18nProvider>
          <ThreadRightSidebar
            id="rside-omitted"
            isMobile={false}
            open={true}
            width={300}
            resizing={false}
            thread={baseThread}
            executorPresence="online"
            modelLabel={null}
            permissionLabel={null}
            prEntries={[]}
            files={sampleFiles}
            omittedFileCount={omittedFileCount}
            mediaContext={{
              executorId: 'dev-1',
              executorOnline: true,
              workingDir: '/Users/dev/work/cindy',
              sessionId: 'sess-1',
            }}
            onOpenFile={vi.fn()}
            onClose={vi.fn()}
            onStartResize={vi.fn()}
            onResetWidth={vi.fn()}
            onResizerKeyDown={vi.fn()}
            triggerRef={{ current: null }}
          />
        </I18nProvider>,
      );
    });

    renderOmitted(12);
    const aside = container.querySelector<HTMLElement>('aside#rside-omitted')!;
    expect(aside.querySelector('.nara-rside-section-count')!.textContent).toBe('2+');
    expect(aside.querySelector('.nara-rside-files-note')!.textContent).toBe('+12 more files');

    renderOmitted(1);
    expect(aside.querySelector('.nara-rside-files-note')!.textContent).toBe('+1 more file');
  });

  it('orders sections as PRs, Usage, Files, Details and persists per-section collapse state', () => {
    const sampleUsage: ThreadSidebarUsageInput = {
      threadId: 'dev-1::sess-1',
      executorId: 'dev-1',
      executorOnline: false,
      controllerOnline: false,
      sessionUsage: {
        contextTokens: 140_000,
        contextWindow: 200_000,
        totalTokenUsage: 210_000,
        totalMoney: { amount: 0.95, currency: 'USD', kind: 'actual-cost', approximate: false },
        totalCostUsd: 0.95,
        compacting: false,
      },
      catalogContextWindow: 200_000,
      modelTarget: null,
      visibleTokenStats: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
        localActualAmounts: [],
        localEstimatedAmounts: [],
        hasUnmaterializedWork: false,
        modelMismatch: null,
      },
      hasMoreOlder: false,
      turnsSettled: 0,
      inTurn: false,
      paused: false,
      liveGeneration: null,
      compactChannel: null,
      compactDisabledReason: null,
      onCompact: vi.fn().mockResolvedValue({ kind: 'completed', noop: true }),
    };

    const renderSidebar = () =>
      act(() => {
        root.render(
          <I18nProvider>
            <ThreadRightSidebar
              id="rside-order"
              isMobile={false}
              open={true}
              width={300}
              resizing={false}
              thread={baseThread}
              executorPresence="online"
              modelLabel="Claude Opus"
              permissionLabel="Auto"
              prEntries={[samplePr]}
              usage={sampleUsage}
              files={sampleFiles}
              mediaContext={{
                executorId: 'dev-1',
                executorOnline: true,
                workingDir: '/Users/dev/work/cindy',
                projectDir: '/Users/dev/work/cindy-main',
                sessionId: 'sess-1',
              }}
              onOpenFile={vi.fn()}
              onClose={vi.fn()}
              onStartResize={vi.fn()}
              onResetWidth={vi.fn()}
              onResizerKeyDown={vi.fn()}
              triggerRef={{ current: null }}
            />
          </I18nProvider>,
        );
      });

    renderSidebar();
    const aside = container.querySelector<HTMLElement>('aside#rside-order')!;
    const titles = [...aside.querySelectorAll('.nara-rside-section-title')].map(
      (el) => el.textContent,
    );
    expect(titles).toEqual(['Pull requests', 'Usage', 'Files', 'Details']);

    const toggles = [...aside.querySelectorAll<HTMLButtonElement>('.nara-rside-section-toggle')];
    expect(toggles.every((btn) => btn.getAttribute('aria-expanded') === 'true')).toBe(true);

    act(() => toggles[0]!.click());
    act(() => toggles[1]!.click());
    act(() => toggles[3]!.click());

    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(toggles[1]!.getAttribute('aria-expanded')).toBe('false');
    expect(toggles[2]!.getAttribute('aria-expanded')).toBe('true');
    expect(toggles[3]!.getAttribute('aria-expanded')).toBe('false');
    expect(aside.querySelector('.nara-pr-card')).toBeNull();
    expect(aside.querySelector('.nara-pr-tally[data-tone="busy"]')!.textContent).toBe('Checks running1');
    expect(aside.querySelector('.nara-rside-usage-summary')!.textContent).toContain('70%');
    expect(aside.querySelector('.nara-rside-info-summary')!.textContent).toBe('Claude Opus');

    const persisted = JSON.parse(
      localStorage.getItem(RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY) ?? '[]',
    );
    expect(persisted.sort()).toEqual(['details', 'prs', 'usage']);

    act(() => root.unmount());
    root = createRoot(container);
    renderSidebar();
    const remountedToggles = [
      ...container.querySelectorAll<HTMLButtonElement>('.nara-rside-section-toggle'),
    ];
    expect(remountedToggles.map((btn) => btn.getAttribute('aria-expanded'))).toEqual([
      'false',
      'false',
      'true',
      'false',
    ]);
  });

  it('keeps the mobile drawer open while interacting with the portaled compact confirm dialog', async () => {
    const onClose = vi.fn();
    const onCompact = vi.fn().mockResolvedValue({ kind: 'completed', noop: true });
    const sampleUsage: ThreadSidebarUsageInput = {
      threadId: 'dev-1::sess-1',
      executorId: 'dev-1',
      executorOnline: true,
      controllerOnline: true,
      sessionUsage: {
        contextTokens: 140_000,
        contextWindow: 200_000,
        totalTokenUsage: 180_000,
        totalMoney: { amount: 1.15, currency: 'USD', kind: 'actual-cost', approximate: false },
        totalCostUsd: 1.15,
        compacting: false,
      },
      catalogContextWindow: 200_000,
      modelTarget: {
        harness: 'claude-code',
        providerId: null,
        modelId: 'claude-opus-4-6',
        displayName: 'Claude Opus',
        quotaDeviceId: 'dev-1',
      },
      visibleTokenStats: {
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 60_000,
        cacheCreateTokens: 0,
        totalTokens: 180_000,
        cacheHitRate: 0.375,
        localActualAmounts: [],
        localEstimatedAmounts: [],
        hasUnmaterializedWork: false,
        modelMismatch: null,
      },
      hasMoreOlder: false,
      turnsSettled: 1,
      inTurn: false,
      paused: false,
      liveGeneration: null,
      compactChannel: 'claude-input',
      compactDisabledReason: null,
      onCompact,
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadRightSidebar
            id="rside-mobile-compact"
            isMobile={true}
            open={true}
            width={300}
            resizing={false}
            thread={baseThread}
            executorPresence="online"
            modelLabel="Claude Opus"
            permissionLabel="Auto"
            prEntries={[]}
            usage={sampleUsage}
            files={[]}
            mediaContext={{
              executorId: 'dev-1',
              executorOnline: true,
              workingDir: '/Users/dev/work/cindy',
              projectDir: '/Users/dev/work/cindy-main',
              sessionId: 'sess-1',
            }}
            onOpenFile={vi.fn()}
            onClose={onClose}
            onStartResize={vi.fn()}
            onResetWidth={vi.fn()}
            onResizerKeyDown={vi.fn()}
            triggerRef={{ current: null }}
          />
        </I18nProvider>,
      );
    });

    const compactBtn = document.querySelector<HTMLButtonElement>('.nara-rside-usage-icon-btn')!;
    act(() => compactBtn.click());
    const confirmBtn = document.querySelector<HTMLButtonElement>('button.nara-confirm-pill-primary')!;
    expect(confirmBtn).not.toBeNull();

    act(() => {
      confirmBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      confirmBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(onCompact).toHaveBeenCalledTimes(1);
  });
});
