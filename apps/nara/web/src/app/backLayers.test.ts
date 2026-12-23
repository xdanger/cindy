import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackLayers, type BackLayersEnv } from './backLayers';

function fakeBrowser(url = '/a') {
  const entries: { state: unknown; url: string }[] = [{ state: null, url }];
  let index = 0;
  const listeners: ((event: PopStateEvent) => void)[] = [];
  const passed: string[] = [];
  const go = (delta = 0) => {
    setTimeout(() => {
      const next = index + delta;
      if (next < 0 || next >= entries.length) return;
      index = next;
      let stopped = false;
      const event = {
        state: entries[index]!.state,
        stopImmediatePropagation: () => {
          stopped = true;
        },
      } as unknown as PopStateEvent;
      for (const listener of listeners) {
        listener(event);
        if (stopped) break;
      }
      if (!stopped) passed.push(entries[index]!.url);
    }, 5);
  };
  const env: BackLayersEnv = {
    history: {
      get state() {
        return entries[index]!.state;
      },
      pushState(state: unknown, _title: string, next?: string | URL | null) {
        entries.splice(index + 1);
        entries.push({ state, url: String(next) });
        index += 1;
      },
      replaceState(state: unknown, _title: string, next?: string | URL | null) {
        entries[index] = { state, url: String(next) };
      },
      go,
    },
    location: {
      get pathname() {
        return entries[index]!.url;
      },
      search: '',
      hash: '',
    },
    addEventListener: (_type, listener) => listeners.push(listener),
    setTimeout: (run, ms) => setTimeout(run, ms) as unknown as number,
    clearTimeout: (id) => clearTimeout(id),
  };
  return {
    env,
    passed,
    urls: () => entries.map((entry) => entry.url),
    here: () => entries[index]!.url,
    index: () => index,
    pressBack: async () => {
      go(-1);
      await settle();
    },
    pressForward: async () => {
      go(1);
      await settle();
    },
  };
}

const settle = () => vi.advanceTimersByTimeAsync(60);

function setup(url?: string) {
  const browser = fakeBrowser(url);
  const layers = createBackLayers(browser.env);
  const navigate = (mode: 'push' | 'replace', next: string, state: unknown = null) => {
    if (layers.defer(mode, () => navigate(mode, next, state))) return;
    layers.write(mode, state, next);
  };
  const openLayer = () => {
    const closed = vi.fn(() => dispose());
    const dispose = layers.open(closed);
    return { closed, dispose };
  };
  return { ...browser, layers, navigate, openLayer };
}

describe('phone Back closes open layers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves history alone while no layer opens', async () => {
    const app = setup();
    app.navigate('push', '/b');
    app.navigate('replace', '/c');
    expect(app.urls()).toEqual(['/a', '/c']);
    await app.pressBack();
    expect(app.passed).toEqual(['/a']);
  });

  it('closes the top layer first, one Back at a time, and then leaves the page', async () => {
    const app = setup();
    app.navigate('push', '/b');
    const panel = app.openLayer();
    await settle();
    const menu = app.openLayer();
    await settle();
    await app.pressBack();
    expect(menu.closed).toHaveBeenCalledOnce();
    expect(panel.closed).not.toHaveBeenCalled();
    await app.pressBack();
    expect(panel.closed).toHaveBeenCalledOnce();
    expect(app.passed).toEqual([]);
    await app.pressBack();
    expect(app.here()).toBe('/a');
    expect(app.passed).toEqual(['/a']);
  });

  it('drops its entry when a layer closes by other means', async () => {
    const app = setup();
    app.navigate('push', '/b');
    const menu = app.openLayer();
    await settle();
    menu.dispose();
    await settle();
    expect(app.index()).toBe(1);
    await app.pressBack();
    expect(app.here()).toBe('/a');
  });

  it.each([1, 2, 3])('goes straight back after %i layers close into a navigation', async (count) => {
    const app = setup();
    const opened = Array.from({ length: count }, () => app.openLayer());
    await settle();
    opened.forEach((layer) => layer.dispose());
    app.navigate('push', '/b');
    await settle();
    expect(app.urls()).toEqual(['/a', '/b']);
    await app.pressBack();
    expect(app.here()).toBe('/a');
    expect(app.passed).toEqual(['/a']);
  });

  it('keeps the order of navigations that arrive while its entry is being dropped', async () => {
    const app = setup();
    const menu = app.openLayer();
    await settle();
    menu.dispose();
    await vi.advanceTimersByTimeAsync(1);
    app.navigate('push', '/b');
    app.navigate('push', '/c');
    app.navigate('replace', '/d');
    await settle();
    expect(app.urls()).toEqual(['/a', '/b', '/d']);
    expect(app.here()).toBe('/d');
  });

  it('carries a replaced address back to the page under the layer', async () => {
    const app = setup();
    app.openLayer();
    await settle();
    app.navigate('replace', '/a2', { kept: 1 });
    await app.pressBack();
    expect(app.here()).toBe('/a2');
    expect(app.env.history.state).toEqual({ kept: 1 });
    expect(app.passed).toEqual([]);
  });

  it('swaps one layer for another without touching the page entry', async () => {
    const app = setup();
    const menu = app.openLayer();
    await settle();
    menu.dispose();
    const dialog = app.openLayer();
    await settle();
    expect(app.index()).toBe(1);
    await app.pressBack();
    expect(dialog.closed).toHaveBeenCalledOnce();
    expect(app.index()).toBe(0);
  });

  it('stays armed when a layer refuses to close', async () => {
    const app = setup();
    app.navigate('push', '/b');
    const refuse = vi.fn();
    app.layers.open(refuse);
    await settle();
    await app.pressBack();
    await app.pressBack();
    expect(refuse).toHaveBeenCalledTimes(2);
    expect(app.here()).toBe('/b');
    expect(app.passed).toEqual([]);
  });

  it('steps over an entry left ahead after Back closed its layer', async () => {
    const app = setup();
    app.openLayer();
    await settle();
    await app.pressBack();
    await app.pressForward();
    expect(app.index()).toBe(0);
  });

  it('removes the entry a reload left behind', async () => {
    const app = fakeBrowser('/a');
    app.env.history.pushState({ naraLayer: 1 }, '', '/a2');
    createBackLayers(app.env);
    await settle();
    expect(app.index()).toBe(0);
    expect(app.here()).toBe('/a2');
  });

  it('keeps the page listener out of its own steps when the first layer opens later', async () => {
    const app = setup();
    const page = vi.fn();
    app.env.addEventListener('popstate', page, false);
    const drawer = app.openLayer();
    await settle();
    const menu = app.openLayer();
    await settle();
    menu.dispose();
    app.navigate('push', '/projects');
    await settle();
    expect(drawer.closed).not.toHaveBeenCalled();
    expect(app.here()).toBe('/projects');
    expect(page).not.toHaveBeenCalled();
  });

  it('leaves the page and its layer in one step on request', async () => {
    const app = setup();
    app.navigate('push', '/b');
    app.openLayer();
    await settle();
    app.layers.back();
    await settle();
    expect(app.here()).toBe('/a');
    expect(app.passed).toEqual(['/a']);
  });
});
