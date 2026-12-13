import type { BrowserRuntimeContext } from './context';
import { createRuntimeError } from './helpers';
import {
  buildSharedTaskInvitationLink,
  SHARED_TASK_HOST_CHANNEL,
  TASK_MIGRATION_CHANNEL,
  type SharedTaskHostCommand,
  type TaskMigrationView,
} from '@cindy/device-link';
import {
  normalizeTaskTags,
  prStatusKey,
  prStatusQuery,
  readPrDetails,
  remotePrStatuses,
  EMPTY_PR_DETAILS,
  type PrDetailKind,
  type PrDetails,
  type PrIdentity,
  type PrStatusResult,
  type SessionPrRef,
  type TaskTagRequest,
  type TaskTagResult,
} from '@cindy/maker-shared';
import { REGION_PUBLIC_ENDPOINTS } from '../../regionEndpoints';
import { isDeviceMissingChannelError as deviceLacksChannel } from '../channelErrors';
import { makeThreadKey, parseThreadKey } from '../../threadKey';
import {
  groupSessionPrRefsBySession,
  isPrReadUnsupportedError,
  selectSessionPrRefs,
  type PrReadChannel,
  type PrReadKind,
  type ThreadPrEntry,
} from '../../prStatus';
import {
  devicePrReadLinkEpoch,
  isDevicePrReadUnsupported,
  noteDevicePrReadFailure,
  noteDevicePrReadSuccess,
  prReadRefusalError,
  threadPrCache,
} from '../../threadPrStatusCache';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  parseHostProjectAliasesSnapshot,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import type {
  MovedThreadProjectResult,
  RunnerProjectCatalog,
  RunnerProjectOption,
  SaveRunnerProjectInput,
} from '../../types';
import { PROJECT_DEVICE_OUTDATED } from '../../projects';

const MAX_PREWARMED_PR_REF_DEVICES = 64;
const MAX_BYPASS_PR_REF_SESSIONS = 256;
export const PREWARM_PR_REFS_TTL_MS = 60_000;

export interface PrewarmedPrRefsEntry {
  epoch: string;
  attempted: boolean;
  bySession: Map<string, SessionPrRef[]> | null;
  truncated: boolean;
  fetchedAt: number;
  bypassSessions: Set<string> | null;
  bypassedAll: boolean;
}

export interface InFlightPrRefsPrewarm {
  scopeGen: number;
  term: number;
  epoch: string;
  promise: Promise<boolean>;
}

function isRunnerConnectable(runtime: BrowserRuntimeContext, deviceId: string): boolean {
  const runner = runtime.cachedRunners.find((item) => item.deviceId === deviceId);
  return Boolean(runner && runner.online && runner.remoteControlEnabled);
}

function abortedRuntimeError(): Error {
  return createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' });
}

function setPrewarmEntry(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  entry: PrewarmedPrRefsEntry,
): void {
  if (runtime.prewarmedPrRefs.has(deviceId)) {
    runtime.prewarmedPrRefs.delete(deviceId);
  } else if (runtime.prewarmedPrRefs.size >= MAX_PREWARMED_PR_REF_DEVICES) {
    const oldest = runtime.prewarmedPrRefs.keys().next().value;
    if (oldest !== undefined) runtime.prewarmedPrRefs.delete(oldest);
  }
  runtime.prewarmedPrRefs.set(deviceId, entry);
}

function markSessionDirectPrRead(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  sessionId: string,
  epoch: string,
): void {
  const existing = runtime.prewarmedPrRefs.get(deviceId);
  if (existing && existing.epoch === epoch) {
    if (existing.attempted) {
      if (existing.bySession) {
        existing.bySession.delete(sessionId);
        if (existing.bySession.size === 0) existing.bySession = null;
      }
      return;
    }
    if (existing.bypassedAll) return;
    if (!existing.bypassSessions) existing.bypassSessions = new Set();
    if (existing.bypassSessions.size >= MAX_BYPASS_PR_REF_SESSIONS) {
      existing.bypassSessions = null;
      existing.bypassedAll = true;
      return;
    }
    existing.bypassSessions.add(sessionId);
    return;
  }
  setPrewarmEntry(runtime, deviceId, {
    epoch,
    attempted: false,
    bySession: null,
    truncated: false,
    fetchedAt: 0,
    bypassSessions: new Set([sessionId]),
    bypassedAll: false,
  });
}

