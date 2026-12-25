// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayShortcuts } from '../app/types';
import { I18nProvider } from '../i18n';
import type { BuddyProfile, UnifiedThread } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  getCachedThreads: vi.fn(() => null as { threads: UnifiedThread[] } | null),
  listThreads: vi.fn(async () => ({ threads: [] as UnifiedThread[] })),
}));

vi.mock('../api', () => ({
  api: {
    getCachedThreads: apiMocks.getCachedThreads,
    listThreads: apiMocks.listThreads,
  },
}));

import { CommandPaletteModal, type CommandPaletteModalProps } from './CommandPaletteModal';

const DISPLAY_SHORTCUTS: DisplayShortcuts = {
  commandPalette: '⌘K',
  toggleSidebar: '⌘B',
  toggleRightSidebar: '⌘⌥B',
  searchThreads: '⌘⇧K',
  newThread: '⌘⇧O',
  goBuddy: '⌘1',
  goThreads: '⌘2',
  goStatus: '⌘3',
  goAutomations: '⌘4',
  goProjects: '⌘5',
  openPreferences: '⌘,',
  openShortcuts: '⌘/',
  closeTab: '⌥W',
  cycleTheme: '⌘⇧L',
  sendMessage: '⌘Enter',
};

function makeThread(overrides: Partial<UnifiedThread> & { id: string }): UnifiedThread {
  const [executorId = 'dev-1', sessionId = overrides.id] = overrides.id.split('::');
  return {
    sessionId,
    executorId,
    executorName: 'Studio Mac',
    executorOnline: true,
    title: 'Sample thread',
    preview: '',
    workingDir: '/workspace/alpha',
    projectDir: '/workspace/alpha',
    projectName: 'alpha',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: Date.parse('2026-12-10T10:00:00.000Z'),
    updatedAt: Date.parse('2026-12-14T10:00:00.000Z'),
    ...overrides,
  };
}

const ACTIVE_THREADS: UnifiedThread[] = [
  makeThread({
    id: 'dev-1::s-alpha',
    title: 'Fix login redirect',
    workingDir: '/workspace/project-alpha',
    projectDir: '/workspace/project-alpha',
    projectName: 'project-alpha',
    updatedAt: Date.parse('2026-12-14T11:00:00.000Z'),
  }),
  makeThread({
    id: 'dev-1::s-beta',
    title: 'Draft release notes',
    workingDir: '/workspace/docs',
    projectDir: '/workspace/docs',
    projectName: 'docs',
    updatedAt: Date.parse('2026-12-14T09:00:00.000Z'),
  }),
  makeThread({
    id: 'dev-1::s-gamma',
    title: 'Tidy auth helpers',
    workingDir: '/workspace/project-alpha',
    projectDir: '/workspace/project-alpha',
    projectName: 'project-alpha',
    updatedAt: Date.parse('2026-12-14T08:00:00.000Z'),
  }),
  makeThread({
    id: 'dev-1::s-buddy',
    title: 'Cindy',
    isBuddyThread: true,
    companionId: 'bot-cindy',
  }),
  makeThread({
    id: 'dev-1::s-worker',
    title: 'Worker · Unity',
    orcaRole: 'worker',
  }),
];

const ARCHIVED_THREADS: UnifiedThread[] = [
  makeThread({
    id: 'dev-1::s-arch',
    title: 'Login legacy migration',
    workingDir: '/workspace/project-alpha',
    projectDir: '/workspace/project-alpha',
    projectName: 'project-alpha',
    status: 'archived',
    updatedAt: Date.parse('2026-12-01T10:00:00.000Z'),
  }),
];

const BUDDIES: BuddyProfile[] = [
  {
    id: 'buddy-cindy',
    botId: 'bot-cindy',
    name: 'Cindy',
    executorId: 'dev-1',
    executorName: 'Studio Mac',
    executorOnline: true,
    running: false,
    needsYou: false,
    canonicalThreadId: 'dev-1::s-buddy',
    updatedAt: Date.parse('2026-12-14T10:00:00.000Z'),
  },
];

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function optionLabels(host: HTMLElement): string[] {
  return Array.from(host.querySelectorAll<HTMLElement>('[role="option"]')).map(
    (el) => el.querySelector('.nara-palette-row-label')?.textContent ?? '',
  );
}

