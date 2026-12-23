// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fileBrowserRemoteOp: vi.fn(), gitReviewRemoteOp: vi.fn() }));
vi.mock('../../api', () => ({ api: mocks }));

import { clearAccountCaches } from '../../accountCacheReset';
import { I18nProvider } from '../../i18n';
import { clearResourceCache } from '../../workspace/useSilentResource';
import { ChangesPane } from './ChangesPane';
import { FilesPane } from './FilesPane';
import { workspaceToolsFor } from './WorkspacePanels';

let root: Root;
let host: HTMLDivElement;
const common = {
  deviceId: 'dev-1',
  workingDir: '/w',
  online: true,
  running: false,
  mediaContext: { executorId: 'dev-1', sessionId: 'sess-1', workingDir: '/w' } as never,
  onOpenFile: vi.fn(),
};

beforeEach(() => {
  clearAccountCaches();
  clearResourceCache();
  mocks.fileBrowserRemoteOp.mockReset();
  mocks.gitReviewRemoteOp.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (node: React.ReactNode) => act(async () => root.render(<I18nProvider>{node}</I18nProvider>));
const files = (workingDir: string) => (
  <FilesPane {...common} workingDir={workingDir} renderPreview={() => null} />
);

it('explains an older device without offering a pointless retry', async () => {
  mocks.fileBrowserRemoteOp.mockRejectedValue(new Error('CHANNEL_NOT_ALLOWED: file-browser:remote-op'));
  await show(files('/old'));
  expect(host.querySelector('.nara-ws-notice')?.textContent).toBeTruthy();
  expect(host.querySelector('.nara-ws-retry')).toBeNull();
});

it('reads a folder only once it is opened', async () => {
  mocks.fileBrowserRemoteOp.mockImplementation(async (_device: string, request: { relPath: string }) =>
    request.relPath === ''
      ? [{ name: 'src', relPath: 'src', type: 'directory' }]
      : [{ name: 'a.ts', relPath: 'src/a.ts', type: 'file' }],
  );
  await show(files('/tree'));
  expect(mocks.fileBrowserRemoteOp).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-tree-path="src"]')!.click());
  expect(mocks.fileBrowserRemoteOp).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[data-tree-path="src/a.ts"]')).not.toBeNull();
});

it('says calmly that a folder has no repository', async () => {
  mocks.gitReviewRemoteOp.mockResolvedValue({
    ok: true,
    result: { scope: { repoRoot: null, disabledReason: 'non-git' } },
  });
  await show(<ChangesPane {...common} sessionId="sess-plain" />);
  expect(host.querySelector('.nara-ws-segmented')).toBeNull();
  expect(host.querySelector('.nara-ws-notice')).not.toBeNull();
});

it('offers the tools only where they can work', () => {
  const thread = { executorId: 'dev-1', workingDir: '/w', remoteHostId: null };
  expect(workspaceToolsFor(thread as never)).toEqual({ changes: true, files: true });
  expect(workspaceToolsFor({ ...thread, remoteHostId: 'ssh-1' } as never)).toEqual({ changes: true, files: false });
  expect(workspaceToolsFor({ ...thread, workingDir: null } as never)).toEqual({ changes: false, files: false });
});

it('rereads an open lazy diff when the review refreshes, and says so when that fails', async () => {
  let line = 'first';
  let failing = false;
  mocks.gitReviewRemoteOp.mockImplementation(async (_device: string, request: { op: string }) => {
    if (request.op === 'file-diff') {
      if (failing) throw new Error('timed out');
      return {
        ok: true,
        result: {
          diff: {
            path: 'a.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            hunks: [
              {
                header: '@@ -1 +1 @@',
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                lines: [{ type: 'add', content: line, oldLineNumber: null, newLineNumber: 1 }],
              },
            ],
          },
        },
      };
    }
    return {
      ok: true,
      result: {
        scope: { repoRoot: '/repo', branch: 'topic' },
        status: { files: [] },
        diffs: {
          unstaged: [],
          staged: [],
          capped: {
            unstaged: { files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 1 }] },
          },
        },
      },
    };
  });
  const pane = (running: boolean) => (
    <ChangesPane {...common} running={running} sessionId="sess-lazy" />
  );
  const finishTurn = async () => {
    await show(pane(true));
    await show(pane(false));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  };
  await show(pane(false));
  await act(async () => host.querySelector<HTMLButtonElement>('.nara-ws-file-toggle')!.click());
  expect(host.textContent).toContain('first');

  line = 'second';
  await finishTurn();
  expect(host.textContent).toContain('second');
  expect(host.textContent).not.toContain('first');

  failing = true;
  await finishTurn();
  expect(host.textContent).toContain('second');
  expect(host.querySelector('.nara-ws-retry')).not.toBeNull();
});

