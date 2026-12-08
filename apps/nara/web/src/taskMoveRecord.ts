import type { ThreadTaskMove } from './types';

export function parseThreadTaskMove(raw: unknown): ThreadTaskMove | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const state = obj.state === 'moving' || obj.state === 'moved' ? obj.state : null;
  const deviceId = text(obj.deviceId);
  const sessionId = text(obj.sessionId);
  if (!state || !deviceId || !sessionId) return null;
  return { state, deviceId, deviceName: text(obj.deviceName), sessionId };
}
