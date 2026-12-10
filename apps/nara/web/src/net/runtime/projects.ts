import type { BrowserRuntimeContext } from './context';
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
  type TaskTagRequest,
  type TaskTagResult,
} from '@cindy/maker-shared';
import { REGION_PUBLIC_ENDPOINTS } from '../../regionEndpoints';
import { isDeviceMissingChannelError as deviceLacksChannel } from '../channelErrors';
import { makeThreadKey, parseThreadKey } from '../../threadKey';
import {
  isPrReadUnsupportedError,
  selectSessionPrRefs,
  type ThreadPrEntry,
} from '../../prStatus';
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

export async function getThreadPrStatus(
  runtime: BrowserRuntimeContext,
  threadId: string,
  skipStatusFor: readonly string[] = [],
  signal?: AbortSignal,
): Promise<ThreadPrEntry[]> {
  const parsed = parseThreadKey(threadId);
  if (!parsed) return [];
  return runtime.runOrProxy('getThreadPrStatus', [threadId, skipStatusFor], async () => {
    const invoke = runtime.usageInvoke(signal);
    const refs = selectSessionPrRefs(
      await invoke(parsed.executorId, 'git-context:pr-refs:list', [parsed.sessionId]),
    );
    if (refs.length === 0) return [];
    const skip = new Set(skipStatusFor);
    const queries = refs.filter((ref) => !skip.has(prStatusKey(ref))).map(prStatusQuery);
    let statuses: PrStatusResult[] = [];
    try {
      if (queries.length > 0) {
        statuses = await remotePrStatuses(queries, parsed.sessionId, (channel, args) =>
          invoke(parsed.executorId, channel, args),
        );
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    return refs.map((ref) => ({
      ref,
      status: statuses.find((status) => status && prStatusKey(status) === prStatusKey(ref)) ?? null,
    }));
  }, { retryOnFailover: true, ...(signal ? { signal } : {}) });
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
    let unsupported: unknown = null;
    const refused = new Set<unknown>();
    const details = await readPrDetails(
      pr,
      kinds,
      (args) =>
        runtime.controller
          .invoke(parsed.executorId, 'git-context:github-read', [{ method: 'get_pr_details', args }])
          .catch((error: unknown) => {
            if (isPrReadUnsupportedError(error)) {
              unsupported ??= error;
              refused.add(args.kind);
            }
            throw error;
          }),
      { refresh, headSha },
    );
    if (unsupported !== null && refused.size === new Set(kinds).size) throw unsupported;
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
