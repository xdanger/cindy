import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentNetRtcPeerPort, AgentNetWebRtcOverlay } from '@cindy/agent-net/portable';
import { BrowserCoreChannel } from './browserTransport';
import type { BrowserWasmConnection } from './browserWasmEndpoint';

const DATA = 0x44;
const CONTROL = 0x43;
const encode = (text: string) => new TextEncoder().encode(text);

class FakeEvents {
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, handler: (...args: never[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler as (...args: unknown[]) => void);
    this.handlers.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }
}

class FakeConnection extends FakeEvents {
  closed = false;
  readonly remotePublicKey = new Uint8Array(32).fill(7);
  readonly close = vi.fn(() => {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', 'local');
  });
  readonly finished: number[] = [];
  private nextStream = 1;

  openStream() {
    const id = this.nextStream++;
    return {
      id,
      pendingBytes: 0,
      coreBufferedBytes: 0,
      handedOver: true,
      write: vi.fn(),
      finish: () => this.finished.push(id),
    };
  }

  stats() {
    return null;
  }

  peerClose(): void {
    this.closed = true;
    this.emit('close', 'peer');
  }
}

function setup() {
  const connection = new FakeConnection();
  const overlay = {
    attachPeer: vi.fn(),
    detachPeer: vi.fn(),
    onControl: vi.fn(),
    setRelayPreferred: vi.fn(),
    noteDirectStall: vi.fn(),
    webrtcRoute: () => null,
    isActive: () => false,
    rttMs: () => null,
  };
  const channel = new BrowserCoreChannel(
    connection as unknown as BrowserWasmConnection,
    overlay as unknown as AgentNetWebRtcOverlay,
    'desktop-1',
    () => undefined,
  );
  channel.onAdopted();
  const received: number[][] = [];
  channel.onData((bytes) => received.push([...bytes]));
  const onClose = vi.fn();
  channel.onClose(onClose);
  const inbound = new FakeEvents();
  connection.emit('stream', inbound);
  inbound.emit('data', Uint8Array.of(DATA));
  return { connection, overlay, channel, received, onClose, inbound };
}

describe('BrowserCoreChannel close', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps receiving over the attached WebRTC port for the full grace window after a graceful close', () => {
    const { connection, overlay, channel, received, onClose, inbound } = setup();
    expect(overlay.attachPeer).toHaveBeenCalledTimes(1);

    channel.close();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(connection.finished.length).toBeGreaterThanOrEqual(2);
    expect(connection.close).not.toHaveBeenCalled();
    expect(overlay.detachPeer).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_999);
    inbound.emit('data', Uint8Array.of(1, 2, 3));
    expect(received).toEqual([[1, 2, 3]]);
    expect(connection.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(overlay.detachPeer).toHaveBeenCalledTimes(1);
  });

  it('does not extend the grace window when closed gracefully again', () => {
    const { connection, channel } = setup();

    channel.close();
    vi.advanceTimersByTime(1_500);
    channel.close();
    vi.advanceTimersByTime(500);

    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it('still lets a later abort close immediately during the grace window', () => {
    const { connection, overlay, channel } = setup();

    channel.close();
    vi.advanceTimersByTime(100);
    channel.close({ drain: false });

    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(overlay.detachPeer).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it('aborts at once without a grace window', () => {
    const { connection, overlay, channel, onClose } = setup();

    channel.close({ drain: false });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(overlay.detachPeer).toHaveBeenCalledTimes(1);
  });

  it('stops steering the shared WebRTC overlay once retired', () => {
    const { connection, overlay, channel } = setup();
    const control = new FakeEvents();
    connection.emit('stream', control);
    control.emit('data', Uint8Array.of(CONTROL));
    control.emit('data', encode(`${JSON.stringify({ rtc: ['webrtc-datagram-v1'] })}\n`));
    expect(overlay.onControl).toHaveBeenCalledWith('desktop-1', expect.any(Object), expect.any(Object));

    channel.close();
    control.emit('data', encode(`${JSON.stringify({ rtc: ['webrtc-datagram-v1'] })}\n`));
    control.emit('data', encode(`${JSON.stringify({ pathPreference: 'relay' })}\n`));

    expect(overlay.onControl).toHaveBeenCalledTimes(1);
    expect(overlay.setRelayPreferred).not.toHaveBeenCalled();
    const port = overlay.attachPeer.mock.calls[0]![1] as AgentNetRtcPeerPort;
    expect(port.isRelayPreferred?.()).toBe(false);
    expect(port.isDirectPreferred?.()).toBe(false);
  });

  it('aborts without a grace window on a protocol violation', () => {
    const { connection, onClose } = setup();
    const stream = new FakeEvents();
    connection.emit('stream', stream);

    stream.emit('data', Uint8Array.of(0x99, 1));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it('drops the pending grace timer when the peer closes first', () => {
    const { connection, overlay, channel } = setup();

    channel.close();
    connection.peerClose();
    expect(overlay.detachPeer).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    channel.close({ drain: false });
    expect(connection.close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forwards directStalled to the WebRTC overlay only while adopted and open', () => {
    const unadoptedConnection = new FakeConnection();
    const unadoptedOverlay = {
      attachPeer: vi.fn(),
      detachPeer: vi.fn(),
      onControl: vi.fn(),
      setRelayPreferred: vi.fn(),
      noteDirectStall: vi.fn(),
      webrtcRoute: () => null,
      isActive: () => false,
      rttMs: () => null,
    };
    const unadoptedChannel = new BrowserCoreChannel(
      unadoptedConnection as unknown as BrowserWasmConnection,
      unadoptedOverlay as unknown as AgentNetWebRtcOverlay,
      'desktop-unadopted',
      () => undefined,
    );
    unadoptedChannel.directStalled();
    expect(unadoptedOverlay.noteDirectStall).not.toHaveBeenCalled();

    const { overlay, channel } = setup();
    channel.directStalled();
    expect(overlay.noteDirectStall).toHaveBeenCalledTimes(1);
    expect(overlay.noteDirectStall).toHaveBeenCalledWith('desktop-1');

    channel.close();
    channel.directStalled();
    expect(overlay.noteDirectStall).toHaveBeenCalledTimes(1);
  });
});
