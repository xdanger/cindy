// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadInputProjection, UnifiedThread } from '../types';
import type { ProjectArchiveOutcome } from '../projectArchive';

const apiMocks = vi.hoisted(() => ({
  applyProjectArchive: vi.fn(),
  previewProjectArchive: vi.fn(),
  getThreadInputProjection: vi.fn(),
  listBackgroundCommands: vi.fn(),
  listSubagentRuns: vi.fn(),
  listSchedules: vi.fn(),
  subscribeEvents: vi.fn(() => () => undefined),
}));
vi.mock('../api', () => ({ api: apiMocks }));

import { I18nProvider } from '../i18n';
import { TaskOpsModals } from '../components/taskOps/TaskOpsModals';
import { useBulkTaskActions, type BulkTaskActions } from './useBulkTaskActions';

const THREAD = {
  id: 'dev-1::s1',
  sessionId: 's1',
  executorId: 'dev-1',
  executorOnline: true,
  title: 'Finished task',
  workingDir: '/repo',
  projectDir: '/repo',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  pendingInteractionCount: 0,
} as unknown as UnifiedThread;

const EMPTY_QUEUE = {
  pendingQueue: [],
  queuePaused: false,
  error: null,
  errorRetryText: null,
} as ThreadInputProjection;

describe('archiving a project', () => {
  let host: HTMLDivElement;
  let root: Root;
  let bulk: BulkTaskActions;
  let schedulesChecked = true;
  let render: (scope: string) => void;
  const executeArchiveThread = vi.fn(
    async (
      _thread: UnifiedThread,
      _status: 'active' | 'archived',
      opts?: { write?: () => Promise<boolean> },
    ) => (opts?.write ? opts.write() : true),
  );

  beforeEach(async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    executeArchiveThread.mockClear();
    schedulesChecked = true;
    apiMocks.applyProjectArchive.mockReset();
    apiMocks.previewProjectArchive.mockResolvedValue([
      { sessionId: 's1', blocked: null, hasWorktree: false },
    ]);
    apiMocks.getThreadInputProjection.mockResolvedValue(EMPTY_QUEUE);
    apiMocks.listBackgroundCommands.mockResolvedValue({ tasks: [] });
    apiMocks.listSubagentRuns.mockResolvedValue({ runs: [] });
    const props = {
      shared: { authScopeKeyRef: { current: 'a' }, authSessionGenRef: { current: 1 } },
      actions: {
        describeArchiveFailure: () => 'failed',
        executeArchiveThread,
        findLatestThread: () => THREAD,
        inspectThreadArchive: async () => ({ preflight: 'clean', boundSchedules: [], schedulesChecked }),
        offerArchiveUndo: vi.fn(),
        showToast: vi.fn(),
      },
      isPendingCreation: () => false,
      sidebarThreads: [THREAD],
      t: (key: string) => key,
      tp: (_count: number, one: string) => one,
    } as unknown as Parameters<typeof useBulkTaskActions>[0];
    function Harness({ scope }: { scope: string }) {
      bulk = useBulkTaskActions({ ...props, authScopeKey: scope });
      return <TaskOpsModals bulk={bulk} onOpenThread={vi.fn()} onProjectChanged={vi.fn()} />;
    }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    render = (scope) =>
      act(() =>
        root.render(
          <I18nProvider>
            <Harness scope={scope} />
          </I18nProvider>,
        ),
      );
    render('a');
    await act(async () =>
      bulk.openProjectArchive({ deviceId: 'dev-1', directory: '/repo', name: 'repo' }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('forgets the opened project when another account signs in', () => {
    expect(bulk.projectArchive).not.toBeNull();
    render('b');
    expect(bulk.projectArchive).toBeNull();
  });

  it('keeps a listed task when its automations could not be read', async () => {
    schedulesChecked = false;
    await act(async () => bulk.applyProjectArchive());
    expect(executeArchiveThread).not.toHaveBeenCalled();
    expect(bulk.projectArchive?.rows[0]).toMatchObject({ state: 'kept', reason: 'unchecked' });
  });

  it('asks the device to recheck a listed task and keeps it when it was pinned meanwhile', async () => {
    expect(bulk.projectArchive?.rows[0]?.state).toBe('ready');
    apiMocks.applyProjectArchive.mockResolvedValue('pinned');
    await act(async () => bulk.applyProjectArchive());
    expect(apiMocks.applyProjectArchive).toHaveBeenCalledWith('dev-1', '/repo', 's1');
    expect(bulk.projectArchive?.rows[0]).toMatchObject({ state: 'kept', reason: 'pinned' });
  });

  it('cannot be dismissed while tasks are being archived', async () => {
    let finish!: (outcome: ProjectArchiveOutcome) => void;
    apiMocks.applyProjectArchive.mockReturnValue(
      new Promise<ProjectArchiveOutcome>((resolve) => (finish = resolve)),
    );
    let archiving!: Promise<void>;
    await act(async () => {
      archiving = bulk.applyProjectArchive();
      await Promise.resolve();
    });
    expect(bulk.projectArchive?.phase).toBe('working');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      host.querySelector('.nara-modal-backdrop')!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });
    expect(bulk.projectArchive?.phase).toBe('working');
    await act(async () => {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      finish('updated');
      await archiving;
    });
    expect(bulk.projectArchive).toBeNull();
  });
});
