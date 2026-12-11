/**
 * Orca collaboration (Lead + Workers) projection and routing helpers for Nara. A Lead's Workers
 * are its child rows in the thread list; opening one shows its conversation in place of the Lead's.
 */
import { readOrcaWorkerModelIdentity } from '@cindy/device-link/orca-remote-worker';
import { parseOrcaTeamWorkers, type OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import { collapseWorktreeDir, extractProjectBasename } from './net/projectNaming';
import { makeThreadKey, parseOrcaRemoteLead, parseThreadKey } from './threadKey';
import type { RunnerDevice, UnifiedThread } from './types';
import type { MessageSender } from '@cindy/maker-shared/message-sender';

export { parseOrcaRemoteLead };

export type NaraOrcaTeamWorker = OrcaTeamWorker & {
  hasLiveModelIdentity?: boolean;
};

export function parseNaraOrcaTeamWorkers(value: unknown): NaraOrcaTeamWorker[] {
  const parsed = parseOrcaTeamWorkers(value);
  if (!Array.isArray(value) || parsed.length === 0) return parsed;
  const rawFlags: boolean[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const workerId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : null;
    const sessionId = typeof row.sessionId === 'string' && row.sessionId.trim() ? row.sessionId.trim() : null;
    if (!workerId || !sessionId) continue;
    rawFlags.push(readOrcaWorkerModelIdentity(row.modelIdentity) != null);
  }
  return parsed.map((worker, index) => ({
    ...worker,
    hasLiveModelIdentity: rawFlags[index] === true,
  }));
}

const COLLAPSED_LEADS_STORAGE_KEY = 'nara_orca_collapsed_leads';
/** Collapsed Leads are remembered per browser; the oldest drop off past this many. */
const MAX_COLLAPSED_LEADS = 200;

export function isOrcaLeadThread(
  thread: Pick<UnifiedThread, 'orcaRole'> | null | undefined,
): boolean {
  return thread?.orcaRole === 'lead';
}

export function isOrcaWorkerThread(
  thread: Pick<UnifiedThread, 'orcaRole'> | null | undefined,
): boolean {
  return thread?.orcaRole === 'worker';
}

export function isArchivedOrcaWorkerThread(
  thread: Pick<UnifiedThread, 'orcaRole' | 'status'> | null | undefined,
): boolean {
  return isOrcaWorkerThread(thread) && thread?.status === 'archived';
}

export function isSearchableThread(
  thread: Pick<UnifiedThread, 'orcaRole' | 'status'> | null | undefined,
): boolean {
  return !isOrcaWorkerThread(thread) || isArchivedOrcaWorkerThread(thread);
}

/**
 * Resolves the owning Lead composite thread ID (`${executorId}::${leadSessionId}`) for a
 * worker thread (either same-device `orcaRole === 'worker'` or active cross-device `orcaRemoteLead`).
 */
export function resolveOrcaLeadThreadKeyForWorker(
  thread: Pick<UnifiedThread, 'executorId' | 'orcaRole' | 'orcaLeadSessionId' | 'orcaRemoteLead'>,
): string | null {
  if (thread.orcaRemoteLead && thread.orcaRemoteLead.releasedAt == null) {
    return makeThreadKey(thread.orcaRemoteLead.leadDeviceId, thread.orcaRemoteLead.leadSessionId);
  }
  if (thread.orcaRole === 'worker' && thread.orcaLeadSessionId) {
    return makeThreadKey(thread.executorId, thread.orcaLeadSessionId);
  }
  return null;
}

function matchesRemoteWorkerProxy(
  localWorker: UnifiedThread,
  remoteLabels: ReadonlySet<string>,
): boolean {
  if (remoteLabels.size === 0) return false;
  const title = localWorker.title?.trim().toLowerCase() ?? '';
  if (!title) return false;
  for (const label of remoteLabels) {
    if (
      title === `worker · ${label}` ||
      title.endsWith(` · ${label}`)
    ) {
      return true;
    }
  }
  return false;
}

export function projectSidebarThreadsWithOrca(
  threads: readonly UnifiedThread[],
  statusMode: 'active' | 'archived' = 'active',
  opts?: { includeArchivedWorkers?: boolean },
): UnifiedThread[] {
  if (statusMode === 'archived') {
    return opts?.includeArchivedWorkers
      ? threads.filter((t) => isSearchableThread(t))
      : threads.filter((t) => !isOrcaWorkerThread(t));
  }

  const byId = new Map<string, UnifiedThread>();
  for (const t of threads) {
    byId.set(t.id, t);
  }

  const remoteWorkersByLeadId = new Map<string, UnifiedThread[]>();
  const remoteLabelsByLeadId = new Map<string, Set<string>>();
  const localWorkersByLeadId = new Map<string, UnifiedThread[]>();
  const hiddenRemoteWorkerIds = new Set<string>();

  for (const t of threads) {
    if (t.orcaRemoteLead && t.orcaRemoteLead.releasedAt == null) {
      const leadKey = makeThreadKey(t.orcaRemoteLead.leadDeviceId, t.orcaRemoteLead.leadSessionId);
      const lead = byId.get(leadKey);
      // Only hide an online remote Worker when its owning Lead is also online and able to host
      // the collaboration roster; if the Lead device is offline, keep the online remote Worker
      // accessible in the sidebar.
      if (lead && lead.status === 'active' && (lead.executorOnline || !t.executorOnline)) {
        hiddenRemoteWorkerIds.add(t.id);
        if (t.status === 'active') {
          const list = remoteWorkersByLeadId.get(leadKey) ?? [];
          list.push(t);
          remoteWorkersByLeadId.set(leadKey, list);
          const lbl = t.orcaRemoteLead.workerLabel?.trim().toLowerCase();
          if (lbl) {
            const set = remoteLabelsByLeadId.get(leadKey) ?? new Set<string>();
            set.add(lbl);
            remoteLabelsByLeadId.set(leadKey, set);
          }
        }
      }
      continue;
    }

    if (t.orcaRole === 'worker' && t.orcaLeadSessionId && t.status === 'active') {
      const leadKey = makeThreadKey(t.executorId, t.orcaLeadSessionId);
      const list = localWorkersByLeadId.get(leadKey) ?? [];
      list.push(t);
      localWorkersByLeadId.set(leadKey, list);
    }
  }

  const result: UnifiedThread[] = [];
  for (const t of threads) {
    if (t.orcaRole === 'worker') continue;
    if (hiddenRemoteWorkerIds.has(t.id)) continue;

    const remoteWorkers = remoteWorkersByLeadId.get(t.id) ?? [];
    const remoteLabels = remoteLabelsByLeadId.get(t.id);
    const localWorkers = (localWorkersByLeadId.get(t.id) ?? []).filter(
      (lw) => !remoteLabels || !matchesRemoteWorkerProxy(lw, remoteLabels),
    );
    const boundWorkers = [...localWorkers, ...remoteWorkers].sort(
      (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );

    if (boundWorkers.length === 0) {
      if (t.orcaRole === 'lead') {
        result.push({
          ...t,
          orcaWorkerCount: t.orcaWorkerCount ?? 0,
        });
      } else {
        result.push(t);
      }
      continue;
    }

    result.push(
      attachOrcaWorkers(t, boundWorkers, Math.max(t.orcaWorkerCount ?? 0, boundWorkers.length)),
    );
  }

  return result;
}

export function attachOrcaWorkers(
  lead: UnifiedThread,
  workers: UnifiedThread[],
  workerCount: number = workers.length,
): UnifiedThread {
  const own = lead.orcaLeadOwn ?? {
    running: lead.running,
  };
  return {
    ...lead,
    running: own.running || workers.some((w) => w.running),
    orcaWorkerCount: workerCount,
    orcaWorkers: workers,
    orcaLeadOwn: own,
  };
}

/**
 * Resolves the real composite thread key (`${executorId}::${sessionId}`) for a Worker record.
 * Cross-device workers point to their `executionDevice`'s real session instead of the Lead host's
 * proxy session.
 */
export function resolveWorkerThreadKey(
  leadExecutorId: string,
  worker: Pick<OrcaTeamWorker, 'sessionId' | 'executionDevice'>,
): string {
  if (worker.executionDevice?.deviceId && worker.executionDevice?.remoteSessionId) {
    return makeThreadKey(worker.executionDevice.deviceId, worker.executionDevice.remoteSessionId);
  }
  return makeThreadKey(leadExecutorId, worker.sessionId);
}

/**
 * Returns every `?worker=` query alias that resolves to `worker` (session ID,
 * worker ID, label, and optional cross-device remote session ID).
 */
export function getOrcaWorkerRouteIds(worker: OrcaTeamWorker): string[] {
  return Array.from(
    new Set(
      [
        worker.sessionId,
        worker.workerId,
        worker.label,
        worker.executionDevice?.remoteSessionId,
      ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );
}

/**
 * The Worker a `?worker=` route names, or null when the route names none or one that is not on
 * the roster. Nothing is picked on the user's behalf: without a Worker the Lead is what shows.
 */
export function resolveSelectedWorker(
  workers: readonly OrcaTeamWorker[],
  requestedWorkerId?: string | null,
): OrcaTeamWorker | null {
  const req = requestedWorkerId?.trim();
  if (!req) return null;
  return workers.find((w) => getOrcaWorkerRouteIds(w).includes(req)) ?? null;
}

/**
 * Concise name for a Worker, for places that have its roster record.
 */
export function formatOrcaWorkerPillLabel(
  worker: Pick<OrcaTeamWorker, 'role' | 'label'>,
): string {
  const role = worker.role?.trim();
  const label = worker.label?.trim();
  if (role && label && role.toLowerCase() !== label.toLowerCase()) {
    // When role is custom/CJK and label is a slug (e.g. role "美术", label "worker"), prefer role.
    // When multiple workers share a predefined role (e.g. developer / developer-2), show label.
    if (/-\d+$/.test(label)) return label;
    return role;
  }
  return role || label || 'Worker';
}

/**
 * Synthesizes a valid `UnifiedThread` for an Orca Worker when it isn't yet present in the
 * runner's synced `threads` cache (e.g. freshly created or cross-device execution runner).
 */
export function buildSyntheticWorkerThread(
  leadThread: UnifiedThread,
  worker: NaraOrcaTeamWorker,
  existingThread: UnifiedThread | null | undefined,
  runners: readonly RunnerDevice[],
): UnifiedThread {
  const threadKey = resolveWorkerThreadKey(leadThread.executorId, worker);
  const execDevice = worker.executionDevice;
  const executorId = execDevice?.deviceId ?? leadThread.executorId;
  const sessionId = execDevice?.remoteSessionId ?? worker.sessionId;
  const matchedRunner = runners.find((r) => r.deviceId === executorId);
  const executorOnline =
    execDevice?.reachable === false
      ? false
      : matchedRunner
        ? matchedRunner.online && matchedRunner.remoteControlEnabled
        : existingThread?.executorOnline ?? leadThread.executorOnline;
  const executorName =
    matchedRunner?.name ??
    execDevice?.deviceName ??
    existingThread?.executorName ??
    leadThread.executorName;

  const workerAgentKind = worker.pluginEngineProviderId ? 'acp' : worker.agentKind;
  const workerProviderId = worker.providerId ?? worker.pluginEngineProviderId ?? null;
  const workerModelGroupRouteName = worker.modelGroupRouteName ?? null;
  const workerAgentDeviceId = worker.agentDeviceId ?? null;
  const hasWorkerModelIdentity =
    worker.model !== null ||
    workerProviderId !== null ||
    workerModelGroupRouteName !== null ||
    workerAgentDeviceId !== null ||
    worker.effort !== null;

  if (existingThread) {
    const existingHasModelIdentity =
      existingThread.model !== null ||
      Boolean(existingThread.providerId) ||
      Boolean(existingThread.modelGroupRouteName) ||
      Boolean(existingThread.agentDeviceId) ||
      Boolean(existingThread.effort);
    const useWorkerModelIdentity =
      worker.hasLiveModelIdentity === true
        ? true
        : execDevice
          ? !existingHasModelIdentity && hasWorkerModelIdentity
          : hasWorkerModelIdentity;
    const modelFields = useWorkerModelIdentity
      ? {
          agentKind: workerAgentKind,
          model: worker.model ?? null,
          providerId: workerProviderId,
          modelGroupRouteName: workerModelGroupRouteName,
          agentDeviceId: workerAgentDeviceId,
          effort: worker.effort ?? null,
        }
      : {
          agentKind: existingThread.agentKind ?? workerAgentKind,
          model: existingThread.model ?? null,
          providerId: existingThread.providerId ?? null,
          modelGroupRouteName: existingThread.modelGroupRouteName ?? null,
          agentDeviceId: existingThread.agentDeviceId ?? null,
          effort: existingThread.effort ?? null,
        };
    return {
      ...existingThread,
      id: threadKey,
      sessionId,
      executorId,
      executorName,
      executorOnline,
      orcaRole: 'worker',
      orcaLeadSessionId: existingThread.orcaLeadSessionId ?? leadThread.sessionId,
      running: existingThread.running || worker.status === 'running',
      ...modelFields,
    };
  }

  const workerWorkingDir =
    execDevice?.reachable === false ? null : execDevice?.workingDir?.trim() || null;
  const workerProjectDir = collapseWorktreeDir(workerWorkingDir);
  const workerProjectName = extractProjectBasename(workerProjectDir);

  return {
    id: threadKey,
    sessionId,
    executorId,
    executorName,
    executorOnline,
    title: worker.title?.trim() || formatOrcaWorkerPillLabel(worker),
    preview: null,
    workingDir: workerWorkingDir,
    projectDir: workerProjectDir,
    projectName: workerProjectName,
    agentKind: workerAgentKind,
    model: worker.model ?? null,
    providerId: workerProviderId,
    modelGroupRouteName: workerModelGroupRouteName,
    agentDeviceId: workerAgentDeviceId,
    effort: worker.effort ?? null,
    fastMode: false,
    remoteHostId: execDevice ? null : leadThread.remoteHostId ?? null,
    source: 'orca',
    workspaceKind: null,
    orcaRole: 'worker',
    orcaLeadSessionId: leadThread.sessionId,
    status: 'active',
    pinned: false,
    running: worker.status === 'running',
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: leadThread.createdAt,
    updatedAt: Date.now(),
  };
}

const GENERATED_WORKER_TITLE_PREFIX = 'Worker · ';

/**
 * A Worker row's title under its Lead. The host names a Worker's thread `Worker · <role>`; the
 * row already sits among the Lead's Workers, so only the role is left. A title the user gave it
 * stays as written.
 */
export function formatOrcaWorkerRowTitle(title: string | null | undefined): string {
  const trimmed = title?.trim() ?? '';
  if (trimmed.length > GENERATED_WORKER_TITLE_PREFIX.length && trimmed.startsWith(GENERATED_WORKER_TITLE_PREFIX)) {
    return trimmed.slice(GENERATED_WORKER_TITLE_PREFIX.length);
  }
  return trimmed;
}

/**
 * The open Lead's Workers as threads, in roster order. The roster is the host's word on who is
 * on the team, so it replaces what the synced thread list implied, and it covers a Worker whose
 * thread this browser has not synced yet.
 */
export function buildRosterWorkerThreads(
  leadThread: UnifiedThread,
  workers: readonly NaraOrcaTeamWorker[],
  getThread: (threadId: string) => UnifiedThread | undefined,
  runners: readonly RunnerDevice[],
): UnifiedThread[] {
  return workers.map((worker) => ({
    ...buildSyntheticWorkerThread(
      leadThread,
      worker,
      getThread(resolveWorkerThreadKey(leadThread.executorId, worker)),
      runners,
    ),
    orcaWorkerState:
      worker.executionDevice?.reachable === false
        ? 'unreachable'
        : worker.status === 'error'
          ? 'error'
          : worker.status === 'done'
            ? 'done'
            : null,
  }));
}

/**
 * A Lead's Workers as far as the synced thread list knows them: its child rows, and any Worker
 * on another device that the list shows on its own because the Lead's device is offline or the
 * Lead is not on the pages loaded so far.
 */
export function listSyncedWorkerThreads(
  leadThreadId: string,
  sidebarThreads: readonly UnifiedThread[],
): UnifiedThread[] {
  const children = sidebarThreads.find((thread) => thread.id === leadThreadId)?.orcaWorkers ?? [];
  const onTheirOwn = sidebarThreads.filter(
    (thread) =>
      thread.status === 'active' &&
      thread.orcaRemoteLead != null &&
      resolveOrcaLeadThreadKeyForWorker(thread) === leadThreadId,
  );
  return [...children, ...onTheirOwn];
}

/**
 * The thread a `?worker=` route shows among a Lead's Worker threads: the one the roster names.
 *
 * Without a roster, and only when `leadUnreachable` says there is none to wait for, a synced
 * thread stands in if it says for itself that it is this Lead's Worker on another device. A
 * Worker thread on the Lead's own device does not: the Lead keeps a session there for each
 * Worker that runs elsewhere, and only the roster tells that one apart from a conversation.
 */
export function resolveWorkerViewThread(
  leadThread: Pick<UnifiedThread, 'executorId'>,
  workerThreads: readonly UnifiedThread[],
  selectedWorker: OrcaTeamWorker | null,
  requestedWorkerId: string | null | undefined,
  leadUnreachable: boolean,
): UnifiedThread | null {
  if (selectedWorker) {
    const key = resolveWorkerThreadKey(leadThread.executorId, selectedWorker);
    return workerThreads.find((thread) => thread.id === key) ?? null;
  }
  const req = requestedWorkerId?.trim();
  if (!req || !leadUnreachable) return null;
  return (
    workerThreads.find(
      (thread) =>
        thread.sessionId === req &&
        thread.orcaRemoteLead != null &&
        thread.orcaRemoteLead.releasedAt == null,
    ) ?? null
  );
}

export function loadCollapsedOrcaLeads(): Set<string> {
  if (typeof localStorage === 'undefined') return new Set();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(COLLAPSED_LEADS_STORAGE_KEY) ?? '[]');
    return new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

export function saveCollapsedOrcaLeads(leadThreadIds: ReadonlySet<string>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      COLLAPSED_LEADS_STORAGE_KEY,
      JSON.stringify([...leadThreadIds].slice(-MAX_COLLAPSED_LEADS)),
    );
  } catch {
    // Ignore storage write failures
  }
}

/**
 * The thread of the agent that sent a message into `thread`, and the Worker it is when it
 * belongs to this Lead's roster (it then opens under its Lead, and a Worker on another device
 * is addressed there). Null when the host named no sending task.
 *
 * @param workers the roster of `thread` when it is the Lead on screen
 */
export function resolveMessageSenderTarget(
  thread: Pick<UnifiedThread, 'executorId'>,
  sender: MessageSender,
  workers: readonly OrcaTeamWorker[],
): { threadId: string; worker?: OrcaTeamWorker; hash?: string } | null {
  if (sender.kind === 'workers' || !sender.sessionId) return null;
  const { sessionId, deviceId } = sender;
  const hash = messageSenderAnchor(sender);
  const worker =
    sender.kind === 'worker'
      ? workers.find((w) =>
          deviceId
            ? w.executionDevice?.deviceId === deviceId && w.executionDevice.remoteSessionId === sessionId
            : w.sessionId === sessionId,
        )
      : undefined;
  const anchor = hash ? { hash } : {};
  if (worker) return { threadId: resolveWorkerThreadKey(thread.executorId, worker), worker, ...anchor };
  return { threadId: makeThreadKey(deviceId ?? thread.executorId, sessionId), ...anchor };
}

export function messageSenderAnchor(sender: MessageSender): string | undefined {
  if (sender.kind === 'workers' || !sender.messageClientId) return undefined;
  try {
    return `#msg=${encodeURIComponent(sender.messageClientId)}`;
  } catch {
    return undefined;
  }
}

/** Where the files and images a thread's messages name are read. */
export type MessageSenderHome = Pick<
  UnifiedThread,
  'executorId' | 'executorOnline' | 'workingDir' | 'projectDir' | 'sessionId' | 'remoteHostId'
>;

/**
 * Where the files and images named in a message another agent sent are read: the sender's own
 * thread. Until this browser has synced that thread, its folder is unknown, so only full paths
 * resolve; and on another device it is unreachable, rather than read off the receiving device
 * under the same path. Undefined when the host named no sending task.
 */
export function resolveMessageSenderHome(
  thread: Pick<UnifiedThread, 'executorId' | 'executorOnline'>,
  target: { threadId: string } | null,
  getThread: (threadId: string) => MessageSenderHome | undefined,
): MessageSenderHome | undefined {
  if (!target) return undefined;
  const known = getThread(target.threadId);
  if (known) return known;
  const key = parseThreadKey(target.threadId);
  if (!key) return undefined;
  return {
    ...key,
    executorOnline: key.executorId === thread.executorId && thread.executorOnline,
    workingDir: null,
    projectDir: null,
  };
}
