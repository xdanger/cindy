// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { I18nProvider, setActiveLocaleForTests } from '../i18n';
import { en } from '../i18n/en';
import type { UnifiedSchedule } from '../types';
import type { ListReadState } from '../listReadState';
import { AutomationsSidebar } from './AutomationsSidebar';

function makeSchedule(overrides: Partial<UnifiedSchedule> & { scheduleId: string; name: string }): UnifiedSchedule {
  const executorId = overrides.executorId ?? 'dev-1';
  return {
    id: `${executorId}::${overrides.scheduleId}`,
    executorId,
    executorName: 'Studio',
    executorOnline: true,
    prompt: 'Check status',
    status: 'active',
    source: 'user',
    projectConfigId: null,
    cronExpr: '*/30 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    intervalMs: 30 * 60 * 1000,
    targetSessionId: null,
    targetThreadId: null,
    persistentSession: false,
    workingDir: '/repo',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5.4',
    executionMode: 'agent',
    silentWhenIdle: true,
    hasWebhook: false,
    hasPreRunHook: true,
    nextFireAt: null,
    lastFiredAt: 1_000,
    lastFinishedAt: 2_000,
    expireAt: null,
    createdAt: 500,
    updatedAt: 2_000,
    running: false,
    unreadCount: 0,
    unreadFailedCount: 0,
    latestRunStatus: 'success',
    latestRunAt: 1_000,
    latestRunSessionId: null,
    latestRunThreadId: null,
    recentRuns: [],
    ...overrides,
  };
}

