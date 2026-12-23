// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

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
import type { ArchiveBoundSchedule } from '../archiveBoundSchedules';
import type { UnifiedThread, WorktreeRemovalPreflight } from '../types';
import {
  ThreadArchiveConfirmModal,
  ThreadDeleteConfirmModal,
  type ThreadArchiveConfirmOptions,
} from './ThreadActionModals';

const THREAD: UnifiedThread = {
  id: 'dev-1::s1',
  sessionId: 's1',
  executorId: 'dev-1',
  executorName: 'Mac',
  executorOnline: true,
  title: 'Nightly report',
  preview: null,
  workingDir: '/repo',
  projectDir: '/repo',
  projectName: 'repo',
  agentKind: 'cc',
  model: null,
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'schedule',
  pendingInteractionCount: 0,
  createdAt: 0,
  updatedAt: 0,
};

function bound(name: string, deletable = true, restoresThread = true): ArchiveBoundSchedule {
  return {
    restoresThread,
    targetThreadId: 'dev-1::s1',
    id: `dev-1::${name}`,
    executorId: 'dev-1',
    name,
    source: deletable ? 'user' : 'project',
    workingDir: '/repo',
    projectConfigId: deletable ? null : 'cfg',
    deletable,
  };
}

describe('ThreadArchiveConfirmModal', () => {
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
    act(() => {
      root.unmount();
    });
    container.remove();
    localStorage.clear();
  });

  function render(
    schedules: readonly ArchiveBoundSchedule[],
    preflight: WorktreeRemovalPreflight = 'clean',
    onConfirm = vi.fn(async (_opts?: ThreadArchiveConfirmOptions) => undefined),
  ) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadArchiveConfirmModal
            thread={THREAD}
            preflight={preflight}
            schedules={schedules}
            onClose={() => undefined}
            onConfirm={onConfirm}
          />
        </I18nProvider>,
      );
    });
    return onConfirm;
  }

  const body = () => container.querySelector('.nara-action-modal-body')!.textContent ?? '';
  const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  const primary = () =>
    [...container.querySelectorAll<HTMLButtonElement>('.nara-action-modal-footer button')].at(-1)!;

  it('warns that linked automations keep running, without a worktree warning on a clean tree', () => {
    render([bound('Daily digest'), bound('Repo sync', false)]);
    expect(body()).toContain(
      'Linked automations “Daily digest”, “Repo sync” will restore this task the next time they run.',
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(checkbox()?.checked).toBe(false);
  });

  it('archives without deleting anything by default', async () => {
    const onConfirm = render([bound('Daily digest')]);
    await act(async () => {
      primary().click();
    });
    expect(onConfirm).toHaveBeenCalledWith({});
  });

  it('opts in to deleting only user automations, turning the action destructive', async () => {
    const onConfirm = render([bound('Daily digest'), bound('Repo sync', false)]);
    act(() => {
      checkbox()!.click();
    });
    expect(body()).toContain('Linked automation “Daily digest” will be deleted for good.');
    expect(body()).toContain('Linked automation “Repo sync” will restore this task the next time it runs.');
    expect(primary().className).toContain('nara-btn-danger');
    expect(primary().textContent).toContain('Delete & archive');
    await act(async () => {
      primary().click();
    });
    expect(onConfirm).toHaveBeenCalledWith({ deleteSchedules: [bound('Daily digest')] });
  });

  it('offers no delete option when no linked automation is user-owned', () => {
    render([bound('Repo sync', false)]);
    expect(checkbox()).toBeNull();
  });

  it('shows the worktree and automation warnings in one dialog and combines both choices', async () => {
    const onConfirm = render([bound('Daily digest')], 'dirty-discardable');
    expect(body()).toContain('uncommitted changes');
    expect(body()).toContain('the next time it runs');
    act(() => {
      checkbox()!.click();
    });
    const discard = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('Discard changes & archive'),
    )!;
    const visibleLabel = discard.querySelector('[data-hidden="false"]')?.textContent;
    expect(visibleLabel).toBe('Discard, delete & archive');
    await act(async () => {
      discard.click();
    });
    expect(onConfirm).toHaveBeenCalledWith({
      discardWorktreeChanges: true,
      deleteSchedules: [bound('Daily digest')],
    });
  });

  it('keeps the dialog open with the error when archiving fails', async () => {
    const onConfirm = vi.fn(async () => {
      throw new Error('Device offline');
    });
    render([bound('Daily digest')], 'clean', onConfirm);
    await act(async () => {
      primary().click();
    });
    expect(container.querySelector('.nara-action-modal-err')?.textContent).toBe('Device offline');
  });

  it('only promises to restore the thread for automations bound to it, not to its workers', () => {
    render([bound('Daily digest'), bound('Worker check', true, false)]);
    expect(body()).toContain('Linked automation “Daily digest” will restore this task the next time it runs.');
    expect(body()).toContain('Linked automation “Worker check” will be kept.');
    expect(body()).not.toContain('“Worker check” will restore');
  });

  it('names an unnamed automation instead of quoting an empty string', () => {
    render([bound('  ')]);
    expect(body()).toContain('“Untitled automation”');
  });

  it('omits the worktree warning and discard button when archive preflight timed out with bound automations', () => {
    render([bound('Daily digest')], 'timed-out');
    expect(body()).toContain('“Daily digest”');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('Discard changes & archive');
  });

  it.each<[WorktreeRemovalPreflight, string, boolean]>([
    ['unknown', 'Could not check worktree status before archiving.', false],
    [
      'git-operation',
      'This task’s worktree has an in-progress Git operation or unresolved conflicts.',
      false,
    ],
    [
      'git-operation-discardable',
      'This task’s worktree has an in-progress Git operation or unresolved conflicts.',
      true,
    ],
    [
      'unmerged',
      'This task’s worktree has unmerged commits or uncommitted changes.',
      false,
    ],
  ])('renders archive warning for %s preflight', (preflight, expectedWarning, expectDiscard) => {
    render([], preflight);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(expectedWarning);
    expect(container.textContent?.includes('Discard changes & archive')).toBe(expectDiscard);
  });

  it.each<[WorktreeRemovalPreflight, string | null]>([
    ['clean', null],
    ['timed-out', 'Could not check worktree status before deleting.'],
    ['unknown', 'Could not check worktree status before deleting.'],
    [
      'git-operation',
      'This task’s worktree has an in-progress Git operation or unresolved conflicts.',
    ],
    [
      'git-operation-discardable',
      'This task’s worktree has an in-progress Git operation or unresolved conflicts.',
    ],
    ['unmerged', 'This task’s worktree has unmerged commits or uncommitted changes.'],
    ['dirty', 'This task’s worktree has uncommitted changes.'],
  ])('renders honest delete confirmation warning for %s preflight', (preflight, expectedWarning) => {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadDeleteConfirmModal
            thread={THREAD}
            preflight={preflight}
            onClose={() => undefined}
            onConfirm={async () => undefined}
          />
        </I18nProvider>,
      );
    });
    const alert = container.querySelector('[role="alert"]');
    if (expectedWarning === null) {
      expect(alert).toBeNull();
    } else {
      expect(alert?.textContent).toBe(expectedWarning);
    }
  });

  it.each<[string | null, WorktreeRemovalPreflight, string[]]>([
    ['lead', 'clean', ['Deleting this task won’t end its collaboration. Workers may keep running.']],
    [
      'lead',
      'dirty',
      [
        'This task’s worktree has uncommitted changes.',
        'Deleting this task won’t end its collaboration. Workers may keep running.',
      ],
    ],
    ['worker', 'clean', []],
    [null, 'clean', []],
  ])('warns that collaboration continues when deleting role %s with %s worktree', (orcaRole, preflight, expected) => {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadDeleteConfirmModal
            thread={{ ...THREAD, orcaRole }}
            preflight={preflight}
            onClose={() => undefined}
            onConfirm={async () => undefined}
          />
        </I18nProvider>,
      );
    });
    expect([...container.querySelectorAll('[role="alert"]')].map((el) => el.textContent)).toEqual(expected);
  });
});
