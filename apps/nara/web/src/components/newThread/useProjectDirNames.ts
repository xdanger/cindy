import { useCallback, useMemo } from 'react';
import {
  buildHostProjectKey,
  collapseWorktreeDir,
  projectComparisonKey,
  resolveRunnerProjectNames,
  resolveWorkdirDisplayName,
  toProjectAliasMap,
} from '../../net/projectNaming';
import type { RunnerProjectAliasesSnapshot, UnifiedThread } from '../../types';

export function useProjectDirNames({
  threads,
  executorId,
  projectAliases,
  platform,
  workingDir,
  recentDirs,
}: {
  threads: readonly UnifiedThread[];
  executorId: string;
  projectAliases: RunnerProjectAliasesSnapshot | null;
  platform: string;
  workingDir: string;
  recentDirs: readonly string[];
}): (dir: string) => string | null {
  const parsedProjectAliases = useMemo(
    () => toProjectAliasMap(projectAliases, platform),
    [projectAliases, platform],
  );
  const runnerSessions = useMemo(
    () =>
      threads
        .filter((th) => th.executorId === executorId && th.orcaRole !== 'worker')
        .map((th) => ({
          projectDir: th.projectDir ?? th.workingDir,
          remoteHostId: th.remoteHostId ?? null,
          createdAt: th.createdAt,
        })),
    [threads, executorId],
  );
  const fallbackThreadNamesByCompKey = useMemo(() => {
    if (projectAliases !== null) return null;
    const map = new Map<string, string>();
    const resolvedPlatform = parsedProjectAliases.platform;
    for (const th of threads) {
      if (th.executorId !== executorId || th.remoteHostId || th.orcaRole === 'worker') continue;
      const name = th.projectName?.trim();
      if (!name) continue;
      const collapsed = collapseWorktreeDir(th.projectDir ?? th.workingDir);
      if (!collapsed) continue;
      const compKey = projectComparisonKey(buildHostProjectKey(collapsed, null), resolvedPlatform);
      if (compKey && !map.has(compKey)) {
        map.set(compKey, name);
      }
    }
    return map;
  }, [projectAliases, threads, executorId, parsedProjectAliases.platform]);
  const resolvedProjectNames = useMemo(
    () =>
      resolveRunnerProjectNames({
        platform: parsedProjectAliases.platform,
        aliases: parsedProjectAliases.aliases,
        persistentDirs: workingDir.trim() ? [workingDir.trim(), ...recentDirs] : recentDirs,
        sessions: runnerSessions,
      }),
    [parsedProjectAliases, recentDirs, workingDir, runnerSessions],
  );
  return useCallback(
    (dir: string): string | null => {
      if (fallbackThreadNamesByCompKey) {
        const collapsed = collapseWorktreeDir(dir);
        if (collapsed) {
          const compKey = projectComparisonKey(
            buildHostProjectKey(collapsed, null),
            parsedProjectAliases.platform,
          );
          const fromThread = compKey ? fallbackThreadNamesByCompKey.get(compKey) : undefined;
          if (fromThread) return fromThread;
        }
      }
      return resolveWorkdirDisplayName(dir, {
        resolvedNames: resolvedProjectNames,
        aliases: parsedProjectAliases.aliases,
        platform: parsedProjectAliases.platform,
      });
    },
    [fallbackThreadNamesByCompKey, resolvedProjectNames, parsedProjectAliases],
  );
}