function statusResultsForReason(
  args: unknown[],
  reason: 'unsupported' | 'fetch-failed',
): PrStatusResult[] {
  const req = args[0] as { queries?: readonly PrIdentity[] } | undefined;
  if (!Array.isArray(req?.queries)) return [];
  return req.queries.map((query) => ({ ...query, ok: false as const, reason }));
}

export function clearDevicePrRefsPrewarm(runtime: BrowserRuntimeContext, deviceId: string): void {
  runtime.prewarmedPrRefs.delete(deviceId);
  runtime.inFlightPrRefsPrewarm.delete(deviceId);
}

export function invalidateSessionPrRefsPrewarm(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  sessionId: string,
): void {
  if (!deviceId || !sessionId) return;
  markSessionDirectPrRead(runtime, deviceId, sessionId, devicePrReadLinkEpoch(deviceId));
}

export function prewarmPrRefsForDevice(runtime: BrowserRuntimeContext, deviceId: string): Promise<boolean> {
  if (!deviceId || runtime.disposed || runtime.isFollowerProxy()) return Promise.resolve(false);
  if (!isRunnerConnectable(runtime, deviceId)) return Promise.resolve(false);
  const startGen = runtime.scopeGeneration;
  const startScope = runtime.activeScope;
  const startTerm = runtime.leadershipTerm;
  const scopeToken = threadPrCache.scope.token();
  const linkEpoch = devicePrReadLinkEpoch(deviceId);
  if (isDevicePrReadUnsupported(deviceId, 'list-all')) return Promise.resolve(false);
  const existingWarm = runtime.prewarmedPrRefs.get(deviceId);
  if (existingWarm?.epoch === linkEpoch && existingWarm.attempted) {
    return Promise.resolve(!existingWarm.truncated);
  }
  const existingFlight = runtime.inFlightPrRefsPrewarm.get(deviceId);
  if (
    existingFlight &&
    existingFlight.scopeGen === startGen &&
    existingFlight.term === startTerm &&
    existingFlight.epoch === linkEpoch
  ) {
    return existingFlight.promise;
  }
  const isSameContext = () =>
    !runtime.disposed &&
    !runtime.isFollowerProxy() &&
    runtime.scopeGeneration === startGen &&
    runtime.activeScope === startScope &&
    runtime.leadershipTerm === startTerm &&
    scopeToken.isCurrent() &&
    isRunnerConnectable(runtime, deviceId);
  let dispatchEpoch = linkEpoch;
  const isCurrent = () => isSameContext() && devicePrReadLinkEpoch(deviceId) === dispatchEpoch;
  const flight: InFlightPrRefsPrewarm = {
    scopeGen: startGen,
    term: startTerm,
    epoch: linkEpoch,
    promise: Promise.resolve(false),
  };
  flight.promise = runtime.controller
    .invoke<unknown>(deviceId, 'git-context:pr-refs:list-all', [], {
      preSend: () => {
        if (!isSameContext()) throw abortedRuntimeError();
        const nextEpoch = devicePrReadLinkEpoch(deviceId);
        if (isDevicePrReadUnsupported(deviceId, 'list-all')) throw abortedRuntimeError();
        const warmAtDispatch = runtime.prewarmedPrRefs.get(deviceId);
        if (warmAtDispatch?.epoch === nextEpoch && warmAtDispatch.attempted) {
          throw abortedRuntimeError();
        }
        const activeFlight = runtime.inFlightPrRefsPrewarm.get(deviceId);
        if (
          activeFlight &&
          activeFlight !== flight &&
          activeFlight.scopeGen === startGen &&
          activeFlight.term === startTerm &&
          activeFlight.epoch === nextEpoch
        ) {
          throw abortedRuntimeError();
        }
        dispatchEpoch = nextEpoch;
        flight.epoch = nextEpoch;
        runtime.inFlightPrRefsPrewarm.set(deviceId, flight);
      },
    })
    .then((raw) => {
      if (!isCurrent()) return false;
      const grouped = groupSessionPrRefsBySession(raw);
      if (!grouped) return false;
      noteDevicePrReadSuccess(deviceId, 'list-all', dispatchEpoch);
      const prior = runtime.prewarmedPrRefs.get(deviceId);
      const sameEpochPrior = prior?.epoch === dispatchEpoch ? prior : undefined;
      let bySession: Map<string, SessionPrRef[]> | null = null;
      if (!grouped.truncated && !sameEpochPrior?.bypassedAll) {
        if (sameEpochPrior?.bypassSessions) {
          for (const sessionId of sameEpochPrior.bypassSessions) {
            grouped.bySession.delete(sessionId);
          }
        }
        if (grouped.bySession.size > 0) bySession = grouped.bySession;
      }
      setPrewarmEntry(runtime, deviceId, {
        epoch: dispatchEpoch,
        attempted: true,
        bySession,
        truncated: grouped.truncated,
        fetchedAt: Date.now(),
        bypassSessions: null,
        bypassedAll: false,
      });
      return !grouped.truncated;
    })
    .catch((error: unknown) => {
      if (isCurrent()) noteDevicePrReadFailure(deviceId, 'list-all', error, dispatchEpoch);
      return false;
    })
    .finally(() => {
      if (runtime.inFlightPrRefsPrewarm.get(deviceId) === flight) {
        runtime.inFlightPrRefsPrewarm.delete(deviceId);
      }
    });
  runtime.inFlightPrRefsPrewarm.set(deviceId, flight);
  return flight.promise;
}

