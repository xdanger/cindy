// @vitest-environment jsdom
import React, { act } from 'react';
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

import { I18nProvider, setActiveLocaleForTests } from '../i18n';
import { en } from '../i18n/en';
import type { UnifiedSchedule } from '../types';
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

  async function renderSidebar(schedules: UnifiedSchedule[]): Promise<void> {
    await act(async () => {
      root.render(
        <I18nProvider>
          <AutomationsSidebar
            schedules={schedules}
            selectedScheduleId={null}
            loading={false}
            shortcuts={{ toggleSidebar: '⌘B' }}
            onToggleSidebar={() => {}}
            onSelectSchedule={() => {}}
          />
        </I18nProvider>,
      );
    });
  }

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
});
