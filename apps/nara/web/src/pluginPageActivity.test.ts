import { describe, expect, it } from 'vitest';
import { buildHomeDesk } from './homeDesk';
import { countsTowardAppBadge } from './orcaWorkerActivity';
import {
  hasRunningTurn,
  pluginPageBaseThread,
  projectPluginPageThread,
  type PluginPageActivityPhase,
} from './pluginPageActivity';
import { readArchiveBlock } from './taskOps/bulkTasks';
import type { UnifiedThread } from './types';

function page(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::page',
    sessionId: 'page',
    executorId: 'dev-1',
    executorName: 'Mac',
    executorOnline: true,
    title: 'Release Radar',
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: null,
    model: null,
    source: 'plugin-page',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

const UNREAD_ERROR: Partial<UnifiedThread> = {
  needsYou: true,
  unreadAttention: true,
  hasError: true,
  waitingOn: 'user',
  pendingInteractionCount: 1,
};

describe('projectPluginPageThread', () => {
  it('shows a running page as running instead of its old unread error', () => {
    const base = page({ ...UNREAD_ERROR, pluginPageActivityPhase: 'running' });
    const shown = projectPluginPageThread(base);
    expect(shown).toMatchObject({
      running: true,
      needsYou: false,
      unreadAttention: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
    });
    expect(shown.hasError).toBeUndefined();
    expect(buildHomeDesk([shown])).toMatchObject({ attention: [], running: [shown], recent: [] });
    expect(pluginPageBaseThread(shown)).toBe(base);
    expect(base).toMatchObject(UNREAD_ERROR);
  });

  it('shows a waiting page as needing the user everywhere', () => {
    const shown = projectPluginPageThread(
      page({ ...UNREAD_ERROR, pluginPageActivityPhase: 'needs-interaction' }),
    );
    expect(shown).toMatchObject({ running: false, needsYou: true, waitingOn: 'user' });
    expect(shown.hasError).toBeUndefined();
    expect(buildHomeDesk([shown]).attention).toEqual([shown]);
    expect(countsTowardAppBadge(shown, new Set())).toBe(true);
  });

  it.each<PluginPageActivityPhase | undefined>(['idle', 'completed', 'error', undefined])(
    'leaves the unread state alone for phase %s',
    (pluginPageActivityPhase) => {
      const base = page({ ...UNREAD_ERROR, pluginPageActivityPhase });
      expect(projectPluginPageThread(base)).toBe(base);
    },
  );

  it('ignores phases on other tasks, archived pages and offline running pages', () => {
    for (const base of [
      page({ source: 'desktop', pluginPageActivityPhase: 'running' }),
      page({ status: 'archived', pluginPageActivityPhase: 'needs-interaction' }),
      page({ executorOnline: false, pluginPageActivityPhase: 'running' }),
    ]) {
      expect(projectPluginPageThread(base)).toBe(base);
    }
  });

  it('keeps running and waiting pages archivable because they have no turn to stop', () => {
    for (const phase of ['running', 'needs-interaction'] as const) {
      const shown = projectPluginPageThread(page({ pluginPageActivityPhase: phase }));
      expect(hasRunningTurn(shown)).toBe(false);
      expect(readArchiveBlock(shown, { pendingCreation: false })).toBeNull();
    }
    expect(readArchiveBlock(page({ source: 'desktop', running: true }), { pendingCreation: false })).toBe(
      'running',
    );
  });
});
