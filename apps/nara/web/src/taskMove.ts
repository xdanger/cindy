import { makeThreadKey } from './net/threads';
import type { RunnerDevice, ThreadTaskMove } from './types';

export interface TaskMoveFence {
  state: ThreadTaskMove['state'];
  deviceName: string | null;
  destinationThreadKey: string | null;
}

export interface TaskMoveDivider {
  from: string | null;
  to: string | null;
  model: { from: string; to: string } | null;
}

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function resolveTaskMoveFence(
  taskMove: ThreadTaskMove | null | undefined,
  knownDevices: readonly Pick<RunnerDevice, 'deviceId' | 'name'>[],
): TaskMoveFence | null {
  if (!taskMove) return null;
  const device = knownDevices.find((entry) => entry.deviceId === taskMove.deviceId) ?? null;
  return {
    state: taskMove.state,
    deviceName: taskMove.deviceName ?? readText(device?.name) ?? null,
    destinationThreadKey:
      taskMove.state === 'moved' && device ? makeThreadKey(taskMove.deviceId, taskMove.sessionId) : null,
  };
}

export function parseTaskMoveDivider(agentMeta: unknown): TaskMoveDivider | null {
  if (!agentMeta || typeof agentMeta !== 'object' || Array.isArray(agentMeta)) return null;
  const raw = (agentMeta as { taskMove?: unknown }).taskMove;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const model =
    record.model && typeof record.model === 'object' && !Array.isArray(record.model)
      ? (record.model as Record<string, unknown>)
      : null;
  const modelFrom = readText(model?.from);
  const modelTo = readText(model?.to);
  return {
    from: readText(record.from),
    to: readText(record.to),
    model: modelFrom && modelTo ? { from: modelFrom, to: modelTo } : null,
  };
}
