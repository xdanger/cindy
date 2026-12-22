import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'nara_thread_previews';
const listeners = new Set<() => void>();

function readStored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function setThreadPreviewsShown(shown: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(shown));
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

export function useThreadPreviewsShown(): boolean {
  return useSyncExternalStore(subscribe, readStored, () => false);
}
