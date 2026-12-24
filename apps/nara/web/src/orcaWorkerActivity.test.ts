import { describe, expect, it, vi } from 'vitest';
import { BrowserThreadAggregator, type ThreadControllerPort } from './net/threads';
import { projectSidebarThreadsWithOrca } from './orca';
import {
  decideActivityBadge,
  isOrcaWorkerActivityThread,
  isSidebarOnlyActivity,
  notifiableActivityDescriptor,
} from './orcaWorkerActivity';
import { ThreadNotificationTracker, type NotificationDispatchContext } from './pwa';
import type { RunnerDevice, UnifiedThread } from './types';

function makeRunner(deviceId: string): RunnerDevice {
  return {
    deviceId,
    name: deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.9.0',
    lastSeenAt: 1000,
    transport: 'agent-net',
    path: 'relay',
    rttMs: 25,
    linked: true,
    isSelf: false,
  };
}

function makeThread(overrides: Partial<UnifiedThread> & { id: string }): UnifiedThread {
  const [executorId, sessionId] = overrides.id.split('::');
  return {
    sessionId: sessionId ?? 'sess-1',
    executorId: executorId ?? 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Task',
    preview: null,
    workingDir: '/repo',
    projectDir: '/repo',
    projectName: 'repo',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

const notificationContext: NotificationDispatchContext = {
  enabled: true,
  permission: 'granted',
  tabLeadership: 'leader',
  isVisible: false,
  hasFocus: false,
  viewedThreadId: null,
};

const workerActivity = (sessionId: string, phase: string) => ({
  sessionId,
  phase,
  compactDetail: '',
  attention: false,
});

describe('Orca Worker activity', () => {
  it('recognises Worker threads from the synced list or the open Lead roster', () => {
    const none = new Set<string>();
    expect(isOrcaWorkerActivityThread('a::w', makeThread({ id: 'a::w', orcaRole: 'worker' }), none)).toBe(true);
    const remoteLead = { leadDeviceId: 'a', leadSessionId: 'lead', workerLabel: 'dev' };
    expect(
      isOrcaWorkerActivityThread('b::w', makeThread({ id: 'b::w', orcaRemoteLead: { ...remoteLead, releasedAt: null } }), none),
    ).toBe(true);
    expect(
      isOrcaWorkerActivityThread('b::w', makeThread({ id: 'b::w', orcaRemoteLead: { ...remoteLead, releasedAt: 1 } }), none),
    ).toBe(false);
    expect(isOrcaWorkerActivityThread('a::w', makeThread({ id: 'a::w', orcaLeadSessionId: 'lead' }), none)).toBe(true);
    expect(isOrcaWorkerActivityThread('a::lead', makeThread({ id: 'a::lead', orcaRole: 'lead' }), none)).toBe(false);
    expect(isOrcaWorkerActivityThread('a::unsynced', undefined, new Set(['a::unsynced']))).toBe(true);
    expect(isOrcaWorkerActivityThread('a::unknown', undefined, none)).toBe(false);
  });

  it('lights the Lead row from Worker activity pushes while any Worker runs, without reordering it', async () => {
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [makeRunner('dev-1')]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 'other', title: 'Other', updatedAt: 9_000, createdAt: 1_000 },
            { id: 'lead', title: 'Lead', orcaRole: 'lead', updatedAt: 5_000, createdAt: 1_000 },
            { id: 'w1', title: 'Worker · dev', orcaRole: 'worker', orcaLeadSessionId: 'lead', updatedAt: 1_000, createdAt: 2_000 },
            { id: 'w2', title: 'Worker · qa', orcaRole: 'worker', orcaLeadSessionId: 'lead', updatedAt: 1_000, createdAt: 3_000 },
          ];
        }
        return [];
      }) as ThreadControllerPort['invoke'],
    };
    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    await agg.syncAll({ status: 'active' });
    const rows = () => projectSidebarThreadsWithOrca(agg.getCachedSnapshot('active'));
    const lead = () => rows().find((t) => t.id === 'dev-1::lead');

    expect(lead()?.running).toBe(false);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', workerActivity('w1', 'running'));
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', workerActivity('w2', 'running'));
    expect([lead()?.running, lead()?.orcaLeadOwn?.running, lead()?.needsYou]).toEqual([true, false, false]);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', workerActivity('w1', 'completed'));
    expect(lead()?.running).toBe(true);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', workerActivity('w2', 'completed'));
    expect([lead()?.running, lead()?.needsYou, lead()?.waitingOn]).toEqual([false, false, 'none']);
    expect(rows().map((t) => t.id)).toEqual(['dev-1::other', 'dev-1::lead']);
    expect(lead()?.updatedAt).toBe(5_000);
  });

  it('never notifies for Worker activity while ordinary task activity still notifies', () => {
    const tracker = new ThreadNotificationTracker({ now: () => 10_000 });
    const record = (threadId: string, phase: string, attention: boolean) =>
      tracker.recordActivityPhase({
        threadId,
        phase,
        attention,
        title: 'Lead task',
        completedBody: 'Done',
        errorBody: 'Error',
        interactionBody: 'Needs you',
        url: `/threads/${threadId}`,
        accountScope: 'global:u1:',
        context: notificationContext,
      });
    const worker = makeThread({ id: 'a::w1', orcaRole: 'worker', orcaLeadSessionId: 'lead' });
    const workerSidebarOnly = isSidebarOnlyActivity({
      orcaWorker: isOrcaWorkerActivityThread(worker.id, worker, new Set()),
      knownThread: true,
      attention: false,
      fromOrcaWorkerActivityHost: true,
    });

    expect(notifiableActivityDescriptor(record(worker.id, 'running', false).descriptor, workerSidebarOnly)).toBeNull();
    const finished = record(worker.id, 'completed', false);
    expect(notifiableActivityDescriptor(finished.descriptor, workerSidebarOnly)).toBeNull();
    expect(finished.shouldCloseExisting).toBe(true);
    const waiting = record(worker.id, 'needs-interaction', false);
    expect(waiting.descriptor).not.toBeNull();
    expect(notifiableActivityDescriptor(waiting.descriptor, workerSidebarOnly)).toBeNull();

    const unresolved = record('b::unsynced', 'needs-interaction', false);
    expect(
      notifiableActivityDescriptor(
        unresolved.descriptor,
        isSidebarOnlyActivity({ orcaWorker: false, knownThread: false, attention: false, fromOrcaWorkerActivityHost: true }),
      ),
    ).toBeNull();
    expect(
      isSidebarOnlyActivity({ orcaWorker: false, knownThread: false, attention: false, fromOrcaWorkerActivityHost: false }),
    ).toBe(false);

    const ordinary = record('a::task', 'needs-interaction', true);
    expect(
      notifiableActivityDescriptor(
        ordinary.descriptor,
        isSidebarOnlyActivity({ orcaWorker: false, knownThread: true, attention: true, fromOrcaWorkerActivityHost: true }),
      )?.kind,
    ).toBe('interaction');
  });
});