describe('AutomationsSidebar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('nara_locale', 'en');
    setActiveLocaleForTests('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderSidebar(
    schedules: UnifiedSchedule[],
    listState?: ListReadState,
  ): Promise<void> {
    await act(async () => {
      root.render(
        <I18nProvider>
          <AutomationsSidebar
            schedules={schedules}
            selectedScheduleId={null}
            listState={listState}
            onSelectSchedule={() => {}}
          />
        </I18nProvider>,
      );
    });
  }

  it('says when automations are loading or could not be read instead of calling them empty', async () => {
    const shown = () => container.querySelector('.nara-empty-muted')?.textContent;
    await renderSidebar([], 'loading');
    expect(shown()).toBe('Loading automations…');
    await renderSidebar([], 'failed');
    expect(shown()).toBe('Couldn’t load automations');
    await renderSidebar([]);
    expect(shown()).toBe('No automations');
  });

  it('keeps schedule clocks beside titles and failure badges on the crystal', async () => {
    await renderSidebar([
      makeSchedule({ scheduleId: 'running', name: 'Running', running: true }),
      makeSchedule({ scheduleId: 'paused', name: 'Paused', status: 'paused', unreadFailedCount: 1 }),
    ]);

    expect(container.querySelectorAll('.nara-auto-row .nara-thread-icon-wrap .nara-thread-crystal')).toHaveLength(2);
    expect(container.querySelector('.nara-thread-icon-wrap .lucide-clock')).toBeNull();
    expect(container.querySelector('.nara-thread-icon-wrap.running + .nara-thread-body .scheduled-active .lucide-clock')).not.toBeNull();
    expect(container.querySelector('.nara-thread-title-row .is-paused .lucide-clock')).not.toBeNull();
    expect(container.querySelector('.nara-thread-icon-wrap .nara-thread-badge-dot.failed')).not.toBeNull();
  });

  it('excludes schedules with only transient quiet failures from the Failed filter while keeping active failures', async () => {
    const quietSchedule = makeSchedule({
      scheduleId: 'sch-quiet',
      name: 'Quiet precheck',
      latestRunStatus: 'failed',
      hasActiveFailure: false,
      unreadCount: 0,
      unreadFailedCount: 0,
    });
    const activeReadFailure = makeSchedule({
      scheduleId: 'sch-read-fail',
      name: 'Read active failure',
      latestRunStatus: 'failed',
      hasActiveFailure: true,
      unreadCount: 0,
      unreadFailedCount: 0,
    });
    const fallbackFailure = makeSchedule({
      scheduleId: 'sch-fallback',
      name: 'Fallback failure',
      latestRunStatus: 'interrupted',
      unreadCount: 0,
      unreadFailedCount: 0,
    });

    await renderSidebar([quietSchedule, activeReadFailure, fallbackFailure]);

    const filterButtons = [...container.querySelectorAll<HTMLButtonElement>('.nara-status-btn')];
    const failedBtn = filterButtons.find((btn) => btn.textContent?.includes(en['automations.filter.failed']));
    expect(failedBtn).toBeDefined();
    expect(failedBtn!.querySelector('.nara-status-count')?.textContent).toBe('2');

    const quietRow = [...container.querySelectorAll('.nara-auto-row')].find((row) =>
      row.textContent?.includes('Quiet precheck'),
    );
    expect(quietRow?.querySelector('.nara-thread-badge-dot')).toBeNull();

    await act(async () => {
      failedBtn!.click();
    });

    const visibleNames = [...container.querySelectorAll('.nara-auto-row .nara-thread-title')].map(
      (el) => el.textContent,
    );
    expect(visibleNames).toEqual(['Read active failure', 'Fallback failure']);
  });

  it('omits the Failed filter pill when all failed runs are transient quiet', async () => {
    await renderSidebar([
      makeSchedule({
        scheduleId: 'sch-quiet',
        name: 'Quiet only',
        latestRunStatus: 'failed',
        hasActiveFailure: false,
        unreadCount: 0,
        unreadFailedCount: 0,
      }),
    ]);

    const filterButtons = [...container.querySelectorAll<HTMLButtonElement>('.nara-status-btn')];
    const failedBtn = filterButtons.find((btn) => btn.textContent?.includes(en['automations.filter.failed']));
    expect(failedBtn).toBeUndefined();
  });

  it('matches macOS NFD automation project names with NFC and ASCII search queries', async () => {
    const nfdProject = 'café'.normalize('NFD');
    const schedules = [
      makeSchedule({ scheduleId: 's-nfd', name: 'Menu sync', projectName: nfdProject }),
      makeSchedule({ scheduleId: 's-other', name: 'Other sync', projectName: 'other' }),
    ];
    await act(async () => {
      root.render(
        <I18nProvider>
          <AutomationsSidebar
            schedules={schedules}
            selectedScheduleId={null}
            desktopChrome={{
              section: 'automations',
              atHome: false,
              working: false,
              canCreateThread: false,
              newThreadShortcut: '⌘⇧O',
              toggleSidebarShortcut: '⌘B',
              signals: { threads: null, automations: null },
              navTitles: { threads: 'Tasks', automations: 'Automations' },
              initials: 'U',
              accountDisplayName: 'User',
              accountOpen: false,
              accountTriggerRef: { current: null },
              serverConnectionState: 'connected',
              onlineRunnerCount: 1,
              partialSyncWarning: false,
              updateNotice: null,
              onHome: () => {},
              onNewThread: () => {},
              onNavigate: () => {},
              onToggleSidebar: () => {},
              onToggleAccount: () => {},
            }}
            onSelectSchedule={() => {}}
          />
        </I18nProvider>,
      );
    });
    const searchBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${en['threads.searchShort']}"]`)!;
    await act(async () => {
      searchBtn.click();
    });
    const input = container.querySelector<HTMLInputElement>('.nara-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    for (const searchQuery of ['café'.normalize('NFC'), 'cafe']) {
      await act(async () => {
        setter?.call(input, searchQuery);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const visibleNames = [...container.querySelectorAll('.nara-auto-row .nara-thread-title')].map(
        (el) => el.textContent,
      );
      expect(visibleNames).toEqual(['Menu sync']);
    }
  });
});
