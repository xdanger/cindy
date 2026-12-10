export const hasOwn = Object.prototype.hasOwnProperty;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export function createNullMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function ownGet<T>(map: Record<string, T> | null | undefined, key: string): T | undefined {
  if (!map || !hasOwn.call(map, key)) return undefined;
  return map[key];
}

export function ownKeys(obj: Record<string, unknown> | null | undefined): string[] {
  return obj ? Object.keys(obj) : [];
}