describe('decideActivityBadge', () => {
  const unread = {
    needsAttention: true,
    clearsAttention: true,
    unreadOnly: true,
    orcaWorker: false,
    knownThread: false,
    knownBuddy: false,
    openQuestion: false,
  };
  it.each([
    ['a question or an error', { unreadOnly: false, orcaWorker: true }, 'count'],
    ['a known ordinary completion', { knownThread: true }, 'count'],
    ['a buddy completion', { knownBuddy: true }, 'count'],
    ['a completion nobody can place', {}, 'lookup'],
    ['a known Worker completion', { orcaWorker: true, knownThread: true }, 'clear'],
    ['a known Worker whose row no longer holds the question', { orcaWorker: true, knownThread: true, openQuestion: true }, 'clear'],
    ['a roster-only Worker completion', { orcaWorker: true }, 'clear'],
    ['a roster-only Worker with an open question', { orcaWorker: true, openQuestion: true }, 'keep'],
    ['activity that clears attention', { needsAttention: false, unreadOnly: false }, 'clear'],
    ['activity that says nothing about attention', { needsAttention: false, unreadOnly: false, clearsAttention: false }, 'keep'],
  ] as const)('%s', (_name, patch, decision) => {
    expect(decideActivityBadge({ ...unread, ...patch })).toBe(decision);
  });
});
