export interface BackLayersEnv {
  history: Pick<History, 'state' | 'pushState' | 'replaceState' | 'go'>;
  location: Pick<Location, 'pathname' | 'search' | 'hash'>;
  addEventListener: (
    type: 'popstate',
    listener: (event: PopStateEvent) => void,
    capture: boolean,
  ) => void;
  setTimeout: (run: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
}

export interface BackLayers {
  open: (close: () => void) => () => void;
  write: (mode: 'push' | 'replace', state: unknown, url: string) => void;
  defer: (mode: 'push' | 'replace', run: () => void) => boolean;
  back: () => void;
}

const LAYER_KEY = 'naraLayer';
const TRAVERSAL_TIMEOUT_MS = 600;

function readDepth(state: unknown): number {
  if (!state || typeof state !== 'object') return 0;
  const depth = (state as Record<string, unknown>)[LAYER_KEY];
  return typeof depth === 'number' && depth > 0 ? depth : 0;
}

function withDepth(state: unknown, depth: number): unknown {
  if (depth === 0) return state ?? null;
  const base = state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
  return { ...base, [LAYER_KEY]: depth };
}

function withoutDepth(state: unknown): unknown {
  if (readDepth(state) === 0) return state ?? null;
  const { [LAYER_KEY]: _depth, ...rest } = state as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : null;
}

export function createBackLayers(env: BackLayersEnv): BackLayers {
  const layers: { close: () => void }[] = [];
  const queued: (() => void)[] = [];
  let depth = readDepth(env.history.state);
  let coveredUrl = '';
  let rewrite: { state: unknown; url: string } | null = null;
  let listening = false;
  let traversal: { silent: boolean; timer: number } | null = null;
  let syncScheduled = false;

  const currentUrl = () => `${env.location.pathname}${env.location.search}${env.location.hash}`;

  const refreshDepth = () => {
    if (!traversal) depth = readDepth(env.history.state);
  };

  const scheduleSync = () => {
    if (syncScheduled) return;
    syncScheduled = true;
    queueMicrotask(() => {
      syncScheduled = false;
      sync();
    });
  };

  const flush = () => {
    while (!traversal && queued.length > 0) queued.shift()!();
    scheduleSync();
  };

  const travel = (delta: number, silent: boolean) => {
    traversal = {
      silent,
      timer: env.setTimeout(() => {
        traversal = null;
        depth = readDepth(env.history.state);
        flush();
      }, TRAVERSAL_TIMEOUT_MS),
    };
    env.history.go(delta);
  };

  function sync() {
    refreshDepth();
    if (traversal || layers.length === depth) return;
    if (layers.length < depth) {
      travel(layers.length - depth, true);
      return;
    }
    if (depth === 0) coveredUrl = currentUrl();
    while (depth < layers.length) {
      depth += 1;
      env.history.pushState(withDepth(env.history.state, depth), '', currentUrl());
    }
  }

  const applyRewrite = () => {
    if (!rewrite) return;
    env.history.replaceState(withDepth(rewrite.state, depth), '', rewrite.url);
    if (depth === 0) rewrite = null;
  };

  const onPopState = (event: PopStateEvent) => {
    const from = depth;
    const landedOnCovered = currentUrl() === coveredUrl;
    depth = readDepth(event.state);
    if (traversal) {
      env.clearTimeout(traversal.timer);
      const { silent } = traversal;
      traversal = null;
      if (silent) {
        event.stopImmediatePropagation();
        applyRewrite();
      } else {
        rewrite = null;
      }
      flush();
      return;
    }
    if (depth < from && (depth > 0 || landedOnCovered)) {
      event.stopImmediatePropagation();
      applyRewrite();
      for (const layer of layers.slice(depth).reverse()) layer.close();
      env.setTimeout(scheduleSync, 0);
      return;
    }
    rewrite = null;
    if (depth > layers.length) {
      event.stopImmediatePropagation();
      travel(-depth, false);
      return;
    }
    scheduleSync();
  };

  const listen = () => {
    if (listening) return;
    listening = true;
    env.addEventListener('popstate', onPopState, true);
  };

  if (depth > 0) {
    rewrite = { state: withoutDepth(env.history.state), url: currentUrl() };
    listen();
    scheduleSync();
  }

  return {
    open(close) {
      listen();
      const layer = { close };
      layers.push(layer);
      scheduleSync();
      return () => {
        const index = layers.indexOf(layer);
        if (index < 0) return;
        layers.splice(index, 1);
        scheduleSync();
      };
    },
    defer(mode, run) {
      if (traversal) {
        queued.push(run);
        return true;
      }
      refreshDepth();
      if (mode === 'push' && (depth > 1 || (depth === 1 && rewrite))) {
        queued.unshift(run);
        travel(-depth, true);
        return true;
      }
      return false;
    },
    write(mode, state, url) {
      refreshDepth();
      if (mode === 'push' && depth === 0) {
        env.history.pushState(state, '', url);
        return;
      }
      if (mode === 'push') {
        depth = 0;
        env.history.replaceState(state, '', url);
        scheduleSync();
        return;
      }
      if (depth > 0) rewrite = { state: withoutDepth(state), url };
      env.history.replaceState(withDepth(withoutDepth(state), depth), '', url);
    },
    back() {
      if (traversal) {
        queued.push(() => travel(-(depth + 1), false));
        return;
      }
      refreshDepth();
      if (depth === 0) env.history.go(-1);
      else travel(-(depth + 1), false);
    },
  };
}

let shared: BackLayers | null = null;

export function backLayers(): BackLayers {
  shared ??= createBackLayers({
    get history() {
      return window.history;
    },
    get location() {
      return window.location;
    },
    addEventListener: (type, listener, capture) => window.addEventListener(type, listener, capture),
    setTimeout: (run, ms) => window.setTimeout(run, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  });
  return shared;
}