function takePrewarmedPrRefs(
  runtime: BrowserRuntimeContext,
  deviceId: string,
  sessionId: string,
  linkEpoch: string,
): SessionPrRef[] | null {
  const snapshot = runtime.prewarmedPrRefs.get(deviceId);
  if (!snapshot || !snapshot.attempted || snapshot.epoch !== linkEpoch || snapshot.truncated || !snapshot.bySession) {
    return null;
  }
  if (Date.now() - snapshot.fetchedAt >= PREWARM_PR_REFS_TTL_MS) {
    snapshot.bySession = null;
    return null;
  }
  const refs = snapshot.bySession.get(sessionId);
  if (!refs) return null;
  snapshot.bySession.delete(sessionId);
  if (snapshot.bySession.size === 0) snapshot.bySession = null;
  return refs;
}

export async function getThreadPrStatus(
  runtime: BrowserRuntimeContext,
  threadId: string,
  skipStatusFor: readonly string[] = [],
  signal?: AbortSignal,
  options?: { bypassPrewarm?: boolean },
): Promise<ThreadPrEntry[]> {
  const parsed = parseThreadKey(threadId);
  if (!parsed) return [];
  const bypassPrewarm = options?.bypassPrewarm === true;
  const rpcArgs:
    | [string, readonly string[]]
    | [string, readonly string[], { bypassPrewarm?: boolean }] = bypassPrewarm
    ? [threadId, skipStatusFor, { bypassPrewarm: true }]
    : [threadId, skipStatusFor];
  return runtime.runOrProxy('getThreadPrStatus', rpcArgs, async () => {
    const startGen = runtime.scopeGeneration;
    const startScope = runtime.activeScope;
    const startTerm = runtime.leadershipTerm;
    const isSameScope = () =>
      !runtime.disposed &&
      !runtime.isFollowerProxy() &&
      runtime.scopeGeneration === startGen &&
      runtime.activeScope === startScope &&
      runtime.leadershipTerm === startTerm;
    if (signal?.aborted || !isSameScope()) throw abortedRuntimeError();
    const listEpoch = devicePrReadLinkEpoch(parsed.executorId);
    const invoke = runtime.usageInvoke(signal);
    if (bypassPrewarm) {
      invalidateSessionPrRefsPrewarm(runtime, parsed.executorId, parsed.sessionId);
    }
    let refs = bypassPrewarm
      ? null
      : takePrewarmedPrRefs(runtime, parsed.executorId, parsed.sessionId, listEpoch);
    if (refs === null) {
      if (isDevicePrReadUnsupported(parsed.executorId, 'status')) {
        throw prReadRefusalError('git-context:pr-refs:list');
      }
      markSessionDirectPrRead(runtime, parsed.executorId, parsed.sessionId, listEpoch);
      try {
        refs = selectSessionPrRefs(
          await invoke(parsed.executorId, 'git-context:pr-refs:list', [parsed.sessionId]),
        );
        if (!isSameScope()) throw abortedRuntimeError();
        noteDevicePrReadSuccess(parsed.executorId, 'status', listEpoch);
      } catch (error) {
        if (isSameScope()) {
          noteDevicePrReadFailure(parsed.executorId, 'status', error, listEpoch);
        }
        throw error;
      }
    }
    if (refs.length === 0) return [];
    const skip = new Set(skipStatusFor);
    const queries = refs.filter((ref) => !skip.has(prStatusKey(ref))).map(prStatusQuery);
    const PR_STATUS_QUERY_BATCH_SIZE = 10;
    const statusEpoch = devicePrReadLinkEpoch(parsed.executorId);
    const readStatusBatch = async (
      channel: string,
      args: unknown[],
      kind: PrReadKind | null,
    ): Promise<unknown[]> => {
      if (signal?.aborted || !isSameScope()) throw abortedRuntimeError();
      if (kind && isDevicePrReadUnsupported(parsed.executorId, kind)) {
        return statusResultsForReason(args, 'unsupported');
      }
      try {
        const value = await invoke(parsed.executorId, channel, args);
        if (kind && isSameScope()) {
          noteDevicePrReadSuccess(parsed.executorId, kind, statusEpoch);
        }
        return Array.isArray(value) ? value : [];
      } catch (error) {
        if (kind && isPrReadUnsupportedError(error, channel as PrReadChannel)) {
          const recorded =
            isSameScope() &&
            noteDevicePrReadFailure(parsed.executorId, kind, error, statusEpoch);
          if (recorded) return statusResultsForReason(args, 'unsupported');
          if (kind === 'mr-status') return statusResultsForReason(args, 'fetch-failed');
        }
        throw error;
      }
    };
    const readStatusChannel = async (channel: string, args: unknown[]) => {
      const kind: PrReadKind | null =
        channel === 'git-context:pr-status'
          ? 'pr-status'
          : channel === 'git-context:mr-status'
            ? 'mr-status'
            : null;
      const first = args[0] as { sessionId?: unknown; queries?: PrIdentity[] } | undefined;
      const batchQueries = Array.isArray(first?.queries) ? first.queries : null;
      if (!batchQueries || batchQueries.length <= PR_STATUS_QUERY_BATCH_SIZE) {
        return readStatusBatch(channel, args, kind);
      }
      const combined: unknown[] = [];
      let succeededBatches = 0;
      let lastError: unknown = null;
      for (let offset = 0; offset < batchQueries.length; offset += PR_STATUS_QUERY_BATCH_SIZE) {
        if (signal?.aborted || !isSameScope()) throw abortedRuntimeError();
        const chunk = batchQueries.slice(offset, offset + PR_STATUS_QUERY_BATCH_SIZE);
        const chunkArgs = [{ ...first, queries: chunk }, ...args.slice(1)];
        if (kind && isDevicePrReadUnsupported(parsed.executorId, kind)) {
          combined.push(...statusResultsForReason(chunkArgs, 'unsupported'));
          continue;
        }
        try {
          const chunkResults = await readStatusBatch(channel, chunkArgs, kind);
          combined.push(...chunkResults);
          succeededBatches += 1;
          if (kind && isDevicePrReadUnsupported(parsed.executorId, kind)) {
            const remaining = batchQueries.slice(offset + PR_STATUS_QUERY_BATCH_SIZE);
            if (remaining.length > 0) {
              combined.push(
                ...statusResultsForReason([{ ...first, queries: remaining }], 'unsupported'),
              );
            }
            break;
          }
        } catch (error) {
          if (signal?.aborted || !isSameScope()) throw error;
          lastError = error;
          combined.push(...statusResultsForReason(chunkArgs, 'fetch-failed'));
        }
      }
      if (succeededBatches === 0 && lastError !== null) throw lastError;
      return combined;
    };
    let statuses: PrStatusResult[] = [];
    try {
      if (queries.length > 0) {
        statuses = await remotePrStatuses(queries, parsed.sessionId, readStatusChannel);
      }
    } catch (error) {
      if (signal?.aborted || !isSameScope()) throw error;
    }
    return refs.map((ref) => ({
      ref,
      status: statuses.find((status) => status && prStatusKey(status) === prStatusKey(ref)) ?? null,
    }));
  }, { retryOnFailover: true, timeoutMs: 120_000, ...(signal ? { signal } : {}) });
}

