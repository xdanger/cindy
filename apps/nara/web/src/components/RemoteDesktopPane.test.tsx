// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewerSnapshot } from '../remoteDesktop/viewerController';

const viewers = vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    },
  });
  return [] as Array<{
    privacyScreen: boolean | undefined;
    resume: { displayId: string; lease: string } | undefined;
    setHidden: ReturnType<typeof vi.fn>;
    changed: (state: unknown) => void;
    dispose: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
    setPrivacyScreen: ReturnType<typeof vi.fn>;
  }>;
});

vi.mock('../api', () => ({
  api: { remoteDesktopRequest: vi.fn(async () => ({})), remoteDesktopIce: vi.fn() },
}));

vi.mock('../remoteDesktop/touchSurface', () => ({
  RemoteDesktopTouchSurface: class {
    setEnabled() {}
    modeChanged() {}
    dispose() {}
  },
}));

vi.mock('../remoteDesktop/viewerController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remoteDesktop/viewerController')>();
  return {
    leavingStop: actual.leavingStop,
    NaraDesktopViewer: class {
      constructor(
        _transport: unknown,
        _root: HTMLElement,
        changed: (state: unknown) => void,
        options: { privacyScreen?: boolean; resume?: { displayId: string; lease: string } },
      ) {
        viewers.push({
          privacyScreen: options.privacyScreen,
          resume: options.resume,
          setHidden: vi.fn(),
          changed,
          dispose: vi.fn((leaving?: boolean) => (leaving === false ? { displayId: 'd2', lease: 'l1' } : null)),
          retry: vi.fn(),
          setPrivacyScreen: vi.fn(),
        });
        Object.assign(this, viewers[viewers.length - 1]);
      }
      setLinkDirect() {}
    },
  };
});

import { api } from '../api';
import { RemoteDesktopPane } from './RemoteDesktopPane';

const SNAPSHOT: ViewerSnapshot = {
  status: 'live',
  error: null,
  ready: true,
  controlling: true,
  caps: { version: 1, enabled: true, canControl: true, platform: 'darwin', displays: [], privacyScreen: true },
  displayId: 'd1',
  transport: 'video',
  latency: 20,
  privacyScreen: true,
  privacy: 'applied',
};

let container: HTMLDivElement;
let root: Root;

function render(props: { deviceId?: string; online?: boolean } = {}) {
  act(() => {
    root.render(
      <RemoteDesktopPane deviceId={props.deviceId ?? 'mac-1'} online={props.online ?? true} active linkDirect={false} />,
    );
  });
}

function privacyButton(): HTMLButtonElement | null {
  return container.querySelector('.nara-rd-privacy');
}

