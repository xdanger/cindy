import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import type { MessageKey } from './i18n/en';
import {
  isDeviceMissingChannelError,
  isTransportOrAccessRefusalError,
} from './net/channelErrors';
import { makeThreadKey } from './threadKey';
import type { UnifiedThread } from './types';

export type OrcaWorkerArchiveRefusal = 'busy' | 'unsupported' | 'unconfirmed' | 'failed';

export const ORCA_WORKER_ARCHIVE_REFUSAL_KEYS: Readonly<Record<OrcaWorkerArchiveRefusal, MessageKey>> = {
  busy: 'orca.workerArchiveRefused.busy',
  unsupported: 'orca.workerArchiveRefused.unsupported',
  unconfirmed: 'orca.workerArchiveRefused.unconfirmed',
  failed: 'orca.workerArchiveRefused.failed',
};

const WRAPPER_CODES = new Set(['IPC_ERROR', 'INTERNAL', 'UNKNOWN']);
const BUSY_CODES = new Set(['WORKER_STATE_CHANGED', 'SESSION_RUNNING', 'REMOTE_AGENT_BUSY']);
const UNSUPPORTED_CODES = new Set([
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_INVALID',
]);
const UNCONFIRMED_CODES = new Set([
  'UNSUPPORTED_CAPABILITY',
  'REMOTE_AGENT_WORKER_UNCLOSED',
  'PRECONDITION_FAILED',
]);

function readErrorCodes(err: unknown): string[] {
  const field =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? [(err as { code: string }).code]
      : [];
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const bracketed = Array.from(message.matchAll(/\[([A-Z][A-Z0-9_]*)\]/g), (match) => match[1]!);
  return [...field, ...bracketed]
    .filter((code) => !WRAPPER_CODES.has(code))
    .map((code) => code.replace(/^DEVICE_LINK_/, ''));
}

export function readOrcaWorkerArchiveRefusal(err: unknown): OrcaWorkerArchiveRefusal {
  if (isDeviceMissingChannelError(err)) return 'unsupported';
  const transportOrAccessRefusal = isTransportOrAccessRefusalError(err);
  for (const code of readErrorCodes(err)) {
    if (BUSY_CODES.has(code)) return 'busy';
    if (UNSUPPORTED_CODES.has(code)) return 'unsupported';
    if (code === 'CHANNEL_NOT_ALLOWED' && !transportOrAccessRefusal) return 'unsupported';
    if (UNCONFIRMED_CODES.has(code) || code.startsWith('REMOTE_AGENT_')) return 'unconfirmed';
  }
  return 'failed';
}

export class OrcaWorkerArchiveKeptError extends Error {
  readonly refusal: OrcaWorkerArchiveRefusal;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'OrcaWorkerArchiveKeptError';
    this.refusal = readOrcaWorkerArchiveRefusal(cause);
  }
}

type ArchiveRoutedThread = Pick<
  UnifiedThread,
  'id' | 'executorId' | 'sessionId' | 'orcaRole' | 'orcaLeadSessionId'
>;

export function resolveOrcaWorkerLeadThreadId(thread: ArchiveRoutedThread): string | null {
  if (thread.orcaRole === 'worker' && thread.orcaLeadSessionId) {
    return makeThreadKey(thread.executorId, thread.orcaLeadSessionId);
  }
  return null;
}

export async function setThreadArchiveStatus(
  thread: ArchiveRoutedThread,
  nextStatus: 'active' | 'archived',
  opts: { discardWorktreeChanges?: true } | undefined,
  deps: {
    archiveThread: (
      threadId: string,
      status: 'active' | 'archived',
      opts?: { discardWorktreeChanges?: true },
    ) => Promise<unknown>;
    archiveOrcaWorker: (leadThreadId: string, workerId: string) => Promise<unknown>;
    listOrcaWorkers: (leadThreadId: string) => Promise<OrcaTeamWorker[]>;
    getOrcaLeadByWorkerThread: (workerThreadId: string) => Promise<string | null>;
  },
): Promise<void> {
  if (nextStatus !== 'archived' || thread.orcaRole !== 'worker') {
    await deps.archiveThread(thread.id, nextStatus, opts);
    return;
  }
  let member: OrcaTeamWorker | null = null;
  let leadThreadId: string | null = null;
  try {
    leadThreadId =
      resolveOrcaWorkerLeadThreadId(thread) ?? (await deps.getOrcaLeadByWorkerThread(thread.id));
    const roster = leadThreadId ? await deps.listOrcaWorkers(leadThreadId) : [];
    member = roster.find((worker) => worker.sessionId === thread.sessionId) ?? null;
  } catch (err) {
    throw new OrcaWorkerArchiveKeptError(err);
  }
  if (leadThreadId && member?.executionDevice) {
    try {
      await deps.archiveOrcaWorker(leadThreadId, member.workerId);
    } catch (err) {
      throw new OrcaWorkerArchiveKeptError(err);
    }
    return;
  }
  try {
    await deps.archiveThread(thread.id, nextStatus, opts);
  } catch (err) {
    if (!member && readErrorCodes(err).includes('PRECONDITION_FAILED')) {
      throw new OrcaWorkerArchiveKeptError(err);
    }
    throw err;
  }
}
