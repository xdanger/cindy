// @vitest-environment jsdom
// Basis: Keyboard navigation in Nara sidebar thread lists must move focus with ArrowDown/ArrowUp/j/k/Home/End across visible rows without eagerly opening intermediate threads, while preserving text input during inline rename and search.
// Coverage gap: No existing Nara test renders ThreadSidebar or BuddyStrip to verify thread-list keyboard focus traversal across grouped/collapsed sections, search-to-list handoff, and editable/modifier/context-menu guards.
// Minimal failing input: Focusing a thread row in ThreadSidebar and pressing ArrowDown or j previously left focus stuck on the same row instead of moving to the next visible thread button.
// Tier: unit
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { DEFAULT_THREAD_FILTERS } from '../threadFilters';
import type { BuddyProfile, UnifiedThread } from '../types';
import { BuddyStrip } from './BuddyStrip';
import type { MobileDrawerChromeProps } from './MobileDrawerChrome';
import { setThreadPreviewsShown } from '../threadListDensity';
import { ThreadSidebar } from './ThreadSidebar';
import { workerRowKey } from '../threadRemovalNavigation';
import {
  listNumberTargets,
  pressNumberTarget,
  resetNumberTargets,
} from '../numberShortcutTargets';

function makeThread(
  overrides: Partial<UnifiedThread> & { id: string; title: string },
): UnifiedThread {
  return {
    sessionId: overrides.id,
    executorId: 'mac-1',
    executorName: 'siena',
    executorOnline: true,
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'xdanger/cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function dispatchKey(
  target: HTMLElement,
  key: string,
  init: Partial<KeyboardEventInit> = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('Thread list keyboard navigation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    resetNumberTargets();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function renderThreadSidebar(
    props: Partial<Parameters<typeof ThreadSidebar>[0]> & {
      threads: UnifiedThread[];
    },
  ) {
    const onSelectThread = props.onSelectThread ?? vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadSidebar
            selectedThreadId={null}
            statusMode="active"
            filter="all"
            filters={{ ...DEFAULT_THREAD_FILTERS, groupByProject: true }}
            searchOpen={false}
            searchQuery=""
            initialLoading={false}
            canCreateThread={true}
            hasMoreOlder={false}
            shortcuts={{
              searchThreads: '⌘⇧K',
              newThread: '⌘⇧O',
            }}
            onToggleSearch={() => undefined}
            onCloseSearch={() => undefined}
            onSearchChange={() => undefined}
            onFilterChange={() => undefined}
            onFiltersChange={() => undefined}
            onStatusModeChange={() => undefined}
            onShowOlder={() => undefined}
            onNewThread={() => undefined}
            {...props}
            onSelectThread={onSelectThread}
          />
        </I18nProvider>,
      );
    });
    return { onSelectThread };
  }

  const rowTitle = (row: HTMLElement) => row.querySelector('.nara-thread-title')?.textContent;

  function threadRows(): HTMLElement[] {
    return [...container.querySelectorAll<HTMLElement>('a.nara-thread-row, button.nara-thread-row')];
  }

  it('moves focus across pinned and grouped rows with ArrowDown/ArrowUp/j/k/Home/End without selecting threads, and skips collapsed groups', () => {
    const threads = [
      makeThread({ id: 't-pin', title: 'Pinned Thread', pinned: true, updatedAt: 5_000 }),
      makeThread({
        id: 't-a1',
        title: 'Alpha 1',
        projectName: 'alpha',
        projectDir: '/work/alpha',
        updatedAt: 4_000,
      }),
      makeThread({
        id: 't-b1',
        title: 'Beta 1',
        projectName: 'beta',
        projectDir: '/work/beta',
        updatedAt: 3_000,
      }),
      makeThread({
        id: 't-b2',
        title: 'Beta 2',
        projectName: 'beta',
        projectDir: '/work/beta',
        updatedAt: 2_000,
      }),
    ];

    // Collapse group "alpha" so navigation jumps directly from Pinned to Beta 1
    localStorage.setItem('nara_collapsed_groups', JSON.stringify(['project:alpha']));

    const { onSelectThread } = renderThreadSidebar({ threads });
    const rows = threadRows();
    expect(rows.map(rowTitle)).toEqual(['Pinned Thread', 'Beta 1', 'Beta 2']);

    rows[0]!.focus();
    expect(document.activeElement).toBe(rows[0]);

    // Clamping at top still prevents default scrolling
    const upAtTop = dispatchKey(rows[0]!, 'ArrowUp');
    expect(upAtTop.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);

    // ArrowDown and j move downward across section boundaries
    expect(dispatchKey(rows[0]!, 'ArrowDown').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[1]);

    expect(dispatchKey(rows[1]!, 'j').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[2]);

    // Clamping at bottom
    expect(dispatchKey(rows[2]!, 'j').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[2]);

    // k and ArrowUp move upward (including uppercase K with CapsLock, shiftKey=false)
    expect(dispatchKey(rows[2]!, 'K', { shiftKey: false }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[1]);

    expect(dispatchKey(rows[1]!, 'ArrowUp').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);

    // End / Home jump to last / first row
    expect(dispatchKey(rows[0]!, 'End').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[2]);

    expect(dispatchKey(rows[2]!, 'Home').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);

    // Moving focus never eagerly opens intermediate threads
    expect(onSelectThread).not.toHaveBeenCalled();

    // Activating the focused button opens that thread
    act(() => {
      rows[0]!.click();
    });
    expect(onSelectThread).toHaveBeenCalledTimes(1);
    expect(onSelectThread).toHaveBeenCalledWith(threads[0]);
  });

  it('lists a Lead\'s Workers under it, folding selection and running state without inheriting Worker unread state', () => {
    const runningWorker = makeThread({ id: 'w-1', title: 'Worker · reviewer', orcaRole: 'worker', running: true });
    const waiting = makeThread({
      id: 'w-2',
      title: 'Worker · developer',
      orcaRole: 'worker',
      needsYou: true,
    });
    const lead = makeThread({
      id: 'lead',
      title: 'Ship the tree',
      orcaRole: 'lead',
      running: true,
      needsYou: false,
      orcaLeadOwn: { running: false },
      orcaWorkers: [runningWorker, waiting],
    });
    const onSelectWorker = vi.fn();
    const { onSelectThread } = renderThreadSidebar({
      threads: [lead],
      selectedThreadId: 'w-1',
      onSelectWorker,
    });

    const [leadRow, runningRow, waitingRow] = threadRows();
    expect(threadRows().map((row) => row.querySelector('.nara-thread-title')?.textContent)).toEqual([
      'Ship the tree',
      'Review',
      'Develop',
    ]);
    expect(leadRow!.classList.contains('active')).toBe(false);
    expect(leadRow!.querySelector('.nara-thread-icon-wrap')?.classList.contains('running')).toBe(false);
    expect(leadRow!.classList.contains('needs-you')).toBe(false);
    expect(container.querySelector('.nara-status-btn .nara-status-count')?.textContent).toBe('0');
    expect(runningRow!.classList.contains('active')).toBe(true);
    expect(waitingRow!.classList.contains('needs-you')).toBe(true);

    leadRow!.focus();
    dispatchKey(leadRow!, 'ArrowDown');
    expect(document.activeElement).toBe(runningRow);

    act(() => waitingRow!.click());
    expect(onSelectWorker).toHaveBeenLastCalledWith(lead, waiting);
    act(() => leadRow!.click());
    expect(onSelectThread).toHaveBeenLastCalledWith(lead);
    expect(onSelectWorker).toHaveBeenCalledTimes(1);

    const toggle = container.querySelector<HTMLButtonElement>('.nara-thread-tree-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(threadRows()).toHaveLength(1);
    const foldedLead = threadRows()[0]!;
    expect(foldedLead.classList.contains('active')).toBe(true);
    expect(foldedLead.getAttribute('aria-current')).toBe('true');
    expect(foldedLead.querySelector('.nara-thread-icon-wrap')?.classList.contains('running')).toBe(true);
    expect(foldedLead.classList.contains('needs-you')).toBe(false);
    expect(localStorage.getItem('nara_orca_collapsed_leads')).toBe('["lead"]');

    act(() => foldedLead.click());
    expect(onSelectThread).toHaveBeenLastCalledWith(lead);
    expect(onSelectThread).toHaveBeenCalledTimes(2);
    expect(onSelectWorker).toHaveBeenCalledTimes(1);

    const readWorker = makeThread({ id: 'w-3', title: 'Worker · qa', orcaRole: 'worker', needsYou: false });
    const unreadLead = makeThread({
      id: 'lead-unread',
      title: 'Lead own unread',
      orcaRole: 'lead',
      needsYou: true,
      orcaLeadOwn: { running: false },
      orcaWorkers: [readWorker],
    });
    renderThreadSidebar({
      threads: [unreadLead],
      selectedThreadId: null,
      onSelectWorker,
    });
    expect(threadRows()[0]!.classList.contains('needs-you')).toBe(true);
    expect(container.querySelector('.nara-status-btn .nara-status-count')?.textContent).toBe('1');
    expect(threadRows()[1]!.classList.contains('needs-you')).toBe(false);
    act(() => container.querySelector<HTMLButtonElement>('.nara-thread-tree-toggle')!.click());
    expect(threadRows()[0]!.classList.contains('needs-you')).toBe(true);
  });

  it('keeps a Lead in view when the search names one of its Workers as shown', () => {
    const buddyWorker = makeThread({
      id: 'w-buddy',
      title: 'Worker · tester',
      orcaRole: 'worker',
      orcaWorkerIdentity: { role: 'tester', label: 'tester', buddyName: 'Mimi' },
    });
    const second = makeThread({ id: 'w-dev', title: 'Worker · developer · developer-2', orcaRole: 'worker' });
    const lead = makeThread({ id: 'lead', title: 'Ship it', orcaRole: 'lead', orcaWorkers: [buddyWorker, second] });
    const other = makeThread({ id: 'other', title: 'Unrelated' });
    for (const searchQuery of ['mimi', 'develop 2', 'developer-2']) {
      renderThreadSidebar({ threads: [lead, other], onSelectWorker: vi.fn(), searchOpen: true, searchQuery });
      expect(threadRows().map((row) => row.querySelector('.nara-thread-title')?.textContent)).toEqual([
        'Ship it',
        'Mimi',
        'Develop 2',
      ]);
    }
  });

  it('shows one line with its age on desktop, previews on request, and previews always on phones', () => {
    const threads = [
      makeThread({ id: 't-1', title: 'Task', preview: 'Latest reply', updatedAt: Date.now() - 3 * 3_600_000 }),
    ];
    const previews = () => container.querySelectorAll('.nara-thread-preview').length;
    renderThreadSidebar({ threads });
    expect(previews()).toBe(0);
    expect(container.querySelector('.nara-thread-age')?.textContent).toBe('3h');

    act(() => setThreadPreviewsShown(true));
    expect(previews()).toBe(1);
    act(() => setThreadPreviewsShown(false));
    expect(previews()).toBe(0);

    renderThreadSidebar({ threads, isMobile: true });
    expect(previews()).toBe(1);
  });

  it('publishes the task order it shows, skipping collapsed groups, and withdraws it when unmounted', () => {
    const threads = [
      makeThread({ id: 't-pin', title: 'Pinned', pinned: true, updatedAt: 9_000 }),
      makeThread({ id: 't-a1', title: 'Alpha 1', projectName: 'alpha', projectDir: '/work/alpha', updatedAt: 8_000 }),
      makeThread({ id: 't-b1', title: 'Beta 1', projectName: 'beta', projectDir: '/work/beta', updatedAt: 7_000 }),
      makeThread({ id: 't-b2', title: 'Beta 2', projectName: 'beta', projectDir: '/work/beta', updatedAt: 6_000 }),
    ];
    localStorage.setItem('nara_collapsed_groups', JSON.stringify(['project:alpha']));
    const displayedThreadIdsRef: { current: readonly string[] | null } = { current: null };

    renderThreadSidebar({ threads, displayedThreadIdsRef });
    expect(displayedThreadIdsRef.current).toEqual(['t-pin', 't-b1', 't-b2']);
    expect(threadRows().map(rowTitle)).toEqual(['Pinned', 'Beta 1', 'Beta 2']);

    renderThreadSidebar({
      threads,
      displayedThreadIdsRef,
      filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
    });
    expect(displayedThreadIdsRef.current).toEqual(['t-pin', 't-a1', 't-b1', 't-b2']);

    act(() => root.render(<></>));
    expect(displayedThreadIdsRef.current).toBeNull();
  });

  it('numbers top-level tasks top to bottom: Pinned first, then Threads, without Workers or folded groups', () => {
    const worker = makeThread({ id: 'mac-1::w-1', sessionId: 'w-1', title: 'Worker · dev', orcaRole: 'worker' });
    const threads = [
      makeThread({ id: 't-b1', title: 'Beta 1', projectName: 'beta', projectDir: '/work/beta', updatedAt: 7_000 }),
      makeThread({ id: 't-lead', title: 'Lead', orcaRole: 'lead', orcaWorkers: [worker], projectName: 'beta', projectDir: '/work/beta', updatedAt: 6_000 }),
      makeThread({ id: 't-a1', title: 'Alpha 1', projectName: 'alpha', projectDir: '/work/alpha', updatedAt: 8_000 }),
      makeThread({ id: 't-pin', title: 'Pinned', pinned: true, updatedAt: 1_000 }),
    ];
    localStorage.setItem('nara_collapsed_groups', JSON.stringify(['project:alpha']));
    const ids = () => listNumberTargets('task').map((item) => item.threadId);

    const { onSelectThread } = renderThreadSidebar({ threads, onSelectWorker: () => undefined });
    expect(ids()).toEqual(['t-pin', 't-b1', 't-lead']);
    expect(threadRows().map(rowTitle)).toEqual(['Pinned', 'Beta 1', 'Lead', 'dev']);
    act(() => void expect(pressNumberTarget('task', 2)).toBe('activated'));
    expect(onSelectThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 't-lead' }));
    expect(pressNumberTarget('task', 3)).toBe('empty');

    renderThreadSidebar({
      threads,
      onSelectWorker: () => undefined,
      filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
    });
    expect(ids()).toEqual(['t-pin', 't-a1', 't-b1', 't-lead']);

    localStorage.setItem('nara_collapsed_groups', JSON.stringify(['section:pinned']));
    act(() => root.render(<></>));
    expect(ids()).toEqual([]);
    renderThreadSidebar({
      threads,
      filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
    });
    expect(ids()).toEqual(['t-a1', 't-b1', 't-lead']);
  });

  it('publishes an unfolded Lead\'s Workers as rows after it, and drops them when folded', () => {
    const worker = makeThread({ id: 'mac-1::w-1', sessionId: 'w-1', title: 'Worker · dev', orcaRole: 'worker' });
    const lead = makeThread({ id: 'mac-1::lead', title: 'Lead', orcaRole: 'lead', orcaWorkers: [worker], updatedAt: 9_000 });
    const other = makeThread({ id: 'mac-1::b', title: 'Other', updatedAt: 1_000 });
    const displayedThreadIdsRef: { current: readonly string[] | null } = { current: null };
    renderThreadSidebar({
      threads: [lead, other],
      displayedThreadIdsRef,
      onSelectWorker: () => undefined,
      filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
    });
    expect(displayedThreadIdsRef.current).toEqual([lead.id, workerRowKey(lead.id, 'w-1'), other.id]);

    act(() => container.querySelector<HTMLButtonElement>('.nara-thread-tree-toggle')!.click());
    expect(displayedThreadIdsRef.current).toEqual([lead.id, other.id]);
  });

  it('links each row to its thread URL and leaves modified or middle clicks to the browser', () => {
    const worker = makeThread({
      id: 'mac-1::w-1',
      sessionId: 'w-1',
      title: 'Worker · reviewer',
      orcaRole: 'worker',
    });
    const lead = makeThread({
      id: 'mac-1::lead',
      title: 'Lead',
      orcaRole: 'lead',
      orcaWorkers: [worker],
    });
    const archived = makeThread({ id: 'mac-1::old', title: 'Old', status: 'archived' });
    const onSelectWorker = vi.fn();
    const { onSelectThread } = renderThreadSidebar({
      threads: [lead, archived],
      onSelectWorker,
      filters: DEFAULT_THREAD_FILTERS,
      rememberedTabId: (thread) => (thread.id === lead.id ? 'file:/src/a.ts' : undefined),
    });

    const [leadRow, workerRow, archivedRow] = threadRows();
    const leadUrl = new URL(leadRow!.getAttribute('href')!, 'https://nara.test');
    expect(leadUrl.pathname).toBe('/threads/mac-1/lead');
    expect(leadUrl.searchParams.get('tab')).toBe('file:/src/a.ts');
    expect(workerRow!.getAttribute('href')).toBe('/threads/mac-1/lead?worker=w-1');
    expect(archivedRow!.getAttribute('href')).toBe('/threads/mac-1/old?archived=1');

    const click = (row: HTMLElement, init: MouseEventInit) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
      act(() => {
        row.dispatchEvent(event);
      });
      return event;
    };

    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      expect(click(leadRow!, init).defaultPrevented).toBe(false);
    }
    const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    act(() => {
      leadRow!.dispatchEvent(middle);
    });
    expect(middle.defaultPrevented).toBe(false);
    expect(onSelectThread).not.toHaveBeenCalled();

    expect(click(leadRow!, {}).defaultPrevented).toBe(true);
    expect(onSelectThread).toHaveBeenCalledWith(lead);
    expect(click(workerRow!, { metaKey: true }).defaultPrevented).toBe(false);
    expect(onSelectWorker).not.toHaveBeenCalled();
    expect(click(workerRow!, {}).defaultPrevented).toBe(true);
    expect(onSelectWorker).toHaveBeenCalledWith(lead, worker);

    archivedRow!.focus();
    expect(dispatchKey(archivedRow!, ' ').defaultPrevented).toBe(true);
    expect(onSelectThread).toHaveBeenLastCalledWith(archived);
    expect(dispatchKey(archivedRow!, ' ', { metaKey: true }).defaultPrevented).toBe(false);
    expect(onSelectThread).toHaveBeenCalledTimes(2);
  });

  it('keeps a row whose thread the device has not created yet out of links, but still opens it in place', () => {
    const pending = makeThread({ id: 'mac-1::draft', title: 'Draft' });
    const { onSelectThread } = renderThreadSidebar({
      threads: [pending],
      filters: DEFAULT_THREAD_FILTERS,
      isThreadPendingCreation: (id) => id === pending.id,
    });

    const [row] = threadRows();
    expect(row!.hasAttribute('href')).toBe(false);
    expect(row!.getAttribute('role')).toBe('button');
    expect(row!.tabIndex).toBe(0);

    act(() => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    });
    expect(onSelectThread).toHaveBeenCalledTimes(1);
    row!.focus();
    expect(dispatchKey(row!, 'Enter').defaultPrevented).toBe(true);
    expect(onSelectThread).toHaveBeenCalledTimes(2);
    expect(onSelectThread).toHaveBeenLastCalledWith(pending);
  });

  it('moves from group headers and search input into adjacent thread rows without jumping backward at boundaries', () => {
    const threads = [
      makeThread({ id: 't-pin', title: 'Pinned Thread', pinned: true, updatedAt: 4_000 }),
      makeThread({
        id: 't-1',
        title: 'Project Thread',
        projectName: 'cindy',
        projectDir: '/work/cindy',
        updatedAt: 3_000,
      }),
    ];

    renderThreadSidebar({ threads, searchOpen: true });
    const headers = [...container.querySelectorAll<HTMLButtonElement>('button.nara-group-header')];
    const rows = threadRows();
    expect(headers).toHaveLength(2);
    expect(rows).toHaveLength(2);

    // Search input ArrowDown enters the first visible thread row, while j stays editable
    const searchInput = container.querySelector<HTMLInputElement>('input.nara-search-input')!;
    searchInput.focus();
    expect(dispatchKey(searchInput, 'j').defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(searchInput);

    expect(dispatchKey(searchInput, 'ArrowDown').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);

    // On top group header: ArrowUp does not jump to the bottom; j enters the first row below
    headers[0]!.focus();
    expect(dispatchKey(headers[0]!, 'ArrowUp').defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(headers[0]);

    expect(dispatchKey(headers[0]!, 'j').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);

    // On second group header: k moves to preceding row (Pinned), ArrowDown moves to following row (Project Thread)
    headers[1]!.focus();
    expect(dispatchKey(headers[1]!, 'k').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);

    headers[1]!.focus();
    expect(dispatchKey(headers[1]!, 'ArrowDown').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[1]);
  });

  it('preserves Escape to clear/close search after entering results in both desktop and narrow drawer layouts', () => {
    const threads = [
      makeThread({ id: 't-1', title: 'Alpha thread', updatedAt: 4_000 }),
      makeThread({ id: 't-2', title: 'Beta thread', updatedAt: 3_000 }),
    ];

    // Desktop: Escape with non-empty query clears query and returns focus to search input; empty query closes search
    const onSearchChange = vi.fn();
    const onCloseSearch = vi.fn();
    renderThreadSidebar({
      threads,
      searchOpen: true,
      searchQuery: 'Alpha',
      onSearchChange,
      onCloseSearch,
    });
    const desktopInput = container.querySelector<HTMLInputElement>('input.nara-search-input')!;
    desktopInput.focus();
    expect(dispatchKey(desktopInput, 'ArrowDown').defaultPrevented).toBe(true);
    const desktopRow = threadRows()[0]!;
    expect(document.activeElement).toBe(desktopRow);

    // Higher-layer popovers dismiss one layer per Escape: Filters (window capture) -> Account menu (document capture) -> Search
    let accountMenuOpen = true;
    const onAccountEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        accountMenuOpen = false;
      }
    };
    document.addEventListener('keydown', onAccountEscape, true);
    try {
      const filterTrigger = container.querySelector<HTMLButtonElement>('button.nara-filter-trigger')!;
      act(() => {
        filterTrigger.click();
      });
      expect(container.querySelector('.nara-filter-menu')).not.toBeNull();
      desktopRow.focus();

      // 1st Escape: closes Filters only; Account menu and search remain open
      expect(dispatchKey(desktopRow, 'Escape').defaultPrevented).toBe(true);
      expect(container.querySelector('.nara-filter-menu')).toBeNull();
      expect(accountMenuOpen).toBe(true);
      expect(onSearchChange).not.toHaveBeenCalled();

      // 2nd Escape: closes Account menu only; search still untouched
      expect(dispatchKey(desktopRow, 'Escape').defaultPrevented).toBe(true);
      expect(accountMenuOpen).toBe(false);
      expect(onSearchChange).not.toHaveBeenCalled();
      expect(onCloseSearch).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', onAccountEscape, true);
    }

    // 3rd Escape: clears non-empty search query and restores focus to search input
    expect(dispatchKey(desktopRow, 'Escape').defaultPrevented).toBe(true);
    expect(onSearchChange).toHaveBeenCalledWith('');
    expect(onCloseSearch).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(desktopInput);

    renderThreadSidebar({
      threads,
      searchOpen: true,
      searchQuery: '',
      onSearchChange,
      onCloseSearch,
    });
    const desktopRowEmpty = threadRows()[0]!;
    desktopRowEmpty.focus();
    expect(dispatchKey(desktopRowEmpty, 'Escape').defaultPrevented).toBe(true);
    expect(onCloseSearch).toHaveBeenCalledTimes(1);

    // Narrow drawer (MobileDrawerDock): ArrowDown enters first row and Escape closes empty search
    const onMobileSearchChange = vi.fn();
    const onMobileCloseSearch = vi.fn();
    const mobileChrome: MobileDrawerChromeProps = {
      title: 'Tasks',
      navSection: 'threads',
      buddies: [],
      initials: 'XD',
      accountTitle: 'xdanger',
      accountOpen: false,
      accountTriggerRef: { current: null },
      connectionAlert: null,
      serverConnectionState: 'connected',
      onlineRunnerCount: 1,
      threadsNeedsYouCount: 0,
      automationsAlertCount: 0,
      canCreateThread: true,
      searchOpen: true,
      searchQuery: '',
      onSelectThreads: () => undefined,
      onSelectAutomations: () => undefined,
      onToggleAccount: () => undefined,
      onCloseDrawer: () => undefined,
      onToggleSearch: () => undefined,
      onSearchChange: onMobileSearchChange,
      onCloseSearch: onMobileCloseSearch,
      onNewThread: () => undefined,
    };
    renderThreadSidebar({
      threads,
      isMobile: true,
      searchOpen: true,
      searchQuery: '',
      mobileChrome,
    });
    const mobileInput = container.querySelector<HTMLInputElement>('input.nara-mobile-search-input')!;
    mobileInput.focus();
    expect(dispatchKey(mobileInput, 'ArrowDown').defaultPrevented).toBe(true);
    const mobileRow = threadRows()[0]!;
    expect(document.activeElement).toBe(mobileRow);

    expect(dispatchKey(mobileRow, 'Escape').defaultPrevented).toBe(true);
    expect(onMobileCloseSearch).toHaveBeenCalledTimes(1);
    expect(onMobileSearchChange).not.toHaveBeenCalled();
  });

  it('ignores navigation keys during inline rename, modifier combos, IME composition, and open context menus', () => {
    const threads = [
      makeThread({ id: 't-1', title: 'First', updatedAt: 3_000 }),
      makeThread({ id: 't-2', title: 'Second', updatedAt: 2_000 }),
    ];

    // 1. Inline rename input inside the list must not be hijacked
    renderThreadSidebar({ threads, renamingThreadId: 't-1' });
    const renameInput = container.querySelector<HTMLInputElement>('input.nara-inline-rename-input')!;
    renameInput.focus();
    expect(dispatchKey(renameInput, 'j').defaultPrevented).toBe(false);
    expect(dispatchKey(renameInput, 'ArrowDown').defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(renameInput);

    // 2. Context menu open pauses background list navigation
    renderThreadSidebar({ threads, contextMenuThreadId: 't-1' });
    let rows = threadRows();
    rows[0]!.focus();
    expect(dispatchKey(rows[0]!, 'ArrowDown').defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(rows[0]);

    // 3. Modifiers and IME composition are ignored
    renderThreadSidebar({ threads });
    rows = threadRows();
    rows[0]!.focus();
    for (const [key, init] of [
      ['j', { metaKey: true }],
      ['j', { ctrlKey: true }],
      ['j', { altKey: true }],
      ['J', { shiftKey: true }],
      ['ArrowDown', { metaKey: true }],
      ['j', { isComposing: true }],
    ] as const) {
      expect(dispatchKey(rows[0]!, key, init).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(rows[0]);
    }
  });

  it('supports ArrowLeft/ArrowRight focus movement in BuddyStrip buddy lists', () => {
    const cindy: BuddyProfile = {
      id: 'buddy:cindy',
      botId: 'cindy',
      executorId: 'mac-1',
      executorName: 'siena',
      executorOnline: true,
      name: 'Cindy',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'b-main',
      canonicalThreadId: 'b-main',
      sessionIds: ['b-main'],
      lastActivityAt: 3_000,
      running: false,
      needsYou: false,
    };
    const clara: BuddyProfile = {
      id: 'mac-1::bot-clara',
      botId: 'bot-clara',
      executorId: 'mac-1',
      executorName: 'siena',
      executorOnline: true,
      name: 'Clara',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'b-clara',
      canonicalThreadId: 'b-clara',
      sessionIds: ['b-clara'],
      lastActivityAt: 2_000,
      running: false,
      needsYou: false,
    };
    const threads = [
      makeThread({ id: 'b-main', title: 'Main', isBuddyThread: true, updatedAt: 3_000 }),
      makeThread({ id: 'b-clara', title: 'Clara', isBuddyThread: true, updatedAt: 2_000 }),
    ];
    const onSelectBuddy = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <BuddyStrip tasks={new Map()} query="" isMobile={false}
            buddies={[cindy, clara]}
            threads={threads}
            activeBuddyId="buddy:cindy"
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={() => undefined}
            onSelectBuddy={onSelectBuddy}
          />
        </I18nProvider>,
      );
    });

    const rows = [...container.querySelectorAll<HTMLButtonElement>('.nara-strip-item')];
    expect(rows).toHaveLength(2);
    rows[0]!.focus();

    expect(dispatchKey(rows[0]!, 'ArrowRight').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[1]);

    expect(dispatchKey(rows[1]!, 'ArrowLeft').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(rows[0]);
    expect(onSelectBuddy).not.toHaveBeenCalled();
  });

  // Basis: Threads list right-click takeover must intercept browser contextmenu on both rows and list whitespace while preserving native text editing context menu inside inline rename.
  // Coverage gap: prior ThreadSidebar tests only checked keyboard navigation, not right-click interception.
  // Minimal failing input: contextmenu dispatched on a thread row, the list container, and an inline-rename input.
  // Tier: unit
  it('intercepts browser context menu on thread rows and list container while preserving inline rename menu', () => {
    const onThreadContextMenu = vi.fn();
    const threads = [makeThread({ id: 't-1', title: 'First', updatedAt: 3_000 })];
    renderThreadSidebar({ threads, onThreadContextMenu });

    const row = threadRows()[0]!;
    const rowEv = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 88,
      clientY: 144,
    });
    act(() => {
      row.dispatchEvent(rowEv);
    });
    expect(rowEv.defaultPrevented).toBe(true);
    expect(onThreadContextMenu).toHaveBeenCalledWith(threads[0], { x: 88, y: 144 });

    const listEl = container.querySelector('.nara-thread-list')!;
    const listEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      listEl.dispatchEvent(listEv);
    });
    expect(listEv.defaultPrevented).toBe(true);

    renderThreadSidebar({ threads, renamingThreadId: 't-1', onThreadContextMenu });
    const renameInput = container.querySelector<HTMLInputElement>('input.nara-inline-rename-input')!;
    const inputEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      renameInput.dispatchEvent(inputEv);
    });
    expect(inputEv.defaultPrevented).toBe(false);
  });

  // Basis: Desktop thread rows reveal the full title and device in a hover card and offer a one-click archive action; touch pointers must not open the card, running, offline or not-yet-created threads must not be archivable from the row, and right-click must keep opening the thread menu over the action.
  // Coverage gap: no ThreadSidebar test exercised pointer hover or the row-level archive action; archive was only reachable through the context menu.
  // Minimal failing input: a mouse pointer resting on a row for the show delay, a touch pointer doing the same, and clicks on the row action of idle/running/offline threads.
  // Tier: unit
  it('shows the hover card for mouse pointers only and archives idle online threads from the row action', () => {
    vi.useFakeTimers();
    try {
      const onArchiveToggleThread = vi.fn();
      const onThreadContextMenu = vi.fn();
      const threads = [
        makeThread({ id: 't-idle', title: 'A very long idle thread title', updatedAt: 4_000 }),
        makeThread({ id: 't-running', title: 'Running', running: true, updatedAt: 3_000 }),
        makeThread({ id: 't-offline', title: 'Offline', executorOnline: false, updatedAt: 2_000 }),
        makeThread({ id: 't-pending', title: 'Pending', updatedAt: 1_000 }),
      ];
      renderThreadSidebar({
        threads,
        onArchiveToggleThread,
        onThreadContextMenu,
        isThreadPendingCreation: (id) => id === 't-pending',
      });

      const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
      const hoverRow = (el: HTMLElement, pointerType: string) => {
        act(() => {
          el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType }));
        });
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
      };
      const card = () => document.body.querySelector('.nara-thread-hover-card');

      hoverRow(wraps[0]!, 'touch');
      expect(card()).toBeNull();

      hoverRow(wraps[0]!, 'mouse');
      expect(card()?.textContent).toContain('A very long idle thread title');
      expect(card()?.textContent).toContain('siena');

      const actions = wraps.map((wrap) =>
        wrap.querySelector<HTMLButtonElement>('button.nara-thread-row-action'),
      );
      expect(actions[1]!.disabled).toBe(true);
      expect(actions[2]).toBeNull();
      expect(actions[3]).toBeNull();

      act(() => {
        actions[0]!.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }),
        );
      });
      expect(onThreadContextMenu).toHaveBeenCalledWith(threads[0], { x: 5, y: 6 });

      act(() => {
        actions[0]!.click();
      });
      expect(onArchiveToggleThread).toHaveBeenCalledTimes(1);
      expect(onArchiveToggleThread).toHaveBeenCalledWith(threads[0]);
      expect(card()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: the sidebar tells the host which thread is about to be opened so its conversation is ready before the click; a pointer sweeping across the list must not turn every row it crosses into a read, and touch pointers have no hover.
  // Coverage gap: no ThreadSidebar test covered the prefetch intent callback.
  // Minimal failing input: a mouse crossing three rows faster than the dwell and resting on the last one; a row left before the dwell; a touch hover; the already selected row; keyboard focus that stays or moves on; a primary and a secondary button press.
  // Tier: unit
  it('reports prefetch intent after a dwell on hover or focus and at once on press, skipping swept, touched and selected rows', () => {
    vi.useFakeTimers();
    try {
      const onPrefetchThread = vi.fn();
      const threads = [
        makeThread({ id: 't-1', title: 'One', updatedAt: 4_000 }),
        makeThread({ id: 't-2', title: 'Two', updatedAt: 3_000 }),
        makeThread({ id: 't-3', title: 'Three', updatedAt: 2_000 }),
        makeThread({ id: 't-open', title: 'Open', updatedAt: 1_000 }),
      ];
      renderThreadSidebar({ threads, onPrefetchThread, selectedThreadId: 't-open' });
      const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
      const rows = threadRows();
      const enter = (el: HTMLElement, pointerType = 'mouse') => {
        act(() => {
          el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType }));
        });
      };
      const leave = (el: HTMLElement) => {
        act(() => {
          el.dispatchEvent(
            new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }),
          );
        });
      };
      const wait = (ms: number) => {
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      };
      const intents = () => onPrefetchThread.mock.calls.map((call) => (call[0] as UnifiedThread).id);

      // A sweep across rows faster than the dwell reports only the row the pointer rests on.
      enter(wraps[0]!);
      wait(40);
      leave(wraps[0]!);
      enter(wraps[1]!);
      wait(40);
      leave(wraps[1]!);
      enter(wraps[2]!);
      wait(99);
      expect(intents()).toEqual([]);
      wait(1);
      expect(intents()).toEqual(['t-3']);
      leave(wraps[2]!);

      // Leaving before the dwell, touch pointers, and the thread already open report nothing.
      enter(wraps[0]!);
      wait(60);
      leave(wraps[0]!);
      wait(500);
      enter(wraps[1]!, 'touch');
      wait(500);
      enter(wraps[3]!);
      wait(500);
      expect(intents()).toEqual(['t-3']);
      leave(wraps[3]!);

      // Keyboard focus counts once it stays, and replaces a hover that was still dwelling.
      enter(wraps[0]!);
      wait(50);
      act(() => rows[2]!.focus());
      wait(50);
      act(() => rows[1]!.focus());
      wait(100);
      expect(intents()).toEqual(['t-3', 't-2']);
      act(() => rows[1]!.blur());
      leave(wraps[0]!);
      act(() => rows[0]!.focus());
      wait(50);
      act(() => rows[0]!.blur());
      wait(500);
      expect(intents()).toEqual(['t-3', 't-2']);

      // A primary-button press is about to become a click: report it without waiting.
      act(() => {
        rows[0]!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }));
      });
      expect(intents()).toEqual(['t-3', 't-2']);
      act(() => {
        rows[0]!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      });
      expect(intents()).toEqual(['t-3', 't-2', 't-1']);
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: Narrow sidebars must scroll the status pills strip horizontally (Amp-style) instead of wrapping pills or pushing the filter button off-screen.
  // Coverage gap: prior ThreadSidebar tests did not cover status strip horizontal overflow edge tracking, child resize updates, or pixel/line-mode wheel-to-horizontal scroll.
  // Minimal failing input: status pills container narrower than its content width (clientWidth=120 < scrollWidth=200) receiving resize, pixel wheel, and DOM_DELTA_LINE wheel events.
  // Tier: unit
  it('tracks horizontal scroll edges and translates vertical wheel events on the status pills strip when narrow', () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    const observed = new Set<Element>();
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        observed.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    try {
      const threads = [
        makeThread({ id: 't-1', title: 'Alpha', needsYou: true, updatedAt: 4_000 }),
        makeThread({ id: 't-2', title: 'Beta', running: true, updatedAt: 3_000 }),
      ];
      renderThreadSidebar({
        threads,
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' },
      });

      const pills = container.querySelector<HTMLDivElement>('.nara-status-pills')!;
      const pillButtons = Array.from(pills.querySelectorAll('button.nara-status-btn'));
      expect(observed.has(pills)).toBe(true);
      for (const btn of pillButtons) {
        expect(observed.has(btn)).toBe(true);
      }

      let currentClientWidth = 200;
      let currentScrollWidth = 200;
      let currentScrollLeft = 0;
      Object.defineProperty(pills, 'clientWidth', {
        get: () => currentClientWidth,
        configurable: true,
      });
      Object.defineProperty(pills, 'scrollWidth', {
        get: () => currentScrollWidth,
        configurable: true,
      });
      Object.defineProperty(pills, 'scrollLeft', {
        get: () => currentScrollLeft,
        set: (value: number) => {
          currentScrollLeft = Math.max(
            0,
            Math.min(Math.max(0, currentScrollWidth - currentClientWidth), value),
          );
        },
        configurable: true,
      });

      // Wide sidebar: everything fits, no scroll edges
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(pills.classList.contains('can-scroll-left')).toBe(false);
      expect(pills.classList.contains('can-scroll-right')).toBe(false);

      // Narrow sidebar: right edge becomes scrollable
      currentClientWidth = 120;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(pills.classList.contains('can-scroll-left')).toBe(false);
      expect(pills.classList.contains('can-scroll-right')).toBe(true);

      // Ctrl+wheel (browser zoom) must not hijack horizontal scroll
      const zoomWheel = new WheelEvent('wheel', {
        deltaY: 40,
        deltaX: 0,
        ctrlKey: true,
        cancelable: true,
      });
      act(() => {
        pills.dispatchEvent(zoomWheel);
      });
      expect(zoomWheel.defaultPrevented).toBe(false);
      expect(currentScrollLeft).toBe(0);

      // Diagonal trackpad wheel with non-zero deltaX keeps native horizontal behavior
      const diagonalWheel = new WheelEvent('wheel', {
        deltaX: -8,
        deltaY: 12,
        cancelable: true,
      });
      act(() => {
        pills.dispatchEvent(diagonalWheel);
      });
      expect(diagonalWheel.defaultPrevented).toBe(false);
      expect(currentScrollLeft).toBe(0);

      // Line-mode wheel (e.g. Firefox notched mouse) scales by line pixels instead of moving 3px
      const lineWheel = new WheelEvent('wheel', {
        deltaY: 3,
        deltaX: 0,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        cancelable: true,
      });
      act(() => {
        pills.dispatchEvent(lineWheel);
      });
      expect(lineWheel.defaultPrevented).toBe(true);
      expect(currentScrollLeft).toBeGreaterThanOrEqual(36);
      expect(pills.classList.contains('can-scroll-left')).toBe(true);
      expect(pills.classList.contains('can-scroll-right')).toBe(true);

      // Pixel-mode vertical wheel scrolls to the end and clears right edge
      const endWheel = new WheelEvent('wheel', { deltaY: 100, deltaX: 0, cancelable: true });
      act(() => {
        pills.dispatchEvent(endWheel);
      });
      expect(endWheel.defaultPrevented).toBe(true);
      expect(currentScrollLeft).toBe(80);
      expect(pills.classList.contains('can-scroll-left')).toBe(true);
      expect(pills.classList.contains('can-scroll-right')).toBe(false);

      // Increasing text size grows pill scrollWidth without changing strip width -> right edge re-enables
      currentScrollWidth = 240;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(pills.classList.contains('can-scroll-left')).toBe(true);
      expect(pills.classList.contains('can-scroll-right')).toBe(true);

      // Reopening a narrow sidebar with an active offscreen filter reveals the pressed pill on mount
      const scrollIntoViewSpy = vi.fn();
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;
      try {
        act(() => {
          root.unmount();
        });
        root = createRoot(container);
        renderThreadSidebar({
          threads,
          filter: 'running',
          filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' },
        });
        expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
        expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Test value:
  // - Production entry & observable result: `ThreadSidebar` project group header quick new-thread icon (`button.nara-group-new-thread-btn`) invokes `onNewThreadForProject` with the live online Runner's collapsed project directory without toggling group collapse, exposes a distinct localized accessible label + visible focus tooltip, disables when live Runner availability says offline, and omits the action for SSH-only (even when a pinned local project shares the same basename) or No Project groups.
  // - Rule basis: Project-scoped quick new-thread action in Nara web sidebar, live Runner availability, SSH directory ownership, and icon-only focus tooltip contract (`DESIGN.md` §14.6).
  // - Coverage gap: Prior ThreadSidebar tests did not verify per-project new-thread targeting, SSH-vs-pinned basename collision rejection, live `onlineRunnerIds` enforcement, or distinct accessible label/focus tooltip behavior.
  // - Minimal failing input: Clicking a project group's compose icon when its cached thread online flag is stale, or rendering an SSH-only `api` group alongside a pinned local `api` thread.
  // - Tier: unit
  it('starts a new thread from project headers on the live online runner with distinct accessible tooltip, disables offline projects, and omits SSH-only or No Project groups', () => {
    const onNewThreadForProject = vi.fn();
    const threads = [
      makeThread({
        id: 't-pin-local-api',
        title: 'Pinned local api thread',
        pinned: true,
        executorId: 'mac-online',
        executorName: 'home-mac',
        executorOnline: true,
        projectName: 'api',
        projectDir: '/Users/on/local-api',
        workingDir: '/Users/on/local-api',
        updatedAt: 6_000,
      }),
      makeThread({
        id: 't-cindy-off',
        title: 'Offline newer thread (stale cached online flag)',
        executorId: 'mac-offline',
        executorName: 'office-mac',
        executorOnline: true,
        projectName: 'xdanger/cindy',
        projectDir: '/Users/off/cindy',
        workingDir: '/Users/off/cindy',
        updatedAt: 5_000,
      }),
      makeThread({
        id: 't-cindy-on',
        title: 'Online worktree thread',
        executorId: 'mac-online',
        executorName: 'home-mac',
        executorOnline: true,
        projectName: 'xdanger/cindy',
        projectDir: null,
        workingDir: '/Users/on/cindy/.cindy-worktrees/feat-x',
        updatedAt: 4_000,
      }),
      makeThread({
        id: 't-off-only',
        title: 'Offline only project',
        executorId: 'mac-offline',
        executorName: 'office-mac',
        executorOnline: true,
        projectName: 'offline-proj',
        projectDir: '/Users/off/offline-proj',
        workingDir: '/Users/off/offline-proj',
        updatedAt: 3_000,
      }),
      makeThread({
        id: 't-ssh-api',
        title: 'SSH remote api project',
        executorId: 'mac-online',
        executorName: 'home-mac',
        executorOnline: true,
        remoteHostId: 'ssh-prod',
        projectName: 'api',
        projectDir: '/srv/api',
        workingDir: '/srv/api',
        updatedAt: 2_000,
      }),
      makeThread({
        id: 't-no-proj',
        title: 'General chat',
        executorId: 'mac-online',
        executorName: 'home-mac',
        executorOnline: true,
        workspaceKind: 'dialogue',
        projectName: null,
        projectDir: null,
        workingDir: null,
        updatedAt: 1_000,
      }),
    ];

    renderThreadSidebar({
      threads,
      onlineRunnerIds: new Set(['mac-online']),
      onNewThreadForProject,
    });

    // Groups: Pinned + 4 project groups (xdanger/cindy, offline-proj, api [SSH-only], No Project)
    const groups = [...container.querySelectorAll<HTMLElement>('.nara-project-group')];
    expect(groups).toHaveLength(5);

    // 1. xdanger/cindy: respects live onlineRunnerIds, collapses worktree path, disambiguates when online path differs from offline header path, and shows focus tooltip
    const cindyGroup = groups[1]!;
    const cindyToggle = cindyGroup.querySelector<HTMLButtonElement>('button.nara-group-header')!;
    const cindyNewBtn = cindyGroup.querySelector<HTMLButtonElement>('button.nara-group-new-thread-btn');
    expect(cindyNewBtn).not.toBeNull();
    expect(cindyNewBtn!.disabled).toBe(false);
    expect(cindyNewBtn!.getAttribute('aria-label')).toBe('New task in home-mac · /Users/on/cindy');
    expect(cindyToggle.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      cindyNewBtn!.focus();
    });
    const tooltip = document.body.querySelector<HTMLElement>('[role="tooltip"].nara-group-action-tooltip');
    expect(tooltip?.textContent).toBe('New task in home-mac · /Users/on/cindy');
    expect(cindyNewBtn!.getAttribute('aria-describedby')).toBe(tooltip?.id);

    act(() => {
      cindyNewBtn!.blur();
    });
    expect(document.body.querySelector('[role="tooltip"].nara-group-action-tooltip')).toBeNull();

    act(() => {
      cindyNewBtn!.click();
    });
    expect(onNewThreadForProject).toHaveBeenCalledTimes(1);
    expect(onNewThreadForProject).toHaveBeenCalledWith({
      executorId: 'mac-online',
      workingDir: '/Users/on/cindy',
    });
    expect(cindyToggle.getAttribute('aria-expanded')).toBe('true');

    // Clicking the right-hand count/chevron meta span still collapses and expands the group
    const cindyMeta = cindyGroup.querySelector<HTMLElement>('.nara-group-meta')!;
    act(() => {
      cindyMeta.click();
    });
    expect(cindyToggle.getAttribute('aria-expanded')).toBe('false');

    // 2. offline-proj: disabled via live onlineRunnerIds even when cached thread.executorOnline was true
    const offlineGroup = groups[2]!;
    const offlineNewBtn = offlineGroup.querySelector<HTMLButtonElement>('button.nara-group-new-thread-btn');
    expect(offlineNewBtn).not.toBeNull();
    expect(offlineNewBtn!.disabled).toBe(true);
    expect(offlineNewBtn!.getAttribute('aria-label')).toContain('offline-proj');
    expect(offlineNewBtn!.getAttribute('aria-label')).toContain('office-mac');
    act(() => {
      offlineNewBtn!.click();
    });
    expect(onNewThreadForProject).toHaveBeenCalledTimes(1);

    // 3. SSH-only `api` group does NOT borrow pinned local `api`, and No Project has no compose button
    expect(groups[3]!.querySelector('button.nara-group-new-thread-btn')).toBeNull();
    expect(groups[4]!.querySelector('button.nara-group-new-thread-btn')).toBeNull();
  });

  // Test value:
  // - Production entry & observable result: `ThreadSidebar` status strip pills (`Need you`, `Running`)
  //   and `Filters` submenu facet counts (`Project`, `Waiting On`) must reflect the active filters and
  //   search query so a pill count always matches the exact number of rows shown when switching to it.
  // - Bug / rule basis: User-reported mismatch where `Need you` showed `1` while `24h` filter was active,
  //   yet clicking `Need you` rendered an empty list because the needing-you thread was older than 24h.
  // - Coverage gap: Existing `ThreadSidebar.test.tsx` tests never asserted status pill counts or submenu
  //   facet counts under active time-range, project, waiting-on, or search filters.
  // - Minimal failing input: A `needsYou` thread updated 48h ago plus a `running` thread updated 1h ago
  //   rendered with `filters.timeRange = '24h'`; previously `Need you` showed `1` while switching to
  //   `filter='needs_you'` yielded 0 rows.
  // - Tier: unit
  it('scopes status pill counts and filter facet counts to active filters and search', () => {
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const HOUR = 60 * 60 * 1000;
    vi.useFakeTimers();
    vi.setSystemTime(now);

    try {
      const threads = [
        makeThread({
          id: 't-old-needs',
          title: 'Older waiting approval',
          projectName: 'legacy',
          projectDir: '/work/legacy',
          workingDir: '/work/legacy',
          needsYou: true,
          waitingOn: 'user',
          updatedAt: now - 48 * HOUR,
        }),
        makeThread({
          id: 't-recent-running',
          title: 'Web or client version first?',
          projectName: 'ruk.ai',
          projectDir: '/work/ruk.ai',
          workingDir: '/work/ruk.ai',
          running: true,
          updatedAt: now - 1 * HOUR,
        }),
        makeThread({
          id: 't-recent-needs-other',
          title: 'Needs review in cindy',
          projectName: 'cindy',
          projectDir: '/work/cindy',
          workingDir: '/work/cindy',
          needsYou: true,
          waitingOn: 'user',
          updatedAt: now - 2 * HOUR,
        }),
        makeThread({
          id: 't-recent-schedule',
          title: 'Scheduled digest',
          projectName: 'ruk.ai',
          projectDir: '/work/ruk.ai',
          workingDir: '/work/ruk.ai',
          waitingOn: 'schedule',
          updatedAt: now - 3 * HOUR,
        }),
        makeThread({
          id: 't-recent-noproject',
          title: 'Quick question',
          projectName: null,
          projectDir: null,
          workingDir: null,
          updatedAt: now - 4 * HOUR,
        }),
      ];

      const readPillCounts = () => {
        const pills = Array.from(container.querySelectorAll<HTMLButtonElement>('button.nara-status-btn'));
        const needsBtn = pills[0]!;
        const runningBtn = pills[1]!;
        return {
          needsCount: Number(needsBtn.querySelector('.nara-status-count')?.textContent ?? '-1'),
          hasNeedsDot: Boolean(needsBtn.querySelector('.nara-needs-dot')),
          runningCount: Number(runningBtn.querySelector('.nara-status-count')?.textContent ?? '-1'),
          hasRunningDot: Boolean(runningBtn.querySelector('.nara-running-dot')),
        };
      };

      const countVisibleRows = () => container.querySelectorAll('a.nara-thread-row').length;

      // 1. 24h filter: excludes the 48h-old `needsYou` thread; counts must match what switching shows
      const cases = [
        {
          name: '24h time range',
          filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' as const },
          searchOpen: false,
          searchQuery: '',
          expectedNeeds: 1,
          expectedRunning: 1,
        },
        {
          name: '24h + project ruk.ai (0 needsYou, 1 running)',
          filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' as const, project: 'ruk.ai' },
          searchOpen: false,
          searchQuery: '',
          expectedNeeds: 0,
          expectedRunning: 1,
        },
        {
          name: '24h + waitingOn schedule (0 needsYou, 0 running)',
          filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' as const, waitingOn: 'schedule' as const },
          searchOpen: false,
          searchQuery: '',
          expectedNeeds: 0,
          expectedRunning: 0,
        },
        {
          name: 'search query matching only ruk.ai running thread',
          filters: { ...DEFAULT_THREAD_FILTERS },
          searchOpen: true,
          searchQuery: 'client version',
          expectedNeeds: 0,
          expectedRunning: 1,
        },
      ];

      for (const tc of cases) {
        renderThreadSidebar({
          threads,
          filter: 'all',
          filters: tc.filters,
          searchOpen: tc.searchOpen,
          searchQuery: tc.searchQuery,
        });
        const pillState = readPillCounts();
        expect(pillState.needsCount, tc.name).toBe(tc.expectedNeeds);
        expect(pillState.hasNeedsDot, tc.name).toBe(tc.expectedNeeds > 0);
        expect(pillState.runningCount, tc.name).toBe(tc.expectedRunning);
        expect(pillState.hasRunningDot, tc.name).toBe(tc.expectedRunning > 0);

        // Switching to `needs_you` must display the exact number shown on the pill
        renderThreadSidebar({
          threads,
          filter: 'needs_you',
          filters: tc.filters,
          searchOpen: tc.searchOpen,
          searchQuery: tc.searchQuery,
        });
        expect(countVisibleRows(), `${tc.name} -> needs_you`).toBe(tc.expectedNeeds);

        // Switching to `running` must display the exact number shown on the pill
        renderThreadSidebar({
          threads,
          filter: 'running',
          filters: tc.filters,
          searchOpen: tc.searchOpen,
          searchQuery: tc.searchQuery,
        });
        expect(countVisibleRows(), `${tc.name} -> running`).toBe(tc.expectedRunning);
      }

      // 2. Filters -> Waiting On & Project submenu counts respect active 24h filter and preserve an
      //    active zero-match selected project before `No Project`.
      renderThreadSidebar({
        threads,
        filter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h', project: 'legacy' },
      });
      expect(readPillCounts()).toEqual({
        needsCount: 0,
        hasNeedsDot: false,
        runningCount: 0,
        hasRunningDot: false,
      });

      const filterTrigger = container.querySelector<HTMLButtonElement>('button.nara-filter-trigger')!;
      act(() => {
        filterTrigger.click();
      });

      // Open Waiting On submenu under `24h + project=legacy`: 0 matching threads
      const menuRows = Array.from(container.querySelectorAll<HTMLButtonElement>('.nara-filter-row'));
      const waitingRow = menuRows.find((btn) => btn.textContent?.includes('Waiting'))!;
      act(() => {
        waitingRow.click();
      });
      const waitingSubCounts = Array.from(
        container.querySelectorAll<HTMLElement>('.nara-filter-submenu .nara-filter-sub-count'),
      ).map((el) => Number(el.textContent));
      expect(waitingSubCounts).toEqual([0, 0, 0]);

      // Open Project submenu under `24h` (ignoring `project=legacy` itself): shows `ruk.ai` (2),
      // `cindy` (1), selected `legacy` (0) kept ahead of `No Project` (1)
      const projectRow = menuRows.find((btn) => btn.textContent?.includes('Project'))!;
      act(() => {
        projectRow.click();
      });
      const projectSubRows = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.nara-filter-submenu-projects .nara-filter-sub-row'),
      ).slice(1); // skip "All Projects"
      expect(
        projectSubRows.map((btn) => [
          btn.querySelector('.nara-filter-sub-text')?.textContent,
          Number(btn.querySelector('.nara-filter-sub-count')?.textContent),
          btn.getAttribute('aria-checked'),
        ]),
      ).toEqual([
        ['ruk.ai', 2, 'false'],
        ['cindy', 1, 'false'],
        ['legacy', 0, 'true'],
        ['No project', 1, 'false'],
      ]);

      // 3. When a thread ages past the 24h cutoff while idle, the pill count drops silently before
      //    switching status, and switching to `needs_you` matches the updated count.
      const sameFilters = { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' as const };
      renderThreadSidebar({
        threads,
        filter: 'all',
        filters: sameFilters,
      });
      expect(readPillCounts().needsCount).toBe(1);

      act(() => {
        vi.advanceTimersByTime(22 * HOUR + 1);
      });
      expect(readPillCounts().needsCount).toBe(0);
      expect(readPillCounts().hasNeedsDot).toBe(false);

      renderThreadSidebar({
        threads,
        filter: 'needs_you',
        filters: sameFilters,
      });
      expect(readPillCounts().needsCount).toBe(0);
      expect(countVisibleRows()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('keeps the crystal and shows the schedule clock after the title (running=%s)', (running) => {
    const thread = makeThread({ id: 'scheduled', title: 'Nightly', isAutomationThread: true, running });
    renderThreadSidebar({ threads: [thread] });

    const icon = container.querySelector('.nara-thread-icon-wrap')!;
    expect(icon.querySelector('.nara-thread-crystal')).not.toBeNull();
    expect(icon.classList.contains('running')).toBe(running);
    expect(icon.querySelector('.lucide-clock')).toBeNull();
    expect(container.querySelector('.nara-thread-title-row .scheduled-active .lucide-clock')).not.toBeNull();
  });

  it('clears an expired snooze badge and schedule filter row when the snooze deadline fires', () => {
    vi.useFakeTimers();
    try {
      const baseNow = Date.UTC(2026, 11, 12, 12, 0, 0);
      vi.setSystemTime(baseNow);
      const snoozed = makeThread({
        id: 'dev-a::snoozed-1',
        title: 'Follow up later',
        waitingOn: 'schedule',
        snoozedUntil: new Date(baseNow + 5_000).toISOString(),
        updatedAt: baseNow,
      });
      renderThreadSidebar({
        threads: [snoozed],
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
      });
      expect(container.querySelectorAll('.nara-thread-row .lucide-clock')).toHaveLength(1);
      expect(container.querySelector('.nara-thread-title-row .nara-thread-meta-icon[title] .lucide-clock')).not.toBeNull();
      expect(container.querySelector('.nara-thread-icon-wrap .nara-thread-crystal')).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(container.querySelector('.nara-thread-meta-icon')).toBeNull();
      expect(container.querySelector('.nara-thread-icon-wrap .nara-thread-crystal')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows simplified worker model and effort on hover only when reachable and omits null folders', () => {
    vi.useFakeTimers();
    try {
      const onlineWorker = makeThread({
        id: 'dev-a::worker-1',
        sessionId: 'worker-1',
        title: 'Worker · reviewer',
        orcaRole: 'worker',
        model: 'anthropic/claude-sonnet-4',
        effort: 'high',
        workingDir: null,
        projectDir: null,
        projectName: null,
      });
      const offlineWorker = makeThread({
        id: 'dev-b::worker-2',
        sessionId: 'worker-2',
        executorId: 'dev-b',
        executorName: 'mini',
        executorOnline: false,
        orcaWorkerState: 'unreachable',
        title: 'Worker · tester',
        orcaRole: 'worker',
        model: 'openai/gpt-5',
        effort: 'medium',
        workingDir: null,
        projectDir: null,
        projectName: null,
      });
      const lead = makeThread({
        id: 'dev-a::lead-1',
        sessionId: 'lead-1',
        orcaRole: 'lead',
        orcaWorkerCount: 2,
        orcaWorkers: [onlineWorker, offlineWorker],
      });
      renderThreadSidebar({
        threads: [lead],
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
        onSelectWorker: vi.fn(),
      });
      const workerWraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-child-wrap')];
      act(() => {
        workerWraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      const onlineCardText = document.body.querySelector('.nara-thread-hover-card')?.textContent ?? '';
      expect(onlineCardText).toContain('claude-sonnet-4\u00a0·\u00a0High');
      expect(onlineCardText).not.toContain('Project');
      expect(onlineCardText).not.toContain('Folder');

      act(() => {
        workerWraps[1]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      const offlineCardText = document.body.querySelector('.nara-thread-hover-card')?.textContent ?? '';
      expect(offlineCardText).not.toContain('gpt-5');
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates thread hover card and project-action tooltip state so pointer sweeps do not re-render ThreadSidebar', () => {
    vi.useFakeTimers();
    try {
      const rememberedTabId = vi.fn(() => undefined);
      const threads = [
        makeThread({
          id: 't-alpha',
          title: 'Alpha task',
          projectName: 'alpha',
          projectDir: '/Users/dev/alpha',
          workingDir: '/Users/dev/alpha',
          updatedAt: 3_000,
        }),
        makeThread({
          id: 't-beta',
          title: 'Beta task',
          projectName: 'beta',
          projectDir: '/Users/dev/beta',
          workingDir: '/Users/dev/beta',
          updatedAt: 2_000,
        }),
        makeThread({
          id: 't-gamma',
          title: 'Gamma task',
          executorId: 'mac-off',
          executorName: 'offline-mac',
          executorOnline: false,
          projectName: 'gamma',
          projectDir: '/Users/dev/gamma',
          workingDir: '/Users/dev/gamma',
          updatedAt: 1_000,
        }),
      ];

      renderThreadSidebar({
        threads,
        onlineRunnerIds: new Set(['mac-1']),
        onNewThreadForProject: vi.fn(),
        rememberedTabId,
      });

      expect(rememberedTabId).toHaveBeenCalledTimes(3);
      rememberedTabId.mockClear();

      const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
      const links = wraps.map((wrap) => wrap.querySelector<HTMLAnchorElement>('a.nara-thread-row')!);
      const hoverCard = () => document.body.querySelector<HTMLElement>('.nara-thread-hover-card');

      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        vi.advanceTimersByTime(100);
        wraps[0]!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        wraps[1]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        vi.advanceTimersByTime(100);
        wraps[1]!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(hoverCard()).toBeNull();
      expect(rememberedTabId).not.toHaveBeenCalled();

      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(hoverCard()?.textContent).toContain('Alpha task');
      expect(links[0]!.getAttribute('aria-describedby')).toBe(hoverCard()?.id);
      expect(rememberedTabId).not.toHaveBeenCalled();

      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        wraps[1]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(hoverCard()?.textContent).toContain('Beta task');
      expect(links[0]!.getAttribute('aria-describedby')).toBeNull();
      expect(links[1]!.getAttribute('aria-describedby')).toBe(hoverCard()?.id);
      expect(rememberedTabId).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(hoverCard()).toBeNull();
      expect(links[1]!.getAttribute('aria-describedby')).toBeNull();
      expect(rememberedTabId).not.toHaveBeenCalled();

      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(hoverCard()?.textContent).toContain('Alpha task');
      act(() => {
        container.querySelector('.nara-thread-list')!.dispatchEvent(new Event('scroll'));
      });
      expect(hoverCard()).toBeNull();
      expect(rememberedTabId).not.toHaveBeenCalled();

      const projectWraps = [...container.querySelectorAll<HTMLElement>('.nara-group-new-thread-wrap')];
      const projectBtns = projectWraps.map(
        (wrap) => wrap.querySelector<HTMLButtonElement>('button.nara-group-new-thread-btn')!,
      );
      const projectTip = () =>
        document.body.querySelector<HTMLElement>('[role="tooltip"].nara-group-action-tooltip');

      act(() => {
        projectWraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(projectTip()?.textContent).toContain('alpha');
      expect(projectBtns[0]!.getAttribute('aria-describedby')).toBe(projectTip()?.id);
      expect(rememberedTabId).not.toHaveBeenCalled();

      act(() => {
        projectWraps[0]!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        projectWraps[1]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(projectTip()?.textContent).toContain('beta');
      expect(projectBtns[0]!.getAttribute('aria-describedby')).toBeNull();
      expect(projectBtns[1]!.getAttribute('aria-describedby')).toBe(projectTip()?.id);
      expect(rememberedTabId).not.toHaveBeenCalled();

      act(() => {
        projectWraps[1]!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(projectTip()).toBeNull();
      expect(projectBtns[1]!.getAttribute('aria-describedby')).toBeNull();

      act(() => {
        projectWraps[2]!.click();
      });
      expect(projectTip()?.textContent).toContain('gamma');
      expect(projectBtns[2]!.getAttribute('aria-describedby')).toBe(projectTip()?.id);
      act(() => {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      expect(projectTip()).toBeNull();
      expect(projectBtns[2]!.getAttribute('aria-describedby')).toBeNull();
      expect(rememberedTabId).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismisses an open hover card and clears aria-describedby when the hovered thread disappears or enters rename', () => {
    vi.useFakeTimers();
    try {
      const threads = [
        makeThread({ id: 't-one', title: 'One', updatedAt: 2_000 }),
        makeThread({ id: 't-two', title: 'Two', updatedAt: 1_000 }),
      ];
      renderThreadSidebar({
        threads,
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
      });

      const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
      const firstLink = wraps[0]!.querySelector<HTMLAnchorElement>('a.nara-thread-row')!;
      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(document.body.querySelector('.nara-thread-hover-card')?.textContent).toContain('One');
      expect(firstLink.getAttribute('aria-describedby')).toBe('nara-thread-hover-t-one');

      renderThreadSidebar({
        threads,
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
        renamingThreadId: 't-two',
      });
      expect(document.body.querySelector('.nara-thread-hover-card')).toBeNull();
      expect(firstLink.getAttribute('aria-describedby')).toBeNull();

      renderThreadSidebar({
        threads,
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
      });
      act(() => {
        vi.advanceTimersByTime(500);
        wraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(document.body.querySelector('.nara-thread-hover-card')).toBeNull();
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(document.body.querySelector('.nara-thread-hover-card')?.textContent).toContain('One');

      renderThreadSidebar({
        threads: [threads[1]!],
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
      });
      expect(document.body.querySelector('.nara-thread-hover-card')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes fresh relative schedule hints when opening the hover card after idle time without re-rendering ThreadSidebar', () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    try {
      const rememberedTabId = vi.fn(() => undefined);
      const thread = makeThread({
        id: 't-sched',
        title: 'Scheduled digest',
        updatedAt: start - 1_000,
      });
      const schedule = {
        id: 'mac-1::sched-1',
        scheduleId: 'sched-1',
        executorId: 'mac-1',
        executorName: 'siena',
        executorOnline: true,
        name: 'Digest',
        prompt: 'Summarize',
        status: 'active' as const,
        enabled: true,
        manual: false,
        cronExpr: '0 * * * *',
        nextFireAt: start + 20 * 60_000,
        lastRunAt: null,
        lastRunStatus: null,
        runCount: 0,
        unreadFailedCount: 0,
        targetThreadId: 't-sched',
        workingDir: null,
        projectName: null,
        recentRuns: [],
      };
      renderThreadSidebar({
        threads: [thread],
        scheduleIndex: {
          byTargetThreadId: new Map([['t-sched', [schedule]]]),
          byScheduleKey: new Map([[schedule.id, schedule]]),
          byRunThreadId: new Map(),
        },
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
        rememberedTabId,
      });

      rememberedTabId.mockClear();
      vi.setSystemTime(start + 15 * 60_000);

      const wrap = container.querySelector<HTMLElement>('.nara-thread-row-wrap')!;
      act(() => {
        wrap.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      act(() => {
        vi.advanceTimersByTime(450);
      });

      const cardText = document.body.querySelector('.nara-thread-hover-card')?.textContent ?? '';
      expect(cardText).toContain('Digest');
      expect(cardText).toContain('5m');
      expect(cardText).not.toContain('20m');
      expect(rememberedTabId).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('displays creator Buddy avatar, status dots, hover attribution, mobile tooltip, and keeps non-Buddy rows unchanged', () => {
    vi.useFakeTimers();
    try {
      const cindy: BuddyProfile = {
        id: 'buddy:cindy',
        botId: 'bot-cindy',
        executorId: 'mac-1',
        executorName: 'siena',
        executorOnline: true,
        name: 'Cindy',
        description: null,
        avatar: 'cindy://avatar/preset/cindy',
        avatarColor: 'violet',
        status: 'active',
        canonicalSessionId: 's-cindy-main',
        canonicalThreadId: 'mac-1::s-cindy-main',
        sessionIds: ['s-cindy-main'],
        lastActivityAt: 10_000,
        running: false,
        needsYou: false,
      };
      const runningTask = makeThread({
        id: 't-buddy-run',
        title: 'Buddy running task',
        running: true,
        updatedAt: 5_000,
        createdBySession: { sessionId: 's-cindy-main', botId: 'bot-cindy' },
      });
      const needsYouTask = makeThread({
        id: 't-buddy-needs',
        title: 'Buddy needs input',
        needsYou: true,
        updatedAt: 4_000,
        createdBySession: { sessionId: 's-cindy-main', botId: 'bot-cindy' },
      });
      const offlineRunningTask = makeThread({
        id: 't-buddy-offline',
        title: 'Offline Buddy task',
        executorOnline: false,
        running: true,
        updatedAt: 3_000,
        createdBySession: { sessionId: 's-cindy-main', botId: 'bot-cindy' },
      });
      const plainTask = makeThread({
        id: 't-plain',
        title: 'Plain user task',
        updatedAt: 2_000,
      });

      renderThreadSidebar({
        threads: [runningTask, needsYouTask, offlineRunningTask, plainTask],
        buddies: [cindy],
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
      });

      const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
      expect(wraps).toHaveLength(4);

      const runIcon = wraps[0]!.querySelector('.nara-thread-icon-wrap')!;
      expect(runIcon.classList.contains('has-buddy-avatar')).toBe(true);
      expect(runIcon.getAttribute('role')).toBe('img');
      expect(runIcon.getAttribute('aria-label')).toBe('Created by Cindy');
      expect(runIcon.querySelector('.nara-buddy-avatar')).not.toBeNull();
      expect(runIcon.querySelector('.nara-thread-crystal')).toBeNull();
      expect(runIcon.querySelector('.nara-thread-avatar-dot.running')).not.toBeNull();

      const needsIcon = wraps[1]!.querySelector('.nara-thread-icon-wrap')!;
      expect(needsIcon.querySelector('.nara-thread-avatar-dot.needs-you')).not.toBeNull();

      const offlineIcon = wraps[2]!.querySelector('.nara-thread-icon-wrap')!;
      expect(offlineIcon.classList.contains('offline')).toBe(true);
      expect(offlineIcon.querySelector('.nara-thread-avatar-dot')).toBeNull();

      const plainIcon = wraps[3]!.querySelector('.nara-thread-icon-wrap')!;
      expect(plainIcon.classList.contains('has-buddy-avatar')).toBe(false);
      expect(plainIcon.getAttribute('role')).toBeNull();
      expect(plainIcon.querySelector('.nara-buddy-avatar')).toBeNull();
      expect(plainIcon.querySelector('.nara-thread-crystal')).not.toBeNull();

      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      act(() => {
        vi.advanceTimersByTime(450);
      });
      const hoverCard = document.body.querySelector('.nara-thread-hover-card')!;
      expect(hoverCard.textContent).toContain('Created by');
      expect(hoverCard.textContent).toContain('Cindy');
      expect(hoverCard.querySelector('.nara-thread-hover-buddy .nara-buddy-avatar')).not.toBeNull();

      act(() => {
        wraps[0]!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
      });

      renderThreadSidebar({
        threads: [runningTask, plainTask],
        buddies: [cindy],
        isMobile: true,
        filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
      });
      const mobileRows = [...container.querySelectorAll<HTMLAnchorElement>('a.nara-thread-row')];
      expect(mobileRows[0]!.title).toContain('Created by Cindy');
      expect(mobileRows[1]!.title).not.toContain('Created by');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells same-named Buddy tasks apart by the group they came from', () => {
    vi.useFakeTimers();
    try {
      const dash: BuddyProfile = {
        id: 'mac-1::bot-dash',
        botId: 'bot-dash',
        executorId: 'mac-1',
        executorName: 'siena',
        executorOnline: true,
        name: 'Dash',
        description: null,
        avatar: null,
        avatarColor: 'blue',
        status: 'active',
        canonicalSessionId: 's-dash-main',
        canonicalThreadId: 'mac-1::s-dash-main',
        sessionIds: ['s-dash-main'],
        lastActivityAt: 10_000,
        running: false,
        needsYou: false,
      };
      const task = (id: string, updatedAt: number, origin: Record<string, string>) =>
        makeThread({
          id,
          title: 'Weekly summary',
          updatedAt,
          createdBySession: { sessionId: `s-${id}`, ...origin },
        });
      const threads = [
        task('t-home', 5_000, { botId: 'bot-dash', groupName: 'Household' }),
        task('t-squad', 4_000, { botId: 'bot-dash', groupName: 'Release Squad' }),
        task('t-person', 3_000, { groupId: 'g-1', groupName: 'Visitors' }),
      ];
      const filters = { ...DEFAULT_THREAD_FILTERS, groupByProject: false };
      const inlineGroups = () =>
        [...container.querySelectorAll('.nara-thread-origin-group')].map((el) => el.textContent);

      renderThreadSidebar({ threads, buddies: [dash], filters });
      expect(inlineGroups()).toEqual([]);
      const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
      const hoverText = (wrap: HTMLElement) => {
        act(() => {
          wrap.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        });
        act(() => {
          vi.advanceTimersByTime(450);
        });
        const text = document.body.querySelector('.nara-thread-hover-card')!.textContent;
        act(() => {
          wrap.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        });
        return text;
      };
      expect(hoverText(wraps[0]!)).toContain('GroupHousehold');
      expect(hoverText(wraps[1]!)).toContain('GroupRelease Squad');
      expect(hoverText(wraps[2]!)).not.toContain('Visitors');

      renderThreadSidebar({ threads, buddies: [dash], scopedBuddy: dash, isMobile: true, filters });
      expect(inlineGroups()).toEqual(['Household', 'Release Squad']);
      const rows = [...container.querySelectorAll<HTMLAnchorElement>('a.nara-thread-row')];
      expect(rows[0]!.title).toContain('Created by Dash · Household');
      expect(rows[2]!.title).not.toContain('Visitors');

      const running = { ...threads[0]!, running: true };
      const item = { thread: running, status: 'pending', unreadDone: false, isRunning: true, activityAtMs: 5_000 } as const;
      renderThreadSidebar({ threads: [running], buddies: [dash], scopedBuddy: dash, buddyTasks: [item], filters });
      expect(container.querySelector('.nara-thread-row .nara-sr-only')?.textContent).toBe('Running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves creator Buddy avatar during inline rename, on scheduled tasks, and omits it on Orca workers', () => {
    const cindy: BuddyProfile = {
      id: 'buddy:cindy',
      botId: 'bot-cindy',
      executorId: 'mac-1',
      executorName: 'siena',
      executorOnline: true,
      name: 'Cindy',
      description: null,
      avatar: null,
      avatarColor: 'blue',
      status: 'active',
      canonicalSessionId: 's-cindy-main',
      canonicalThreadId: 'mac-1::s-cindy-main',
      sessionIds: ['s-cindy-main'],
      lastActivityAt: 10_000,
      running: false,
      needsYou: false,
    };
    const pausedSchedule = {
      id: 'mac-1::sched-paused',
      scheduleId: 'sched-paused',
      executorId: 'mac-1',
      executorName: 'siena',
      executorOnline: true,
      name: 'Nightly',
      prompt: 'Check',
      status: 'paused' as const,
      enabled: false,
      manual: false,
      cronExpr: '0 0 * * *',
      nextFireAt: null,
      lastRunAt: null,
      lastRunStatus: 'failed' as const,
      runCount: 1,
      unreadFailedCount: 1,
      targetThreadId: 't-buddy-sched',
      workingDir: null,
      projectName: null,
      recentRuns: [],
    };
    const worker = makeThread({
      id: 't-worker',
      sessionId: 't-worker',
      title: 'Worker · tester',
      orcaRole: 'worker',
      createdBySession: { sessionId: 's-cindy-main', botId: 'bot-cindy' },
    });
    const lead = makeThread({
      id: 't-buddy-lead',
      sessionId: 't-buddy-lead',
      title: 'Buddy lead',
      orcaRole: 'lead',
      orcaWorkerCount: 1,
      orcaWorkers: [worker],
      updatedAt: 5_000,
      createdBySession: { sessionId: 's-cindy-main', botId: 'bot-cindy' },
    });
    const scheduledBuddyTask = makeThread({
      id: 't-buddy-sched',
      sessionId: 't-buddy-sched',
      title: 'Buddy scheduled task',
      running: true,
      updatedAt: 4_000,
      createdBySession: { sessionId: 's-cindy-main', botId: 'bot-cindy' },
    });

    renderThreadSidebar({
      threads: [
        lead,
        scheduledBuddyTask,
        makeThread({ id: 't-generated', title: 'Nightly run', isAutomationThread: true }),
      ],
      buddies: [cindy],
      scheduleIndex: {
        byTargetThreadId: new Map([['t-buddy-sched', [pausedSchedule]]]),
        byScheduleKey: new Map([[pausedSchedule.id, pausedSchedule]]),
        byRunThreadId: new Map([['t-generated', pausedSchedule]]),
      },
      renamingThreadId: 't-buddy-lead',
      onSelectWorker: vi.fn(),
      filters: { ...DEFAULT_THREAD_FILTERS, groupByProject: false },
    });

    const editingIcon = container.querySelector('.nara-thread-row.editing .nara-thread-icon-wrap')!;
    expect(editingIcon.classList.contains('has-buddy-avatar')).toBe(true);
    expect(editingIcon.querySelector('.nara-buddy-avatar')).not.toBeNull();
    expect(editingIcon.querySelector('.nara-thread-crystal')).toBeNull();

    const workerIcon = container.querySelector('.nara-thread-child-wrap .nara-thread-icon-wrap')!;
    expect(workerIcon.querySelector('.nara-buddy-avatar')).toBeNull();
    expect(workerIcon.querySelector('.nara-thread-crystal')).not.toBeNull();

    const generated = container.querySelector('[data-scroll-key="t:t-generated"]')!;
    expect(generated.querySelector('.nara-thread-icon-wrap .nara-thread-crystal')).not.toBeNull();
    expect(generated.querySelector('.nara-thread-title-row .is-paused .lucide-clock')).not.toBeNull();
    expect(generated.querySelector('.nara-thread-badge-dot.failed')).not.toBeNull();

    const schedWrap = container.querySelector('[data-scroll-key="t:t-buddy-sched"]')!;
    const schedIcon = schedWrap.querySelector('.nara-thread-icon-wrap')!;
    expect(schedIcon.classList.contains('has-buddy-avatar')).toBe(true);
    expect(schedIcon.querySelector('.lucide-clock')).toBeNull();
    expect(schedIcon.querySelector('.nara-buddy-avatar')).not.toBeNull();
    expect(schedIcon.querySelector('.nara-thread-avatar-dot.running')).not.toBeNull();
    expect(schedIcon.querySelector('.nara-thread-badge-dot.failed')).not.toBeNull();
    expect(schedWrap.querySelector('.nara-thread-title-row .nara-thread-meta-icon.is-paused .lucide-clock')).not.toBeNull();
  });
});
