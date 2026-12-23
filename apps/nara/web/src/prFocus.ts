export interface PrFocusRequest {
  threadId: string;
  prKey: string;
}

let pending: PrFocusRequest | null = null;
const listeners = new Set<() => void>();

export function requestPrFocus(request: PrFocusRequest): void {
  pending = request;
  for (const listener of [...listeners]) listener();
}

export function takePrFocus(threadId: string): string | null {
  if (pending?.threadId !== threadId) return null;
  const { prKey } = pending;
  pending = null;
  return prKey;
}

export function subscribePrFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
