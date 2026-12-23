import type { RunnerDevice } from './types';

export const isRunnerReachable = (runner: RunnerDevice | null | undefined): boolean =>
  Boolean(runner?.online && runner.remoteControlEnabled);

export function selectableRunners(
  runners: readonly RunnerDevice[],
  keptIds: readonly (string | null | undefined)[] = [],
): RunnerDevice[] {
  const anyOnline = runners.some(isRunnerReachable);
  return runners.filter(
    (runner) =>
      isRunnerReachable(runner) ||
      (runner.remoteControlEnabled && (!anyOnline || keptIds.includes(runner.deviceId))),
  );
}
