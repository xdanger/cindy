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
  type ViewerResume,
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
  resume?: ViewerResume,
  handoff?: string,
  keys: { macKeyboard?: boolean; viewerPlatform?: string; swapCmdCtrl?: boolean } = {},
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
    { macKeyboard: false, linkDirect, privacyScreen, resume, handoff, ...keys },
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

    it('reconnects by itself and resumes the lease when input backs up', async () => {
      const { viewer, ops, present, last } = mountSafe();
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'inputOverflow',
        epoch: 'lease-1',
      });
      expect(last()).toMatchObject({ status: 'reconnecting', error: null });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ops('stop')).toEqual([]);
      expect(ops('start')[1]).toMatchObject({ resume: true });
      expect(ops('start')[1]).not.toHaveProperty('takeover');
      present('lease-2');
      expect(last()).toMatchObject({ controlling: true, error: null });
      viewer.dispose();
    });

    it.each([
      ['cannot resume', { automaticReconnect: false }],
      ['does not keep the lease', { idleLock: false }],
    ])('connects afresh when input backs up on a computer that %s', async (_name, missing) => {
      const { viewer, ops, present, last } = mountSafe({ caps: { ...SAFE_CAPS, ...missing } });
      await vi.advanceTimersByTimeAsync(0);
      present('lease-1');
      (viewer as unknown as { message(message: Record<string, unknown>): void }).message({
        type: 'inputOverflow',
        epoch: 'lease-1',
      });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ops('stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
      expect(ops('start')[1]).not.toHaveProperty('resume');
      present('lease-2');
      expect(last()).toMatchObject({ controlling: true, error: null });
      viewer.dispose();
    });

    it.each(['DESKTOP_VIDEO_UNAVAILABLE', 'LINK_NOT_OPEN', 'DEVICE_OFFLINE'] as const)(
      'connects afresh after transient %s when automaticReconnect is false',
      async (transientCode) => {
        let dropOnce = false;
        const { viewer, ops, present, last } = mountSafe({
          caps: { ...SAFE_CAPS, automaticReconnect: false },
          heartbeat: () => {
            if (dropOnce) {
              dropOnce = false;
              throw deviceError(transientCode);
            }
            return { controlling: true };
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        present('lease-1');
        dropOnce = true;
        await vi.advanceTimersByTimeAsync(6_000);
        expect(ops('start')).toHaveLength(2);
        expect(ops('start')[1]).not.toHaveProperty('resume');
        expect(last().error).toBeNull();
        present('lease-2');
        expect(last()).toMatchObject({ controlling: true, error: null, ready: true });
        viewer.dispose();
      },
    );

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

  describe('windowDisplay & seamless display switching', () => {
    const MULTI_CAPS = {
      ...CAPS,
      windowDisplay: true,
      automaticReconnect: true,
      idleLock: true,
      displays: [
        { id: 'd1', name: 'Built-in', width: 1440, height: 900 },
        { id: 'd2', name: 'Studio Display', width: 1920, height: 1080 },
        { id: 'd3', name: 'Pro Display', width: 2560, height: 1440 },
      ],
    };

    function createWindowViewer(
      handler?: (request: RemoteDesktopRequest, leaseId: string) => unknown,
      capsOverride: Record<string, unknown> = {},
      handoff?: string,
      autoPaintVideo = true,
      resume?: ViewerResume,
    ) {
      let leaseSeq = 0;
      let currentLease = '';
      let activeDisplay = MULTI_CAPS.displays[0]!;
      const caps = { ...MULTI_CAPS, ...capsOverride };
      const mounted = mountViewer(
        (request) => {
          const custom = handler?.(request, currentLease);
          if (custom !== undefined) return custom;
          if (request.op === 'capabilities') return caps;
          if (request.op === 'start') {
            currentLease = `lease-${++leaseSeq}`;
            activeDisplay =
              caps.displays.find((d) => d.id === request.displayId) ?? caps.displays[0]!;
            return {
              lease: currentLease,
              display: activeDisplay,
              controlling: true,
              ...(request.handoff ? { window: { app: 'Chrome' } } : {}),
            };
          }
          if (request.op === 'switchDisplay') {
            activeDisplay =
              caps.displays.find((d) => d.id === request.displayId) ?? caps.displays[0]!;
            return { lease: request.lease, display: activeDisplay, controlling: true, videoKept: true };
          }
          if (request.op === 'moveWindowHere') return { moved: true };
          if (request.op === 'heartbeat') return { controlling: true };
          if (request.op === 'frame') return { jpeg: null };
          return { ok: true };
        },
        false,
        undefined,
        resume,
        handoff,
      );
      const internal = mounted.viewer as unknown as {
        message(msg: Record<string, unknown>): void;
        runtime: { receive(msg: Record<string, unknown>): void };
      };
      const received: Record<string, unknown>[] = [];
      const origReceive = internal.runtime.receive.bind(internal.runtime);
      internal.runtime.receive = (msg: Record<string, unknown>) => {
        received.push(msg);
        origReceive(msg);
      };
      const post = (msg: Record<string, unknown>) => internal.message(msg);
      const stage = document.querySelector<HTMLElement>('#stage')!;
      const keyboardInput = document.querySelector<HTMLTextAreaElement>('#keyboard-input')!;
      const video = document.querySelector<HTMLVideoElement>('#video')!;
      let nextFrameId = 1;
      const frameCallbacks = new Map<
        number,
        (now: number, metadata: { width: number; height: number }) => void
      >();
      const installVideoFrameMock = () => {
        Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
        Object.defineProperty(video, 'requestVideoFrameCallback', {
          configurable: true,
          value: vi.fn((cb: (now: number, metadata: { width: number; height: number }) => void) => {
            const id = nextFrameId++;
            frameCallbacks.set(id, cb);
            if (autoPaintVideo) {
              setTimeout(() => {
                const pending = frameCallbacks.get(id);
                if (!pending) return;
                frameCallbacks.delete(id);
                pending(Date.now(), { width: activeDisplay.width, height: activeDisplay.height });
              }, 0);
            }
            return id;
          }),
        });
        Object.defineProperty(video, 'cancelVideoFrameCallback', {
          configurable: true,
          value: vi.fn((id: number) => {
            frameCallbacks.delete(id);
          }),
        });
      };
      const paintVideoFrame = (width: number, height: number) => {
        const next = [...frameCallbacks.entries()][0];
        if (!next) return false;
        frameCallbacks.delete(next[0]);
        next[1](Date.now(), { width, height });
        return true;
      };
      const presentVideo = (lease = currentLease, attemptId = 'att-1', withVideoCallbacks = true) => {
        if (withVideoCallbacks) installVideoFrameMock();
        post({ type: 'iceConfig', epoch: lease, attemptId });
        post({ type: 'streaming', epoch: lease, attemptId });
      };
      const lastControl = () =>
        received.filter((m) => m.type === 'control').at(-1)?.enabled ?? false;
      return {
        ...mounted,
        received,
        post,
        presentVideo,
        paintVideoFrame,
        frameCallbacks,
        lastControl,
        stage,
        keyboardInput,
        video,
        currentLease: () => currentLease,
      };
    }

    it('auto-follows runtime windowDisplay seamlessly, pauses on manual pick, and jumps back when re-enabled', async () => {
      const h = createWindowViewer();
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        followWindow: true,
        controlling: true,
        windowTarget: null,
      });

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2', serial: 1 },
      ]);
      expect(h.sent.filter((r) => r.op === 'stop')).toHaveLength(0);
      expect(h.sent.filter((r) => r.op === 'start')).toHaveLength(1);
      expect(h.received).toContainEqual({
        type: 'displayGeometry',
        width: 1920,
        height: 1080,
        restore: true,
      });
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        followWindow: true,
        controlling: true,
        controlPending: false,
      });
      expect(h.lastControl()).toBe(true);

      h.viewer.selectDisplay('d1');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-1',
        displayId: 'd1',
      });
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        followWindow: false,
        controlling: true,
      });

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(2);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        followWindow: false,
        windowTarget: 'd2',
      });

      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-1',
        displayId: 'd2',
        serial: 2,
      });
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        followWindow: true,
        windowTarget: null,
      });

      h.viewer.dispose();
    });

    it('processes windowDisplay from heartbeat and deduplicates stale or disagreeing serials across sources', async () => {
      let nextHeartbeat: Record<string, unknown> = { controlling: true };
      const h = createWindowViewer((req) => (req.op === 'heartbeat' ? nextHeartbeat : undefined));
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      nextHeartbeat = { controlling: true, windowDisplay: { id: 'd2', serial: 3 } };
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2', serial: 3 },
      ]);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        controlling: true,
        waitingForDisplay: false,
        controlPending: false,
        ready: true,
      });

      h.viewer.selectDisplay('d1');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({ displayId: 'd1', followWindow: false });

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 3 });
      expect(h.last().windowTarget).toBeNull();

      h.post({ type: 'windowDisplay', epoch: 'old-lease', id: 'd2', serial: 4 });
      expect(h.last().windowTarget).toBeNull();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'missing-display', serial: 4 });
      expect(h.last().windowTarget).toBeNull();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 5 });
      expect(h.last().windowTarget).toBe('d2');

      nextHeartbeat = { controlling: true, windowDisplay: { id: 'd1', serial: 4 } };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.last().windowTarget).toBe('d2');

      nextHeartbeat = { controlling: true, windowDisplay: { id: 'd1', serial: 6 } };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.last().windowTarget).toBeNull();

      h.viewer.dispose();
    });

    it('guards frames and input with displayRevision and screenshotPresented until the switched display paints', async () => {
      let resolveOldFrame: ((value: { jpeg: string }) => void) | null = null;
      let frameCall = 0;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') {
          return {
            lease: req.lease,
            display: MULTI_CAPS.displays[1],
            controlling: true,
            videoKept: false,
          };
        }
        if (req.op === 'frame') {
          frameCall++;
          if (frameCall === 1) {
            return new Promise((resolve) => {
              resolveOldFrame = resolve;
            });
          }
          return { jpeg: 'bmV3' };
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'framePresented', epoch: 'lease-1' });
      expect(h.last()).toMatchObject({ ready: true, controlling: true, displayId: 'd1' });

      await vi.advanceTimersByTimeAsync(350);
      expect(resolveOldFrame).not.toBeNull();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(h.lastControl()).toBe(false);
      expect(h.received).toContainEqual({
        type: 'videoSettings',
        width: 1920,
        height: 1080,
        restore: true,
        audio: false,
      });

      resolveOldFrame!({ jpeg: 'b2xk' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.received.filter((m) => m.type === 'frame')).toHaveLength(0);

      h.post({ type: 'streaming', epoch: 'lease-1' });
      h.post({ type: 'framePresented', epoch: 'lease-1' });
      h.post({ type: 'framePresented', epoch: 'lease-1', displayRevision: 0 });
      expect(h.last().controlling).toBe(false);

      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 10,
        events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
      });
      expect(h.sent.filter((r) => r.op === 'input' && r.sequence === 10)).toEqual([]);
      expect(h.received).toContainEqual({ type: 'ack', epoch: 'lease-1', sequence: 10 });

      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 11,
        events: [{ kind: 'release' }],
      });
      expect(h.sent.filter((r) => r.op === 'input' && r.sequence === 11)).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(350);
      expect(h.received.filter((m) => m.type === 'frame')).toEqual([
        { type: 'frame', jpeg: 'bmV3', displayRevision: 1 },
      ]);

      h.post({ type: 'framePresented', epoch: 'lease-1', displayRevision: 1 });
      expect(h.last()).toMatchObject({
        ready: true,
        status: 'compatibility',
        waitingForDisplay: false,
        controlling: true,
        transport: 'screenshots',
      });
      expect(h.lastControl()).toBe(true);
      expect(h.sent.filter((r) => r.op === 'start')).toHaveLength(1);

      h.viewer.dispose();
    });

    it('restores control on video streaming for the new attempt after videoKept false switch', async () => {
      const h = createWindowViewer((req) =>
        req.op === 'switchDisplay'
          ? {
              lease: req.lease,
              display: MULTI_CAPS.displays[1],
              controlling: true,
              videoKept: false,
            }
          : undefined,
      );
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'old-att');
      expect(h.lastControl()).toBe(true);

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.lastControl()).toBe(false);

      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'old-att' });
      expect(h.lastControl()).toBe(false);

      h.post({ type: 'iceConfig', epoch: 'lease-1', attemptId: 'new-att' });
      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'old-att' });
      expect(h.lastControl()).toBe(false);

      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'new-att' });
      expect(h.last()).toMatchObject({
        ready: true,
        status: 'live',
        waitingForDisplay: false,
        controlling: true,
      });
      expect(h.lastControl()).toBe(true);

      h.viewer.dispose();
    });

    it('moves the active window here, handles failure without dropping lease, and handles supersede races', async () => {
      let resolveMove: ((value: { moved: boolean }) => void) | null = null;
      let moveMode: 'ok' | 'fail' | 'defer' = 'fail';
      const h = createWindowViewer((req) => {
        if (req.op === 'moveWindowHere') {
          if (moveMode === 'fail') return { moved: false };
          if (moveMode === 'ok') return { moved: true };
          return new Promise((resolve) => {
            resolveMove = resolve;
          });
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 1 });
      expect(h.last().windowTarget).toBe('d1');

      const failedResult = await h.viewer.moveWindowHere();
      expect(failedResult).toBe('failed');
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        windowTarget: 'd1',
        moveWindowPending: false,
        error: null,
      });

      moveMode = 'ok';
      const movedResult = await h.viewer.moveWindowHere();
      expect(movedResult).toBe('moved');
      expect(h.last()).toMatchObject({
        windowTarget: null,
        moveWindowPending: false,
      });

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 2 });
      expect(h.last().windowTarget).toBe('d1');
      moveMode = 'defer';
      const pendingMove = h.viewer.moveWindowHere();
      expect(h.last().moveWindowPending).toBe(true);

      h.viewer.selectDisplay('d3');
      expect(h.last().moveWindowPending).toBe(false);
      resolveMove!({ moved: false });
      expect(await pendingMove).toBe('superseded');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last().displayId).toBe('d3');

      h.viewer.dispose();
    });

    it('supersedes an in-flight auto-follow switch when the user manually picks another display', async () => {
      let resolveFirstSwitch: ((value: unknown) => void) | null = null;
      let switchCall = 0;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') {
          switchCall++;
          if (switchCall === 1) {
            return new Promise((resolve) => {
              resolveFirstSwitch = resolve;
            });
          }
          const display = MULTI_CAPS.displays.find((d) => d.id === req.displayId)!;
          return { lease: req.lease, display, controlling: true, videoKept: true };
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      expect(h.last().controlPending).toBe(true);

      h.viewer.selectDisplay('d3');
      expect(h.last().followWindow).toBe(false);

      resolveFirstSwitch!({
        lease: 'lease-1',
        display: MULTI_CAPS.displays[1],
        controlling: true,
        videoKept: true,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2', serial: 1 },
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd3' },
      ]);
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        followWindow: false,
        controlPending: false,
        waitingForDisplay: true,
        controlling: false,
        windowTarget: null,
      });

      h.presentVideo('lease-1', 'att-d3');
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        followWindow: false,
        controlPending: false,
        waitingForDisplay: false,
        controlling: true,
        windowTarget: null,
      });

      h.viewer.dispose();
    });

    it('keeps current display interactive on DESKTOP_DISPLAY_BUSY or auto-follow null and falls back to reconnect on manual null or legacy host', async () => {
      let mode: 'busy' | 'null' = 'busy';
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') {
          if (mode === 'busy') throw deviceError('DESKTOP_DISPLAY_BUSY');
          return null;
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        windowTarget: 'd2',
        ready: true,
        controlling: true,
        error: null,
      });
      expect(h.lastControl()).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.last().windowTarget).toBeNull();

      mode = 'null';
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        windowTarget: null,
        controlling: true,
        error: null,
      });
      expect(h.sent.filter((r) => r.op === 'stop')).toHaveLength(0);

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
      expect(h.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd2',
      });
      expect(h.last().displayId).toBe('d2');
      h.viewer.dispose();
    });

    it('falls back to reconnect on legacy hosts without windowDisplay and ignores windowDisplay in handoff', async () => {
      const legacy = createWindowViewer(undefined, { windowDisplay: false });
      await vi.advanceTimersByTimeAsync(0);
      legacy.presentVideo();
      legacy.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(legacy.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);
      expect(legacy.sent.filter((r) => r.op === 'start')).toHaveLength(2);
      expect(await legacy.viewer.moveWindowHere()).toBe('failed');
      legacy.viewer.dispose();
      document.body.innerHTML = '';

      const handoffViewer = createWindowViewer(
        undefined,
        { handoffWindow: true, windowDisplay: true },
        'handoff-1',
      );
      await vi.advanceTimersByTimeAsync(0);
      handoffViewer.presentVideo();
      expect(handoffViewer.last()).toMatchObject({ ready: true, controlling: true, error: null });
      handoffViewer.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(handoffViewer.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);
      expect(handoffViewer.last().windowTarget).toBeNull();
      expect(await handoffViewer.viewer.moveWindowHere()).toBe('failed');
      handoffViewer.viewer.dispose();
    });

    it('resets windowTarget, serial tracking, and displayRevision cleanly across reconnects', async () => {
      let dropHeartbeat = false;
      const h = createWindowViewer((req) => {
        if (req.op === 'heartbeat' && dropHeartbeat) throw deviceError('DESKTOP_VIDEO_UNAVAILABLE');
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 10 });
      expect(h.last().windowTarget).toBe('d1');

      dropHeartbeat = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.last()).toMatchObject({
        status: 'reconnecting',
        windowTarget: null,
        waitingForDisplay: false,
        controlPending: false,
      });

      dropHeartbeat = false;
      h.viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-2', 'att-2');
      expect(h.currentLease()).toBe('lease-2');

      h.post({ type: 'windowDisplay', epoch: 'lease-2', id: 'd1', serial: 1 });
      expect(h.last().windowTarget).toBe('d1');

      h.viewer.dispose();
    });

    it('clears visible and remembered window hints on significant input while preserving them for Ctrl+Alt+Esc and modifiers', async () => {
      const h = createWindowViewer();
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 1 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.last().windowTarget).toBeNull();

      const switchCountAfterExpiry = h.sent.filter((r) => r.op === 'switchDisplay').length;
      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(switchCountAfterExpiry);
      expect(h.last()).toMatchObject({ displayId: 'd2', followWindow: true, windowTarget: null });

      h.viewer.selectDisplay('d1');
      await vi.advanceTimersByTimeAsync(0);
      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 2 });
      expect(h.last().windowTarget).toBe('d1');
      h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(h.last().windowTarget).toBeNull();

      const switchCountAfterPointer = h.sent.filter((r) => r.op === 'switchDisplay').length;
      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(switchCountAfterPointer);
      expect(h.last().displayId).toBe('d2');

      h.viewer.selectDisplay('d1');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 3 });
      expect(h.last().windowTarget).toBe('d2');
      h.keyboardInput.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaLeft', bubbles: true }));
      expect(h.last().windowTarget).toBe('d2');
      h.keyboardInput.dispatchEvent(
        new KeyboardEvent('keydown', { code: 'Escape', ctrlKey: true, altKey: true, bubbles: true }),
      );
      expect(h.last().windowTarget).toBe('d2');
      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 1,
        events: [
          { kind: 'key', code: 'ControlLeft', down: true },
          { kind: 'key', code: 'AltLeft', down: true },
        ],
      });
      expect(h.last().windowTarget).toBe('d2');
      h.viewer.inject([{ kind: 'key', code: 'ShiftLeft', down: true }]);
      expect(h.last().windowTarget).toBe('d2');
      h.keyboardInput.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', bubbles: true }));
      expect(h.last().windowTarget).toBeNull();

      const switchCountAfterKey = h.sent.filter((r) => r.op === 'switchDisplay').length;
      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(switchCountAfterKey);

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 4 });
      expect(h.last().windowTarget).toBe('d1');
      h.viewer.inject([{ kind: 'text', text: 'x' }]);
      expect(h.last().windowTarget).toBeNull();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 5 });
      expect(h.last().windowTarget).toBe('d1');
      h.stage.dispatchEvent(new Event('wheel', { bubbles: true }));
      expect(h.last().windowTarget).toBeNull();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 6 });
      expect(h.last().windowTarget).toBe('d1');
      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 2,
        events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
      });
      expect(h.last().windowTarget).toBeNull();

      h.viewer.dispose();
    });

    it('waits for a verified switched video frame when videoKept is true and recovers to fresh media on timeout or missing callbacks', async () => {
      const h = createWindowViewer(undefined, {}, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();
      expect(h.last()).toMatchObject({ controlling: true, waitingForDisplay: false });

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        controlling: false,
        controlPending: false,
      });
      expect(h.lastControl()).toBe(false);
      expect(h.received.filter((m) => m.type === 'control').at(-1)).toEqual({
        type: 'control',
        enabled: false,
        release: true,
      });

      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 20,
        events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
      });
      expect(h.sent.filter((r) => r.op === 'input' && r.sequence === 20)).toEqual([]);
      expect(h.received).toContainEqual({ type: 'ack', epoch: 'lease-1', sequence: 20 });

      expect(h.paintVideoFrame(0, 0)).toBe(true);
      expect(h.last()).toMatchObject({ waitingForDisplay: true, controlling: false });

      expect(h.paintVideoFrame(1440, 900)).toBe(true);
      expect(h.last()).toMatchObject({ waitingForDisplay: true, controlling: false });

      expect(h.paintVideoFrame(1920, 1080)).toBe(true);
      expect(h.last()).toMatchObject({ waitingForDisplay: false, controlling: true });
      expect(h.lastControl()).toBe(true);

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({ displayId: 'd1', waitingForDisplay: true, controlling: false });
      expect(h.paintVideoFrame(1920, 1080)).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(h.received).toContainEqual({
        type: 'videoSettings',
        width: 1440,
        height: 900,
        restore: true,
        audio: false,
      });

      h.post({ type: 'framePresented', epoch: 'lease-1', displayRevision: 3 });
      expect(h.last()).toMatchObject({
        ready: true,
        status: 'compatibility',
        waitingForDisplay: false,
        controlling: true,
      });
      h.viewer.dispose();
      document.body.innerHTML = '';

      const noRvfc = createWindowViewer(undefined, {}, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      noRvfc.presentVideo('lease-1', 'att-1', false);
      noRvfc.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(noRvfc.last()).toMatchObject({
        displayId: 'd2',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(noRvfc.received).toContainEqual({
        type: 'videoSettings',
        width: 1920,
        height: 1080,
        restore: true,
        audio: false,
      });
      noRvfc.viewer.dispose();
    });

    it('preserves the previous kept-video frame wait when a subsequent window-hint switch is refused as busy', async () => {
      let refuseNext = false;
      const h = createWindowViewer(
        (req) => {
          if (req.op === 'switchDisplay' && refuseNext) {
            throw deviceError('DESKTOP_DISPLAY_BUSY');
          }
          return undefined;
        },
        {},
        undefined,
        false,
      );
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        controlling: false,
      });

      refuseNext = true;
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd3', serial: 1 });
      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        controlling: false,
        controlPending: false,
        error: null,
      });

      expect(h.paintVideoFrame(1920, 1080)).toBe(true);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: false,
        controlling: true,
      });

      h.viewer.dispose();
    });

    it('retains manual display selection across link drop and session replacement through routeSessionPeers on windowDisplay hosts', async () => {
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
      const sent: RemoteDesktopRequest[] = [];
      const hostReceived: RemoteDesktopRequest[] = [];
      const handleHost = (request: RemoteDesktopRequest): InvokeResultPayload => {
        hostReceived.push(request);
        if (request.op === 'capabilities') return { ok: true, result: MULTI_CAPS };
        if (request.op === 'stop') {
          if (activeHostLease === request.lease) activeHostLease = null;
          return { ok: true, result: { ok: true } };
        }
        if (request.op === 'start') {
          if (activeHostLease !== null) {
            return { ok: false, error: { code: 'IPC_ERROR', message: 'DESKTOP_BUSY' } };
          }
          const display =
            MULTI_CAPS.displays.find((d) => d.id === request.displayId) ?? MULTI_CAPS.displays[0]!;
          activeHostLease = `lease-${++leaseSeq}`;
          return { ok: true, result: { lease: activeHostLease, display, controlling: true } };
        }
        if (request.op === 'switchDisplay') {
          const display =
            MULTI_CAPS.displays.find((d) => d.id === request.displayId) ?? MULTI_CAPS.displays[0]!;
          return { ok: true, result: { lease: request.lease, display, controlling: true, videoKept: false } };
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
            if (request.op === 'start') throw new DeviceLinkUnsentInvokeError();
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
      const linkedDevices = new Map<string, { accepted: LinkAcceptPayload }>([[peer, { accepted }]]);
      const ctx = {
        requireClient: () => router,
        linkedDevices,
        ensureLink: vi.fn(async (deviceId: string) => {
          linkReady = true;
          linkedDevices.set(deviceId, { accepted });
          return accepted;
        }),
        isPeerOutboundExplicitlyClosed: () => false,
        peerLinkEpochs: new Map<string, number>(),
        carrierWrappedClients: new WeakSet(),
        carrierPreSendByPayload: new WeakMap(),
        invalidatePeerLink: vi.fn(() => {
          linkReady = false;
          linkedDevices.delete(peer);
        }),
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

      await vi.advanceTimersByTimeAsync(0);
      (viewer as unknown as { message(msg: Record<string, unknown>): void }).message({
        type: 'framePresented',
        epoch: 'lease-1',
      });
      expect(activeHostLease).toBe('lease-1');

      linkReady = false;
      linkedDevices.delete(peer);
      currentSession = 'sess-2';
      activeHostLease = null;
      sent.length = 0;

      viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)).toMatchObject({
        displayId: 'd1',
        status: 'reconnecting',
        error: null,
      });

      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent.filter((r) => r.op !== 'input').map((r) => r.op)).toEqual([
        'switchDisplay',
        'capabilities',
        'start',
        'switchDisplay',
      ]);
      expect(sent.find((r) => r.op === 'start')).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-2',
        displayId: 'd2',
      });
      expect(hostReceived.some((r) => r.op === 'stop' && r.lease === 'lease-1')).toBe(false);
      expect(ctx.ensureLink).toHaveBeenCalled();
      expect(activeHostLease).toBe('lease-2');
      expect(states.at(-1)).toMatchObject({ displayId: 'd2', error: null });

      viewer.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(activeHostLease).toBeNull();
    });

    it('invalidates an in-flight moveWindowHere when a newer windowDisplay hint or local input arrives', async () => {
      let resolveMove: ((value: { moved: boolean }) => void) | null = null;
      const h = createWindowViewer((req) => {
        if (req.op === 'moveWindowHere') {
          return new Promise((resolve) => {
            resolveMove = resolve;
          });
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d1');
      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 1 });
      expect(h.last().windowTarget).toBe('d1');

      const movePromise = h.viewer.moveWindowHere();
      expect(h.last().moveWindowPending).toBe(true);

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd3', serial: 2 });
      expect(h.last()).toMatchObject({ windowTarget: 'd3', moveWindowPending: false });

      resolveMove!({ moved: true });
      expect(await movePromise).toBe('superseded');
      expect(h.last().windowTarget).toBe('d3');

      const movePromise2 = h.viewer.moveWindowHere();
      expect(h.last().moveWindowPending).toBe(true);
      h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(h.last()).toMatchObject({ windowTarget: null, moveWindowPending: false });
      resolveMove!({ moved: false });
      expect(await movePromise2).toBe('superseded');

      h.viewer.dispose();
    });

    it('preserves keyboard focus across automatic display switches without stealing focus if user moved elsewhere', async () => {
      const h = createWindowViewer();
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.keyboardInput.focus();
      expect(document.activeElement).toBe(h.keyboardInput);

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        h.received.some((m) => m.type === 'keyboard' && m.enabled === true),
      ).toBe(true);

      const externalButton = document.createElement('button');
      document.body.append(externalButton);
      h.received.length = 0;

      let resolveSwitch: ((value: unknown) => void) | null = null;
      const h2 = (() => {
        h.viewer.dispose();
        document.body.innerHTML = '';
        document.body.append(externalButton);
        return createWindowViewer((req) =>
          req.op === 'switchDisplay'
            ? new Promise((resolve) => {
                resolveSwitch = resolve;
              })
            : undefined,
        );
      })();
      await vi.advanceTimersByTimeAsync(0);
      h2.presentVideo();
      h2.keyboardInput.focus();

      h2.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      externalButton.focus();
      expect(document.activeElement).toBe(externalButton);

      resolveSwitch!({
        lease: 'lease-1',
        display: MULTI_CAPS.displays[1],
        controlling: true,
        videoKept: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        h2.received.some((m) => m.type === 'keyboard' && m.enabled === true),
      ).toBe(false);
      expect(document.activeElement).toBe(externalButton);

      h2.viewer.dispose();
    });

    it('falls back to reconnect when a manual display switch gets DESKTOP_DISPLAY_BUSY without inferring a window hint', async () => {
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') throw deviceError('DESKTOP_DISPLAY_BUSY');
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'stop')).toEqual([{ op: 'stop', lease: 'lease-1' }]);
      expect(h.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd2',
      });
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        followWindow: false,
        windowTarget: null,
        error: null,
      });

      h.presentVideo('lease-2', 'att-2');
      const switchesBefore = h.sent.filter((r) => r.op === 'switchDisplay').length;
      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(switchesBefore);
      expect(h.last()).toMatchObject({ displayId: 'd2', followWindow: true, windowTarget: null });

      h.viewer.dispose();
    });

    it('falls back to verified media instead of trusting kept video across same-aspect displays', async () => {
      const h = createWindowViewer(undefined, {}, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.paintVideoFrame(1920, 1080)).toBe(true);
      expect(h.last()).toMatchObject({ displayId: 'd2', controlling: true, waitingForDisplay: false });

      h.frameCallbacks.clear();
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd3', serial: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.frameCallbacks.size).toBe(0);
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(h.sent.filter((r) => r.op === 'start')).toHaveLength(1);
      expect(h.received).toContainEqual({
        type: 'videoSettings',
        width: 2560,
        height: 1440,
        restore: true,
        audio: false,
      });

      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'att-1' });
      h.post({ type: 'framePresented', epoch: 'lease-1', displayRevision: 1 });
      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 30,
        events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
      });
      expect(h.sent.filter((r) => r.op === 'input' && r.sequence === 30)).toEqual([]);
      expect(h.last().controlling).toBe(false);

      h.post({ type: 'iceConfig', epoch: 'lease-1', attemptId: 'att-2' });
      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'att-2' });
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        ready: true,
        status: 'live',
        waitingForDisplay: false,
        controlling: true,
      });

      h.viewer.dispose();
    });

    it('defers windowDisplay hints while hidden or waiting for a display frame and applies them on recovery', async () => {
      let nextHeartbeat: Record<string, unknown> = { controlling: true };
      const h = createWindowViewer(
        (req) => (req.op === 'heartbeat' ? nextHeartbeat : undefined),
        {},
        undefined,
        false,
      );
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.viewer.setHidden(true);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      nextHeartbeat = { controlling: true, windowDisplay: { id: 'd2', serial: 1 } };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd3', serial: 2 });
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);

      nextHeartbeat = { controlling: true };
      h.viewer.setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd3', serial: 2 },
      ]);
      expect(h.last()).toMatchObject({ displayId: 'd3', waitingForDisplay: true, controlling: false });

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 3 });
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(1);

      expect(h.paintVideoFrame(2560, 1440)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-1',
        displayId: 'd1',
        serial: 3,
      });
      expect(h.paintVideoFrame(1440, 900)).toBe(true);
      expect(h.last()).toMatchObject({ displayId: 'd1', controlling: true, waitingForDisplay: false });

      h.viewer.setFollowWindow(false);
      h.viewer.setHidden(true);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 4 });
      expect(h.last().windowTarget).toBeNull();

      h.viewer.setHidden(false);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        followWindow: false,
        windowTarget: 'd2',
      });

      h.viewer.dispose();
    });

    it('rejects kept video for near-similar aspect displays such as 1512x982 to 1440x900', async () => {
      const h = createWindowViewer(
        undefined,
        {
          displays: [
            { id: 'd1', name: 'Built-in Retina', width: 1512, height: 982 },
            { id: 'd2', name: 'Studio 16:10', width: 1440, height: 900 },
          ],
        },
        undefined,
        false,
      );
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.frameCallbacks.clear();
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);

      expect(h.frameCallbacks.size).toBe(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(h.received).toContainEqual({
        type: 'videoSettings',
        width: 1440,
        height: 900,
        restore: true,
        audio: false,
      });

      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'att-1' });
      h.post({ type: 'framePresented', epoch: 'lease-1', displayRevision: 0 });
      h.post({
        type: 'input',
        epoch: 'lease-1',
        sequence: 41,
        events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
      });
      expect(h.sent.filter((r) => r.op === 'input' && r.sequence === 41)).toEqual([]);
      expect(h.last().controlling).toBe(false);

      h.presentVideo('lease-1', 'att-2');
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        ready: true,
        waitingForDisplay: false,
        controlling: true,
      });

      h.viewer.dispose();
    });

    it('forces fresh media when chaining A->B->C switches before B paints so buffered A frames cannot unlock C', async () => {
      const h = createWindowViewer(
        undefined,
        {
          displays: [
            { id: 'd1', name: 'Main 16:9', width: 1920, height: 1080 },
            { id: 'd2', name: 'Middle 16:10', width: 1440, height: 900 },
            { id: 'd3', name: 'Third 16:9', width: 2560, height: 1440 },
          ],
        },
        undefined,
        false,
      );
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(h.frameCallbacks.size).toBe(1);

      h.frameCallbacks.clear();
      h.viewer.selectDisplay('d3');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.frameCallbacks.size).toBe(0);
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        controlling: false,
      });
      expect(h.received).toContainEqual({
        type: 'videoSettings',
        width: 2560,
        height: 1440,
        restore: true,
        audio: false,
      });

      h.presentVideo('lease-1', 'att-2');
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        ready: true,
        waitingForDisplay: false,
        controlling: true,
      });

      h.viewer.dispose();
    });

    it('keeps the kept-video frame gate across same-attempt WebRTC reconnection streaming notifications', async () => {
      const h = createWindowViewer(undefined, {}, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        controlling: false,
      });

      h.post({ type: 'reconnecting', epoch: 'lease-1', attemptId: 'att-1' });
      h.post({ type: 'streaming', epoch: 'lease-1', attemptId: 'att-1' });
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        status: 'live',
        waitingForDisplay: true,
        controlling: false,
      });

      expect(h.paintVideoFrame(1920, 1080)).toBe(true);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: false,
        controlling: true,
      });

      h.viewer.dispose();
    });

    it('discards expired deferred windowDisplay hints when returning after the host hint window', async () => {
      const h = createWindowViewer(undefined, {}, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.viewer.setHidden(true);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(5_500);

      h.viewer.setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        followWindow: true,
        windowTarget: null,
        controlling: true,
      });

      h.viewer.setFollowWindow(false);
      h.viewer.setHidden(true);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 2 });
      await vi.advanceTimersByTimeAsync(5_500);
      h.viewer.setHidden(false);
      expect(h.last().windowTarget).toBeNull();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd3', serial: 3 });
      expect(h.last().windowTarget).toBe('d3');

      h.viewer.dispose();
    });

    it('resumes on the original display then switches to the queued manual display when an in-flight auto-follow switch hits LINK_NOT_OPEN', async () => {
      let rejectSwitch: ((reason?: unknown) => void) | null = null;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay' && req.displayId === 'd2') {
          return new Promise((_resolve, reject) => {
            rejectSwitch = reject;
          });
        }
        if (req.op === 'start' && req.resume === true && req.displayId !== 'd1') {
          throw deviceError('DESKTOP_BUSY');
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      expect(h.last().controlPending).toBe(true);

      h.viewer.selectDisplay('d3');
      rejectSwitch!(deviceError('LINK_NOT_OPEN'));
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        status: 'reconnecting',
        followWindow: false,
        error: null,
      });
      expect(h.sent.filter((r) => r.op === 'start')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-2',
        displayId: 'd3',
      });
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        followWindow: false,
        error: null,
      });

      h.viewer.dispose();
    });

    it('suspends display-switch presentation timeout while hidden and resumes verification when visible', async () => {
      const h = createWindowViewer(
        (req) =>
          req.op === 'switchDisplay'
            ? {
                lease: req.lease,
                display: MULTI_CAPS.displays.find((d) => d.id === req.displayId) ?? MULTI_CAPS.displays[1],
                controlling: true,
                videoKept: false,
              }
            : undefined,
        {},
        undefined,
        false,
      );
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        ready: false,
        status: 'reconnecting',
        waitingForDisplay: true,
        error: null,
      });

      h.viewer.setHidden(true);
      await vi.advanceTimersByTimeAsync(2_000);
      const framesAfterHiddenSettled = h.sent.filter((r) => r.op === 'frame').length;
      await vi.advanceTimersByTimeAsync(68_000);
      expect(h.sent.filter((r) => r.op === 'frame')).toHaveLength(framesAfterHiddenSettled);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        error: null,
      });

      h.viewer.setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'frame').length).toBeGreaterThan(framesAfterHiddenSettled);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.last().error).toBeNull();

      h.presentVideo('lease-1', 'att-2');
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        ready: true,
        status: 'live',
        waitingForDisplay: false,
        controlling: true,
        error: null,
      });

      h.viewer.dispose();
    });

    it('validates cached window hint serial with the host on follow re-enable and stays put when rejected', async () => {
      let rejectSerialSwitch = false;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay' && req.serial !== undefined && rejectSerialSwitch) {
          return null;
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 7 });
      expect(h.last()).toMatchObject({ displayId: 'd2', followWindow: false, windowTarget: 'd1' });

      rejectSerialSwitch = true;
      h.viewer.setFollowWindow(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-1',
        displayId: 'd1',
        serial: 7,
      });
      expect(h.sent.filter((r) => r.op === 'stop')).toHaveLength(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        followWindow: true,
        windowTarget: null,
        controlling: true,
        error: null,
      });

      rejectSerialSwitch = false;
      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd3', serial: 8 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-1',
        displayId: 'd3',
        serial: 8,
      });
      expect(h.last().displayId).toBe('d3');

      h.viewer.dispose();
    });

    it('waits for explicit retry onto the latest queued manual display when a chained switch hits DESKTOP_LEASE_EXPIRED', async () => {
      let rejectSwitch: ((reason?: unknown) => void) | null = null;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay' && req.displayId === 'd2') {
          return new Promise((_resolve, reject) => {
            rejectSwitch = reject;
          });
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      h.viewer.selectDisplay('d3');
      rejectSwitch!(deviceError('DESKTOP_LEASE_EXPIRED'));
      await vi.advanceTimersByTimeAsync(0);

      expect(h.last()).toMatchObject({
        displayId: 'd1',
        followWindow: false,
        error: 'disconnected',
      });
      expect(h.sent.filter((r) => r.op === 'start')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.sent.filter((r) => r.op === 'start')).toHaveLength(1);

      h.viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      const retryStart = h.sent.filter((r) => r.op === 'start').at(-1);
      expect(retryStart).toMatchObject({
        op: 'start',
        displayId: 'd3',
      });
      expect(retryStart).not.toHaveProperty('resume');
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        followWindow: false,
        error: null,
      });

      h.viewer.dispose();
    });

    it('stops without auto-reconnecting on DESKTOP_STOPPED or DESKTOP_IDLE_TIMEOUT and resumes original display before switching on DEVICE_OFFLINE', async () => {
      const stopped = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') throw deviceError('DESKTOP_STOPPED');
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      stopped.presentVideo();
      stopped.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped.last()).toMatchObject({ displayId: 'd1', error: 'disconnected' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stopped.sent.filter((r) => r.op === 'start')).toHaveLength(1);
      stopped.viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd1',
      });
      stopped.viewer.dispose();
      document.body.innerHTML = '';

      const idle = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') throw deviceError('DESKTOP_IDLE_TIMEOUT');
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      idle.presentVideo();
      idle.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(idle.last()).toMatchObject({ displayId: 'd1', error: 'idleDisconnected' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(idle.sent.filter((r) => r.op === 'start')).toHaveLength(1);
      idle.viewer.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(idle.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd1',
      });
      idle.viewer.dispose();
      document.body.innerHTML = '';

      let failFirstSwitch = true;
      const offlineRecover = createWindowViewer((req) => {
        if (req.op === 'switchDisplay' && failFirstSwitch) {
          failFirstSwitch = false;
          throw deviceError('DEVICE_OFFLINE');
        }
        if (req.op === 'start' && req.resume === true && req.displayId !== 'd1') {
          throw deviceError('DESKTOP_BUSY');
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      offlineRecover.presentVideo();
      offlineRecover.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(offlineRecover.last()).toMatchObject({
        displayId: 'd1',
        status: 'reconnecting',
        error: null,
      });

      await vi.advanceTimersByTimeAsync(3_000);
      expect(offlineRecover.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(offlineRecover.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-2',
        displayId: 'd2',
      });
      expect(offlineRecover.last()).toMatchObject({ displayId: 'd2', error: null });
      offlineRecover.viewer.dispose();
      document.body.innerHTML = '';

      let hostStoppedWhileOffline = false;
      const offlineStopped = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') throw deviceError('DEVICE_OFFLINE');
        if (req.op === 'start' && req.resume === true && hostStoppedWhileOffline) {
          throw deviceError('DESKTOP_STOPPED');
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      offlineStopped.presentVideo();
      offlineStopped.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);

      hostStoppedWhileOffline = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(offlineStopped.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(offlineStopped.last()).toMatchObject({ displayId: 'd1', error: 'disconnected' });
      offlineStopped.viewer.dispose();
    });

    it('preserves the latest queued manual display when heartbeat fails with LINK_NOT_OPEN before switchDisplay rejects', async () => {
      let rejectSwitch: ((reason?: unknown) => void) | null = null;
      let failHeartbeat = false;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay' && req.lease === 'lease-1') {
          return new Promise((_resolve, reject) => {
            rejectSwitch = reject;
          });
        }
        if (req.op === 'heartbeat' && failHeartbeat) {
          failHeartbeat = false;
          throw deviceError('LINK_NOT_OPEN');
        }
        if (req.op === 'start' && req.resume === true && req.displayId !== 'd1') {
          throw deviceError('DESKTOP_BUSY');
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.viewer.selectDisplay('d2');
      h.viewer.selectDisplay('d3');
      failHeartbeat = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.last()).toMatchObject({
        displayId: 'd1',
        status: 'reconnecting',
        error: null,
      });

      rejectSwitch!(deviceError('LINK_NOT_OPEN'));
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.sent.filter((r) => r.op === 'start').at(-1)).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(h.sent.filter((r) => r.op === 'switchDisplay').at(-1)).toEqual({
        op: 'switchDisplay',
        lease: 'lease-2',
        displayId: 'd3',
      });
      expect(h.last()).toMatchObject({
        displayId: 'd3',
        followWindow: false,
        error: null,
      });

      h.viewer.dispose();
    });

    it('preserves paused followWindow state across dispose(false) resume so hints do not auto-switch after reconnect', async () => {
      const first = createWindowViewer();
      await vi.advanceTimersByTimeAsync(0);
      first.presentVideo();
      first.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(first.last()).toMatchObject({ displayId: 'd2', followWindow: false });

      const resume = first.viewer.dispose(false);
      expect(resume).toEqual({ displayId: 'd2', lease: 'lease-1', followWindow: false });
      document.body.innerHTML = '';

      const second = createWindowViewer(undefined, {}, undefined, true, resume!);
      await vi.advanceTimersByTimeAsync(0);
      second.presentVideo('lease-1', 'att-1');
      expect(second.last()).toMatchObject({ displayId: 'd2', followWindow: false, controlling: true });

      second.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd1', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(second.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);
      expect(second.last()).toMatchObject({
        displayId: 'd2',
        followWindow: false,
        windowTarget: 'd1',
      });

      second.viewer.dispose();
    });

    it('ignores pre-input heartbeat windowDisplay when local input occurred while the heartbeat was in flight', async () => {
      let resolveHeartbeat: ((value: unknown) => void) | null = null;
      let nextHeartbeat: Record<string, unknown> | null = null;
      const h = createWindowViewer((req) => {
        if (req.op === 'heartbeat') {
          if (nextHeartbeat !== null) return nextHeartbeat;
          return new Promise((resolve) => {
            resolveHeartbeat = resolve;
          });
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      await vi.advanceTimersByTimeAsync(3_000);
      expect(resolveHeartbeat).not.toBeNull();

      h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      resolveHeartbeat!({ controlling: true, windowDisplay: { id: 'd2', serial: 1 } });
      await vi.advanceTimersByTimeAsync(0);

      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toHaveLength(0);
      expect(h.last()).toMatchObject({ displayId: 'd1', windowTarget: null, controlling: true });

      nextHeartbeat = { controlling: true, windowDisplay: { id: 'd2', serial: 2 } };
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2', serial: 2 },
      ]);
      expect(h.last()).toMatchObject({ displayId: 'd2', controlling: true });

      h.viewer.dispose();
    });

    it('cancels keyboard focus restoration when releaseFocus arrives while waiting for a switched display frame', async () => {
      const h = createWindowViewer(undefined, {}, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo('lease-1', 'att-1');

      h.keyboardInput.focus();
      expect(document.activeElement).toBe(h.keyboardInput);
      h.received.length = 0;

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: true,
        controlling: false,
      });

      h.post({ type: 'releaseFocus', epoch: 'lease-1' });
      expect(h.paintVideoFrame(1920, 1080)).toBe(true);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        waitingForDisplay: false,
        controlling: true,
      });
      expect(h.received.some((m) => m.type === 'keyboard' && m.enabled === true)).toBe(false);

      h.viewer.dispose();
    });

    it('retries manually when a user clicks the same display as an in-flight auto-follow switch that returns null', async () => {
      let resolveAuto: ((value: unknown) => void) | null = null;
      const h = createWindowViewer((req) => {
        if (req.op === 'switchDisplay' && req.serial !== undefined) {
          return new Promise((resolve) => {
            resolveAuto = resolve;
          });
        }
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      h.presentVideo();

      h.post({ type: 'windowDisplay', epoch: 'lease-1', id: 'd2', serial: 1 });
      expect(h.last().controlPending).toBe(true);

      h.viewer.selectDisplay('d2');
      expect(h.last().followWindow).toBe(false);

      resolveAuto!(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2', serial: 1 },
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2' },
      ]);
      expect(h.last()).toMatchObject({
        displayId: 'd2',
        followWindow: false,
        controlling: true,
        error: null,
      });

      h.viewer.dispose();
    });

    it('preserves an in-flight manual display target across offline dispose(false) and switches after resuming original display', async () => {
      const first = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') return new Promise(() => {});
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      first.presentVideo();

      first.viewer.selectDisplay('d2');
      first.viewer.selectDisplay('d3');
      const resume = first.viewer.dispose(false);
      expect(resume).toEqual({
        lease: 'lease-1',
        displayId: 'd1',
        followWindow: false,
        resumeDisplayTarget: 'd3',
      });
      document.body.innerHTML = '';

      const second = createWindowViewer(
        (req) => {
          if (req.op === 'start' && req.resume === true && req.displayId !== 'd1') {
            throw deviceError('DESKTOP_BUSY');
          }
          return undefined;
        },
        {},
        undefined,
        true,
        resume!,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(second.sent.find((r) => r.op === 'start')).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(second.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd3' },
      ]);
      expect(second.last()).toMatchObject({
        displayId: 'd3',
        followWindow: false,
        error: null,
      });

      second.viewer.dispose();
    });

    it('preserves resumeDisplayTarget saved by fail() across offline dispose(false) and applies it after resume', async () => {
      const first = createWindowViewer((req) => {
        if (req.op === 'switchDisplay') throw deviceError('LINK_NOT_OPEN');
        return undefined;
      });
      await vi.advanceTimersByTimeAsync(0);
      first.presentVideo();

      first.viewer.selectDisplay('d2');
      await vi.advanceTimersByTimeAsync(0);
      expect(first.last()).toMatchObject({
        displayId: 'd1',
        status: 'reconnecting',
        followWindow: false,
        error: null,
      });

      const resume = first.viewer.dispose(false);
      expect(resume).toEqual({
        lease: 'lease-1',
        displayId: 'd1',
        followWindow: false,
        resumeDisplayTarget: 'd2',
      });
      document.body.innerHTML = '';

      const second = createWindowViewer(
        (req) => {
          if (req.op === 'start' && req.resume === true && req.displayId !== 'd1') {
            throw deviceError('DESKTOP_BUSY');
          }
          return undefined;
        },
        {},
        undefined,
        true,
        resume!,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(second.sent.find((r) => r.op === 'start')).toMatchObject({
        op: 'start',
        displayId: 'd1',
        resume: true,
      });
      expect(second.sent.filter((r) => r.op === 'switchDisplay')).toEqual([
        { op: 'switchDisplay', lease: 'lease-1', displayId: 'd2' },
      ]);
      expect(second.last()).toMatchObject({
        displayId: 'd2',
        followWindow: false,
        error: null,
      });

      second.viewer.dispose();
    });
  });

  describe('Cmd and Ctrl swap', () => {
    async function mountKeys(
      host: string | undefined,
      keys: { macKeyboard?: boolean; viewerPlatform?: string; swapCmdCtrl?: boolean },
      handoff?: string,
    ) {
      let leases = 0;
      const mounted = mountViewer(
        (request) =>
          request.op === 'capabilities'
            ? { ...CAPS, platform: host, handoffWindow: true }
            : request.op === 'start'
              ? {
                  lease: `lease-${++leases}`,
                  display: CAPS.displays[0],
                  controlling: true,
                  ...(handoff ? { window: { app: 'Chrome' } } : {}),
                }
              : request.op === 'heartbeat'
                ? { controlling: true }
                : { ok: true },
        false,
        undefined,
        undefined,
        handoff,
        keys,
      );
      const show = async () => {
        await vi.advanceTimersByTimeAsync(0);
        const internal = mounted.viewer as unknown as { message(message: Record<string, unknown>): void };
        const epoch = `lease-${leases}`;
        internal.message({ type: 'iceConfig', epoch, attemptId: epoch });
        internal.message({ type: 'streaming', epoch, attemptId: epoch });
        await vi.advanceTimersByTimeAsync(0);
        expect(mounted.last().controlling).toBe(true);
        mounted.viewer.focusKeyboard();
      };
      await show();
      const press = (type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}) =>
        document.activeElement!.dispatchEvent(
          new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...init }),
        );
      const typed = async () => {
        await vi.advanceTimersByTimeAsync(100);
        const events = mounted.sent.flatMap((request) => (request.op === 'input' ? request.events : []));
        mounted.sent.length = 0;
        return events.flatMap((event) =>
          event.kind === 'key' ? [`${event.down ? '+' : '-'}${event.code}`] : event.kind === 'release' ? ['release'] : [],
        );
      };
      await typed();
      return { ...mounted, press, typed, show };
    }

    const MAC = { macKeyboard: true, viewerPlatform: 'darwin' };

    it.each(['KeyC', 'KeyV', 'KeyX'])('sends Cmd shortcut %s from a Mac to Windows as Ctrl', async (code) => {
      const h = await mountKeys('win32', MAC);
      expect(h.last().swapCmdCtrl).toBe(true);
      h.press('keydown', 'MetaLeft', { metaKey: true });
      h.press('keydown', code, { metaKey: true });
      h.press('keyup', 'MetaLeft');
      expect(await h.typed()).toEqual(['+ControlLeft', `+${code}`, `-${code}`, '-ControlLeft']);
      h.viewer.dispose();
    });

    it.each(['KeyC', 'KeyV', 'KeyX'])('sends Ctrl shortcut %s from Windows to a Mac as Cmd', async (code) => {
      const h = await mountKeys('darwin', { viewerPlatform: 'win32' });
      h.press('keydown', 'ControlLeft', { ctrlKey: true });
      h.press('keydown', code, { ctrlKey: true });
      h.press('keyup', code, { ctrlKey: true });
      h.press('keyup', 'ControlLeft');
      expect(await h.typed()).toEqual(['+MetaLeft', `+${code}`, `-${code}`, '-MetaLeft']);
      h.viewer.dispose();
    });

    it.each(['KeyC', 'KeyV'])('sends physical keys for %s when switched off', async (code) => {
      const h = await mountKeys('win32', { ...MAC, swapCmdCtrl: false });
      expect(h.last().swapCmdCtrl).toBe(false);
      h.press('keydown', 'ControlLeft', { ctrlKey: true });
      h.press('keydown', code, { ctrlKey: true });
      h.press('keyup', code, { ctrlKey: true });
      h.press('keyup', 'ControlLeft');
      expect(await h.typed()).toEqual(['+ControlLeft', `+${code}`, `-${code}`, '-ControlLeft']);
      h.viewer.dispose();
    });

    it('lets go of a held modifier when switched, then uses the new mapping', async () => {
      const h = await mountKeys('win32', MAC);
      h.press('keydown', 'MetaLeft', { metaKey: true });
      expect(await h.typed()).toEqual(['+ControlLeft']);
      h.viewer.setSwapCmdCtrl(false);
      expect(h.last().swapCmdCtrl).toBe(false);
      h.press('keyup', 'MetaLeft');
      expect(await h.typed()).toEqual(['release']);
      h.press('keydown', 'MetaLeft', { metaKey: true });
      h.press('keyup', 'MetaLeft');
      expect(await h.typed()).toEqual(['+MetaLeft', '-MetaLeft']);
      h.viewer.dispose();
    });

    it('keeps the choice when the connection is made again', async () => {
      const h = await mountKeys('win32', MAC);
      h.viewer.setSwapCmdCtrl(false);
      h.viewer.retry();
      await h.show();
      await h.typed();
      h.press('keydown', 'MetaLeft', { metaKey: true });
      h.press('keyup', 'MetaLeft');
      expect(await h.typed()).toEqual(['+MetaLeft', '-MetaLeft']);
      h.viewer.dispose();
    });

    it('leaves injected keys, which already name remote keys, alone', async () => {
      const h = await mountKeys('win32', MAC);
      h.viewer.inject([
        { kind: 'key', code: 'MetaLeft', down: true },
        { kind: 'key', code: 'MetaLeft', down: false },
      ]);
      expect(await h.typed()).toEqual(['+MetaLeft', '-MetaLeft']);
      h.viewer.dispose();
    });

    it('applies to an input handoff', async () => {
      const h = await mountKeys('win32', MAC, 'req-1');
      expect(h.last().swapCmdCtrl).toBe(true);
      h.press('keydown', 'MetaLeft', { metaKey: true });
      h.press('keyup', 'MetaLeft');
      expect(await h.typed()).toEqual(['+ControlLeft', '-ControlLeft']);
      h.viewer.dispose();
    });

    it.each([
      ['the same system', 'darwin', 'darwin'],
      ['an unknown browser system', 'darwin', undefined],
      ['an unknown host system', undefined, 'darwin'],
    ])('does not apply to %s', async (_name, host, viewerPlatform) => {
      const h = await mountKeys(host, { viewerPlatform });
      expect(h.last().swapCmdCtrl).toBeNull();
      h.viewer.setSwapCmdCtrl(false);
      h.viewer.setSwapCmdCtrl(true);
      expect(h.last().swapCmdCtrl).toBeNull();
      h.press('keydown', 'ControlLeft', { ctrlKey: true });
      h.press('keyup', 'ControlLeft');
      expect(await h.typed()).toEqual(['+ControlLeft', '-ControlLeft']);
      h.viewer.dispose();
    });
  });
});
