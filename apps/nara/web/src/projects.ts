/**
 * The Projects page's model: one project per directory per device, joined from the device's own
 * project list (and the names, icons and mutes it stores for them) and the threads that ran there.
 */
import {
  projectAliasComparisonKey,
  resolveProjectIcon,
  resolveProjectNotificationsMuted,
} from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { collapseWorktreeDir, extractProjectBasename } from './net/projectNaming';
import { makeThreadKey, parseThreadKey } from './net/threads';
import type { RunnerDevice, RunnerProjectCatalog, UnifiedThread } from './types';

/** Days of activity a project's chart covers, today included. */
export const PROJECT_ACTIVITY_DAYS = 14;
const DAY_MS = 86_400_000;

/** A device stores names from this project-settings version on, and mutes from the later one. */
const SETTINGS_VERSION_NAME = 2;
const SETTINGS_VERSION_CREATE = 6;
const SETTINGS_VERSION_MUTE = 9;

export interface ProjectSummary {
  /** `<deviceId>::<dir>`, the id a project's URL carries. */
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
  canRename: boolean;
  canMute: boolean;
  /** Its active threads, most recently active first. */
  threads: UnifiedThread[];
  runningCount: number;
  needsYouCount: number;
  lastActiveAt: number | null;
  /** Threads started or active per day, oldest first, ending today. */
  activity: number[];
}

export function makeProjectId(deviceId: string, dir: string): string {
  return makeThreadKey(deviceId, dir);
}

export function parseProjectId(id: string): { deviceId: string; dir: string } | null {
  const parsed = parseThreadKey(id);
  return parsed ? { deviceId: parsed.executorId, dir: parsed.sessionId } : null;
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

export function buildProjects(input: {
  runners: readonly RunnerDevice[];
  threads: readonly UnifiedThread[];
  catalogs: ReadonlyMap<string, RunnerProjectCatalog>;
  now: number;
}): ProjectSummary[] {
  const { runners, threads, catalogs, now } = input;
  const runnerById = new Map(runners.map((runner) => [runner.deviceId, runner]));
  const today = Math.floor(now / DAY_MS);
  const byKey = new Map<string, ProjectSummary>();

  const projectFor = (deviceId: string, dir: string, deviceName?: string): ProjectSummary | null => {
    const runner = runnerById.get(deviceId);
    const catalog = catalogs.get(deviceId);
    const platform = catalog?.settings?.platform ?? runner?.platform ?? '';
    const projectKey = `local:${dir}`;
    const comparison = projectAliasComparisonKey(projectKey, platform);
    if (!comparison) return null;
    const key = `${deviceId}\u0000${comparison}`;
    let project = byKey.get(key);
    if (!project) {
      const settings = catalog?.settings ?? undefined;
      const version = settings?.settingsVersion ?? 0;
      const alias =
        settings?.aliases.find(
          (row) => projectAliasComparisonKey(row.projectKey, platform) === comparison,
        )?.alias ?? null;
      project = {
        id: makeProjectId(deviceId, dir),
        deviceId,
        deviceName: runner?.name ?? deviceName ?? deviceId,
        deviceOnline: runner?.online ?? false,
        dir,
        name: alias ?? extractProjectBasename(dir) ?? dir,
        alias,
        icon: resolveProjectIcon(settings, projectKey),
        muted: resolveProjectNotificationsMuted(settings, projectKey),
        listed: false,
        canRename: version >= SETTINGS_VERSION_NAME,
        canMute: version >= SETTINGS_VERSION_MUTE,
        threads: [],
        runningCount: 0,
        needsYouCount: 0,
        lastActiveAt: null,
        activity: new Array<number>(PROJECT_ACTIVITY_DAYS).fill(0),
      };
      byKey.set(key, project);
    }
    return project;
  };

  for (const [deviceId, catalog] of catalogs) {
    for (const entry of catalog.directories) {
      const project = projectFor(deviceId, entry.path);
      if (!project) continue;
      project.listed = true;
      // The device's spelling wins over one recovered from a thread.
      project.dir = entry.path;
      project.id = makeProjectId(deviceId, entry.path);
      project.lastActiveAt = Math.max(project.lastActiveAt ?? 0, entry.lastUsedAt ?? 0) || null;
    }
  }

  for (const thread of threads) {
    if (thread.status !== 'active') continue;
    const dir = threadProjectDir(thread);
    const project = dir ? projectFor(thread.executorId, dir, thread.executorName) : null;
    if (!project) continue;
    project.threads.push(thread);
    if (thread.running) project.runningCount += 1;
    if (thread.needsYou) project.needsYouCount += 1;
    project.lastActiveAt = Math.max(project.lastActiveAt ?? 0, thread.updatedAt) || null;
    for (const day of new Set([thread.createdAt, thread.updatedAt].map((at) => Math.floor(at / DAY_MS)))) {
      const slot = PROJECT_ACTIVITY_DAYS - 1 - (today - day);
      if (slot >= 0 && slot < PROJECT_ACTIVITY_DAYS) project.activity[slot]! += 1;
    }
  }

  const projects = [...byKey.values()];
  for (const project of projects) {
    project.threads.sort((a, b) => b.updatedAt - a.updatedAt);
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
  const needle = query.trim().toLowerCase();
  if (!needle) return [...projects];
  return projects.filter((project) =>
    [project.name, project.dir, project.deviceName].some((field) => field.toLowerCase().includes(needle)),
  );
}
