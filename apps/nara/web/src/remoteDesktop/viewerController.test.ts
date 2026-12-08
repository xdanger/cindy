// @vitest-environment jsdom
/**
 * Tier: unit.
 * Protects the parts of the browser remote desktop viewer that only Nara has: reading a device's
 * refusal out of a link error, asking for control with the lease, taking a busy connection over
 * only when the user retries, and ending the lease on the device when the pane goes away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopRequest } from '@cindy/device-link';
import {
  NaraDesktopViewer,
  remoteDesktopErrorCode,
  directOfferResendable,
  directRouteFailed,
  videoRoute,
  type ViewerSnapshot,
} from './viewerController';

const STAGE_HTML = `
  <div id="stage"><div id="bg"><canvas id="bg-canvas"></canvas></div>
  <img id="image"><video id="video"></video><div id="cursor"><img id="cursor-image"></div></div>
  <textarea id="keyboard-input"></textarea>
  <div id="mouse-buttons"><button id="mouse-left"></button><button id="mouse-right"></button>
  <button id="mouse-wheel"><span id="mouse-wheel-grip"></span></button></div>`;

const CAPS = {
  version: 1,
  enabled: true,
  canControl: true,
  autoControl: true,
  connectionTakeover: true,
  platform: 'darwin',
  displays: [{ id: 'd1', name: 'Built-in', width: 1440, height: 900 }],
};

function deviceError(code: string): Error {
  // The shape `BrowserNaraController.invoke` throws for a refusal the device answered with.
  return Object.assign(new Error(`[IPC_ERROR] ${code}`), { code: 'IPC_ERROR', deviceAnswered: true });
}

function mountViewer(reply: (request: RemoteDesktopRequest) => unknown, linkDirect = false) {
  const sent: RemoteDesktopRequest[] = [];
  const states: ViewerSnapshot[] = [];
  const root = document.createElement('div');
  root.innerHTML = STAGE_HTML;
  document.body.append(root);
  const viewer = new NaraDesktopViewer(
    {
      request: async <T,>(request: RemoteDesktopRequest) => {
        sent.push(request);
        return reply(request) as T;
      },
      ice: async () => ({ kind: 'stun' }),
    },
    root,
    (state) => states.push(state),
    { macKeyboard: false, linkDirect },
  );
  return { viewer, sent, states, last: () => states[states.length - 1]! };
}

describe('remoteDesktopErrorCode', () => {
  it('reads the code a device put in the message of its IPC error', () => {
    expect(remoteDesktopErrorCode(deviceError('DESKTOP_BUSY'))).toBe('DESKTOP_BUSY');
  });
  it('keeps a link-level code as it is', () => {
    const error = Object.assign(new Error('[REMOTE_DISABLED] off'), { code: 'REMOTE_DISABLED' });
    expect(remoteDesktopErrorCode(error)).toBe('REMOTE_DISABLED');
    expect(remoteDesktopErrorCode(Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' }))).toBe(
      'INVOKE_TIMEOUT',
    );
  });
  it('falls back when nothing names a code', () => {
    expect(remoteDesktopErrorCode(new Error('boom'))).toBe('DESKTOP_UNAVAILABLE');
    expect(remoteDesktopErrorCode(null)).toBe('DESKTOP_UNAVAILABLE');
  });
});

describe('videoRoute', () => {
  const able = { iceTransportPolicy: true };

  it('goes direct when the device link is direct and the computer can honour it', () => {
    expect(videoRoute(true, false, able)).toBe('direct');
  });
  it('leaves the choice to the service when the device link is relayed', () => {
    expect(videoRoute(false, false, able)).toBe('auto');
  });
  it('stops trying direct once it has failed', () => {
    expect(videoRoute(true, true, able)).toBe('auto');
  });
  it('stays automatic on a computer that cannot be told the route', () => {
    expect(videoRoute(true, false, { iceTransportPolicy: false })).toBe('auto');
    expect(videoRoute(true, false, {})).toBe('auto');
    expect(videoRoute(true, false, null)).toBe('auto');
  });
});

describe('directRouteFailed', () => {
  it('counts a failed direct attempt', () => {
    expect(directRouteFailed('direct', 'connect-timeout')).toBe(true);
    expect(directRouteFailed('direct', 'host')).toBe(true);
  });
  it('does not count waiting for screen capture', () => {
    expect(directRouteFailed('direct', 'capture-pending')).toBe(false);
  });
  it('does not count an attempt that never went direct', () => {
    expect(directRouteFailed('auto', 'connect-timeout')).toBe(false);
    expect(directRouteFailed(null, 'transport')).toBe(false);
  });
});

describe('directOfferResendable', () => {
  it('sends a direct offer again after a passing refusal the computer answered early', () => {
    expect(directOfferResendable('direct', deviceError('DESKTOP_VIDEO_BUSY'), 300)).toBe(true);
    expect(directOfferResendable('direct', deviceError('DESKTOP_VIDEO_STOPPED'), 300)).toBe(true);
    expect(directOfferResendable('direct', deviceError('DESKTOP_VIDEO_UNAVAILABLE'), 2000)).toBe(true);
  });
  it('leaves refusals that will not pass, a pending capture and a timeout alone', () => {
    expect(directOfferResendable('direct', deviceError('DESKTOP_SCREEN_PERMISSION_REQUIRED'), 300)).toBe(false);
    expect(directOfferResendable('direct', deviceError('DESKTOP_LEASE_EXPIRED'), 300)).toBe(false);
    expect(directOfferResendable('direct', deviceError('DESKTOP_STOPPED'), 300)).toBe(false);
    expect(directOfferResendable('direct', deviceError('DESKTOP_CAPTURE_PENDING'), 300)).toBe(false);
    expect(directOfferResendable('direct', deviceError('INVOKE_TIMEOUT'), 300)).toBe(false);
  });
  it('does not replay an offer that may have been delivered', () => {
    const uncertain = Object.assign(new Error('LEADER_CHANGED'), { code: 'LEADER_CHANGED', uncertainDelivery: true });
    expect(directOfferResendable('direct', uncertain, 300)).toBe(false);
    expect(directOfferResendable('direct', new Error('DESKTOP_VIDEO_BUSY'), 300)).toBe(false);
  });
  it('does not resend once the computer has spent the early window', () => {
    expect(directOfferResendable('direct', deviceError('DESKTOP_VIDEO_UNAVAILABLE'), 2001)).toBe(false);
  });
  it('never resends on the route the service chose', () => {
    expect(directOfferResendable('auto', deviceError('DESKTOP_VIDEO_BUSY'), 300)).toBe(false);
    expect(directOfferResendable(null, deviceError('DESKTOP_VIDEO_BUSY'), 300)).toBe(false);
  });
});

describe('NaraDesktopViewer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('asks for control together with the lease and ends the lease when disposed', async () => {
    const { viewer, sent } = mountViewer((request) =>
      request.op === 'capabilities'
        ? CAPS
        : request.op === 'start'
          ? { lease: 'lease-1', display: CAPS.displays[0], controlling: true }
          : { ok: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.find((request) => request.op === 'start')).toMatchObject({
      op: 'start',
      displayId: 'd1',
      control: true,
    });
    viewer.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent[sent.length - 1]).toEqual({ op: 'stop', lease: 'lease-1' });
  });

  describe('video route', () => {
    function mountDirect(offer: () => unknown = () => ({ sdp: 'answer' }), linkDirect = true) {
      const mounted = mountViewer(
        (request) =>
          request.op === 'capabilities'
            ? { ...CAPS, iceTransportPolicy: true }
            : request.op === 'start'
              ? { lease: 'lease-1', display: CAPS.displays[0], controlling: true }
              : request.op === 'offer'
                ? offer()
                : { ok: true },
        linkDirect,
      );
      const receive = (message: Record<string, unknown>) =>
        (mounted.viewer as unknown as { message(message: Record<string, unknown>): void }).message({
          epoch: 'lease-1',
          ...message,
        });
      const offerRoute = async (attemptId: string) => {
        receive({ type: 'iceConfig', attemptId });
        await vi.advanceTimersByTimeAsync(0);
        receive({ type: 'offer', attemptId, sdp: 'offer' });
        await vi.advanceTimersByTimeAsync(0);
        const offers = mounted.sent.filter((request) => request.op === 'offer');
        return (offers[offers.length - 1] as { iceRoute?: string }).iceRoute;
      };
      return { ...mounted, receive, offerRoute };
    }

    it('asks for a direct picture first and leaves the choice to the service after it fails', async () => {
      const { receive, offerRoute } = mountDirect();
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a1')).toBe('direct');
      receive({ type: 'fallback', attemptId: 'a1', reason: 'connect-timeout' });
      expect(await offerRoute('a2')).toBeUndefined();
      receive({ type: 'fallback', attemptId: 'a2', reason: 'connect-timeout' });
      expect(await offerRoute('a3')).not.toBe('direct');
    });

    it('sends a refused direct offer once more inside the same attempt', async () => {
      let offers = 0;
      const { viewer, sent, offerRoute } = mountDirect(() => {
        if (++offers === 1) throw deviceError('DESKTOP_VIDEO_BUSY');
        return { sdp: 'answer' };
      });
      await vi.advanceTimersByTimeAsync(0);
      const toRuntime = vi.spyOn(
        (viewer as unknown as { runtime: { receive(message: unknown): void } }).runtime,
        'receive',
      );
      expect(await offerRoute('a1')).toBe('direct');
      expect(sent.filter((request) => request.op === 'offer')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(600);
      const resent = sent.filter((request) => request.op === 'offer');
      expect(resent).toHaveLength(2);
      expect(resent[1]).toEqual(resent[0]);
      const forAttempt = toRuntime.mock.calls
        .map(([message]) => message as { type: string; attemptId?: string; sdp?: string })
        .filter((message) => message.attemptId === 'a1');
      expect(forAttempt.filter((message) => message.type === 'fallback')).toEqual([]);
      expect(forAttempt.filter((message) => message.type === 'answer')).toMatchObject([{ sdp: 'answer' }]);
    });

    it('does not resend an offer refused on the route the service chose', async () => {
      const { sent, offerRoute } = mountDirect(() => {
        throw deviceError('DESKTOP_VIDEO_BUSY');
      }, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a1')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(600);
      expect(sent.filter((request) => request.op === 'offer')).toHaveLength(1);
    });

    it('keeps asking for direct while the computer is still waiting for screen capture', async () => {
      const { receive, offerRoute } = mountDirect();
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a1')).toBe('direct');
      receive({ type: 'fallback', attemptId: 'a1', reason: 'capture-pending' });
      expect(await offerRoute('a2')).toBe('direct');
    });

    it('tries direct again when the user retries', async () => {
      const { viewer, receive, offerRoute } = mountDirect();
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a1')).toBe('direct');
      receive({ type: 'fallback', attemptId: 'a1', reason: 'transport' });
      expect(await offerRoute('a2')).toBeUndefined();
      viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a3')).toBe('direct');
    });

    it('follows a device link that stopped being direct once the connection is rebuilt', async () => {
      const { viewer, offerRoute } = mountDirect();
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a1')).toBe('direct');
      viewer.setLinkDirect(false);
      viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(await offerRoute('a2')).toBeUndefined();
    });
  });

  it('reports a busy computer and takes over only on retry', async () => {
    let starts = 0;
    const { viewer, sent, last } = mountViewer((request) => {
      if (request.op === 'capabilities') return CAPS;
      if (request.op === 'start') {
        if (starts++ === 0) throw deviceError('DESKTOP_BUSY');
        return { lease: 'lease-2', display: CAPS.displays[0], controlling: true };
      }
      return { ok: true };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(last().error).toBe('connectionBusy');
    // Left alone it does not push the other viewer out.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.filter((request) => request.op === 'start')).toHaveLength(1);
    viewer.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((request) => request.op === 'start')[1]).toMatchObject({ takeover: true });
    expect(last().error).toBeNull();
    viewer.dispose();
  });

  it('waits out a desktop handing remote desktop over to its daemon, then shows the picture', async () => {
    let handingOver = true;
    const { viewer, sent, states, last } = mountViewer((request) => {
      if (handingOver && request.op !== 'stop') throw deviceError('DESKTOP_DELEGATED_TO_DAEMON');
      if (request.op === 'capabilities') return { ...CAPS, automaticReconnect: true };
      if (request.op === 'start') return { lease: 'lease-4', display: CAPS.displays[0], controlling: true };
      return request.op === 'heartbeat' ? { controlling: true } : { jpeg: null };
    });
    const presentFrame = () =>
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'framePresented',
        epoch: 'lease-4',
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ status: 'reconnecting', error: null });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(sent.filter((request) => request.op === 'capabilities').length).toBeGreaterThan(2);
    expect(states.every((state) => state.error === null)).toBe(true);
    handingOver = false;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sent.filter((request) => request.op === 'start')).toHaveLength(1);
    presentFrame();
    expect(last()).toMatchObject({ error: null, ready: true });

    handingOver = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(last()).toMatchObject({ status: 'reconnecting', error: null });
    handingOver = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(sent.filter((request) => request.op === 'start')[1]).toMatchObject({ resume: true });
    presentFrame();
    expect(last()).toMatchObject({ error: null, ready: true });
    viewer.dispose();
  });

  it('gives up on a handover that never ends once the connection budget is spent', async () => {
    const { viewer, last } = mountViewer((request) => {
      if (request.op !== 'stop') throw deviceError('DESKTOP_DELEGATED_TO_DAEMON');
      return { ok: true };
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(last().error).toBe('connectionTimeout');
    viewer.dispose();
  });

  it('does not win a taken-over connection back by itself', async () => {
    let taken = false;
    const { viewer, sent, last } = mountViewer((request) => {
      if (request.op === 'capabilities') return CAPS;
      if (request.op === 'start') return { lease: 'lease-3', display: CAPS.displays[0], controlling: true };
      if (taken && request.op !== 'stop') throw deviceError('DESKTOP_LEASE_EXPIRED');
      return request.op === 'heartbeat' ? { controlling: true } : { jpeg: null };
    });
    await vi.advanceTimersByTimeAsync(0);
    taken = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(last().error).toBe('disconnected');
    expect(sent.filter((request) => request.op === 'start')).toHaveLength(1);
    viewer.dispose();
  });
});