describe('CommandPaletteModal', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getCachedThreads.mockReturnValue(null);
    apiMocks.listThreads.mockResolvedValue({ threads: ARCHIVED_THREADS });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function renderPalette(overrides: Partial<CommandPaletteModalProps> = {}) {
    const props: CommandPaletteModalProps = {
      open: true,
      isMac: true,
      isMobile: false,
      threads: ACTIVE_THREADS,
      statusMode: 'active',
      activeThread: ACTIVE_THREADS[0]!,
      canToggleRightSidebar: true,
      canCreateThread: true,
      canCloseFeatureTab: false,
      canRenameActiveThread: true,
      buddies: BUDDIES,
      activeBuddyId: 'buddy-cindy',
      displayShortcuts: DISPLAY_SHORTCUTS,
      onClose: vi.fn(),
      onOpenThread: vi.fn(),
      onSelectBuddy: vi.fn(),
      onNewThread: vi.fn(),
      onOpenSearch: vi.fn(),
      onGoThreads: vi.fn(),
      onGoAutomations: vi.fn(),
      onGoProjects: vi.fn(),
      onOpenStatus: vi.fn(),
      onOpenUsage: vi.fn(),
      onToggleSidebar: vi.fn(),
      onToggleRightSidebar: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenShortcuts: vi.fn(),
      onCycleTheme: vi.fn(),
      onCloseFeatureTab: vi.fn(),
      onArchiveToggleThread: vi.fn(),
      onTogglePinThread: vi.fn(),
      onSnoozeThread: vi.fn(),
      onEditTagsThread: vi.fn(),
      onRenameThread: vi.fn(),
      onForkThread: vi.fn(),
      onCopyThreadLink: vi.fn(),
      onOpenThreadInNewTab: vi.fn(),
      onShareThread: vi.fn(),
      onDeleteThread: vi.fn(),
      ...overrides,
    };
    act(() => {
      root.render(
        <I18nProvider>
          <CommandPaletteModal {...props} />
        </I18nProvider>,
      );
    });
    return props;
  }

  it('opens the buddy before the settings command for a name match', () => {
    const props=renderPalette({onBuddySettings:vi.fn()});
    const input=host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    act(()=>setInputValue(input,'>Cindy'));
    expect(optionLabels(host)).toEqual(['Cindy','Settings for Cindy']);
    act(()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))});
    expect(props.onSelectBuddy).toHaveBeenCalledWith(BUDDIES[0]);
    expect(props.onBuddySettings).not.toHaveBeenCalled();
  });

  it('filters threads, projects, and commands, supports > and @ prefixes, and excludes buddy/worker threads', () => {
    const props = renderPalette();
    expect(optionLabels(host)).toContain('Fix login redirect');
    expect(optionLabels(host)).not.toContain('Worker · Unity');
    expect(optionLabels(host)).not.toContain('Login legacy migration');

    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    act(() => setInputValue(input, '>archive'));
    expect(optionLabels(host)).not.toContain('Fix login redirect');
    expect(optionLabels(host)).toContain('Archive');

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onArchiveToggleThread).toHaveBeenCalledWith(ACTIVE_THREADS[0]);
  });

  it('drills into a project with Tab/Enter and exits back with Backspace or Shift+Tab', () => {
    const props = renderPalette();
    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;

    act(() => setInputValue(input, '@alpha'));
    expect(optionLabels(host)).toEqual(['project-alpha']);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe('');
    expect(host.querySelector('.nara-palette-scope-label')?.textContent).toBe('project-alpha');
    expect(optionLabels(host)).toEqual(['Fix login redirect', 'Tidy auth helpers']);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe('@alpha');
    expect(host.querySelector('.nara-palette-scope-chip')).toBeNull();

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(host.querySelector('.nara-palette-scope-chip')).not.toBeNull();

    act(() => setInputValue(input, 'tidy'));
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(input.value).toBe('@alpha');

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onOpenThread).toHaveBeenCalledWith(ACTIVE_THREADS[2]);
  });

  it('lazily fetches archived threads and switches status tabs via Mod+Arrows', async () => {
    renderPalette();
    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;

    expect(apiMocks.listThreads).not.toHaveBeenCalled();

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(apiMocks.listThreads).toHaveBeenCalledWith('archived', 80, null, false);
    expect(optionLabels(host)).toContain('Login legacy migration');

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');

    act(() => setInputValue(input, 'login'));
    expect(optionLabels(host)).toContain('Fix login redirect');
    expect(optionLabels(host)).toContain('Login legacy migration');

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, bubbles: true, cancelable: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
  });

  it('closes on Escape and never exposes runner names on project or thread rows', () => {
    const props = renderPalette();
    const dialog = host.querySelector<HTMLElement>('[data-testid="command-palette-dialog"]')!;
    expect(dialog.textContent).not.toContain('Studio Mac');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('recovers when switching away from Archived before the lazy fetch finishes', async () => {
    const archivedThread = makeThread({
      id: 'dev-1::s-arch-recover',
      title: 'Login legacy migration',
      status: 'archived',
    });
    let resolveList: ((value: { threads: UnifiedThread[] }) => void) | null = null;
    apiMocks.listThreads.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );

    renderPalette();
    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));

    act(() => tabs[1]!.click());
    expect(apiMocks.listThreads).toHaveBeenCalledTimes(1);
    act(() => tabs[0]!.click());
    await act(async () => {
      resolveList?.({ threads: [archivedThread] });
      await Promise.resolve();
    });
    act(() => tabs[1]!.click());

    expect(optionLabels(host)).toContain('Login legacy migration');
    expect(input.value).toBe('');
  });

  it('includes archived Orca workers in Archived/All tabs and tracks aria-activedescendant on the combobox input', () => {
    const archivedWorker = makeThread({
      id: 'dev-1::w-arch',
      title: 'Archived worker audit',
      status: 'archived',
      orcaRole: 'worker',
    });
    const activeWorker = makeThread({
      id: 'dev-1::w-act',
      title: 'Active worker live',
      status: 'active',
      orcaRole: 'worker',
    });
    renderPalette({
      threads: [
        makeThread({ id: 'dev-1::s1', title: 'Fix login redirect' }),
        activeWorker,
        archivedWorker,
      ],
    });
    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    const firstActiveId = input.getAttribute('aria-activedescendant');
    expect(firstActiveId).toBeTruthy();
    expect(document.getElementById(firstActiveId!)?.getAttribute('aria-selected')).toBe('true');

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    const secondActiveId = input.getAttribute('aria-activedescendant');
    expect(secondActiveId).not.toBe(firstActiveId);
    expect(document.getElementById(secondActiveId!)?.getAttribute('aria-selected')).toBe('true');

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => tabs[1]!.click());
    expect(optionLabels(host)).toContain('Archived worker audit');
    expect(optionLabels(host)).not.toContain('Active worker live');
  });

  it('keeps pin/archive/delete commands enabled for non-canonical Buddy threads while suppressing them for canonical Buddy threads', () => {
    const canonicalBuddyThread = makeThread({
      id: 'dev-1::s-buddy',
      title: 'Cindy',
      isBuddyThread: true,
    });
    const nonCanonicalBuddyThread = makeThread({
      id: 'dev-1::s-buddy-task',
      title: 'Buddy task',
      isBuddyThread: true,
    });

    renderPalette({ activeThread: canonicalBuddyThread });
    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    act(() => setInputValue(input, '>'));
    expect(optionLabels(host)).not.toContain('Archive');
    expect(optionLabels(host)).not.toContain('Delete');
    expect(optionLabels(host)).not.toContain('Pin');

    renderPalette({ activeThread: nonCanonicalBuddyThread });
    const input2 = host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    act(() => setInputValue(input2, '>'));
    expect(optionLabels(host)).toContain('Archive');
    expect(optionLabels(host)).toContain('Delete');
    expect(optionLabels(host)).toContain('Pin');
  });

  it('matches macOS NFD project and thread labels for NFC and ASCII queries without corrupting highlights', () => {
    const nfdName = 'café'.normalize('NFD');
    const nfcName = 'café'.normalize('NFC');
    const nfdTitle = 'Fix café deploy'.normalize('NFD');
    renderPalette({
      threads: [
        makeThread({
          id: 'dev-1::s-nfd',
          title: nfdTitle,
          workingDir: `/workspace/${nfdName}`,
          projectDir: `/workspace/${nfdName}`,
          projectName: nfdName,
          updatedAt: Date.parse('2026-12-14T12:00:00.000Z'),
        }),
        makeThread({
          id: 'dev-1::s-nfc',
          title: 'Older NFC thread',
          workingDir: `/workspace/${nfcName}`,
          projectDir: `/workspace/${nfcName}`,
          projectName: nfcName,
          updatedAt: Date.parse('2026-12-14T08:00:00.000Z'),
        }),
      ],
    });
    const input = host.querySelector<HTMLInputElement>('.nara-palette-input')!;
    act(() => setInputValue(input, `@${nfcName}`));
    expect(optionLabels(host)).toEqual([nfcName, nfdName]);
    act(() => setInputValue(input, `@${nfdName}`));
    expect(optionLabels(host)).toEqual([nfdName, nfcName]);
    for (const query of [nfcName, 'cafe']) {
      act(() => setInputValue(input, query));
      const labels = optionLabels(host);
      expect(labels).toContain(nfdName);
      expect(labels).toContain(nfdTitle);
    }
  });
});
