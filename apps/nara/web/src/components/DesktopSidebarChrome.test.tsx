// @vitest-environment jsdom
// Basis: The desktop sidebar used a full-width text switcher that squeezed "Automations" under its own status dot; it is now a two-way icon switch in the header, and Projects lives in the account menu.
// Coverage gap: No test mounted DesktopSidebarHeader or AccountMenu, so icon-only controls could lose their accessible names, tooltips, status text or routing.
// Minimal failing input: Rendering the header with needs/failed signals and the account menu with Projects current.
// Tier: unit
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountMenu, type AccountMenuProps } from '../app/AccountMenu';
import { I18nProvider } from '../i18n';
import { DesktopSidebarHeader, type DesktopSidebarChromeProps } from './DesktopSidebarChrome';
import { OutboxCountsContext } from './OutboxMark';

function makeChrome(overrides: Partial<DesktopSidebarChromeProps> = {}): DesktopSidebarChromeProps {
  return {
    section: 'threads',
    atHome: false,
    working: false,
    canCreateThread: true,
    newThreadShortcut: 'N',
    toggleSidebarShortcut: 'B',
    signals: { threads: null, automations: null },
    navTitles: { threads: 'Tasks (T)', automations: 'Automations (A)' },
    initials: 'YU',
    accountDisplayName: 'Yunjie',
    accountOpen: false,
    accountTriggerRef: { current: null },
    serverConnectionState: 'connected',
    onlineRunnerCount: 1,
    partialSyncWarning: false,
    updateNotice: null,
    onHome: vi.fn(),
    onNewThread: vi.fn(),
    onNavigate: vi.fn(),
    onToggleSidebar: vi.fn(),
    onToggleAccount: vi.fn(),
    ...overrides,
  };
}

describe('desktop sidebar navigation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const renderHeader = (chrome: DesktopSidebarChromeProps) =>
    act(() =>
      root.render(
        <I18nProvider>
          <DesktopSidebarHeader
            chrome={chrome}
            searchOpen={false}
            searchLabel="Search"
            onToggleSearch={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
  const items = () => [...container.querySelectorAll<HTMLButtonElement>('.nara-side-switch-item')];
  const byLabel = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

  it('names both icons, spells out their status in the tooltip, and routes clicks', () => {
    const chrome = makeChrome({ signals: { threads: 'needs', automations: 'failed' } });
    renderHeader(chrome);
    expect(
      items().map((item) => [
        item.getAttribute('aria-label'),
        item.dataset.tooltip,
        item.getAttribute('aria-description'),
        item.getAttribute('aria-current'),
        item.textContent,
      ]),
    ).toEqual([
      ['Tasks', 'Tasks (T) · Need you', 'Need you', 'page', ''],
      ['Automations', 'Automations (A) · Failed', 'Failed', null, ''],
    ]);
    expect(items()[0]!.querySelector('.nara-side-switch-dot.needs')).not.toBeNull();
    expect(items()[1]!.querySelector('.nara-side-switch-dot.failed')).not.toBeNull();
    act(() => items()[1]!.click());
    expect(chrome.onNavigate).toHaveBeenCalledExactlyOnceWith('automations');
  });

  it('highlights neither icon on Projects and shows no dot without a signal', () => {
    renderHeader(makeChrome({ section: 'projects' }));
    expect(items()).toHaveLength(2);
    expect(items().some((item) => item.hasAttribute('aria-current'))).toBe(false);
    expect(container.querySelector('.nara-side-switch-dot')).toBeNull();
  });

  it('surfaces waiting and failed outbox signals on the Tasks icon', () => {
    act(() =>
      root.render(
        <I18nProvider>
          <OutboxCountsContext.Provider value={new Map([['t1', { waiting: 2, failed: 0 }]])}>
            <DesktopSidebarHeader
              chrome={makeChrome({ signals: { threads: 'waiting', automations: null } })}
              searchOpen={false}
              searchLabel="Search"
              onToggleSearch={vi.fn()}
            />
          </OutboxCountsContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(items()[0]!.querySelector('.nara-side-switch-dot.waiting')).not.toBeNull();
    expect(items()[0]!.getAttribute('aria-description')).toBe('2 waiting to send');
    expect(items()[0]!.dataset.tooltip).toBe('Tasks (T) · 2 waiting to send');

    act(() =>
      root.render(
        <I18nProvider>
          <OutboxCountsContext.Provider value={new Map([['t1', { waiting: 0, failed: 1 }]])}>
            <DesktopSidebarHeader
              chrome={makeChrome({ signals: { threads: 'failed', automations: null } })}
              searchOpen={false}
              searchLabel="Search"
              onToggleSearch={vi.fn()}
            />
          </OutboxCountsContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(items()[0]!.querySelector('.nara-side-switch-dot.failed')).not.toBeNull();
    expect(items()[0]!.getAttribute('aria-description')).toBe('1 not sent');
    expect(items()[0]!.dataset.tooltip).toBe('Tasks (T) · 1 not sent');
  });

  it('starts a new task from the icon button, and explains itself instead when no device is online', () => {
    const online = makeChrome();
    renderHeader(online);
    expect(byLabel('New task').dataset.tooltip).toBe('New task (N)');
    act(() => byLabel('New task').click());
    expect(online.onNewThread).toHaveBeenCalledOnce();

    const offline = makeChrome({ canCreateThread: false });
    renderHeader(offline);
    expect(byLabel('New task').getAttribute('aria-disabled')).toBe('true');
    expect(byLabel('New task').dataset.tooltip).toBe('No online devices available');
    act(() => byLabel('New task').click());
    expect(offline.onNewThread).not.toHaveBeenCalled();
  });

  it('opens Projects from the account menu and marks it current', () => {
    const onOpenProjects = vi.fn();
    const props = {
      menuRef: { current: null },
      isMobile: false,
      auth: { authenticated: true },
      controller: null,
      theme: 'system',
      navSection: 'projects',
      activeSyncErrors: 0,
      onlineRunnerCount: 1,
      displayShortcuts: {},
      projectsMenuTitle: 'Projects (P)',
      projectsActive: true,
      statusMenuTitle: 'Status',
      preferencesMenuTitle: 'Settings',
      signingOut: false,
      onOpenProjects,
    } as unknown as AccountMenuProps;
    act(() =>
      root.render(
        <I18nProvider>
          <AccountMenu {...props} />
        </I18nProvider>,
      ),
    );
    const projects = container.querySelector<HTMLButtonElement>('button[title="Projects (P)"]')!;
    expect(projects.textContent).toBe('Projects');
    expect(projects.getAttribute('aria-current')).toBe('page');
    act(() => projects.click());
    expect(onOpenProjects).toHaveBeenCalledOnce();
  });
});