export async function getPrDetails(
  runtime: BrowserRuntimeContext,
  threadId: string,
  ref: PrIdentity,
  kinds: readonly PrDetailKind[],
  refresh = false,
  headSha: string | null = null,
): Promise<PrDetails> {
  const parsed = parseThreadKey(threadId);
  const pr = prStatusQuery(ref);
  if (!parsed || kinds.length === 0 || pr.provider === 'gitlab') return EMPTY_PR_DETAILS;
  return runtime.runOrProxy('getPrDetails', [threadId, pr, kinds, refresh, headSha], async () => {
    const startGen = runtime.scopeGeneration;
    const startScope = runtime.activeScope;
    const startTerm = runtime.leadershipTerm;
    const isSameScope = () =>
      !runtime.disposed &&
      !runtime.isFollowerProxy() &&
      runtime.scopeGeneration === startGen &&
      runtime.activeScope === startScope &&
      runtime.leadershipTerm === startTerm;
    const channelEpoch = devicePrReadLinkEpoch(parsed.executorId);
    if (isDevicePrReadUnsupported(parsed.executorId, 'details')) {
      throw prReadRefusalError('git-context:github-read');
    }
    let unsupported: unknown = null;
    const refused = new Set<unknown>();
    const details = await readPrDetails(
      pr,
      kinds,
      (args) =>
        runtime.controller
          .invoke(parsed.executorId, 'git-context:github-read', [{ method: 'get_pr_details', args }])
          .then((result) => {
            if (isSameScope()) {
              noteDevicePrReadSuccess(parsed.executorId, 'details', channelEpoch);
            }
            return result;
          })
          .catch((error: unknown) => {
            if (isPrReadUnsupportedError(error, 'git-context:github-read')) {
              unsupported ??= error;
              refused.add(args.kind);
            }
            throw error;
          }),
      { refresh, headSha },
    );
    if (unsupported !== null && refused.size === new Set(kinds).size) {
      if (isSameScope()) {
        noteDevicePrReadFailure(parsed.executorId, 'details', unsupported, channelEpoch);
      }
      throw unsupported;
    }
    return details;
  });
}

