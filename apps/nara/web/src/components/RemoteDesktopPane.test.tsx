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
    followWindow: boolean | undefined;
    resume: { displayId: string; lease: string; followWindow?: boolean } | undefined;
    setHidden: ReturnType<typeof vi.fn>;
    changed: (state: unknown) => void;
    dispose: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
    setPrivacyScreen: ReturnType<typeof vi.fn>;
    selectDisplay: ReturnType<typeof vi.fn>;
    setFollowWindow: ReturnType<typeof vi.fn>;
    moveWindowHere: ReturnType<typeof vi.fn>;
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
        options: {
          privacyScreen?: boolean;
          followWindow?: boolean;
          resume?: { displayId: string; lease: string; followWindow?: boolean };
        },
      ) {
        viewers.push({
          privacyScreen: options.privacyScreen,
          followWindow: options.followWindow,
          resume: options.resume,
          setHidden: vi.fn(),
          changed,
          dispose: vi.fn((leaving?: boolean) => (leaving === false ? { displayId: 'd2', lease: 'l1' } : null)),
          retry: vi.fn(),
          setPrivacyScreen: vi.fn(),
          selectDisplay: vi.fn(),
          setFollowWindow: vi.fn(),
          moveWindowHere: vi.fn(async () => 'moved' as const),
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
  controlPending: false,
  waitingForDisplay: false,
  caps: { version: 1, enabled: true, canControl: true, platform: 'darwin', displays: [], privacyScreen: true },
  displayId: 'd1',
  followWindow: true,
  windowTarget: null,
  moveWindowPending: false,
  transport: 'video',
  latency: 20,
  privacyScreen: true,
  privacy: 'applied',
};

const MULTI_DISPLAY_SNAPSHOT: ViewerSnapshot = {
  ...SNAPSHOT,
  caps: {
    ...SNAPSHOT.caps!,
    windowDisplay: true,
    displays: [
      { id: 'd1', name: 'Built-in Display', width: 1440, height: 900 },
      { id: 'd2', name: 'Studio Display', width: 1920, height: 1080 },
    ],
  },
};

let container: HTMLDivElement;
let root: Root;

function render(props: { deviceId?: string; online?: boolean; handoff?: string } = {}) {
  act(() => {
    root.render(
      <RemoteDesktopPane
        deviceId={props.deviceId ?? 'mac-1'}
        online={props.online ?? true}
        active
        linkDirect={false}
        handoff={props.handoff}
      />,
    );
  });
}

function privacyButton(): HTMLButtonElement | null {
  return container.querySelector('.nara-rd-privacy');
}

function followButton(): HTMLButtonElement | null {
  return container.querySelector('.nara-rd-follow');
}

function windowBanner(): HTMLElement | null {
  return container.querySelector('.nara-rd-window-banner');
}

function windowStatusRegion(): HTMLElement | null {
  return container.querySelector('.nara-sr-only[role="status"]');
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

  it('shows the follow-window toggle only for multi-display hosts with windowDisplay capability', () => {
    render();
    act(() => viewers[0]!.changed(SNAPSHOT));
    expect(followButton()).toBeNull();

    act(() =>
      viewers[0]!.changed({
        ...MULTI_DISPLAY_SNAPSHOT,
        caps: { ...MULTI_DISPLAY_SNAPSHOT.caps!, windowDisplay: false },
      }),
    );
    expect(followButton()).toBeNull();

    act(() =>
      viewers[0]!.changed({
        ...MULTI_DISPLAY_SNAPSHOT,
        caps: { ...MULTI_DISPLAY_SNAPSHOT.caps!, displays: [MULTI_DISPLAY_SNAPSHOT.caps!.displays[0]!] },
      }),
    );
    expect(followButton()).toBeNull();

    act(() => viewers[0]!.changed(MULTI_DISPLAY_SNAPSHOT));
    const btn = followButton();
    expect(btn).not.toBeNull();
    expect(btn!.title).toBe('Follow active window');
    expect(btn!.getAttribute('aria-pressed')).toBe('true');
    expect(btn!.className).toContain('on');

    act(() => btn!.click());
    expect(viewers[0]!.setFollowWindow).toHaveBeenCalledWith(false);

    act(() => viewers[0]!.changed({ ...MULTI_DISPLAY_SNAPSHOT, followWindow: false, controlPending: true }));
    expect(followButton()!.getAttribute('aria-pressed')).toBe('false');
    expect(followButton()!.getAttribute('aria-busy')).toBe('true');
    expect(followButton()!.className).toContain('is-busy');

    render({ handoff: 'req-1' });
    act(() => viewers[1]!.changed(MULTI_DISPLAY_SNAPSHOT));
    expect(followButton()).toBeNull();
  });

  it('renders the mismatch banner with quick-jump and move-here actions outside a persistent live region', async () => {
    render();
    const liveRegion = windowStatusRegion();
    expect(liveRegion).not.toBeNull();
    expect(liveRegion!.getAttribute('aria-live')).toBe('polite');
    expect(liveRegion!.getAttribute('aria-atomic')).toBe('true');
    expect(liveRegion!.textContent).toBe('');

    act(() =>
      viewers[0]!.changed({
        ...MULTI_DISPLAY_SNAPSHOT,
        followWindow: false,
        windowTarget: 'd2',
      }),
    );
    const banner = windowBanner();
    expect(banner).not.toBeNull();
    expect(banner!.getAttribute('role')).toBeNull();
    expect(banner!.textContent).toContain('Window on Studio Display');
    expect(banner!.textContent).toContain('Move here');
    expect(liveRegion!.textContent).toBe('Window on Studio Display');

    const jumpBtn = banner!.querySelector<HTMLButtonElement>('.nara-rd-window-jump')!;
    const moveBtn = banner!.querySelector<HTMLButtonElement>('.nara-rd-window-move')!;
    expect(jumpBtn.closest('[role="status"]')).toBeNull();
    expect(moveBtn.closest('[role="status"]')).toBeNull();
    act(() => jumpBtn.click());
    expect(viewers[0]!.selectDisplay).toHaveBeenCalledWith('d2');

    await act(async () => {
      moveBtn.click();
      await Promise.resolve();
    });
    expect(viewers[0]!.moveWindowHere).toHaveBeenCalledTimes(1);

    act(() =>
      viewers[0]!.changed({
        ...MULTI_DISPLAY_SNAPSHOT,
        followWindow: false,
        windowTarget: 'd2',
        status: 'reconnecting',
        ready: false,
        controlling: false,
      }),
    );
    expect(windowBanner()).toBeNull();
    expect(liveRegion!.textContent).toBe('');
  });

  it('shows transient move-failed guidance with quick jump, ignores superseded moves, and clears on offline', async () => {
    vi.useFakeTimers();
    try {
      render();
      act(() =>
        viewers[0]!.changed({
          ...MULTI_DISPLAY_SNAPSHOT,
          followWindow: false,
          windowTarget: 'd2',
        }),
      );
      viewers[0]!.moveWindowHere.mockResolvedValueOnce('superseded');
      await act(async () => {
        windowBanner()!.querySelector<HTMLButtonElement>('.nara-rd-window-move')!.click();
        await Promise.resolve();
      });
      expect(windowBanner()!.className).not.toContain('is-warn');

      viewers[0]!.moveWindowHere.mockResolvedValueOnce('failed');
      await act(async () => {
        windowBanner()!.querySelector<HTMLButtonElement>('.nara-rd-window-move')!.click();
        await Promise.resolve();
      });
      expect(windowBanner()!.className).toContain('is-warn');
      expect(windowBanner()!.textContent).toContain("Couldn't move window");
      expect(windowBanner()!.textContent).toContain('Studio Display');
      expect(windowStatusRegion()!.textContent).toBe("Couldn't move window");

      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(windowBanner()!.className).not.toContain('is-warn');

      viewers[0]!.moveWindowHere.mockResolvedValueOnce('failed');
      await act(async () => {
        windowBanner()!.querySelector<HTMLButtonElement>('.nara-rd-window-move')!.click();
        await Promise.resolve();
      });
      expect(windowBanner()!.className).toContain('is-warn');

      act(() =>
        viewers[0]!.changed({
          ...MULTI_DISPLAY_SNAPSHOT,
          caps: {
            ...MULTI_DISPLAY_SNAPSHOT.caps!,
            displays: [
              ...MULTI_DISPLAY_SNAPSHOT.caps!.displays,
              { id: 'd3', name: 'Pro Display', width: 2560, height: 1440 },
            ],
          },
          followWindow: false,
          windowTarget: 'd3',
        }),
      );
      expect(windowBanner()!.className).not.toContain('is-warn');
      expect(windowBanner()!.textContent).toContain('Window on Pro Display');
      expect(windowBanner()!.querySelector<HTMLButtonElement>('.nara-rd-window-move')).not.toBeNull();

      viewers[0]!.moveWindowHere.mockResolvedValueOnce('failed');
      await act(async () => {
        windowBanner()!.querySelector<HTMLButtonElement>('.nara-rd-window-move')!.click();
        await Promise.resolve();
      });
      expect(windowBanner()!.className).toContain('is-warn');

      render({ online: false });
      expect(windowStatusRegion()!.textContent).toBe('');
      render({ online: true });
      act(() => viewers[1]!.changed(MULTI_DISPLAY_SNAPSHOT));
      expect(windowBanner()).toBeNull();
      expect(windowStatusRegion()!.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves paused followWindow across brief offline recovery on the same device even without a kept lease, and resets on device change', () => {
    render();
    act(() =>
      viewers[0]!.changed({
        ...MULTI_DISPLAY_SNAPSHOT,
        displayId: 'd2',
        followWindow: false,
      }),
    );
    viewers[0]!.dispose.mockReturnValueOnce(null);
    render({ online: false });
    render({ online: true });
    expect(viewers[1]!.resume).toBeUndefined();
    expect(viewers[1]!.followWindow).toBe(false);

    viewers[1]!.dispose.mockReturnValueOnce({ displayId: 'd2', lease: 'l2', followWindow: false });
    render({ online: false });
    render({ online: true });
    expect(viewers[2]!.resume).toEqual({ displayId: 'd2', lease: 'l2', followWindow: false });
    expect(viewers[2]!.followWindow).toBe(false);

    render({ deviceId: 'mac-2', online: true });
    expect(viewers[3]!.followWindow).toBeUndefined();
  });
});
