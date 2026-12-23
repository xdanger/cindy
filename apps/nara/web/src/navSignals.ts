import type { OutboxCount } from './outbox';

export type NavSignal = 'failed' | 'needs' | 'waiting' | 'running' | null;

export function resolveThreadsNavSignal({
  unsent,
  needsYou,
  running,
}: {
  unsent?: Pick<OutboxCount, 'waiting' | 'failed'>;
  needsYou: boolean;
  running: boolean;
}): NavSignal {
  if ((unsent?.failed ?? 0) > 0) return 'failed';
  if (needsYou) return 'needs';
  if ((unsent?.waiting ?? 0) > 0) return 'waiting';
  if (running) return 'running';
  return null;
}

export function resolveAutomationsNavSignal({
  alertCount,
  runningCount,
}: {
  alertCount: number;
  runningCount: number;
}): NavSignal {
  if (alertCount > 0) return 'failed';
  if (runningCount > 0) return 'running';
  return null;
}