export async function executeTaskTags(runtime: BrowserRuntimeContext, executorId: string, request: TaskTagRequest): Promise<TaskTagResult> {
  return runtime.runOrProxy('executeTaskTags', [executorId, request], async () => {
    const raw = (await runtime.controller.invoke<TaskTagResult>(
      executorId,
      'local-db:task-tags:execute',
      [request],
    )) as TaskTagResult;
    const tags = normalizeTaskTags(raw?.tags, 256);
    const sessions = Array.isArray(raw?.sessions)
      ? raw.sessions.map((row) => ({
          sessionId: row.sessionId,
          tags: normalizeTaskTags(row.tags),
        }))
      : [];
    const catalogChanged = runtime.aggregator.applyRunnerTagCatalog(executorId, tags);
    let sessionChanged = false;
    for (const row of sessions) {
      if (runtime.aggregator.applySessionTags(makeThreadKey(executorId, row.sessionId), row.tags)) {
        sessionChanged = true;
      }
    }
    if (
      catalogChanged ||
      sessionChanged ||
      !['get', 'list', 'find', 'previewDelete'].includes(request.action)
    ) {
      runtime.emit({
        type: 'threads-changed',
        data: { reason: `task-tags:${request.action}` },
      });
    }
    return {
      ...raw,
      tags,
      sessions,
    };
  });
}

