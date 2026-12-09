/**
 * Components split out of the main UI chunk, so first paint does not download or parse screens
 * the user has not opened yet.
 *
 * A lazy chunk can go missing while the tab stays open: every deploy replaces the hashed asset
 * files, and a tab still running the previous UI bundle then asks for names that no longer exist.
 * `preloadLazyViews` fetches the chunks while the bundle is still current, which makes that rare.
 * When it happens anyway, a `lazyView` swaps to the live UI bundle if only the UI changed (the
 * Thin Shell and its connections stay), retries once for a transient network failure (browsers
 * fetch a failed dynamic import again), and otherwise fails into the app's error boundary, whose
 * reload picks up the new Thin Shell. The swap replaces the whole UI tree, so it only goes ahead
 * while the user is still on a view that needs it.
 */
import {
  Suspense,
  createElement,
  lazy,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from 'react';
import { isModuleLoadError, swapToLiveUiBundle } from './moduleLoadRecovery';
import { getNaraShellHost, getObservedVersionBus } from './shellHost';
import { subscribeObservedServerVersion, type VersionManifest } from './versionUpdate';

export const LAZY_VIEW_RETRY_DELAY_MS = 1_500;
/** How long a failed import stays failed before a new mount may try it again. */
export const LAZY_VIEW_FAILURE_COOLDOWN_MS = 3_000;

export type LazyComponent<P> = ((props: P) => ReactElement) & {
  /** Fetches the chunk ahead of use. Never throws; a later render reports or recovers a failure. */
  preload: () => Promise<void>;
  /** True once the chunk has arrived, after which rendering never waits or fails. */
  isLoaded: () => boolean;
};

/** "Is the view still on screen?" checks of the views waiting on the recovery in flight. */
const viewsAwaitingRecovery = new Set<() => boolean>();
let recoveryInFlight: Promise<{ swapped: boolean; aborted: boolean }> | null = null;

/**
 * One live-bundle lookup serves every view that fails at the same time. It is abandoned, and a
 * staged swap is not committed, once none of those views is still on screen.
 */
function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export async function swapToLiveUiBundleWhileWanted(isWanted: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!isDocumentVisible() || !isWanted()) return false;
    const joinedExisting = recoveryInFlight !== null;
    viewsAwaitingRecovery.add(isWanted);
    if (!recoveryInFlight) {
      let aborted = false;
      const anyWanted = () =>
        isDocumentVisible() && [...viewsAwaitingRecovery].some((wanted) => wanted());
      recoveryInFlight = swapToLiveUiBundle(getNaraShellHost(), {
        isCancelled: () => {
          const cancelled = !anyWanted();
          if (cancelled) aborted = true;
          return cancelled;
        },
        shouldCommit: () => {
          const commit = anyWanted();
          if (!commit) aborted = true;
          return commit;
        },
      })
        .then((swapped) => ({ swapped, aborted }))
        .catch(() => ({ swapped: false, aborted }))
        .finally(() => {
          recoveryInFlight = null;
          viewsAwaitingRecovery.clear();
        });
    }
    const { swapped, aborted } = await recoveryInFlight;
    if (swapped || !joinedExisting || !aborted || !isDocumentVisible() || !isWanted()) {
      return swapped;
    }
  }
  return false;
}

async function loadWithRecovery<M>(load: () => Promise<M>, isWanted: () => boolean): Promise<M> {
  for (let attempt = 0; ; attempt += 1) {
    let failure: unknown;
    try {
      const mod = await load();
      // Vite resolves a failed chunk import to `undefined` once the Thin Shell's
      // `vite:preloadError` listener has taken the event (`moduleLoadRecovery.ts`).
      if (mod) return mod;
      failure = new Error('Failed to fetch dynamically imported module');
    } catch (error) {
      if (!isModuleLoadError(error)) throw error;
      failure = error;
    }
    const swapped = await swapToLiveUiBundleWhileWanted(isWanted);
    // The swap unmounted this UI tree, so nothing is left to render the view into.
    if (swapped) return new Promise<M>(() => undefined);
    if (attempt >= 1) throw failure;
    await new Promise((resolve) => setTimeout(resolve, LAZY_VIEW_RETRY_DELAY_MS));
  }
}

function createLazyComponent<M, P extends object>(
  load: () => Promise<M>,
  pick: (mod: M) => ComponentType<P>,
  /** Set for views that recover from a missing chunk: tells whether one is still on screen. */
  isWanted: (() => boolean) | null,
): LazyComponent<P> {
  let loaded: ComponentType<P> | null = null;
  const remember = (mod: M): ComponentType<P> => {
    loaded = pick(mod);
    return loaded;
  };
  // React keeps a failed `lazy` failed for good, so a failed import is replaced by a fresh
  // attempt for mounts that come later. It stays in place for a short while first: the render
  // that failed is retried by React before the error reaches a boundary and must see the same
  // failure, and a boundary that remounts at once must not turn into a request loop.
  let failedAt: number | null = null;
  const createAttempt = (): ComponentType<P> =>
    lazy(async () => {
      try {
        return {
          default: remember(await (isWanted ? loadWithRecovery(load, isWanted) : load())),
        };
      } catch (error) {
        failedAt = Date.now();
        throw error;
      }
    }) as unknown as ComponentType<P>;
  let attempt = createAttempt();
  const currentAttempt = (): ComponentType<P> => {
    if (failedAt !== null && Date.now() - failedAt >= LAZY_VIEW_FAILURE_COOLDOWN_MS) {
      failedAt = null;
      attempt = createAttempt();
    }
    return attempt;
  };
  const Component = (props: P): ReactElement => {
    // A chunk that is already loaded renders at once, with no suspended frame. The choice is
    // made once per mount: changing the element type later would remount the view and drop
    // its state.
    const [Impl] = useState<ComponentType<P>>(() => loaded ?? currentAttempt());
    return createElement(Impl, props);
  };
  return Object.assign(Component, {
    preload: () => {
      if (loaded !== null) return Promise.resolve();
      return load().then(
        (mod) => {
          if (mod) remember(mod);
        },
        () => undefined,
      );
    },
    isLoaded: () => loaded !== null,
  });
}