describe('RemoteDesktopPane safety', () => {
  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    localStorage.clear();
    viewers.length = 0;
    vi.mocked(api.remoteDesktopRequest).mockClear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('treats closing the pane as leaving and a device going offline as a dropped connection it resumes', () => {
    render();
    expect(viewers[0]!.resume).toBeUndefined();
    render({ online: false });
    expect(viewers[0]!.dispose).toHaveBeenCalledWith(false);
    render({ online: true });
    expect(viewers[1]!.resume).toEqual({ displayId: 'd2', lease: 'l1' });
    act(() => root.unmount());
    expect(viewers[1]!.dispose).toHaveBeenCalledWith(true);
    root = createRoot(container);
  });

  it('treats moving from one computer to another that is offline as leaving the first', () => {
    render();
    render({ deviceId: 'mac-2', online: false });
    expect(viewers[0]!.dispose).toHaveBeenCalledWith(true);
  });

  it('does not resume another computer after a dropped connection, and stops the first without locking on the way', () => {
    render();
    render({ online: false });
    render({ deviceId: 'mac-2', online: true });
    expect(viewers[1]!.resume).toBeUndefined();
    expect(api.remoteDesktopRequest).toHaveBeenCalledWith('mac-1', { op: 'stop', lease: 'l1' });
  });

  it('stops the lease a dropped connection kept without locking when the pane moves to another offline computer', () => {
    render();
    render({ online: false });
    render({ deviceId: 'mac-2', online: false });
    expect(api.remoteDesktopRequest).toHaveBeenCalledWith('mac-1', { op: 'stop', lease: 'l1' });
    render({ deviceId: 'mac-1', online: true });
    expect(viewers[1]!.resume).toBeUndefined();
  });

  it('stops the lease a dropped connection kept without locking when the pane is closed while offline', () => {
    render();
    render({ online: false });
    expect(api.remoteDesktopRequest).not.toHaveBeenCalled();
    act(() => root.unmount());
    expect(api.remoteDesktopRequest).toHaveBeenCalledWith('mac-1', { op: 'stop', lease: 'l1' });
    root = createRoot(container);
  });

  it.each(['beforeunload', 'pagehide'])('leaves on %s ahead of the tab giving up its link', (type) => {
    const order: string[] = [];
    const tabLeader = () => order.push('tab');
    window.addEventListener(type, tabLeader);
    render();
    viewers[0]!.dispose.mockImplementation(() => {
      order.push('pane');
      return null;
    });
    act(() => {
      window.dispatchEvent(new Event(type));
    });
    window.removeEventListener(type, tabLeader);
    expect(viewers[0]!.dispose).toHaveBeenCalledWith();
    expect(order).toEqual(['pane', 'tab']);
  });

  it('reconnects when a page that was about to unload stays', () => {
    vi.useFakeTimers();
    try {
      render();
      act(() => {
        window.dispatchEvent(new Event('beforeunload'));
      });
      expect(viewers).toHaveLength(1);
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(viewers).toHaveLength(2);
      act(() => {
        window.dispatchEvent(new Event('beforeunload'));
        window.dispatchEvent(new Event('pagehide'));
      });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(viewers).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnects after the back-forward cache with the pane still hidden behind what covers it', () => {
    act(() => {
      root.render(<RemoteDesktopPane deviceId="mac-1" online active={false} linkDirect={false} />);
    });
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    act(() => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    });
    expect(viewers).toHaveLength(2);
    expect(viewers[1]!.setHidden).toHaveBeenLastCalledWith(true);
  });

  it('keeps the privacy screen choice for each computer, on by default', () => {
    render();
    expect(viewers[0]!.privacyScreen).toBe(true);
    act(() => viewers[0]!.changed(SNAPSHOT));
    act(() => privacyButton()!.click());
    expect(viewers[0]!.setPrivacyScreen).toHaveBeenCalledWith(false);
    render({ deviceId: 'mac-2' });
    expect(viewers[1]!.privacyScreen).toBe(true);
    render({ deviceId: 'mac-1' });
    expect(viewers[2]!.privacyScreen).toBe(false);
  });

  it('shows the privacy screen only where the computer has one, and says when it failed', () => {
    render();
    act(() => viewers[0]!.changed({ ...SNAPSHOT, caps: { ...SNAPSHOT.caps!, privacyScreen: false } }));
    expect(privacyButton()).toBeNull();
    act(() => viewers[0]!.changed({ ...SNAPSHOT, privacy: 'pending' }));
    expect(privacyButton()!.className).toContain('is-pending');
    expect(privacyButton()!.title).toBe('Privacy screen not on yet');
    act(() => viewers[0]!.changed({ ...SNAPSHOT, privacy: 'pending', error: 'connectionTimeout', ready: false }));
    expect(privacyButton()!.className).toContain('is-unconfirmed');
    expect(privacyButton()!.className).not.toContain('is-pending');
    expect(privacyButton()!.getAttribute('aria-busy')).toBe('false');
    expect(privacyButton()!.getAttribute('aria-pressed')).toBe('true');
    act(() => viewers[0]!.changed({ ...SNAPSHOT, privacy: 'failed' }));
    expect(privacyButton()!.className).toContain('is-failed');
    expect(privacyButton()!.querySelector('svg')!.getAttribute('class')).toMatch(/triangle-alert|alert-triangle/);
    expect(privacyButton()!.title).toBe("Couldn't change the privacy screen");
  });

  it('shows lockScreenServiceRequired guidance with manual retry', () => {
    render();
    act(() =>
      viewers[0]!.changed({ ...SNAPSHOT, status: 'reconnecting', ready: false, error: 'lockScreenServiceRequired' }),
    );
    const notice = container.querySelector('.nara-rd-notice');
    expect(notice?.textContent).toBe(
      'Unlock the Windows computer and retry, or authorize Lock screen control in Cindy',
    );
    const retry = notice?.querySelector<HTMLButtonElement>('button');
    expect(retry).not.toBeNull();
    act(() => retry!.click());
    expect(viewers[0]!.retry).toHaveBeenCalledTimes(1);
  });
});