it('keeps FilesPane memory isolated across workingDir changes and clears it on account reset', async () => {
  mocks.fileBrowserRemoteOp.mockImplementation(async (_device: string, request: { relPath?: string; op?: string }) => {
    if (request.op === 'index') return { files: ['src/a.ts'], truncated: false };
    return request.relPath === ''
      ? [{ name: 'src', relPath: 'src', type: 'directory' }]
      : [{ name: 'a.ts', relPath: 'src/a.ts', type: 'file' }];
  });

  await show(files('/dir-a'));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-tree-path="src"]')!.click());
  const input = host.querySelector<HTMLInputElement>('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'secret');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('secret');

  await show(files('/dir-b'));
  expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('');
  expect(host.querySelector('[data-tree-path="src/a.ts"]')).toBeNull();

  await show(files('/dir-a'));
  expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('secret');

  await act(async () => clearAccountCaches());
  expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('');
  expect(host.querySelector('[data-tree-path="src/a.ts"]')).toBeNull();
});

it('drops debounced content search queries immediately when FilesPane resets', async () => {
  vi.useFakeTimers();
  mocks.fileBrowserRemoteOp.mockImplementation(async (_device: string, request: { op?: string }) => {
    if (request.op === 'searchCollect') return { matches: [], truncated: false };
    return [{ name: 'a.ts', relPath: 'a.ts', type: 'file' }];
  });

  await show(files('/dir-search'));
  const contentBtn = () => host.querySelectorAll<HTMLButtonElement>('.nara-ws-segment')[1]!;
  await act(async () => contentBtn().click());
  const input = host.querySelector<HTMLInputElement>('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
  expect(
    mocks.fileBrowserRemoteOp.mock.calls.some(
      ([, req]) => req.op === 'searchCollect' && req.query === 'token',
    ),
  ).toBe(true);
  mocks.fileBrowserRemoteOp.mockClear();

  await act(async () => clearAccountCaches());
  await act(async () => contentBtn().click());
  expect(mocks.fileBrowserRemoteOp.mock.calls.some(([, req]) => req.op === 'searchCollect')).toBe(
    false,
  );
  vi.useRealTimers();
});

it('keeps ChangesPane memory isolated across sessions and clears it on account reset', async () => {
  mocks.gitReviewRemoteOp.mockResolvedValue({
    ok: true,
    result: {
      scope: { repoRoot: '/repo', branch: 'main' },
      status: { files: [] },
      diffs: { unstaged: [], staged: [] },
      commits: [],
    },
  });

  await show(<ChangesPane {...common} sessionId="sess-a" />);
  const commitsTab = () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2]!;
  await act(async () => commitsTab().click());
  expect(commitsTab().getAttribute('aria-selected')).toBe('true');

  await show(<ChangesPane {...common} sessionId="sess-b" />);
  expect(commitsTab().getAttribute('aria-selected')).toBe('false');

  await show(<ChangesPane {...common} sessionId="sess-a" />);
  expect(commitsTab().getAttribute('aria-selected')).toBe('true');

  await act(async () => clearAccountCaches());
  expect(commitsTab().getAttribute('aria-selected')).toBe('false');
});
