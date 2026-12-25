import { describe, expect, it } from 'vitest';
import {
  filterBranches,
  parseWorktreeBranches,
  parseWorktreeRepo,
  supportsWorktreeLaunch,
} from './worktreeLaunch';
import { parseWorktreeRestoreResult, parseWorktreeRestoreState } from './worktreeRestore';

describe('worktree launch options', () => {
  const repo = { isGitRepo: true, supportsOnDemand: true, repoRoot: '/repo', currentBranch: 'dev' };

  it('offers a worktree only for a git folder the device can branch from', () => {
    expect(parseWorktreeRepo(repo)).toEqual({ repoRoot: '/repo', currentBranch: 'dev' });
    expect(parseWorktreeRepo({ ...repo, isGitRepo: false })).toBeNull();
    expect(parseWorktreeRepo({ ...repo, supportsOnDemand: undefined })).toBeNull();
    expect(parseWorktreeRepo({ ...repo, isInsideWorktree: true })).toBeNull();
    expect(parseWorktreeRepo({ ...repo, repoRoot: '' })).toBeNull();
    expect(parseWorktreeRepo(null)).toBeNull();
  });

  it('lists the default branch first, then the current one', () => {
    const parsed = parseWorktreeBranches({
      branches: ['zeta', 'dev', 'main', 'main', 'origin/HEAD'],
      current: 'dev',
      remoteDefaultBranch: 'refs/remotes/origin/main',
    });
    expect(parsed.branches).toEqual(['main', 'dev', 'zeta']);
    expect(parsed.defaultBranch).toBe('main');
  });

  it('finds a branch by any words of its name', () => {
    expect(filterBranches(['feat/voice-input', 'fix/voice'], 'voice feat')).toEqual([
      'feat/voice-input',
    ]);
    const nfdBranch = 'feat/café-menu'.normalize('NFD');
    const nfcBranch = 'feat/café-menu'.normalize('NFC');
    expect(filterBranches([nfdBranch, 'main'], 'café'.normalize('NFC'))).toEqual([nfdBranch]);
    expect(filterBranches([nfdBranch, 'main'], 'cafe')).toEqual([nfdBranch]);
    expect(filterBranches([nfdBranch, nfcBranch], nfcBranch)).toEqual([nfcBranch, nfdBranch]);
    expect(filterBranches([nfcBranch, nfdBranch], nfdBranch)).toEqual([nfdBranch, nfcBranch]);
    const nfdResume = 'résumé'.normalize('NFD');
    expect(filterBranches([nfdResume, 'main'], nfdResume.slice(0, -1))).toEqual([nfdResume]);
  });

  it('leaves out plugin agents, borrowed agents and folders without a model', () => {
    expect(supportsWorktreeLaunch({ kind: 'agent' }, 'm')).toBe(true);
    expect(supportsWorktreeLaunch({ kind: 'plugin' }, 'm')).toBe(false);
    expect(supportsWorktreeLaunch({ kind: 'agent', agentDeviceId: 'dev-2' }, 'm')).toBe(false);
    expect(supportsWorktreeLaunch({ kind: 'agent' }, null)).toBe(false);
  });
});

describe('worktree restore state', () => {
  it('speaks up only when the device could not bring the worktree back itself', () => {
    const missing = { state: 'restorable', worktreePath: '/w/a' };
    expect(parseWorktreeRestoreState(missing)).toEqual({ state: 'missing', worktreePath: '/w/a' });
    expect(parseWorktreeRestoreState({ ...missing, autoRestoreFailed: false }).state).toBe('none');
    expect(
      parseWorktreeRestoreState({ state: 'present', hasSnapshot: true, worktreePath: '/w/a' }).state,
    ).toBe('pending');
    expect(parseWorktreeRestoreState({ state: 'present', worktreePath: '/w/a' }).state).toBe('none');
    expect(parseWorktreeRestoreState({ state: 'restorable' }).state).toBe('none');
  });

  it('keeps an unapplied snapshot apart from a full restore', () => {
    expect(parseWorktreeRestoreResult({ ok: true, snapshotApplied: false })).toMatchObject({
      ok: true,
      snapshotApplied: false,
    });
    expect(parseWorktreeRestoreResult(undefined).ok).toBe(false);
  });
});
