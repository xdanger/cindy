import { describe, expect, it, vi } from 'vitest';
import type { UnifiedThread } from '../types';
import { archivedTaskOf, undoArchive, type ArchivedTask } from './archiveUndo';

const task = (id: string, hasWorktree = false): ArchivedTask => ({ id, thread: null, hasWorktree });

const deps = (patch: Partial<Parameters<typeof undoArchive>[1]> = {}) => ({
  unarchive: vi.fn(async () => true),
  restoreWorktree: vi.fn(async () => ({ ok: true, snapshotApplied: true, reason: null })),
  readWorktree: vi.fn(async () => ({ state: 'none' as const })),
  isCurrent: () => true,
  ...patch,
});

describe('undoArchive', () => {
  it('brings back only what was archived and rebuilds only the worktrees there were', async () => {
    const uses = deps({ unarchive: vi.fn(async ({ id }) => id !== 'b') });
    await expect(undoArchive([task('a', true), task('b', true), task('c')], uses)).resolves.toEqual({
      restored: ['a', 'c'],
      failed: ['b'],
      withoutWorktree: [],
    });
    expect(uses.restoreWorktree).toHaveBeenCalledTimes(1);
    expect(uses.restoreWorktree).toHaveBeenCalledWith('a');
  });

  it('says so when a worktree did not come back', async () => {
    const report = await undoArchive(
      [task('a', true)],
      deps({
        restoreWorktree: async () => ({ ok: false, snapshotApplied: false, reason: 'gone' }),
        readWorktree: async () => ({ state: 'missing', worktreePath: '/w' }),
      }),
    );
    expect(report).toEqual({ restored: ['a'], failed: [], withoutWorktree: ['a'] });
  });

  it('says so when a worktree is gone for good', async () => {
    const report = await undoArchive(
      [task('a', true)],
      deps({ restoreWorktree: async () => ({ ok: false, snapshotApplied: false, reason: 'gone' }) }),
    );
    expect(report?.withoutWorktree).toEqual(['a']);
  });

  it('stops once the account changed', async () => {
    let current = true;
    const unarchive = vi.fn(async () => {
      current = false;
      return true;
    });
    await expect(
      undoArchive([task('a'), task('b')], deps({ unarchive, isCurrent: () => current })),
    ).resolves.toBeNull();
    expect(unarchive).toHaveBeenCalledTimes(1);
  });

  it('knows a task in a managed worktree by its folder', () => {
    const of = (workingDir: string) => archivedTaskOf({ id: 'a', workingDir } as UnifiedThread).hasWorktree;
    expect(of('/repo/.cindy-worktrees/calm-bee')).toBe(true);
    expect(of('/repo')).toBe(false);
  });
});
