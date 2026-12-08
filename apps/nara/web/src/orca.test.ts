import { describe, expect, it } from 'vitest';
import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import {
  attachOrcaWorkers,
  buildRosterWorkerThreads,
  buildSyntheticWorkerThread,
  formatOrcaWorkerPillLabel,
  formatOrcaWorkerRowTitle,
  listSyncedWorkerThreads,
  parseOrcaRemoteLead,
  projectSidebarThreadsWithOrca,
  resolveOrcaLeadThreadKeyForWorker,
  resolveSelectedWorker,
  resolveMessageSenderHome,
  messageSenderAnchor,
  resolveMessageSenderTarget,
  resolveWorkerThreadKey,
  resolveWorkerViewThread,
} from './orca';
import type { RunnerDevice, UnifiedThread } from './types';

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

function makeWorker(overrides: Partial<OrcaTeamWorker> = {}): OrcaTeamWorker {
  return {
    workerId: 'w-1',
    sessionId: 'sess-w1',
    role: 'developer',
    label: 'developer',
    status: 'idle',
    focused: false,
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'high',
    title: 'Worker · developer',
    ...overrides,
  };
}

describe('Orca collaboration projection and routing helpers', () => {
  // Test value:
  // - Production entry & observable result: `projectSidebarThreadsWithOrca` takes same-device and bound cross-device Orca workers out of the sidebar's top level and hands them to their Lead as its child rows, while aggregating worker running/needsYou/count onto the Lead row (what a collapsed Lead shows) and keeping the Lead's own state beside it (what an expanded one shows).
  // - Rule basis: a Worker is listed once, under its Lead, never as a standalone sidebar row.
  // - Coverage gap: Previously Nara had no worker filtering or status aggregation in `App.tsx`.
  // - Minimal failing input: Lead + active same-device worker (`running: true`) + active cross-device `orcaRemoteLead` worker (`needsYou: true`) + released remote worker + orphaned remote worker.
  // - Tier: unit
  it('hides bound Orca workers from sidebar and aggregates active worker status onto the Lead', () => {
    const lead = makeThread({
      id: 'dev-a::lead-1',
      orcaRole: 'lead',
      running: false,
      needsYou: false,
    });
    const localWorker = makeThread({
      id: 'dev-a::worker-local',
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-1',
      running: true,
    });
    const archivedLocalWorker = makeThread({
      id: 'dev-a::worker-archived',
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-1',
      status: 'archived',
      running: true,
    });
    const boundRemoteWorker = makeThread({
      id: 'dev-b::worker-remote',
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadSessionId: 'lead-1',
        workerLabel: 'remote-dev',
        releasedAt: null,
      },
      needsYou: true,
      pendingInteractionCount: 1,
    });
    const releasedRemoteWorker = makeThread({
      id: 'dev-b::worker-released',
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadSessionId: 'lead-1',
        workerLabel: 'old',
        releasedAt: 123_456,
      },
    });
    const orphanRemoteWorker = makeThread({
      id: 'dev-b::worker-orphan',
      orcaRemoteLead: {
        leadDeviceId: 'dev-offline',
        leadSessionId: 'lead-missing',
        workerLabel: 'orphan',
        releasedAt: null,
      },
    });

    const localProxyForRemote = makeThread({
      id: 'dev-a::worker-proxy-remote',
      title: 'Worker · developer · remote-dev',
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-1',
    });

    const projected = projectSidebarThreadsWithOrca([
      lead,
      localWorker,
      archivedLocalWorker,
      localProxyForRemote,
      boundRemoteWorker,
      releasedRemoteWorker,
      orphanRemoteWorker,
    ]);

    expect(projected.map((t) => t.id)).toEqual([
      'dev-a::lead-1',
      'dev-b::worker-released',
      'dev-b::worker-orphan',
    ]);
    const projectedLead = projected[0]!;
    expect(projectedLead.running).toBe(true);
    expect(projectedLead.needsYou).toBe(true);
    expect(projectedLead.waitingOn).toBe('user');
    expect(projectedLead.pendingInteractionCount).toBe(1);
    // Proxy + real remote session count once (localWorker + boundRemoteWorker = 2, not 3).
    expect(projectedLead.orcaWorkerCount).toBe(2);
    expect(projectedLead.orcaAttentionWorkerId).toBe('worker-remote');
    // The same two Workers are the Lead's child rows, and the Lead itself is neither running nor waiting.
    expect(projectedLead.orcaWorkers?.map((t) => t.id).sort()).toEqual([
      'dev-a::worker-local',
      'dev-b::worker-remote',
    ]);
    expect(projectedLead.orcaLeadOwn).toEqual({
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
    });

    // Archived mode retains archived Worker history rows so they remain discoverable.
    const archivedProjected = projectSidebarThreadsWithOrca([archivedLocalWorker], 'archived');
    expect(archivedProjected.map((t) => t.id)).toEqual(['dev-a::worker-archived']);

    // When a cached active Lead is offline, keep online cross-device Workers visible in the sidebar.
    const offlineLead = makeThread({
      id: 'dev-off::lead-off',
      orcaRole: 'lead',
      executorOnline: false,
    });
    const onlineRemoteWorkerOfOfflineLead = makeThread({
      id: 'dev-b::worker-reachable',
      executorOnline: true,
      orcaRemoteLead: {
        leadDeviceId: 'dev-off',
        leadSessionId: 'lead-off',
        workerLabel: 'reachable',
        releasedAt: null,
      },
      needsYou: true,
    });
    const offlineLeadProjected = projectSidebarThreadsWithOrca([
      offlineLead,
      onlineRemoteWorkerOfOfflineLead,
    ]);
    expect(offlineLeadProjected.map((t) => t.id)).toEqual([
      'dev-off::lead-off',
      'dev-b::worker-reachable',
    ]);
  });

  // Test value:
  // - Production entry & observable result: `resolveWorkerThreadKey`, `resolveSelectedWorker`, `buildSyntheticWorkerThread`, `resolveOrcaLeadThreadKeyForWorker`, `parseOrcaRemoteLead`, `formatOrcaWorkerPillLabel`.
  // - Rule basis: Cross-device workers must route to `executionDevice.deviceId::remoteSessionId` instead of the Lead host's proxy session, and `?worker=` URLs must resolve deterministically.
  // - Coverage gap: No existing coverage for cross-device worker thread key resolution or synthetic thread hydration.
  // - Minimal failing input: Worker with `executionDevice: { deviceId: 'dev-b', remoteSessionId: 'remote-1', reachable: false }`.
  // - Tier: unit
  it('routes cross-device workers to executionDevice and resolves selection hints cleanly', () => {
    const localWorker = makeWorker({ workerId: 'w1', sessionId: 's-w1', role: '美术', label: 'art', focused: false });
    const remoteWorker = makeWorker({
      workerId: 'w2',
      sessionId: 's-proxy',
      role: 'developer',
      label: 'developer-2',
      status: 'running',
      focused: true,
      executionDevice: {
        deviceId: 'dev-b',
        remoteSessionId: 's-real-b',
        deviceName: 'Linux Box',
        reachable: false,
      },
    });

    expect(resolveWorkerThreadKey('dev-a', localWorker)).toBe('dev-a::s-w1');
    expect(resolveWorkerThreadKey('dev-a', remoteWorker)).toBe('dev-b::s-real-b');

    expect(resolveSelectedWorker([localWorker, remoteWorker], 's-real-b')?.workerId).toBe('w2');
    expect(resolveSelectedWorker([localWorker, remoteWorker], 'art')?.workerId).toBe('w1');
    // Without a Worker in the route the Lead is what shows: nothing is picked for the user,
    // not even the Worker the host has focused, and a Worker no longer on the team is nobody.
    expect(resolveSelectedWorker([localWorker, remoteWorker], undefined)).toBeNull();
    expect(resolveSelectedWorker([localWorker, remoteWorker], 's-archived')).toBeNull();

    expect(formatOrcaWorkerPillLabel(localWorker)).toBe('美术');
    expect(formatOrcaWorkerPillLabel(remoteWorker)).toBe('developer-2');

    const lead = makeThread({ id: 'dev-a::lead-1', orcaRole: 'lead' });
    const runners: RunnerDevice[] = [
      {
        deviceId: 'dev-b',
        name: 'Linux Box',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'linux',
        appVersion: '0.20.0',
        lastSeenAt: 1_000,
        transport: 'agent-net',
        path: 'relay',
        rttMs: 20,
        linked: true,
        isSelf: false,
      },
    ];
    const synthetic = buildSyntheticWorkerThread(lead, remoteWorker, null, runners);
    expect(synthetic.id).toBe('dev-b::s-real-b');
    expect(synthetic.executorId).toBe('dev-b');
    expect(synthetic.executorOnline).toBe(false);
    expect(synthetic.running).toBe(true);
    expect(synthetic.orcaRole).toBe('worker');

    const parsedRemote = parseOrcaRemoteLead(
      JSON.stringify({ leadDeviceId: 'dev-a', leadSessionId: 'lead-1', workerLabel: 'dev' }),
    );
    expect(parsedRemote).toEqual({
      leadDeviceId: 'dev-a',
      leadDeviceName: null,
      leadSessionId: 'lead-1',
      leadTitle: null,
      workerLabel: 'dev',
      releasedAt: null,
    });
    expect(
      resolveOrcaLeadThreadKeyForWorker({
        executorId: 'dev-b',
        orcaRole: null,
        orcaLeadSessionId: null,
        orcaRemoteLead: parsedRemote,
      }),
    ).toBe('dev-a::lead-1');
  });
  // Test value:
  // - Production entry & observable result: `resolveMessageSenderTarget`, which decides whether the link on a message another agent sent opens a Worker under its Lead, opens a thread, or is not shown.
  // - Rule basis: a cross-device Worker is addressed by `executionDevice.deviceId::remoteSessionId` (same rule as `resolveWorkerThreadKey`), which is also where the files its report names are read; a sender the host did not name gets no link.
  // - Coverage gap: sender links are new; nothing covered matching a stamped sender against the roster.
  // - Minimal failing input: a Worker sender `{ sessionId: 's-proxy' }` whose roster entry runs on `dev-b`; resolving it to `dev-a::s-proxy` would read its files off the Lead's device.
  // - Tier: unit
  it('resolves a message sender to its Worker and its real thread, or to nothing', () => {
    const local = makeWorker({ workerId: 'w1', sessionId: 's-w1' });
    const remote = makeWorker({
      workerId: 'w2',
      sessionId: 's-proxy',
      executionDevice: { deviceId: 'dev-b', remoteSessionId: 's-real-b', deviceName: 'Linux Box', reachable: true },
    });
    const lead = { executorId: 'dev-a', executorOnline: true };

    expect(resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-w1' }, [local, remote])).toEqual({
      threadId: 'dev-a::s-w1',
      worker: local,
    });
    // The Lead's device only holds a stand-in for a Worker that runs elsewhere.
    expect(resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-proxy' }, [local, remote])).toEqual({
      threadId: 'dev-b::s-real-b',
      worker: remote,
    });
    expect(
      resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-real-b', deviceId: 'dev-b' }, [local, remote]),
    ).toEqual({ threadId: 'dev-b::s-real-b', worker: remote });
    // A Worker that left the roster, and any other task, open as a thread.
    expect(resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-gone' }, [local])).toEqual({
      threadId: 'dev-a::s-gone',
    });
    expect(resolveMessageSenderTarget(lead, { kind: 'task', sessionId: 's-9', deviceId: 'dev-c' }, [])).toEqual({
      threadId: 'dev-c::s-9',
    });
    expect(
      resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-w1', messageClientId: 'm 1/2' }, [local]),
    ).toEqual({ threadId: 'dev-a::s-w1', worker: local, hash: '#msg=m%201%2F2' });
    expect(
      resolveMessageSenderTarget(lead, { kind: 'task', sessionId: 's-9', deviceId: 'dev-c', messageClientId: 'u-7' }, []),
    ).toEqual({ threadId: 'dev-c::s-9', hash: '#msg=u-7' });
    expect(messageSenderAnchor({ kind: 'lead', sessionId: 's-lead', messageClientId: 'l-3' })).toBe('#msg=l-3');
    expect(messageSenderAnchor({ kind: 'lead', sessionId: 's-lead' })).toBeUndefined();
    expect(
      resolveMessageSenderTarget(lead, { kind: 'task', sessionId: 's-9', messageClientId: '\ud800' }, []),
    ).toEqual({ threadId: 'dev-a::s-9' });
    expect(resolveMessageSenderTarget(lead, { kind: 'task', title: 'Notes' }, [])).toBeNull();
    expect(resolveMessageSenderTarget(lead, { kind: 'workers', count: 3 }, [local])).toBeNull();

    // The stand-in id carries no device, yet the Worker's files are on `dev-b`: before its real
    // thread is synced they are unreachable there, not read off the Lead's device.
    const proxied = resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-proxy' }, [remote]);
    expect(resolveMessageSenderHome(lead, proxied, () => undefined)).toEqual({
      executorId: 'dev-b',
      sessionId: 's-real-b',
      executorOnline: false,
      workingDir: null,
      projectDir: null,
    });
    // On the Lead's own device the Worker is reachable, but its folder is not known yet.
    const sameDevice = resolveMessageSenderTarget(lead, { kind: 'worker', sessionId: 's-w1' }, [local]);
    expect(resolveMessageSenderHome(lead, sameDevice, () => undefined)).toEqual({
      executorId: 'dev-a',
      sessionId: 's-w1',
      executorOnline: true,
      workingDir: null,
      projectDir: null,
    });
    expect(resolveMessageSenderHome(lead, null, () => undefined)).toBeUndefined();
  });

  // Test value:
  // - Production entry & observable result: `buildRosterWorkerThreads` (the open Lead's child rows), `resolveWorkerViewThread` (the conversation a `?worker=` route shows) and `formatOrcaWorkerRowTitle` (a child row's title).
  // - Rule basis: the roster is the host's word on who is on the team, so it lists a Worker this browser has not synced, marks one that finished, failed, or cannot be reached, and is what the Lead row's own running / needs-you state is summed from; without it only a synced thread that names this Lead as its remote Lead stands in, and only while the Lead's device cannot be asked, because the Lead's own session for a cross-device Worker is not that Worker's conversation.
  // - Coverage gap: Workers used to be pills beside an embedded conversation; nothing covered them as rows or the route falling back to synced threads.
  // - Minimal failing input: a roster with an unsynced same-device Worker (`status: 'done'`) and a cross-device one (`reachable: false`); a Lead row projected as needing the user through a Worker the roster no longer lists must stop saying so; resolving `?worker=s-proxy` against the synced stand-in `dev-a::s-proxy` must find nothing, with the roster on its way or the Lead unreachable, while the synced `dev-b::s-real-b` that names its Lead, listed on its own because that Lead is offline, opens once the Lead is unreachable.
  // - Tier: unit
  it('lists the open Lead\'s roster as Worker rows and resolves the row a route names', () => {
    const lead = makeThread({ id: 'dev-a::lead-1', orcaRole: 'lead' });
    const done = makeWorker({ workerId: 'w1', sessionId: 's-w1', status: 'done' });
    const remote = makeWorker({
      workerId: 'w2',
      sessionId: 's-proxy',
      executionDevice: {
        deviceId: 'dev-b',
        remoteSessionId: 's-real-b',
        deviceName: 'Linux Box',
        reachable: false,
      },
    });
    const syncedRemote = makeThread({ id: 'dev-b::s-real-b', title: 'Renamed by the user', preview: 'latest' });

    const rows = buildRosterWorkerThreads(
      lead,
      [done, remote],
      (id) => (id === syncedRemote.id ? syncedRemote : undefined),
      [],
    );

    expect(rows.map((t) => [t.id, t.orcaWorkerState, t.preview])).toEqual([
      ['dev-a::s-w1', 'done', null],
      ['dev-b::s-real-b', 'unreachable', 'latest'],
    ]);
    expect(rows.map((t) => formatOrcaWorkerRowTitle(t.title))).toEqual([
      'developer',
      'Renamed by the user',
    ]);

    // The Lead row reflects the rows it now carries, not the ones it was projected with.
    const running = makeWorker({ workerId: 'w3', sessionId: 's-w3', status: 'running' });
    const projectedLead = attachOrcaWorkers(
      lead,
      [makeThread({ id: 'dev-a::s-old', sessionId: 's-old', needsYou: true, pendingInteractionCount: 1 })],
    );
    expect([projectedLead.needsYou, projectedLead.orcaAttentionWorkerId]).toEqual([true, 's-old']);
    const rosterLead = attachOrcaWorkers(
      projectedLead,
      buildRosterWorkerThreads(lead, [running], () => undefined, []),
    );
    expect({
      running: rosterLead.running,
      needsYou: rosterLead.needsYou,
      waitingOn: rosterLead.waitingOn,
      pendingInteractionCount: rosterLead.pendingInteractionCount,
      orcaAttentionWorkerId: rosterLead.orcaAttentionWorkerId,
      orcaWorkerCount: rosterLead.orcaWorkerCount,
    }).toEqual({
      running: true,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      orcaAttentionWorkerId: null,
      orcaWorkerCount: 1,
    });

    expect(resolveWorkerViewThread(lead, rows, remote, 's-proxy', false)?.id).toBe('dev-b::s-real-b');
    expect(resolveWorkerViewThread(lead, rows, null, 's-gone', false)).toBeNull();
    expect(resolveWorkerViewThread(lead, rows, null, undefined, true)).toBeNull();
    // Synced threads alone: the Lead's own session for the cross-device Worker is never opened
    // as that Worker; the Worker's thread on its own device is, once the Lead cannot be asked.
    // With its Lead offline the list shows that thread on its own, not under the Lead.
    const synced = listSyncedWorkerThreads(lead.id, [
      { ...lead, orcaWorkers: [makeThread({ id: 'dev-a::s-proxy', orcaRole: 'worker' })] },
      makeThread({
        id: 'dev-b::s-real-b',
        orcaRemoteLead: {
          leadDeviceId: 'dev-a',
          leadSessionId: 'lead-1',
          workerLabel: 'remote-dev',
          releasedAt: null,
        },
      }),
      makeThread({ id: 'dev-b::s-other', orcaRemoteLead: { leadDeviceId: 'dev-a', leadSessionId: 'lead-2', workerLabel: 'x', releasedAt: null } }),
    ]);
    expect(synced.map((t) => t.id)).toEqual(['dev-a::s-proxy', 'dev-b::s-real-b']);
    expect(resolveWorkerViewThread(lead, synced, null, 's-proxy', false)).toBeNull();
    expect(resolveWorkerViewThread(lead, synced, null, 's-proxy', true)).toBeNull();
    expect(resolveWorkerViewThread(lead, synced, null, 's-real-b', false)).toBeNull();
    expect(resolveWorkerViewThread(lead, synced, null, 's-real-b', true)?.id).toBe('dev-b::s-real-b');
  });
});