export async function moveThreadToProject(runtime: BrowserRuntimeContext, threadId: string, workingDir: string | null): Promise<MovedThreadProjectResult> {
  return runtime.runOrProxy('moveThreadToProject', [threadId, workingDir], async () => {
    const parsed = runtime.requireThreadKey(threadId);
    const result = await runtime.controller.invoke<TaskMigrationView>(
      parsed.executorId,
      TASK_MIGRATION_CHANNEL,
      [
        {
          action: 'move-project',
          sessionId: parsed.sessionId,
          workingDir,
        },
      ],
    );
    if (result?.projectMove?.sessionId !== parsed.sessionId) {
      throw new Error('MIGRATION_FAILED');
    }
    let row: Record<string, unknown> | null = null;
    try {
      row = (await runtime.controller.invoke<Record<string, unknown> | null>(
        parsed.executorId,
        'local-db:sessions:get',
        [parsed.sessionId],
      )) ?? null;
    } catch {
    }
    const nextWorkspaceKind =
      typeof row?.workspaceKind === 'string'
        ? row.workspaceKind
        : result.projectMove.workspaceKind;
    const nextWorkingDir =
      typeof row?.workingDir === 'string'
        ? row.workingDir
        : (result.projectMove.workingDir ?? null);
    const nextProjectDir =
      nextWorkspaceKind === 'dialogue'
        ? null
        : typeof row?.projectDir === 'string'
          ? row.projectDir
          : (result.projectMove.projectDir ?? result.projectMove.workingDir ?? null);
    const patched = runtime.aggregator.applyLocalThreadPatch(threadId, {
      workingDir: nextWorkingDir,
      projectDir: nextProjectDir,
      workspaceKind: nextWorkspaceKind,
    });
    runtime.emit({ type: 'threads-changed', data: { reason: 'move-project', threadId } });
    return {
      workingDir: patched?.workingDir ?? nextWorkingDir,
      projectDir: patched?.projectDir ?? nextProjectDir,
      projectName: patched?.projectName ?? null,
      projectIcon: patched?.projectIcon ?? null,
      workspaceKind: patched?.workspaceKind ?? nextWorkspaceKind,
    };
  });
}

export async function getRunnerProjects(runtime: BrowserRuntimeContext, deviceId: string): Promise<RunnerProjectOption[]> {
  return runtime.runOrProxy('getRunnerProjects', [deviceId], async () => {
    const workdirs = await runtime.facade.getRunnerWorkdirs(deviceId).catch(() => []);
    return runtime.aggregator.getRunnerProjectOptions(deviceId, workdirs);
  });
}

