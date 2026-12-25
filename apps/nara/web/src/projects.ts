/**
 * The Projects page's model: one project per directory per device, joined from the device's own
 * project list (and the names, icons and mutes it stores for them) and the threads that ran there.
 */
import {
  projectAliasComparisonKey,
  resolveProjectIcon,
  resolveProjectNotificationsMuted,
} from '@cindy/maker-shared/project-alias-sync';
import { matchesSearchText, normalizeSearchText } from '@cindy/maker-shared/search-text';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { collapseWorktreeDir, extractProjectBasename } from './net/projectNaming';
import { resolveOrcaLeadThreadKeyForWorker } from './orca';
import { compareThreadsByRecency, getThreadLatestActivityAt, getThreadRecencyTimestamp } from './threadFilters';
import { makeThreadKey, parseThreadKey } from './threadKey';
import type { RunnerDevice, RunnerProjectCatalog, UnifiedThread } from './types';

/** Days of activity a project's chart covers, today included. */
export const PROJECT_ACTIVITY_DAYS = 14;
const DAY_MS = 86_400_000;

/** A device stores names from this project-settings version on, and mutes from the later one. */
const SETTINGS_VERSION_NAME = 2;
const SETTINGS_VERSION_CREATE = 6;
const SETTINGS_VERSION_MUTE = 9;

/**
 * What a project action can fail with that the page has words for. The runtime throws these as
 * the whole message, so they survive the hop from the tab that holds the connection.
 */
export const PROJECT_DEVICE_OUTDATED = '[PROJECT_DEVICE_OUTDATED]';
export const PROJECT_ERROR_KEYS = {
  [PROJECT_DEVICE_OUTDATED]: 'runtime.errProjectSettingsUnsupported',
} as const;
export type ProjectErrorCode = keyof typeof PROJECT_ERROR_KEYS;

export interface ProjectSummary {
  /** `<deviceId>::<slug>`, the id a project's URL carries; the directory itself stays out of it. */
  id: string;
  deviceId: string;
  deviceName: string;
  deviceOnline: boolean;
  /** Directory on the device, as the device spells it. */
  dir: string;
  name: string;
  /** The name given to it on the device; null while the name comes from the directory. */
  alias: string | null;
  /** The device's icon value for it; null draws its initials. */
  icon: string | null;
  muted: boolean;
  /** On the device's project list, as opposed to only implied by threads that ran there. */
  listed: boolean;
  /** The device no longer finds the directory (moved, deleted or unmounted). */
  folderMissing: boolean;
  canRename: boolean;
  canMute: boolean;
  /** Its active threads, most recently active first. */
  threads: UnifiedThread[];
  /**
   * Its device has more active threads than were loaded, so `threads` and the counts made from
   * them may be short of older ones.
   */
  threadsPartial: boolean;
  runningCount: number;
  needsYouCount: number;
  lastActiveAt: number | null;
  /** Threads started or active per day, oldest first, ending today. */
  activity: number[];
}

