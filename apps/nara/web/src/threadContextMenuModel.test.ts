// Basis: Amp-style thread right-click menu positioning, capability matrix, URL building, tag localization, and worktree preflight classification mirror Desktop SessionTaskMenu semantics.
// Coverage gap: no prior unit tests covered viewport clamping/submenu flipping, capability gating for archived/offline/buddy/SSH/worker threads, or worktree discardability classification.
// Minimal failing input: context menu opened near bottom-right viewport corner, archived pinned thread, offline runner, Buddy main thread, and unmerged-discardable worktree preflight.
// Tier: unit
import { describe, expect, it } from 'vitest';
import type { TaskTag } from '@cindy/maker-shared';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import { en } from './i18n/en';
import {
  archivesWithoutWorktreeNotice,
  archiveWorktreeWarningKey,
  buildMessageShareUrl,
  buildThreadShareUrl,
  canDiscardWorktreePreflight,
  computeContextMenuPosition,
  computeSubmenuPosition,
  deleteWorktreeWarningKey,
  isDirtyWorktreePreflight,
  isGitOperationWorktreePreflight,
  isUnmergedWorktreePreflight,
  isUnverifiedWorktreePreflight,
  normalizeProjectComparePath,
  resolveContextMenuAnchor,
  resolveTagDisplayName,
  resolveThreadMenuCapabilities,
} from './threadContextMenuModel';
import type { UnifiedThread } from './types';

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::sess-1',
    sessionId: 'sess-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Implement menu',
    preview: null,
    workingDir: '/Users/dev/cindy',
    projectDir: '/Users/dev/cindy',
    projectName: 'cindy',
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('threadContextMenuModel', () => {
  it('clamps root menu coordinates inside viewport bounds', () => {
    expect(
      computeContextMenuPosition(
        { x: 1180, y: 760 },
        { width: 220, height: 320 },
        { width: 1280, height: 800 },
        8,
      ),
    ).toEqual({ x: 1052, y: 472 });

    expect(
      computeContextMenuPosition(
        { x: -12, y: 2 },
        { width: 220, height: 320 },
        { width: 1280, height: 800 },
        8,
      ),
    ).toEqual({ x: 8, y: 8 });
  });

  it('positions submenus to the right when space allows and flips left near the right edge', () => {
    const viewport = { width: 1000, height: 700 };
    expect(
      computeSubmenuPosition(
        { left: 200, top: 120, right: 412, bottom: 150, width: 212, height: 30 },
        { width: 210, height: 180 },
        viewport,
      ),
    ).toEqual({ x: 416, y: 116 });

    expect(
      computeSubmenuPosition(
        { left: 760, top: 600, right: 972, bottom: 630, width: 212, height: 30 },
        { width: 210, height: 180 },
        viewport,
      ),
    ).toEqual({ x: 546, y: 512 });
  });

  it('derives Desktop-parity capability flags across thread states', () => {
    const nowMs = 1_700_000_000_000;
    const active = resolveThreadMenuCapabilities(makeThread(), { nowMs });
    expect(active).toEqual({
      writesBlocked: false,
      canPin: true,
      canMarkUnread: true,
      canSnooze: true,
      canRename: true,
      canFork: true,
      canAutomate: true,
      canTag: true,
      canShare: true,
      canMoveProject: true,
      canArchive: true,
      canUnarchive: false,
      canDelete: true,
      isSnoozed: false,
    });
    expect(
      resolveThreadMenuCapabilities(makeThread({ unreadAttention: true }), { nowMs }).canMarkUnread,
    ).toBe(false);
    expect(
      resolveThreadMenuCapabilities(makeThread({ running: true }), { nowMs }).canMarkUnread,
    ).toBe(false);
    expect(
      resolveThreadMenuCapabilities(makeThread({ source: 'plugin-page' }), { nowMs }).canMarkUnread,
    ).toBe(false);

    // Archived unpinned thread hides Pin, Snooze, Share, Move; keeps Fork + Unarchive + Delete.
    const archived = resolveThreadMenuCapabilities(
      makeThread({ status: 'archived', pinned: false }),
      { nowMs },
    );
    expect(archived.canPin).toBe(false);
    expect(archived.canSnooze).toBe(false);
    expect(archived.canFork).toBe(true);
    expect(archived.canShare).toBe(false);
    expect(archived.canMoveProject).toBe(false);
    expect(archived.canArchive).toBe(false);
    expect(archived.canUnarchive).toBe(true);
    expect(archived.canDelete).toBe(true);

    // Archived pinned thread retains Unpin.
    expect(
      resolveThreadMenuCapabilities(makeThread({ status: 'archived', pinned: true }), { nowMs })
        .canPin,
    ).toBe(true);

    // SSH blocks both Move to project and Fork; Orca worker blocks Move to project.
    const sshCaps = resolveThreadMenuCapabilities(makeThread({ remoteHostId: 'ssh-box' }), { nowMs });
    expect(sshCaps.canMoveProject).toBe(false);
    expect(sshCaps.canFork).toBe(false);
    expect(
      resolveThreadMenuCapabilities(makeThread({ orcaRole: 'worker' }), { nowMs }).canMoveProject,
    ).toBe(false);
    expect(
      resolveThreadMenuCapabilities(
        makeThread({
          taskMove: { state: 'moved', deviceId: 'dev-2', deviceName: 'Laptop', sessionId: 'sess-2' },
        }),
        { nowMs },
      ).canMoveProject,
    ).toBe(false);
    expect(
      resolveThreadMenuCapabilities(makeThread({ source: 'review' }), { nowMs }).canMoveProject,
    ).toBe(false);
    expect(resolveThreadMenuCapabilities(makeThread({ running: true }), { nowMs }).canMoveProject).toBe(
      true,
    );

    // Main Buddy chat disallows pin/rename/fork/archive/delete/snooze/tag/share/move.
    const mainBuddy = resolveThreadMenuCapabilities(makeThread({ isBuddyThread: true }), {
      isMainBuddyThread: true,
      nowMs,
    });
    expect(mainBuddy.canPin).toBe(false);
    expect(mainBuddy.canRename).toBe(false);
    expect(mainBuddy.canFork).toBe(false);
    expect(mainBuddy.canArchive).toBe(false);
    expect(mainBuddy.canDelete).toBe(false);
    expect(mainBuddy.canMoveProject).toBe(false);

    // Snoozed + offline runner detection, indefinite snooze, and wake via newer userSendAt.
    const snoozedOffline = resolveThreadMenuCapabilities(
      makeThread({
        executorOnline: false,
        snoozedUntil: new Date(nowMs + 3_600_000).toISOString(),
        snoozedAt: new Date(nowMs - 1_000).toISOString(),
      }),
      { nowMs },
    );
    expect(snoozedOffline.writesBlocked).toBe(true);
    expect(snoozedOffline.isSnoozed).toBe(true);

    expect(
      resolveThreadMenuCapabilities(
        makeThread({
          snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
          snoozedAt: new Date(nowMs - 1_000).toISOString(),
        }),
        { nowMs },
      ).isSnoozed,
    ).toBe(true);

    expect(
      resolveThreadMenuCapabilities(
        makeThread({
          snoozedUntil: new Date(nowMs + 3_600_000).toISOString(),
          snoozedAt: new Date(nowMs - 5_000).toISOString(),
          userSendAt: new Date(nowMs - 1_000).toISOString(),
        }),
        { nowMs },
      ).isSnoozed,
    ).toBe(false);
  });

  it('builds shareable web URLs for active, archived, and Buddy threads', () => {
    expect(buildThreadShareUrl(makeThread(), 'https://runcindy.com/')).toBe(
      'https://runcindy.com/threads/dev-1/sess-1',
    );
    expect(buildThreadShareUrl(makeThread({ status: 'archived' }), 'https://runcindy.com')).toBe(
      'https://runcindy.com/threads/dev-1/sess-1?archived=1',
    );
    expect(
      buildThreadShareUrl(makeThread({ isBuddyThread: true }), 'https://runcindy.com', 'buddy:cindy'),
    ).toBe('https://runcindy.com/buddies/cindy/threads/dev-1/sess-1');
    expect(buildMessageShareUrl(makeThread(), 'msg/1', 'https://runcindy.com/')).toBe(
      'https://runcindy.com/threads/dev-1/sess-1#msg=msg%2F1',
    );
  });

  it('anchors keyboard-triggered context menus to the target row rect instead of (0, 0)', () => {
    const rect = { left: 20, top: 100, right: 260, bottom: 140, width: 240, height: 40 };
    expect(
      resolveContextMenuAnchor({
        clientX: 150,
        clientY: 120,
        currentTarget: { getBoundingClientRect: () => rect },
      }),
    ).toEqual({ x: 150, y: 120 });
    expect(
      resolveContextMenuAnchor({
        clientX: 0,
        clientY: 0,
        currentTarget: { getBoundingClientRect: () => rect },
      }),
    ).toEqual({ x: 140, y: 136 });
  });

  it('localizes preset tag names while respecting user-customized tag names', () => {
    const t = (key: keyof typeof en) => en[key];
    const preset: TaskTag = {
      id: 'preset:important',
      name: 'Important',
      color: 'coral',
      favoriteOrder: 0,
      revision: 1,
    };
    expect(resolveTagDisplayName(preset, t)).toBe('Important');

    const customized: TaskTag = {
      ...preset,
      name: 'Urgent',
      nameCustomized: true,
    };
    expect(resolveTagDisplayName(customized, t)).toBe('Urgent');
  });

  it('classifies worktree preflight states and normalizes project paths', () => {
    expect(isDirtyWorktreePreflight('clean')).toBe(false);
    expect(isDirtyWorktreePreflight('timed-out')).toBe(false);
    expect(isDirtyWorktreePreflight('unknown')).toBe(false);
    expect(isDirtyWorktreePreflight('dirty')).toBe(true);
    expect(isDirtyWorktreePreflight('git-operation')).toBe(true);
    expect(isDirtyWorktreePreflight('git-operation-discardable')).toBe(true);
    expect(isDirtyWorktreePreflight('unmerged-discardable')).toBe(true);
    expect(isGitOperationWorktreePreflight('git-operation')).toBe(true);
    expect(isGitOperationWorktreePreflight('git-operation-discardable')).toBe(true);
    expect(isGitOperationWorktreePreflight('dirty')).toBe(false);
    expect(isUnmergedWorktreePreflight('dirty-discardable')).toBe(false);
    expect(isUnmergedWorktreePreflight('unmerged')).toBe(true);
    expect(isUnverifiedWorktreePreflight('timed-out')).toBe(true);
    expect(isUnverifiedWorktreePreflight('unknown')).toBe(true);
    expect(isUnverifiedWorktreePreflight('clean')).toBe(false);
    expect(isUnverifiedWorktreePreflight('dirty')).toBe(false);
    expect(archivesWithoutWorktreeNotice('clean')).toBe(true);
    expect(archivesWithoutWorktreeNotice('timed-out')).toBe(true);
    expect(archivesWithoutWorktreeNotice('unknown')).toBe(false);
    expect(archivesWithoutWorktreeNotice('dirty')).toBe(false);
    expect(archivesWithoutWorktreeNotice('git-operation')).toBe(false);
    expect(archivesWithoutWorktreeNotice('unmerged')).toBe(false);
    expect(canDiscardWorktreePreflight('dirty')).toBe(false);
    expect(canDiscardWorktreePreflight('git-operation')).toBe(false);
    expect(canDiscardWorktreePreflight('timed-out')).toBe(false);
    expect(canDiscardWorktreePreflight('unknown')).toBe(false);
    expect(canDiscardWorktreePreflight('dirty-discardable')).toBe(true);
    expect(canDiscardWorktreePreflight('git-operation-discardable')).toBe(true);
    expect(canDiscardWorktreePreflight('unmerged-discardable')).toBe(true);
    expect(archiveWorktreeWarningKey('clean')).toBeNull();
    expect(archiveWorktreeWarningKey('timed-out')).toBeNull();
    expect(archiveWorktreeWarningKey('unknown')).toBe('threadMenu.worktree.unknownWarning');
    expect(archiveWorktreeWarningKey('git-operation')).toBe('threadMenu.worktree.gitOperationWarning');
    expect(archiveWorktreeWarningKey('unmerged')).toBe('threadMenu.worktree.unmergedWarning');
    expect(archiveWorktreeWarningKey('dirty')).toBe('threadMenu.worktree.dirtyWarning');
    expect(deleteWorktreeWarningKey('clean')).toBeNull();
    expect(deleteWorktreeWarningKey('timed-out')).toBe('threadMenu.worktree.deleteUnknownWarning');
    expect(deleteWorktreeWarningKey('unknown')).toBe('threadMenu.worktree.deleteUnknownWarning');
    expect(deleteWorktreeWarningKey('git-operation')).toBe('threadMenu.worktree.gitOperationWarning');
    expect(deleteWorktreeWarningKey('unmerged')).toBe('threadMenu.worktree.unmergedWarning');
    expect(deleteWorktreeWarningKey('dirty')).toBe('threadMenu.worktree.dirtyWarning');

    expect(normalizeProjectComparePath('C:\\Users\\dev\\repo\\')).toBe('C:/Users/dev/repo');
    expect(normalizeProjectComparePath('/Users/dev/repo///')).toBe('/Users/dev/repo');
    expect(normalizeProjectComparePath('  ')).toBeNull();
  });
});
