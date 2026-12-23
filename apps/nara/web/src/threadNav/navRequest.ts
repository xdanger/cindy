export type ThreadNavTarget = 'find' | 'prompts';

const THREAD_NAV_EVENT = 'nara-thread-nav-request';

let requested: { threadId: string; target: ThreadNavTarget } | null = null;

export function requestThreadNav(threadId: string, target: ThreadNavTarget): void {
  requested = { threadId, target };
  window.dispatchEvent(new Event(THREAD_NAV_EVENT));
}

export function onThreadNavRequest(
  threadId: string,
  open: (target: ThreadNavTarget) => void,
): () => void {
  const take = () => {
    if (requested?.threadId !== threadId) return;
    const { target } = requested;
    requested = null;
    open(target);
  };
  take();
  window.addEventListener(THREAD_NAV_EVENT, take);
  return () => window.removeEventListener(THREAD_NAV_EVENT, take);
}
