import { describe, expect, it, vi } from 'vitest';
import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import { en } from './i18n/en';
import {
  ORCA_WORKER_ARCHIVE_REFUSAL_KEYS,
  OrcaWorkerArchiveKeptError,
  readOrcaWorkerArchiveRefusal,
  resolveOrcaWorkerLeadThreadId,
  setThreadArchiveStatus,
} from './orcaWorkerArchive';

const proxyThread = {
  id: 'dev-lead::proxy-w1',
  executorId: 'dev-lead',
  sessionId: 'proxy-w1',
  orcaRole: 'worker',
  orcaLeadSessionId: 'lead-1',
  orcaRemoteLead: null,
};

const localWorkerThread = { ...proxyThread, id: 'dev-lead::local-w2', sessionId: 'local-w2' };

const executionThread = {
  id: 'dev-exec::exec-w1',
  executorId: 'dev-exec',
  sessionId: 'exec-w1',
  orcaRole: null,
  orcaLeadSessionId: null,
  orcaRemoteLead: { leadDeviceId: 'dev-lead', leadSessionId: 'lead-1', releasedAt: null },
};

const plainThread = {
  id: 'dev-lead::task-1',
  executorId: 'dev-lead',
  sessionId: 'task-1',
  orcaRole: null,
  orcaLeadSessionId: null,
  orcaRemoteLead: null,
};