/** A short, stable stand-in for a directory, so a shared link does not spell out a local path. */
function projectSlug(comparisonKey: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < comparisonKey.length; i += 1) {
    const ch = comparisonKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * The id of the project at `dir` on a device; null when `dir` cannot name one. `platform` is the
 * device's, so two spellings the device treats as one directory share an id.
 */
export function makeProjectId(deviceId: string, dir: string, platform: string): string | null {
  const comparison = projectAliasComparisonKey(`local:${dir}`, platform);
  return comparison ? makeThreadKey(deviceId, projectSlug(comparison)) : null;
}

/** The device a project id belongs to. */
export function projectDeviceId(id: string): string | null {
  return parseThreadKey(id)?.executorId ?? null;
}

/** The platform a device compares its directories by. */
export function projectPlatform(
  runner: RunnerDevice | undefined,
  catalog: RunnerProjectCatalog | undefined,
): string {
  return catalog?.settings?.platform ?? runner?.platform ?? '';
}

/** Whether the device can list a new directory as a project. */
export function canCreateProjects(catalog: RunnerProjectCatalog | undefined): boolean {
  return (catalog?.settings?.settingsVersion ?? 0) >= SETTINGS_VERSION_CREATE;
}

/** The directory a thread counts toward; null for threads that belong to no local project. */
function threadProjectDir(thread: UnifiedThread): string | null {
  if (thread.isBuddyThread || thread.remoteHostId || thread.workspaceKind === 'dialogue') return null;
  if (thread.orcaRole === 'worker') return null;
  const dir = collapseWorktreeDir(thread.projectDir ?? thread.workingDir);
  return dir && !isTeammateProjectPath(dir) ? dir : null;
}

function indexBoundOrcaWorkersByLeadId(
  threads: readonly UnifiedThread[],
): Map<string, UnifiedThread[]> {
  const byLead = new Map<string, UnifiedThread[]>();
  for (const thread of threads) {
    if (thread.status !== 'active') continue;
    const leadKey = resolveOrcaLeadThreadKeyForWorker(thread);
    if (!leadKey) continue;
    const list = byLead.get(leadKey);
    if (list) {
      list.push(thread);
    } else {
      byLead.set(leadKey, [thread]);
    }
  }
  return byLead;
}

export function buildProjects(input: {
  runners: readonly RunnerDevice[];
  threads: readonly UnifiedThread[];
  catalogs: ReadonlyMap<string, RunnerProjectCatalog>;
  now: number;
  /** How many threads were asked of each device; one that returned that many may have more. */
  threadLimit?: number;
}): ProjectSummary[] {
  const { runners, threads, catalogs, now, threadLimit = Infinity } = input;
  const loadedByDevice = new Map<string, number>();
  for (const thread of threads) {
    loadedByDevice.set(thread.executorId, (loadedByDevice.get(thread.executorId) ?? 0) + 1);
  }
  const runnerById = new Map(runners.map((runner) => [runner.deviceId, runner]));
  const today = Math.floor(now / DAY_MS);
  const byKey = new Map<string, ProjectSummary>();

  const projectFor = (deviceId: string, dir: string, deviceName?: string): ProjectSummary | null => {
    const runner = runnerById.get(deviceId);
    const catalog = catalogs.get(deviceId);
    const platform = projectPlatform(runner, catalog);
    const projectKey = `local:${dir}`;
    const id = makeProjectId(deviceId, dir, platform);
    const comparison = projectAliasComparisonKey(projectKey, platform);
    if (!id || !comparison) return null;
    let project = byKey.get(id);
    if (!project) {
      const settings = catalog?.settings ?? undefined;
      const version = settings?.settingsVersion ?? 0;
      const alias =
        settings?.aliases.find(
          (row) => projectAliasComparisonKey(row.projectKey, platform) === comparison,
        )?.alias ?? null;
      project = {
        id,
        deviceId,
        deviceName: runner?.name ?? deviceName ?? deviceId,
        deviceOnline: Boolean(runner?.online && runner.remoteControlEnabled),
        dir,
        name: alias ?? extractProjectBasename(dir) ?? dir,
        alias,
        icon: resolveProjectIcon(settings, projectKey),
        muted: resolveProjectNotificationsMuted(settings, projectKey),
        listed: false,
        folderMissing: false,
        canRename: version >= SETTINGS_VERSION_NAME,
        canMute: version >= SETTINGS_VERSION_MUTE,
        threads: [],
        threadsPartial: (loadedByDevice.get(deviceId) ?? 0) >= threadLimit,
        runningCount: 0,
        needsYouCount: 0,
        lastActiveAt: null,
        activity: new Array<number>(PROJECT_ACTIVITY_DAYS).fill(0),
      };
      byKey.set(id, project);
    }
    return project;
  };

  for (const [deviceId, catalog] of catalogs) {
    // A list read for a device this account no longer has says nothing about its projects.
    if (!runnerById.has(deviceId)) continue;
    for (const entry of catalog.directories) {
      const project = projectFor(deviceId, entry.path);
      if (!project) continue;
      project.listed = true;
      project.folderMissing = !entry.exists;
      // The device's spelling wins over one recovered from a thread.
      project.dir = entry.path;
      project.lastActiveAt = Math.max(project.lastActiveAt ?? 0, entry.lastUsedAt ?? 0) || null;
    }
  }

  const boundWorkersByLeadId = indexBoundOrcaWorkersByLeadId(threads);
  for (const thread of threads) {
    if (thread.status !== 'active') continue;
    const dir = threadProjectDir(thread);
    const project = dir ? projectFor(thread.executorId, dir, thread.executorName) : null;
    if (!project) continue;
    const boundWorkers = boundWorkersByLeadId.get(thread.id);
    const projectThread =
      boundWorkers && boundWorkers.length > 0
        ? {
            ...thread,
            orcaLeadOwn: thread.orcaLeadOwn ?? { running: thread.running },
            orcaWorkers: thread.orcaWorkers
              ? [
                  ...thread.orcaWorkers,
                  ...boundWorkers.filter(
                    (worker) => !thread.orcaWorkers?.some((existing) => existing.id === worker.id),
                  ),
                ]
              : boundWorkers,
          }
        : thread;
    project.threads.push(projectThread);
    if (thread.running) project.runningCount += 1;
    if (thread.needsYou) project.needsYouCount += 1;
    const threadActiveAt = getThreadRecencyTimestamp(projectThread);
    project.lastActiveAt = Math.max(project.lastActiveAt ?? 0, threadActiveAt) || null;
    for (const day of new Set([thread.createdAt, thread.updatedAt, getThreadLatestActivityAt(projectThread)].map((at) => Math.floor(at / DAY_MS)))) {
      const slot = PROJECT_ACTIVITY_DAYS - 1 - (today - day);
      if (slot >= 0 && slot < PROJECT_ACTIVITY_DAYS) project.activity[slot]! += 1;
    }
  }

  const projects = [...byKey.values()];
  for (const project of projects) {
    project.threads.sort(compareThreadsByRecency);
    // A device's clock can run ahead of this one; activity is never shown as in the future.
    if (project.lastActiveAt !== null) project.lastActiveAt = Math.min(project.lastActiveAt, now);
    // Threads already carry the name the device would show, disambiguated against its siblings.
    if (!project.alias) project.name = project.threads[0]?.projectName?.trim() || project.name;
  }
  return projects.sort(
    (a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || a.name.localeCompare(b.name),
  );
}

export function filterProjects(projects: readonly ProjectSummary[], query: string): ProjectSummary[] {
  const raw = query.trim().toLowerCase();
  const needle = normalizeSearchText(raw);
  if (!needle) return [...projects];
  return projects.filter((project) =>
    [project.name, project.dir, project.deviceName].some(
      (field) => matchesSearchText(field, needle) || (raw !== needle && field.toLowerCase().includes(raw)),
    ),
  );
}
