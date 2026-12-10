import { useCallback, useMemo, useRef } from 'react';
import { randomUuid } from '../net/browserCrypto';

export interface IdempotentSendController {
  clientIdRef: { current: string | null };
  acquire: () => string;
  invalidate: () => void;
  invalidateIfMatches: (clientId: string) => void;
  clear: () => void;
  clearIfMatches: (clientId: string) => void;
}

export function useIdempotentSend(
  onInvalidate: () => void,
  generateId: () => string = randomUuid,
): IdempotentSendController {
  const clientIdRef = useRef<string | null>(null);
  const onInvalidateRef = useRef(onInvalidate);
  const generateIdRef = useRef(generateId);
  onInvalidateRef.current = onInvalidate;
  generateIdRef.current = generateId;

  const acquire = useCallback(() => {
    if (clientIdRef.current === null) {
      clientIdRef.current = generateIdRef.current();
    }
    return clientIdRef.current;
  }, []);

  const invalidate = useCallback(() => {
    if (clientIdRef.current === null) return;
    clientIdRef.current = null;
    onInvalidateRef.current();
  }, []);

  const invalidateIfMatches = useCallback((clientId: string) => {
    if (clientIdRef.current !== clientId) return;
    clientIdRef.current = null;
    onInvalidateRef.current();
  }, []);

  const clear = useCallback(() => {
    clientIdRef.current = null;
  }, []);

  const clearIfMatches = useCallback((clientId: string) => {
    if (clientIdRef.current === clientId) {
      clientIdRef.current = null;
    }
  }, []);

  return useMemo(
    () => ({
      clientIdRef,
      acquire,
      invalidate,
      invalidateIfMatches,
      clear,
      clearIfMatches,
    }),
    [acquire, invalidate, invalidateIfMatches, clear, clearIfMatches],
  );
}