function rosterWorker(overrides: Partial<OrcaTeamWorker>): OrcaTeamWorker {
  return {
    workerId: 'w-1',
    sessionId: 'proxy-w1',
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

const roster: OrcaTeamWorker[] = [
  rosterWorker({
    executionDevice: {
      deviceId: 'dev-exec',
      remoteSessionId: 'exec-w1',
      deviceName: 'Studio',
      reachable: null,
    },
  }),
  rosterWorker({ workerId: 'w-2', sessionId: 'local-w2' }),
];

function ipcError(code: string, message: string): Error {
  return Object.assign(new Error(`[IPC_ERROR] [${code}] ${message}`), { code: 'IPC_ERROR' });
}

function makeDeps(list: () => Promise<OrcaTeamWorker[]> = async () => roster) {
  return {
    archiveThread: vi.fn(async () => {}),
    archiveOrcaWorker: vi.fn(async () => {}),
    listOrcaWorkers: vi.fn(list),
    getOrcaLeadByWorkerThread: vi.fn(async (): Promise<string | null> => 'dev-lead::lead-1'),
  };
}

describe('resolveOrcaWorkerLeadThreadId', () => {
  it('finds the owning Lead of a Worker row on the Lead computer', () => {
    expect(resolveOrcaWorkerLeadThreadId(proxyThread)).toBe('dev-lead::lead-1');
  });

  it('has no Lead for an ordinary thread, a Worker without a known Lead, or an execution-device row', () => {
    expect(resolveOrcaWorkerLeadThreadId(plainThread)).toBeNull();
    expect(resolveOrcaWorkerLeadThreadId({ ...proxyThread, orcaLeadSessionId: null })).toBeNull();
    expect(resolveOrcaWorkerLeadThreadId(executionThread)).toBeNull();
  });
});

describe('setThreadArchiveStatus', () => {
  it('archives a cross-computer Worker proxy through its Lead', async () => {
    const deps = makeDeps();
    await setThreadArchiveStatus(proxyThread, 'archived', undefined, deps);
    expect(deps.listOrcaWorkers).toHaveBeenCalledWith('dev-lead::lead-1');
    expect(deps.archiveOrcaWorker).toHaveBeenCalledWith('dev-lead::lead-1', 'w-1');
    expect(deps.archiveThread).not.toHaveBeenCalled();
  });

  it('keeps the ordinary archive for the execution-device task of a cross-computer Worker', async () => {
    const deps = makeDeps();
    await setThreadArchiveStatus(executionThread, 'archived', undefined, deps);
    expect(deps.archiveThread).toHaveBeenCalledWith('dev-exec::exec-w1', 'archived', undefined);
    expect(deps.listOrcaWorkers).not.toHaveBeenCalled();
    expect(deps.archiveOrcaWorker).not.toHaveBeenCalled();
  });

  it('asks the Lead computer for the Lead of a Worker row that lacks it', async () => {
    const deps = makeDeps();
    await setThreadArchiveStatus({ ...proxyThread, orcaLeadSessionId: null }, 'archived', undefined, deps);
    expect(deps.getOrcaLeadByWorkerThread).toHaveBeenCalledWith('dev-lead::proxy-w1');
    expect(deps.archiveOrcaWorker).toHaveBeenCalledWith('dev-lead::lead-1', 'w-1');
    expect(deps.archiveThread).not.toHaveBeenCalled();
  });

  it('leaves a Worker untouched when looking up its Lead fails', async () => {
    const deps = makeDeps();
    deps.getOrcaLeadByWorkerThread.mockRejectedValueOnce(
      Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' }),
    );
    const error = await setThreadArchiveStatus(
      { ...proxyThread, orcaLeadSessionId: null },
      'archived',
      undefined,
      deps,
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OrcaWorkerArchiveKeptError);
    expect((error as OrcaWorkerArchiveKeptError).refusal).toBe('failed');
    expect(deps.listOrcaWorkers).not.toHaveBeenCalled();
    expect(deps.archiveThread).not.toHaveBeenCalled();
    expect(deps.archiveOrcaWorker).not.toHaveBeenCalled();
  });

  it('keeps the ordinary archive for a Worker on the Lead computer', async () => {
    const deps = makeDeps();
    await setThreadArchiveStatus(localWorkerThread, 'archived', { discardWorktreeChanges: true }, deps);
    expect(deps.archiveThread).toHaveBeenCalledWith('dev-lead::local-w2', 'archived', {
      discardWorktreeChanges: true,
    });
    expect(deps.archiveOrcaWorker).not.toHaveBeenCalled();
  });

  it('passes a local Worker failure through unchanged', async () => {
    const deps = makeDeps();
    const failure = ipcError('PRECONDITION_FAILED', 'Task local-w2 is still running.');
    deps.archiveThread.mockRejectedValueOnce(failure);
    await expect(setThreadArchiveStatus(localWorkerThread, 'archived', undefined, deps)).rejects.toBe(
      failure,
    );
  });

  it('restores an archived Worker through the ordinary path without asking its Lead', async () => {
    const deps = makeDeps();
    await setThreadArchiveStatus(proxyThread, 'active', undefined, deps);
    expect(deps.archiveThread).toHaveBeenCalledWith('dev-lead::proxy-w1', 'active', undefined);
    expect(deps.listOrcaWorkers).not.toHaveBeenCalled();
    expect(deps.archiveOrcaWorker).not.toHaveBeenCalled();
  });

  it('archives an ordinary thread without asking any Lead', async () => {
    const deps = makeDeps();
    await setThreadArchiveStatus(plainThread, 'archived', { discardWorktreeChanges: true }, deps);
    expect(deps.archiveThread).toHaveBeenCalledWith('dev-lead::task-1', 'archived', {
      discardWorktreeChanges: true,
    });
    expect(deps.listOrcaWorkers).not.toHaveBeenCalled();
  });

  it('reports a refused Worker archive as a kept Worker with its reason', async () => {
    const deps = makeDeps();
    deps.archiveOrcaWorker.mockRejectedValueOnce(
      ipcError('WORKER_STATE_CHANGED', 'Worker 正在启动，请稍后重试归档。'),
    );
    const error = await setThreadArchiveStatus(proxyThread, 'archived', undefined, deps).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(OrcaWorkerArchiveKeptError);
    expect((error as OrcaWorkerArchiveKeptError).refusal).toBe('busy');
  });

  it('maps the ordinary refusal of a Worker missing from its Lead roster as kept', async () => {
    const deps = makeDeps(async () => []);
    deps.archiveThread.mockRejectedValueOnce(
      ipcError('PRECONDITION_FAILED', '跨设备 Worker 请使用 archive_worker 或协同界面的归档操作。未归档任何任务。'),
    );
    const error = await setThreadArchiveStatus(proxyThread, 'archived', undefined, deps).catch(
      (err: unknown) => err,
    );
    expect(deps.archiveThread).toHaveBeenCalledWith('dev-lead::proxy-w1', 'archived', undefined);
    expect(error).toBeInstanceOf(OrcaWorkerArchiveKeptError);
    expect((error as OrcaWorkerArchiveKeptError).refusal).toBe('unconfirmed');
  });

  it('leaves a Worker untouched when its Lead roster is unavailable', async () => {
    const deps = makeDeps(async () => {
      throw Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
    });
    const error = await setThreadArchiveStatus(proxyThread, 'archived', undefined, deps).catch(
      (err: unknown) => err,
    );
    expect(deps.archiveThread).not.toHaveBeenCalled();
    expect(deps.archiveOrcaWorker).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(OrcaWorkerArchiveKeptError);
    expect((error as OrcaWorkerArchiveKeptError).refusal).toBe('failed');
  });
});

describe('readOrcaWorkerArchiveRefusal', () => {
  it.each([
    [ipcError('WORKER_STATE_CHANGED', '某电脑上的 Worker 仍在执行任务或正在启动，请稍后重试归档。'), 'busy'],
    [ipcError('SESSION_RUNNING', 'busy'), 'busy'],
    [ipcError('UNSUPPORTED_CAPABILITY', '暂时连不上某电脑，无法确认 Worker 已停止，Worker 已保留。'), 'unconfirmed'],
    [ipcError('REMOTE_AGENT_WORKER_UNCLOSED', 'unclosed'), 'unconfirmed'],
    [ipcError('PRECONDITION_FAILED', 'Worker runtime changed'), 'unconfirmed'],
    [new Error('[IPC_ERROR] [INTERNAL] [PRECONDITION_FAILED] Worker runtime changed'), 'unconfirmed'],
    [new Error('[IPC_ERROR] [REMOTE_AGENT_OFFLINE] offline'), 'unconfirmed'],
    [Object.assign(new Error('not allowed'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }), 'unsupported'],
    [new Error('[CHANNEL_NOT_ALLOWED] maker:worker:archive'), 'unsupported'],
    [new Error('[IPC_ERROR] [INTERNAL] [CHANNEL_NOT_ALLOWED] maker:worker:archive'), 'unsupported'],
    [Object.assign(new Error('Untrusted transport mode'), { code: 'CHANNEL_NOT_ALLOWED' }), 'failed'],
    [new Error('[IPC_ERROR] [INTERNAL] [CHANNEL_NOT_ALLOWED] Untrusted transport mode'), 'failed'],
    [new Error('[CHANNEL_NOT_ALLOWED] Transport disabled by current host policy'), 'failed'],
    [Object.assign(new Error('Caller is not allowed'), { code: 'CHANNEL_NOT_ALLOWED' }), 'failed'],
    [ipcError('REMOTE_AGENT_PEER_TOO_OLD', 'old'), 'unsupported'],
    [new Error("[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'maker:worker:archive'"), 'unsupported'],
    [ipcError('NOT_FOUND', 'worker w-1 not found'), 'failed'],
    [new Error('[IPC_ERROR] [INTERNAL] 运行设备尚未确认 Worker 已关闭，请重试归档。'), 'failed'],
    [new Error('Worker 正在启动'), 'failed'],
    ['boom', 'failed'],
  ] as const)('maps %s to %s', (err, refusal) => {
    expect(readOrcaWorkerArchiveRefusal(err)).toBe(refusal);
  });

  it('says the Worker was kept only for a confirmed refusal', () => {
    expect(en[ORCA_WORKER_ARCHIVE_REFUSAL_KEYS.busy]).toMatch(/^Worker kept: /);
    expect(en[ORCA_WORKER_ARCHIVE_REFUSAL_KEYS.unsupported]).toMatch(/^Worker kept: /);
    expect(en[ORCA_WORKER_ARCHIVE_REFUSAL_KEYS.unconfirmed]).toMatch(/^Worker kept: /);
    expect(en[ORCA_WORKER_ARCHIVE_REFUSAL_KEYS.failed]).not.toMatch(/kept/i);
  });

  it.each([
    [Object.assign(new Error('invoke timed out'), { code: 'INVOKE_TIMEOUT', uncertainDelivery: true }), 'failed'],
    [Object.assign(new Error('rpc timed out'), { code: 'RPC_TIMEOUT' }), 'failed'],
  ] as const)('treats an unknown outcome %s as %s', (err, refusal) => {
    expect(readOrcaWorkerArchiveRefusal(err)).toBe(refusal);
  });
});