/**
 * One export of a dynamically imported module as a view that waits for its own chunk: it carries
 * its `Suspense` boundary, so callers render it like the statically imported component.
 * `fallback` shows while the chunk loads (default: nothing) and may use the view's props.
 * Recovers from a missing chunk as described at the top of this file.
 */
export function lazyView<M, P extends object>(
  load: () => Promise<M>,
  pick: (mod: M) => ComponentType<P>,
  options: {
    fallback?: ReactNode | ((props: P) => ReactNode);
    isWanted?: (props: P) => boolean;
  } = {},
): LazyComponent<P> {
  const mountedViews = new Set<() => boolean>();
  const Inner = createLazyComponent(load, pick, () => {
    for (const wanted of mountedViews) {
      if (wanted()) return true;
    }
    return false;
  });
  const { fallback = null, isWanted } = options;
  const View = (props: P): ReactElement => {
    const wantedRef = useRef(isWanted ? isWanted(props) : true);
    wantedRef.current = isWanted ? isWanted(props) : true;
    useEffect(() => {
      const check = () => wantedRef.current;
      mountedViews.add(check);
      return () => {
        mountedViews.delete(check);
      };
    }, []);
    return createElement(
      Suspense,
      { fallback: typeof fallback === 'function' ? fallback(props) : fallback },
      createElement(Inner, props),
    );
  };
  return Object.assign(View, { preload: Inner.preload, isLoaded: Inner.isLoaded });
}

/**
 * Like `lazyView`, for a piece rendered inside content rather than a screen the user opened. It
 * has no boundary of its own and does not swap the UI when its chunk is missing: the caller's
 * `Suspense` and error boundary decide what shows instead.
 */
export function lazyPart<M, P extends object>(
  load: () => Promise<M>,
  pick: (mod: M) => ComponentType<P>,
): LazyComponent<P> {
  return createLazyComponent(load, pick, null);
}

/** Fetches lazy chunks one at a time while the browser is idle. Returns a cancel function. */
type PreloadableLazyView = {
  preload: () => Promise<void>;
  isLoaded?: () => boolean;
};

function isManifestSupersedingRunningBundle(
  observedVersion: string | null | undefined,
  observedManifest?: VersionManifest,
): boolean {
  const host = getNaraShellHost();
  if (!host?.currentUiVersion || host.currentUiVersion === 'dev') return false;
  if (!observedVersion || observedVersion === 'dev' || observedVersion === host.currentUiVersion) {
    return false;
  }
  if (!observedManifest || observedManifest.version !== observedVersion) {
    return false;
  }
  if (
    observedManifest.uiVersion &&
    host.currentUiHash &&
    observedManifest.uiVersion === host.currentUiHash &&
    (!observedManifest.runtimeVersion ||
      !host.runtimeVersion ||
      host.runtimeVersion === 'dev' ||
      observedManifest.runtimeVersion === host.runtimeVersion)
  ) {
    return false;
  }
  return true;
}

function isRunningBundleSuperseded(): boolean {
  const bus = getObservedVersionBus();
  return isManifestSupersedingRunningBundle(
    bus.lastObserved,
    bus.lastManifest as VersionManifest | undefined,
  );
}

export function preloadLazyViews(views: readonly PreloadableLazyView[]): () => void {
  let cancelled = false;
  let cancelScheduled: (() => void) | null = null;
  let unsubscribeObserved: (() => void) | null = null;
  const queue = [...views];
  const skipLoaded = () => {
    while (queue.length > 0 && queue[0]?.isLoaded?.()) {
      queue.shift();
    }
  };
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    cancelScheduled?.();
    cancelScheduled = null;
    unsubscribeObserved?.();
    unsubscribeObserved = null;
  };
  skipLoaded();
  if (queue.length === 0 || isRunningBundleSuperseded()) {
    return () => undefined;
  }
  const schedule = () => {
    if (cancelled) return;
    skipLoaded();
    if (queue.length === 0) {
      stop();
      return;
    }
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 5_000 });
      cancelScheduled = () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(run, 1_000);
      cancelScheduled = () => clearTimeout(id);
    }
  };
  const run = () => {
    cancelScheduled = null;
    if (cancelled || isRunningBundleSuperseded()) {
      stop();
      return;
    }
    skipLoaded();
    const next = queue.shift();
    if (!next) {
      stop();
      return;
    }
    let pending: Promise<void>;
    try {
      pending = next.preload();
    } catch {
      stop();
      return;
    }
    void pending.then(
      () => {
        if (cancelled) return;
        if (isRunningBundleSuperseded() || (next.isLoaded && !next.isLoaded())) {
          stop();
          return;
        }
        schedule();
      },
      () => {
        stop();
      },
    );
  };
  unsubscribeObserved = subscribeObservedServerVersion((version, manifest) => {
    if (isManifestSupersedingRunningBundle(version, manifest)) {
      stop();
    }
  });
  schedule();
  return stop;
}
