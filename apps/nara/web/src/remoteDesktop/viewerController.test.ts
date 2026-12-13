// @vitest-environment jsdom
/**
 * Tier: unit.
 * Protects the parts of the browser remote desktop viewer that only Nara has: reading a device's
 * refusal out of a link error, asking for control with the lease, taking a busy connection over
 * only when the user retries, and ending the lease on the device when the pane goes away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkUnsentInvokeError,
  REMOTE_DESKTOP_CHANNEL,
  type DeviceLinkClient,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type RemoteDesktopRequest,
} from '@cindy/device-link';
import { routeSessionPeers, type AgentNetSessionLinks } from '@cindy/agent-net/portable';
import { invokeController } from '../net/controller/peerRpc';
import type { ControllerContext } from '../net/controller/types';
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

function mountViewer(
  reply: (request: RemoteDesktopRequest) => unknown,
  linkDirect = false,
  privacyScreen?: boolean,
  resume?: { displayId: string; lease: string },
  handoff?: string,
) {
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
    { macKeyboard: false, linkDirect, privacyScreen, resume, handoff },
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
    expect(directOfferResendable('direct', deviceError('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED'), 300)).toBe(false);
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

  it('forwards handoff requestId in start and ignores display switching when opened for input handoff live view', async () => {
    const { viewer, sent } = mountViewer(
      (request) =>
        request.op === 'capabilities'
          ? {
              ...CAPS,
              handoffWindow: true,
              displays: [
                CAPS.displays[0]!,
                { id: 'd2', name: 'Studio Display', width: 1920, height: 1080 },
              ],
            }
          : request.op === 'start'
            ? { lease: 'lease-h1', display: CAPS.displays[0], controlling: true }
            : { ok: true },
      false,
      undefined,
      undefined,
      'req-handoff-live-1',
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.find((request) => request.op === 'start')).toMatchObject({
      op: 'start',
      handoff: 'req-handoff-live-1',
      control: true,
    });
    const startsBefore = sent.filter((request) => request.op === 'start').length;
    viewer.selectDisplay('d2');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((request) => request.op === 'start')).toHaveLength(startsBefore);
    viewer.dispose();
  });

  it('retries without takeover when a scoped handoff live view receives DESKTOP_BUSY', async () => {
    let starts = 0;
    const { viewer, sent, last } = mountViewer(
      (request) => {
        if (request.op === 'capabilities') return { ...CAPS, handoffWindow: true };
        if (request.op === 'start') {
          if (starts++ === 0) throw deviceError('DESKTOP_BUSY');
          return { lease: 'lease-h2', display: CAPS.displays[0], controlling: true };
        }
        return { ok: true };
      },
      false,
      undefined,
      undefined,
      'req-handoff-busy-1',
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(last().error).toBe('connectionBusy');
    viewer.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((request) => request.op === 'start')[1]).not.toHaveProperty('takeover');
    viewer.dispose();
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

  it('fails immediately on DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED from offer without resending, polling frames, or auto-reconnecting', async () => {
    let starts = 0;
    let locked = true;
    const { viewer, sent, last } = mountViewer(
      (request) => {
        if (request.op === 'capabilities')
          return { ...CAPS, iceTransportPolicy: true, automaticReconnect: true, idleLock: true, lockOnExit: true };
        if (request.op === 'start')
          return { lease: `lease-${++starts}`, display: CAPS.displays[0], controlling: true };
        if (request.op === 'offer' && locked) throw deviceError('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
        return { ok: true };
      },
      true,
    );
    const receive = (message: Record<string, unknown>) =>
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message(message);
    vi.spyOn(
      (viewer as unknown as { runtime: { receive(message: Record<string, unknown>): void } }).runtime,
      'receive',
    ).mockImplementation((message) => {
      if (message.type === 'fallback')
        receive({ type: 'fallback', epoch: message.epoch, attemptId: message.attemptId, reason: 'host' });
    });
    await vi.advanceTimersByTimeAsync(0);
    receive({ type: 'iceConfig', epoch: 'lease-1', attemptId: 'a1' });
    await vi.advanceTimersByTimeAsync(0);
    receive({ type: 'offer', epoch: 'lease-1', attemptId: 'a1', sdp: 'offer' });
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ error: 'lockScreenServiceRequired', transport: '' });
    expect(sent.filter((request) => request.op === 'offer')).toHaveLength(1);
    expect(sent.filter((request) => request.op === 'stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
    expect(console.info).toHaveBeenCalledWith('[nara:remote-desktop] offer refused', {
      route: 'direct',
      code: 'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
      resend: false,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(last().error).toBe('lockScreenServiceRequired');
    expect(sent.filter((request) => request.op === 'offer')).toHaveLength(1);
    expect(sent.filter((request) => request.op === 'start')).toHaveLength(1);
    expect(sent.filter((request) => request.op === 'frame')).toHaveLength(0);
    locked = false;
    viewer.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(last().error).toBeNull();
    expect(sent.filter((request) => request.op === 'start')[1]).not.toHaveProperty('takeover');
    expect(sent.filter((request) => request.op === 'start')[1]).not.toHaveProperty('resume');
    viewer.dispose();
  });

  it('fails immediately on DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED from frame without keeping the lease or auto-reconnecting', async () => {
    const { viewer, sent, last } = mountViewer((request) => {
      if (request.op === 'capabilities')
        return { ...CAPS, automaticReconnect: true, idleLock: true, lockOnExit: true };
      if (request.op === 'start') return { lease: 'lease-1', display: CAPS.displays[0], controlling: true };
      if (request.op === 'frame') throw deviceError('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      return { ok: true };
    });
    await vi.advanceTimersByTimeAsync(350);
    expect(last()).toMatchObject({ error: 'lockScreenServiceRequired', transport: '' });
    expect(sent.filter((request) => request.op === 'stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(last().error).toBe('lockScreenServiceRequired');
    expect(sent.filter((request) => request.op === 'start')).toHaveLength(1);
    expect(sent.filter((request) => request.op === 'frame')).toHaveLength(1);
    expect(viewer.dispose(false)).toBeNull();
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

  describe('safety', () => {
    const SAFE_CAPS = { ...CAPS, automaticReconnect: true, lockOnExit: true, idleLock: true, privacyScreen: true };

    function mountSafe(
      options: {
        caps?: unknown;
        privacy?: (request: Extract<RemoteDesktopRequest, { op: 'privacyScreen' }>) => unknown;
        start?: () => unknown;
        heartbeat?: () => unknown;
        stop?: () => unknown;
        control?: () => unknown;
        privacyScreen?: boolean;
        resume?: { displayId: string; lease: string };
      } = {},
    ) {
      let leases = 0;
      const mounted = mountViewer(
        (request) => {
          switch (request.op) {
            case 'capabilities':
              return options.caps ?? SAFE_CAPS;
            case 'start':
              return options.start?.() ?? { lease: `lease-${++leases}`, display: CAPS.displays[0], controlling: true };
            case 'heartbeat':
              return options.heartbeat?.() ?? { controlling: true };
            case 'privacyScreen':
              return options.privacy ? options.privacy(request) : { enabled: request.enabled };
            case 'stop':
              return options.stop?.() ?? { ok: true };
            case 'control':
              return options.control?.() ?? { controlling: true };
            case 'frame':
              return { jpeg: null };
            default:
              return { ok: true };
          }
        },
        false,
        options.privacyScreen,
        options.resume,
      );
      const present = (lease: string) =>
        (mounted.viewer as unknown as { message(message: Record<string, unknown>): void }).message({
          type: 'framePresented',
          epoch: lease,
        });
      const ops = (op: RemoteDesktopRequest['op']) => mounted.sent.filter((request) => request.op === op);
      return { ...mounted, present, ops };
    }

    it('does not ask the computer to lock on exit, while still asking to lock when idle, on start and on every heartbeat', async () => {
      const { viewer, ops } = mountSafe();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('start')[0]).toMatchObject({ lockOnExit: false, idleTimeoutMinutes: 5 });
      expect(ops('heartbeat')[0]).toMatchObject({ lockOnExit: false, idleTimeoutMinutes: 5 });
      viewer.dispose();
    });

    it('leaves the idle timeout out for a computer that cannot lock when idle', async () => {
      const { viewer, ops } = mountSafe({ caps: { ...SAFE_CAPS, idleLock: false } });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('start')[0]).toMatchObject({ lockOnExit: false });
      expect(ops('start')[0]).not.toHaveProperty('idleTimeoutMinutes');
      expect(ops('heartbeat')[0]).not.toHaveProperty('idleTimeoutMinutes');
      viewer.dispose();
    });

    it('keeps the lease of a dropped connection for resume when idle lock and automatic reconnect are supported', async () => {
      let dropped = false;
      const { viewer, ops, present } = mountSafe({
        heartbeat: () => {
          if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
          return { controlling: true };
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      dropped = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('stop')).toEqual([]);
      dropped = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('start')[1]).toMatchObject({ resume: true, lockOnExit: false, idleTimeoutMinutes: 5 });
      viewer.dispose();
    });

    it('ends the lease of a dropped connection on a computer without idle lock', async () => {
      let dropped = false;
      const { viewer, ops, present } = mountSafe({
        caps: { ...SAFE_CAPS, idleLock: false },
        heartbeat: () => {
          if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
          return { controlling: true };
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      dropped = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
      viewer.dispose();
    });

    it('stops the lease without locking the computer when the user leaves', async () => {
      const { viewer, ops } = mountSafe();
      await vi.advanceTimersByTimeAsync(0);
      expect(viewer.dispose()).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
    });

    it('keeps the lease of a device that dropped out and hands the next viewer a resume', async () => {
      const dropped = mountSafe();
      await vi.advanceTimersByTimeAsync(0);
      const resume = dropped.viewer.dispose(false);
      expect(resume).toEqual({ displayId: 'd1', lease: 'lease-1' });
      await vi.advanceTimersByTimeAsync(0);
      expect(dropped.ops('stop')).toEqual([]);
      document.body.innerHTML = '';

      const back = mountSafe({ resume: resume! });
      await vi.advanceTimersByTimeAsync(0);
      expect(back.ops('start')[0]).toMatchObject({ displayId: 'd1', resume: true, lockOnExit: false });
      back.viewer.dispose();
      document.body.innerHTML = '';

      const plain = mountSafe({ caps: { ...SAFE_CAPS, idleLock: false } });
      await vi.advanceTimersByTimeAsync(0);
      expect(plain.viewer.dispose(false)).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(plain.ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
    });

    it('stops a lease granted after the device dropped out mid-start without locking it, and does not offer to resume it', async () => {
      let grant!: (lease: unknown) => void;
      const { viewer, ops } = mountSafe({
        start: () => new Promise((resolve) => (grant = resolve)),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(viewer.dispose(false)).toBeNull();
      grant({ lease: 'lease-late', display: CAPS.displays[0], controlling: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-late' }]);
    });

    it('offers no resume after the computer refused the lease', async () => {
      const { viewer, last } = mountSafe({
        start: () => {
          throw deviceError('DESKTOP_BUSY');
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(last().error).toBe('connectionBusy');
      expect(viewer.dispose(false)).toBeNull();
    });

    it('keeps the lease when the input path breaks so retry can resume it', async () => {
      const { viewer, ops, present, last } = mountSafe();
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'inputOverflow',
        epoch: 'lease-1',
      });
      expect(last().error).toBe('controlUnavailable');
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([]);
      viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([]);
      expect(ops('start')[1]).toMatchObject({ resume: true });
      expect(ops('start')[1]).not.toHaveProperty('takeover');
      viewer.dispose();
    });

    it('ends the lease plainly when the computer takes control back', async () => {
      let viewOnly = false;
      const { viewer, ops, present, last } = mountSafe({
        heartbeat: () => ({ controlling: !viewOnly }),
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      viewOnly = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(last().error).toBe('controlUnavailable');
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
      viewer.dispose();
    });

    it('stops the kept lease without locking when the user leaves a resumed pane before it reconnects', async () => {
      const { viewer, ops } = mountSafe({
        resume: { displayId: 'd1', lease: 'lease-old' },
        caps: new Promise(() => {}),
      });
      await vi.advanceTimersByTimeAsync(0);
      viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-old' }]);
    });

    it('stops a lease granted after the connection budget ran out without locking it', async () => {
      let grant!: (lease: unknown) => void;
      const { viewer, ops, last } = mountSafe({
        start: () => new Promise((resolve) => (grant = resolve)),
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(last().error).toBe('connectionTimeout');
      grant({ lease: 'lease-late', display: CAPS.displays[0], controlling: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-late' }]);
      viewer.dispose();
    });

    it('starts afresh on the next retry once the computer says the kept lease ended', async () => {
      let ended = false;
      const { viewer, ops, present, last } = mountSafe({
        start: () => {
          if (ended) throw deviceError('DESKTOP_STOPPED');
          return undefined;
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'inputOverflow',
        epoch: 'lease-1',
      });
      ended = true;
      viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('start')[1]).toMatchObject({ resume: true });
      expect(last().error).toBe('disconnected');
      ended = false;
      viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('start')[2]).not.toHaveProperty('resume');
      expect(ops('stop')).toEqual([]);
      viewer.dispose();
    });

    it('lets go of the kept lease before switching displays, and keeps it while that fails', async () => {
      let dropped = false;
      let release: 'refuse' | 'gone' = 'refuse';
      const { viewer, ops, present } = mountSafe({
        caps: { ...SAFE_CAPS, displays: [...CAPS.displays, { id: 'd2', name: 'Studio', width: 1920, height: 1080 }] },
        heartbeat: () => {
          if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
          return { controlling: true };
        },
        start: () => (dropped ? new Promise(() => {}) : undefined),
        stop: () => {
          if (dropped) throw deviceError(release === 'refuse' ? 'INVOKE_TIMEOUT' : 'DESKTOP_STOPPED');
          return undefined;
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      dropped = true;
      await vi.advanceTimersByTimeAsync(3_000);
      const startsBefore = ops('start').length;
      viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
      expect(ops('start')).toHaveLength(startsBefore);
      release = 'gone';
      await vi.advanceTimersByTimeAsync(3_000);
      const latest = ops('start')[ops('start').length - 1];
      expect(ops('stop').every((request) => request.lease === 'lease-1')).toBe(true);
      expect(latest).toMatchObject({ displayId: 'd2' });
      expect(latest).not.toHaveProperty('resume');
      expect(latest).not.toHaveProperty('takeover');
      viewer.dispose();
    });

    it('keeps the kept lease when a reply for the replaced connection comes back late', async () => {
      let grantControl!: () => void;
      const { viewer, ops } = mountSafe({
        start: () => ({ lease: 'lease-1', display: CAPS.displays[0], controlling: false }),
        control: () => new Promise((resolve) => (grantControl = () => resolve({ controlling: true }))),
        heartbeat: () => {
          throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
        },
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('stop')).toEqual([]);
      grantControl();
      await vi.advanceTimersByTimeAsync(0);
      viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
    });

    it('starts afresh on retry once the computer no longer resumes', async () => {
      const { viewer, ops, last } = mountSafe({
        resume: { displayId: 'd1', lease: 'lease-old' },
        caps: { ...SAFE_CAPS, automaticReconnect: false },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(last().error).toBe('upgrade');
      viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('start')[0]).not.toHaveProperty('resume');
      viewer.dispose();
    });

    it('still stops the kept lease without locking when the user leaves while reconnecting', async () => {
      let dropped = false;
      const { viewer, ops, present } = mountSafe({
        heartbeat: () => {
          if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
          return { controlling: true };
        },
        start: () => (dropped ? new Promise(() => {}) : undefined),
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      dropped = true;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ops('start')).toHaveLength(2);
      expect(ops('stop')).toEqual([]);
      viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
    });

    it('stops without locking on leaving even while the lease is still being granted', async () => {
      let grant!: (lease: unknown) => void;
      const { viewer, ops } = mountSafe({
        start: () => new Promise((resolve) => (grant = resolve)),
      });
      await vi.advanceTimersByTimeAsync(0);
      viewer.dispose();
      grant({ lease: 'lease-late', display: CAPS.displays[0], controlling: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-late' }]);
    });

    it('turns the privacy screen on as soon as the lease comes with control, and again for each new lease', async () => {
      let dropped = false;
      const { viewer, ops, present, last } = mountSafe({
        heartbeat: () => {
          if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
          return { controlling: true };
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('privacyScreen')).toEqual([{ op: 'privacyScreen', lease: 'lease-1', enabled: true, lockOnExit: false }]);
      present('lease-1');
      expect(last()).toMatchObject({ privacyScreen: true, privacy: 'applied' });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('privacyScreen')).toHaveLength(1);

      dropped = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(last().privacy).toBe('pending');
      dropped = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ops('privacyScreen')[1]).toMatchObject({ lease: 'lease-2', enabled: true });
      viewer.dispose();
    });

    it('sends the chosen privacy screen off as well, and nothing to a computer without one', async () => {
      const off = mountSafe({ privacyScreen: false });
      await vi.advanceTimersByTimeAsync(0);
      off.present('lease-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(off.ops('privacyScreen')).toMatchObject([{ enabled: false }]);
      off.viewer.dispose();
      document.body.innerHTML = '';

      const unsupported = mountSafe({ caps: { ...SAFE_CAPS, privacyScreen: false } });
      await vi.advanceTimersByTimeAsync(0);
      unsupported.present('lease-1');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(unsupported.ops('privacyScreen')).toEqual([]);
      unsupported.viewer.dispose();
    });

    it('does not let a privacy request for an old lease hold up the new one', async () => {
      let dropped = false;
      const { viewer, ops, present, last } = mountSafe({
        heartbeat: () => {
          if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
          return { controlling: true };
        },
        privacy: (request) => (request.lease === 'lease-1' ? new Promise(() => {}) : { enabled: request.enabled }),
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      await vi.advanceTimersByTimeAsync(0);
      dropped = true;
      await vi.advanceTimersByTimeAsync(3_000);
      dropped = false;
      await vi.advanceTimersByTimeAsync(3_000);
      present('lease-2');
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('privacyScreen').map((request) => (request as { lease: string }).lease)).toEqual([
        'lease-1',
        'lease-2',
      ]);
      expect(last().privacy).toBe('applied');
      viewer.dispose();
    });

    it('follows the newest choice when the user switches while a request is out', async () => {
      const answers: Array<() => void> = [];
      const { viewer, ops, present, states, last } = mountSafe({
        privacy: (request) => new Promise((resolve) => answers.push(() => resolve({ enabled: request.enabled }))),
      });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      await vi.advanceTimersByTimeAsync(0);
      viewer.setPrivacyScreen(false);
      expect(last()).toMatchObject({ privacyScreen: false, privacy: 'pending' });
      const before = states.length;
      answers.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(states.slice(before).some((state) => state.privacy === 'applied')).toBe(false);
      expect(ops('privacyScreen').map((request) => (request as { enabled: boolean }).enabled)).toEqual([true, false]);
      answers.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(last()).toMatchObject({ privacyScreen: false, privacy: 'applied' });
      viewer.dispose();
    });

    it('asks once more for a privacy screen refused before the video was up', async () => {
      let refuse = true;
      const { viewer, ops, last } = mountSafe({
        privacy: (request) => {
          if (refuse) throw deviceError('DESKTOP_PRIVACY_UNAVAILABLE');
          return { enabled: request.enabled };
        },
      });
      const streaming = () =>
        (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
          type: 'streaming',
          epoch: 'lease-1',
        });
      await vi.advanceTimersByTimeAsync(0);
      expect(last().privacy).toBe('failed');
      refuse = false;
      streaming();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('privacyScreen')).toHaveLength(2);
      expect(last().privacy).toBe('applied');
      streaming();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('privacyScreen')).toHaveLength(2);
      viewer.dispose();
    });

    it('asks once more when the early refusal arrives after the video came up', async () => {
      let refuse!: () => void;
      const { viewer, ops, last } = mountSafe({
        privacy: (request) =>
          ops('privacyScreen').length === 1
            ? new Promise((_, reject) => (refuse = () => reject(deviceError('DESKTOP_PRIVACY_UNAVAILABLE'))))
            : { enabled: request.enabled },
      });
      await vi.advanceTimersByTimeAsync(0);
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'streaming',
        epoch: 'lease-1',
      });
      refuse();
      await vi.advanceTimersByTimeAsync(0);
      expect(ops('privacyScreen')).toHaveLength(2);
      expect(last().privacy).toBe('applied');
      viewer.dispose();
    });

    it('shows a privacy screen the computer refused or did not apply as failed, without asking again by itself', async () => {
      const refused = mountSafe({
        privacy: () => {
          throw deviceError('DESKTOP_PRIVACY_UNAVAILABLE');
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      refused.present('lease-1');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(refused.last().privacy).toBe('failed');
      expect(refused.ops('privacyScreen')).toHaveLength(1);
      refused.viewer.dispose();
      document.body.innerHTML = '';

      const ignored = mountSafe({ privacy: () => ({ enabled: false }) });
      await vi.advanceTimersByTimeAsync(0);
      ignored.present('lease-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(ignored.last().privacy).toBe('failed');
      ignored.viewer.dispose();
    });

    it('re-establishes the link via capabilities before retrying stop when switching displays after link drop', async () => {
      const TWO_DISPLAY_CAPS = {
        ...SAFE_CAPS,
        displays: [
          CAPS.displays[0]!,
          { id: 'd2', name: 'Studio Display', width: 1920, height: 1080 },
        ],
      };
      let linkOpen = true;
      let dropped = false;
      const sent: RemoteDesktopRequest[] = [];
      let leaseSeq = 0;
      const root = document.createElement('div');
      root.innerHTML = STAGE_HTML;
      document.body.append(root);
      const states: ViewerSnapshot[] = [];
      const viewer = new NaraDesktopViewer(
        {
          request: async <T,>(request: RemoteDesktopRequest) => {
            sent.push(request);
            if (request.op === 'capabilities') {
              linkOpen = true;
              return TWO_DISPLAY_CAPS as T;
            }
            if (request.op === 'stop') {
              if (!linkOpen) {
                throw Object.assign(new Error('cleanup requires an existing link'), {
                  code: 'LINK_NOT_OPEN',
                });
              }
              return { ok: true } as T;
            }
            if (request.op === 'start') {
              const display =
                TWO_DISPLAY_CAPS.displays.find((d) => d.id === request.displayId) ??
                TWO_DISPLAY_CAPS.displays[0]!;
              return { lease: `lease-${++leaseSeq}`, display, controlling: true } as T;
            }
            if (request.op === 'heartbeat') {
              if (dropped) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
              return { controlling: true } as T;
            }
            return { jpeg: null } as T;
          },
          ice: async () => ({ kind: 'stun' }),
        },
        root,
        (state) => states.push(state),
        { macKeyboard: false, linkDirect: false },
      );

      await vi.advanceTimersByTimeAsync(0);
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'framePresented',
        epoch: 'lease-1',
      });
      dropped = true;
      linkOpen = false;
      await vi.advanceTimersByTimeAsync(3_000);
      dropped = false;

      sent.length = 0;
      viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      expect(sent.map((r) => r.op)).toEqual([
        'stop',
        'capabilities',
        'stop',
        'capabilities',
        'start',
        'privacyScreen',
      ]);
      expect(sent[2]).toEqual({ op: 'stop', lease: 'lease-1' });
      expect(sent[4]).toMatchObject({ op: 'start', displayId: 'd2' });
      expect(states[states.length - 1]?.error).toBeNull();

      linkOpen = false;
      viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
    });

    it('releases an active lease via capabilities and stop retry when switching displays after link drop before heartbeat', async () => {
      const TWO_DISPLAY_CAPS = {
        ...SAFE_CAPS,
        displays: [
          CAPS.displays[0]!,
          { id: 'd2', name: 'Studio Display', width: 1920, height: 1080 },
        ],
      };
      let linkOpen = true;
      let activeHostLease: string | null = null;
      const sent: RemoteDesktopRequest[] = [];
      let leaseSeq = 0;
      const root = document.createElement('div');
      root.innerHTML = STAGE_HTML;
      document.body.append(root);
      const states: ViewerSnapshot[] = [];
      const viewer = new NaraDesktopViewer(
        {
          request: async <T,>(request: RemoteDesktopRequest) => {
            sent.push(request);
            if (request.op === 'capabilities') {
              linkOpen = true;
              return TWO_DISPLAY_CAPS as T;
            }
            if (request.op === 'stop') {
              if (!linkOpen) {
                throw Object.assign(new Error('cleanup requires an existing link'), {
                  code: 'LINK_NOT_OPEN',
                });
              }
              if (activeHostLease === request.lease) activeHostLease = null;
              return { ok: true } as T;
            }
            if (request.op === 'start') {
              if (activeHostLease !== null) throw deviceError('DESKTOP_BUSY');
              const display =
                TWO_DISPLAY_CAPS.displays.find((d) => d.id === request.displayId) ??
                TWO_DISPLAY_CAPS.displays[0]!;
              activeHostLease = `lease-${++leaseSeq}`;
              return { lease: activeHostLease, display, controlling: true } as T;
            }
            return { controlling: true, jpeg: null } as T;
          },
          ice: async () => ({ kind: 'stun' }),
        },
        root,
        (state) => states.push(state),
        { macKeyboard: false, linkDirect: false },
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(activeHostLease).toBe('lease-1');

      linkOpen = false;
      sent.length = 0;
      viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      expect(sent.map((r) => r.op)).toEqual([
        'stop',
        'capabilities',
        'stop',
        'capabilities',
        'start',
        'privacyScreen',
      ]);
      expect(sent[2]).toEqual({ op: 'stop', lease: 'lease-1' });
      expect(sent[4]).toMatchObject({ op: 'start', displayId: 'd2' });
      expect(activeHostLease).toBe('lease-2');
      expect(states[states.length - 1]?.error).toBeNull();

      viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
    });

    function createRoutedDesktopHarness() {
      const TWO_DISPLAY_CAPS = {
        ...SAFE_CAPS,
        displays: [
          CAPS.displays[0]!,
          { id: 'd2', name: 'Studio Display', width: 1920, height: 1080 },
        ],
      };
      const peer = 'runner-1';
      const accepted: LinkAcceptPayload = {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [],
      };
      let linkReady = true;
      let currentSession = 'sess-1';
      let activeHostLease: string | null = null;
      let leaseSeq = 0;
      let rerouteStartsToSession = true;
      const sent: RemoteDesktopRequest[] = [];
      const hostReceived: RemoteDesktopRequest[] = [];

      const handleHost = (request: RemoteDesktopRequest): InvokeResultPayload => {
        hostReceived.push(request);
        if (request.op === 'capabilities') {
          return { ok: true, result: TWO_DISPLAY_CAPS };
        }
        if (request.op === 'stop') {
          if (activeHostLease === request.lease) activeHostLease = null;
          return { ok: true, result: { ok: true } };
        }
        if (request.op === 'start') {
          if (activeHostLease !== null) {
            return { ok: false, error: { code: 'IPC_ERROR', message: 'DESKTOP_BUSY' } };
          }
          const display =
            TWO_DISPLAY_CAPS.displays.find((d) => d.id === request.displayId) ??
            TWO_DISPLAY_CAPS.displays[0]!;
          activeHostLease = `lease-${++leaseSeq}`;
          return { ok: true, result: { lease: activeHostLease, display, controlling: true } };
        }
        return { ok: true, result: { controlling: true, jpeg: null } };
      };

      const target = {
        onPresenceChanged: vi.fn(),
        isLinkReady: vi.fn(() => linkReady),
        needsLinkRecovery: vi.fn(() => !linkReady),
        getPeerLinkGeneration: vi.fn(() => 1),
        getReliableSendQueueDepth: vi.fn(() => 0),
        hasPendingRequestsTo: vi.fn(() => false),
        isOutboundExplicitlyClosed: vi.fn(() => false),
        invoke: vi.fn(
          async (_dst: string, payload: InvokePayload): Promise<InvokeResultPayload> => {
            const request = payload.args[0] as RemoteDesktopRequest;
            if (request.op === 'start' && rerouteStartsToSession) {
              throw new DeviceLinkUnsentInvokeError();
            }
            return handleHost(request);
          },
        ),
      };

      const links = {
        notePresence: vi.fn(),
        ownsOutbound: vi.fn(() => false),
        knowsOutbound: vi.fn(() => false),
        ownsInbound: vi.fn(() => false),
        ownsLinkOpen: vi.fn(() => false),
        available: vi.fn(() => true),
        sessionStreamId: vi.fn(() => currentSession),
        sessionWait: vi.fn(() => undefined),
        isLinkReady: vi.fn(() => linkReady),
        needsLinkRecovery: vi.fn(() => !linkReady),
        getPeerLinkGeneration: vi.fn(() => 1),
        isOutboundExplicitlyClosed: vi.fn(() => false),
        invoke: vi.fn(
          async (_dst: string, payload: InvokePayload): Promise<InvokeResultPayload> =>
            handleHost(payload.args[0] as RemoteDesktopRequest),
        ),
      };

      const router = routeSessionPeers(
        target as unknown as DeviceLinkClient,
        links as unknown as AgentNetSessionLinks,
      );
      const linkedDevices = new Map<string, { accepted: LinkAcceptPayload }>([
        [peer, { accepted }],
      ]);
      const invalidatePeerLink = vi.fn(() => {
        linkReady = false;
        linkedDevices.delete(peer);
      });
      let onEnsureLink: (() => void) | null = null;
      const ensureLink = vi.fn(async (deviceId: string) => {
        linkReady = true;
        onEnsureLink?.();
        linkedDevices.set(deviceId, { accepted });
        return accepted;
      });
      const ctx = {
        requireClient: () => router,
        linkedDevices,
        ensureLink,
        isPeerOutboundExplicitlyClosed: () => false,
        peerLinkEpochs: new Map<string, number>(),
        carrierWrappedClients: new WeakSet(),
        carrierPreSendByPayload: new WeakMap(),
        invalidatePeerLink,
        notifyAgentNetRelayStalledIfApplicable: vi.fn(),
        agentNetSocket: null,
        client: router,
      } as unknown as ControllerContext;

      const root = document.createElement('div');
      root.innerHTML = STAGE_HTML;
      document.body.append(root);
      const states: ViewerSnapshot[] = [];
      const viewer = new NaraDesktopViewer(
        {
          request: async <T,>(request: RemoteDesktopRequest) => {
            sent.push(request);
            return invokeController<T>(ctx, peer, REMOTE_DESKTOP_CHANNEL, [request]);
          },
          ice: async () => ({ kind: 'stun' }),
        },
        root,
        (state) => states.push(state),
        { macKeyboard: false, linkDirect: false },
      );

      return {
        viewer,
        sent,
        hostReceived,
        states,
        ensureLink,
        invalidatePeerLink,
        getActiveHostLease: () => activeHostLease,
        dropLink: () => {
          linkReady = false;
          linkedDevices.delete(peer);
        },
        replaceSession: (nextSession: string, dropOldLeaseOnHost = true) => {
          currentSession = nextSession;
          if (dropOldLeaseOnHost) activeHostLease = null;
        },
        setOnEnsureLink: (cb: (() => void) | null) => {
          onEnsureLink = cb;
        },
        setRerouteStartsToSession: (value: boolean) => {
          rerouteStartsToSession = value;
        },
      };
    }

    it('recovers display switching through routeSessionPeers when the old lease session was replaced after link drop', async () => {
      const h = createRoutedDesktopHarness();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBe('lease-1');

      h.dropLink();
      h.replaceSession('sess-2', true);
      h.sent.length = 0;
      h.ensureLink.mockClear();
      h.invalidatePeerLink.mockClear();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.map((r) => r.op)).toEqual([
        'stop',
        'capabilities',
        'stop',
        'capabilities',
        'start',
        'privacyScreen',
      ]);
      expect(h.sent[2]).toEqual({ op: 'stop', lease: 'lease-1' });
      expect(h.sent[4]).toMatchObject({ op: 'start', displayId: 'd2' });
      expect(h.hostReceived.some((r) => r.op === 'stop' && r.lease === 'lease-1')).toBe(false);
      expect(h.invalidatePeerLink).not.toHaveBeenCalled();
      expect(h.getActiveHostLease()).toBe('lease-2');
      expect(h.states[h.states.length - 1]?.displayId).toBe('d2');
      expect(h.states[h.states.length - 1]?.error).toBeNull();

      h.viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBeNull();
    });

    it('skips redundant stop retry when routeSessionPeers reports desktop lease session closed on an open link', async () => {
      const h = createRoutedDesktopHarness();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBe('lease-1');

      h.replaceSession('sess-2', true);
      h.sent.length = 0;
      h.invalidatePeerLink.mockClear();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.map((r) => r.op)).toEqual([
        'stop',
        'capabilities',
        'start',
        'privacyScreen',
      ]);
      expect(h.sent[0]).toEqual({ op: 'stop', lease: 'lease-1' });
      expect(h.sent[2]).toMatchObject({ op: 'start', displayId: 'd2' });
      expect(h.hostReceived.some((r) => r.op === 'stop' && r.lease === 'lease-1')).toBe(false);
      expect(h.invalidatePeerLink).not.toHaveBeenCalled();
      expect(h.getActiveHostLease()).toBe('lease-2');
      expect(h.states[h.states.length - 1]?.displayId).toBe('d2');
      expect(h.states[h.states.length - 1]?.error).toBeNull();

      h.viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBeNull();
    });

    it('keeps the old lease and retries stop when a second transient link drop interrupts stop recovery', async () => {
      const h = createRoutedDesktopHarness();
      h.setRerouteStartsToSession(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBe('lease-1');

      h.dropLink();
      let dropAfterCapabilities = true;
      h.setOnEnsureLink(() => {
        if (dropAfterCapabilities) {
          dropAfterCapabilities = false;
          queueMicrotask(() => h.dropLink());
        }
      });
      h.sent.length = 0;

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.map((r) => r.op)).toEqual(['stop', 'capabilities', 'stop']);
      expect(h.getActiveHostLease()).toBe('lease-1');
      expect(h.states[h.states.length - 1]?.status).toBe('reconnecting');

      h.sent.length = 0;
      await vi.advanceTimersByTimeAsync(3_000);

      expect(h.sent.map((r) => r.op)).toEqual([
        'stop',
        'capabilities',
        'stop',
        'capabilities',
        'start',
        'privacyScreen',
      ]);
      expect(h.sent[2]).toEqual({ op: 'stop', lease: 'lease-1' });
      expect(h.sent[4]).toMatchObject({ op: 'start', displayId: 'd2' });
      expect(h.getActiveHostLease()).toBe('lease-2');
      expect(h.states[h.states.length - 1]?.error).toBeNull();

      h.viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBeNull();
    });

    it('preserves pending display switch intent on manual retry after stop recovery fails', async () => {
      const h = createRoutedDesktopHarness();
      h.setRerouteStartsToSession(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBe('lease-1');

      h.dropLink();
      let dropAfterCapabilities = true;
      h.setOnEnsureLink(() => {
        if (dropAfterCapabilities) {
          dropAfterCapabilities = false;
          queueMicrotask(() => h.dropLink());
        }
      });
      h.sent.length = 0;

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.map((r) => r.op)).toEqual(['stop', 'capabilities', 'stop']);
      expect(h.getActiveHostLease()).toBe('lease-1');
      expect(h.states[h.states.length - 1]?.displayId).toBe('d2');

      h.sent.length = 0;
      h.viewer.retry();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.map((r) => r.op)).toEqual([
        'stop',
        'capabilities',
        'stop',
        'capabilities',
        'start',
        'privacyScreen',
      ]);
      expect(h.sent[2]).toEqual({ op: 'stop', lease: 'lease-1' });
      expect(h.sent[4]).toMatchObject({ op: 'start', displayId: 'd2' });
      expect((h.sent[4] as { resume?: unknown }).resume).toBeUndefined();
      expect(h.getActiveHostLease()).toBe('lease-2');
      expect(h.states[h.states.length - 1]?.displayId).toBe('d2');
      expect(h.states[h.states.length - 1]?.error).toBeNull();

      h.viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.getActiveHostLease()).toBeNull();
    });
  });
});