export async function getRunnerProjectCatalog(runtime: BrowserRuntimeContext, deviceId: string): Promise<RunnerProjectCatalog> {
  return runtime.runOrProxy(
    'getRunnerProjectCatalog',
    [deviceId],
    async () => {
      const [rawDirs, settings] = await Promise.all([
        runtime.controller.invoke<unknown>(deviceId, 'local-db:recent-workdirs:list', []),
        readProjectSettings(runtime, deviceId),
      ]);
      const directories: RunnerProjectCatalog['directories'] = [];
      for (const row of Array.isArray(rawDirs) ? rawDirs : []) {
        if (!row || typeof row !== 'object') continue;
        const { path, lastUsedAt, exists } = row as Record<string, unknown>;
        if (typeof path !== 'string' || !path.trim() || isTeammateProjectPath(path)) continue;
        const usedAt = typeof lastUsedAt === 'string' ? Date.parse(lastUsedAt) : NaN;
        directories.push({
          path,
          lastUsedAt: Number.isFinite(usedAt) ? usedAt : null,
          exists: exists !== false,
        });
      }
      return { deviceId, directories, settings };
    },
    { retryOnFailover: true },
  );
}

async function readProjectSettings(runtime: BrowserRuntimeContext, deviceId: string): Promise<HostProjectAliasesSnapshot | null> {
  try {
    return parseHostProjectAliasesSnapshot(
      await runtime.controller.invoke<unknown>(deviceId, PROJECT_ALIASES_GET_CHANNEL, []),
    );
  } catch (err) {
    if (deviceLacksChannel(err)) return null;
    throw err;
  }
}

export async function saveRunnerProject(runtime: BrowserRuntimeContext, deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }> {
  return runtime.runOrProxy('saveRunnerProject', [deviceId, input], async () => {
    const stamp = (await readProjectSettings(runtime, deviceId))?.ownerStamp;
    if (!stamp) throw new Error(PROJECT_DEVICE_OUTDATED);
    const value: Record<string, unknown> = {};
    if (input.name !== undefined) value.name = input.name.trim();
    if (input.muted !== undefined) value.notificationsMuted = input.muted;
    const reply = parseHostProjectAliasesSnapshot(
      await runtime.controller.invoke<unknown>(deviceId, PROJECT_SETTINGS_SET_CHANNEL, [
        {
          projectKey: `local:${input.dir}`,
          field: 'profile',
          value,
          create: input.create === true,
          ...stamp,
        },
      ]),
    );
    if (input.create) void runtime.deviceConfigs.refreshWorkdirs(deviceId).catch(() => undefined);
    void runtime.deviceConfigs.refreshProjectAliases(deviceId).catch(() => undefined);
    const created = reply?.createdProjectKey;
    return { dir: created?.startsWith('local:') ? created.slice(6) : input.dir };
  });
}

export async function createRunnerDirectory(runtime: BrowserRuntimeContext, deviceId: string, path: string): Promise<string> {
  return runtime.runOrProxy('createRunnerDirectory', [deviceId, path], async () => {
    await runtime.controller.invoke(deviceId, 'fs:mkdir-p', [{ path }]);
    const stat = await runtime.controller.invoke<Record<string, unknown>>(deviceId, 'fs:stat-path', [
      { path, canonicalDirectory: true },
    ]);
    return (typeof stat?.resolvedPath === 'string' && stat.resolvedPath) || path;
  });
}

export async function invokeSharedTaskHost<T = unknown>(runtime: BrowserRuntimeContext, executorId: string, command: SharedTaskHostCommand): Promise<T> {
  return (await runtime.runOrProxy('invokeSharedTaskHost', [executorId, command], async () => {
    const res = await runtime.controller.invoke<T>(executorId, SHARED_TASK_HOST_CHANNEL, [command]);
    if (command.action === 'invite' && res && typeof res === 'object' && !Array.isArray(res)) {
      const rec = res as { invitation?: unknown; invitationLink?: unknown };
      if (
        typeof rec.invitation === 'string' &&
        (typeof rec.invitationLink !== 'string' || !rec.invitationLink.trim())
      ) {
        try {
          const region = runtime.auth.getRegion();
          const server = REGION_PUBLIC_ENDPOINTS[region].deviceLinkApiBaseUrl;
          const app = region === 'cn' ? 'cindycn' : 'cindy';
          const invitationLink = buildSharedTaskInvitationLink(rec.invitation, server, app);
          return { ...rec, invitationLink } as T;
        } catch {
        }
      }
    }
    return res;
  })) as T;
}
