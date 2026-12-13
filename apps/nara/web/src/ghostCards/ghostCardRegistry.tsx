import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { ActivityStep, TranscriptToolMedia } from '../transcriptModel';
import type { WorkFoldChild, WorkFoldRow } from '../turnFold';

export type GhostCardDisplayState = 'rendered' | 'superseded';

export interface GhostCardDisplayRecord {
  state: GhostCardDisplayState | null;
  mediaUrls: ReadonlySet<string>;
}

const EMPTY_MEDIA_URLS: ReadonlySet<string> = new Set();
const EMPTY_DISPLAY_RECORD: GhostCardDisplayRecord = Object.freeze({
  state: null,
  mediaUrls: EMPTY_MEDIA_URLS,
});

export interface GhostCardLoadedRegistry {
  report: (
    callId: string,
    state: GhostCardDisplayState | null,
    mediaUrls?: readonly string[],
  ) => void;
  getState: (callId: string) => GhostCardDisplayState | null;
  getRecord: (callId: string) => GhostCardDisplayRecord;
  subscribe: (listener: () => void) => () => void;
}

function sameMediaSet(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  for (const url of b) {
    if (!a.has(url)) return false;
  }
  return true;
}

export function createGhostCardLoadedRegistry(): GhostCardLoadedRegistry {
  const records = new Map<string, GhostCardDisplayRecord>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
      }
    }
  };

  return {
    report(callId, state, mediaUrls) {
      const prev = records.get(callId) ?? EMPTY_DISPLAY_RECORD;
      const nextUrls = mediaUrls ? [...new Set(mediaUrls)].sort() : [];
      if (state === null && nextUrls.length === 0) {
        if (prev.state === null && prev.mediaUrls.size === 0) return;
        records.delete(callId);
        notify();
        return;
      }
      if (prev.state === state && sameMediaSet(prev.mediaUrls, nextUrls)) return;
      records.set(callId, {
        state,
        mediaUrls: nextUrls.length > 0 ? new Set(nextUrls) : EMPTY_MEDIA_URLS,
      });
      notify();
    },
    getState(callId) {
      return records.get(callId)?.state ?? null;
    },
    getRecord(callId) {
      return records.get(callId) ?? EMPTY_DISPLAY_RECORD;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function filterGhostCardActivitySteps(
  steps: readonly ActivityStep[],
  records: Readonly<Record<string, GhostCardDisplayRecord>>,
): ActivityStep[] {
  return steps.filter(
    (step) =>
      !step.ghostCardIds?.length ||
      step.ghostCardIds.some((id) => !records[id] || records[id].state === null),
  );
}

export function filterGhostCardToolMedia(
  media: readonly TranscriptToolMedia[],
  records: Readonly<Record<string, GhostCardDisplayRecord>>,
): readonly TranscriptToolMedia[] {
  return media.filter((entry) => {
    if (!entry.ghostCardId) return true;
    const record = records[entry.ghostCardId];
    if (!record) return true;
    if (record.state === 'superseded') return false;
    return !record.mediaUrls.has(entry.url);
  });
}

export function collectWorkFoldGhostCardIds(row: WorkFoldRow): string[] {
  const ids = new Set<string>();
  for (const child of row.children) {
    if (child.item.kind !== 'activity') continue;
    for (const step of child.item.steps) {
      if (step.ghostCardIds) {
        for (const id of step.ghostCardIds) ids.add(id);
      }
    }
    if (child.item.media) {
      for (const media of child.item.media) {
        if (media.ghostCardId) ids.add(media.ghostCardId);
      }
    }
  }
  return [...ids];
}

export function filterWorkFoldRowForGhostCards(
  row: WorkFoldRow,
  records: Readonly<Record<string, GhostCardDisplayRecord>>,
): WorkFoldRow | null {
  const tailStart = Math.max(0, row.children.length - row.openTail);
  let changed = false;
  let survivingTail = 0;
  const nextChildren: WorkFoldChild[] = [];
  for (let i = 0; i < row.children.length; i += 1) {
    const child = row.children[i]!;
    const inTail = i >= tailStart;
    if (child.item.kind !== 'activity') {
      nextChildren.push(child);
      if (inTail) survivingTail += 1;
      continue;
    }
    const nextSteps = filterGhostCardActivitySteps(child.item.steps, records);
    const nextMedia = child.item.media
      ? filterGhostCardToolMedia(child.item.media, records)
      : undefined;
    const stepsChanged = nextSteps.length !== child.item.steps.length;
    const mediaChanged =
      child.item.media !== undefined &&
      nextMedia !== undefined &&
      nextMedia.length !== child.item.media.length;
    if (stepsChanged || mediaChanged) changed = true;
    const hasVisible =
      nextSteps.length > 0 ||
      Boolean(child.item.deferredWork) ||
      Boolean(nextMedia && nextMedia.length > 0);
    if (!hasVisible) {
      changed = true;
      continue;
    }
    if (inTail) survivingTail += 1;
    nextChildren.push(
      stepsChanged || mediaChanged
        ? {
            ...child,
            item: {
              ...child.item,
              steps: nextSteps,
              ...(child.item.media
                ? { media: nextMedia && nextMedia.length > 0 ? [...nextMedia] : undefined }
                : {}),
            },
          }
        : child,
    );
  }
  if (!changed) return row;
  if (nextChildren.length === 0) return null;
  const nextOpenTail = Math.min(nextChildren.length, survivingTail);
  const nextFoldedCount = nextChildren.length - nextOpenTail;
  const nextHasRunningTools =
    Boolean(row.hasRunningTools) &&
    nextChildren
      .slice(0, nextFoldedCount)
      .some(
        (child) =>
          child.item.kind === 'activity' &&
          (child.item.hasRunningTools ||
            child.item.steps.some((step) => step.running === true && step.category !== 'thinking')),
      );
  return {
    ...row,
    children: nextChildren,
    openTail: nextOpenTail,
    ...(nextHasRunningTools ? { hasRunningTools: true } : { hasRunningTools: undefined }),
  };
}

const GhostCardRegistryContext = createContext<GhostCardLoadedRegistry | null>(null);

export function GhostCardRegistryProvider({
  scopeKey,
  children,
}: {
  scopeKey: string;
  children: ReactNode;
}) {
  const registry = useMemo(() => createGhostCardLoadedRegistry(), [scopeKey]);
  return (
    <GhostCardRegistryContext.Provider value={registry}>
      {children}
    </GhostCardRegistryContext.Provider>
  );
}

export function useGhostCardRegistry(): GhostCardLoadedRegistry | null {
  return useContext(GhostCardRegistryContext);
}

export function useGhostCardDisplayRecords(
  callIds: readonly string[],
): Readonly<Record<string, GhostCardDisplayRecord>> {
  const registry = useContext(GhostCardRegistryContext);
  const key = callIds.join('\0');
  const subscribe = useCallback(
    (listener: () => void) => (registry ? registry.subscribe(listener) : () => undefined),
    [registry],
  );
  const signature = useSyncExternalStore(
    subscribe,
    () => {
      if (!registry || callIds.length === 0) return '';
      return callIds
        .map((id) => {
          const rec = registry.getRecord(id);
          return `${id}:${rec.state ?? ''}:${[...rec.mediaUrls].join(',')}`;
        })
        .join('|');
    },
    () => '',
  );
  return useMemo(() => {
    const map: Record<string, GhostCardDisplayRecord> = {};
    if (!registry || callIds.length === 0) return map;
    for (const id of callIds) {
      map[id] = registry.getRecord(id);
    }
    return map;
  }, [key, registry, signature]);
}
