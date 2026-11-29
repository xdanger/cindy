/**
 * Browser-native WebAssembly host driver for `packages/agent-net-core/prebuilt/core.wasm`.
 *
 * Implements the exact same `host` import ABI as `packages/agent-net-core/wasm/node.mts`,
 * using synchronous audited `@noble/*` primitives (X25519, AES-256-GCM, SHA-256, HMAC-SHA256)
 * and Link-only datagram channels (relayed over WebSocket; browsers have no raw UDP sockets).
 */
import { decodeUtf8, utf8 } from '@cindy/agent-net/portable';
import {
  aes256GcmOpen,
  aes256GcmSeal,
  hmacSha256Bytes,
  randomBytes,
  sha256Bytes,
  x25519GenerateKeyPair,
  x25519PublicKey,
  x25519SharedSecret,
} from './browserCrypto';

const PUBLIC_KEY_LEN = 32;
const IO_LEN = 65_536;
const ADDR_LEN = 24;
const LINK_FAMILY = 0x4c;
const FINISHED_FLAG = 4_294_967_296;
const STATE_EXISTS = 1;
const STATE_ESTABLISHED = 2;
const STATE_DEAD = 4;
const STATE_UNACKED = 8;
const STATE_PEER_CLOSED = 16;
const PRIORITY_LEVELS = 8;
const TIMER_GRANULARITY_US = 4_000;

export type Priority = 'interactive' | 'normal' | 'background';
const PRIORITY_CODE: Record<Priority, number> = { interactive: 0, normal: 1, background: 2 };

export interface LinkAddress {
  link: number;
}

export interface BrowserEndpointOptions {
  /** 32-byte X25519 private key */
  identity: Uint8Array;
  prologue: Uint8Array | string;
  module: WebAssembly.Module;
  maxPacketSize?: number;
  sendPacketSize?: number;
  recovery?: 'auto' | 'lean' | 'fast';
  bandwidthShare?: 'full' | 'fair';
  accept?: {
    payload?: Uint8Array;
    admit: (peer: { publicKey: Uint8Array; payload: Uint8Array; from: LinkAddress }) => boolean;
  };
}

export interface BrowserConnectionStats {
  srttUs: number;
  minRttUs: number;
  bandwidth: number;
  packetsSent: number;
  packetsReceived: number;
  wireBytesSent: number;
  wireBytesReceived: number;
  retransmittedSegments: number;
  handshakeRttUs: number;
}

interface WasmExports {
  memory: WebAssembly.Memory;
  io_ptr(): number;
  addr_ptr(): number;
  init(maxPacketSize: number, sendPacketSize: number, recovery: number, share: number): number;
  listen(prologueLen: number, payloadLen: number): number;
  connect(now: number, prologueLen: number, payloadLen: number): number;
  datagram(now: number, len: number): void;
  transmit(now: number): number;
  tick(now: number): void;
  next_wake(): number;
  fine_timer(granularity: number): number;
  accept(): number;
  close(id: number): number;
  conn_state(id: number): number;
  conn_remote_static(id: number): number;
  conn_peer(id: number): number;
  conn_open_stream(id: number, priority: number): number;
  conn_open_stream_level?(id: number, level: number): number;
  conn_send(id: number, now: number, stream: number, len: number): number;
  conn_stream_buffered?(id: number, stream: number): number;
  conn_finish(id: number, stream: number): number;
  conn_abandon?(id: number, stream: number): number;
  conn_recv(id: number, now: number, stream: number): number;
  conn_poll_event(id: number): number;
  conn_stats(id: number): number;
}

class TinyEvents {
  private map = new Map<string, Set<(...args: unknown[]) => void>>();

  on(event: string, fn: (...args: any[]) => void): this {
    let set = this.map.get(event);
    if (!set) {
      set = new Set();
      this.map.set(event, set);
    }
    set.add(fn);
    return this;
  }

  once(event: string, fn: (...args: any[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      fn(...args);
    };
    return this.on(event, wrapped);
  }

  off(event: string, fn: (...args: any[]) => void): this {
    this.map.get(event)?.delete(fn);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.map.get(event);
    if (!set) return;
    for (const fn of [...set]) fn(...args);
  }
}

function encodeLinkAddress(view: Uint8Array, linkId: number, cost: number): void {
  view.fill(0);
  view[0] = LINK_FAMILY;
  view[1] = cost;
  new DataView(view.buffer, view.byteOffset).setUint32(4, linkId >>> 0, true);
}

function decodeLinkAddress(view: Uint8Array): LinkAddress | null {
  if (view[0] !== LINK_FAMILY) return null;
  return { link: new DataView(view.buffer, view.byteOffset).getUint32(4, true) };
}

export class BrowserSendStream {
  private readonly queue: Uint8Array[] = [];
  private queued = 0;
  private finishing = false;
  private finished = false;
  private abandoned = false;

  constructor(
    private readonly connection: BrowserWasmConnection,
    readonly id: number,
  ) {}

  get pendingBytes(): number {
    return this.queued;
  }

  get coreBufferedBytes(): number {
    if (this.connection.closed) return 0;
    return this.connection.endpoint.call((core) =>
      core.conn_stream_buffered ? Math.max(0, core.conn_stream_buffered(this.connection.id, this.id)) : 0,
    );
  }

  get handedOver(): boolean {
    return this.queued === 0 && (!this.finishing || this.finished);
  }

  write(data: Uint8Array): void {
    if (this.finishing) throw new Error('stream finished');
    if (data.length === 0) return;
    this.queue.push(data);
    this.queued += data.length;
    this.connection.endpoint.schedule();
  }

  finish(): void {
    this.finishing = true;
    this.connection.endpoint.schedule();
  }

  abandon(): number | null {
    if (this.connection.closed || this.abandoned) return null;
    const dropped = this.connection.endpoint.call((core) =>
      core.conn_abandon ? core.conn_abandon(this.connection.id, this.id) : -3,
    );
    const local = this.queued;
    if (dropped === -3 || (dropped < 0 && local === 0)) return null;
    this.abandoned = true;
    this.queue.length = 0;
    this.queued = 0;
    this.finishing = true;
    this.finished = true;
    this.connection.sendStreams.delete(this.id);
    this.connection.endpoint.schedule();
    return Math.max(0, dropped) + local;
  }

  drain(core: WasmExports, io: () => Uint8Array, now: number): boolean {
    let moved = false;
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      const chunk = head.subarray(0, Math.min(head.length, IO_LEN));
      io().set(chunk);
      const accepted = core.conn_send(this.connection.id, now, this.id, chunk.length);
      if (accepted <= 0) break;
      moved = true;
      this.queued -= accepted;
      if (accepted < head.length) this.queue[0] = head.subarray(accepted);
      else this.queue.shift();
      if (accepted < chunk.length) break;
    }
    if (this.queue.length === 0 && this.finishing && !this.finished) {
      this.finished = core.conn_finish(this.connection.id, this.id) === 1;
    }
    if (this.finished && this.queue.length === 0) {
      this.connection.sendStreams.delete(this.id);
    }
    return moved;
  }
}

export class BrowserRecvStream extends TinyEvents {
  constructor(readonly id: number) {
    super();
  }
}

export type CloseReason = 'local' | 'peer' | 'dead' | 'endpoint';

export class BrowserWasmConnection extends TinyEvents {
  established = false;
  closed = false;
  readonly sendStreams = new Map<number, BrowserSendStream>();
  readonly recvStreams = new Map<number, BrowserRecvStream>();

  constructor(
    readonly endpoint: BrowserWasmEndpoint,
    readonly id: number,
    readonly initiator: boolean,
    readonly remotePublicKey: Uint8Array,
  ) {
    super();
  }

  openStream(priority: Priority | number = 'normal'): BrowserSendStream {
    const id =
      this.endpoint.call((core) => {
        if (typeof priority === 'string') return core.conn_open_stream(this.id, PRIORITY_CODE[priority]);
        if (!core.conn_open_stream_level || !Number.isInteger(priority) || priority < 0 || priority >= PRIORITY_LEVELS) {
          return 0;
        }
        return core.conn_open_stream_level(this.id, priority);
      }) >>> 0;
    if (id === 0) throw new Error('cannot open stream');
    const stream = new BrowserSendStream(this, id);
    this.sendStreams.set(id, stream);
    return stream;
  }

  get drained(): boolean {
    if (this.closed) return true;
    if ([...this.sendStreams.values()].some((s) => !s.handedOver)) return false;
    return (this.endpoint.call((core) => core.conn_state(this.id)) & STATE_UNACKED) === 0;
  }

  close(): void {
    this.endpoint.closeConnection(this, 'local');
  }

  async closeWhenDrained(timeoutMs = 2_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!this.closed && !this.drained && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    this.close();
  }

  stats(): BrowserConnectionStats | null {
    if (this.closed) return null;
    return this.endpoint.call((core, io) => {
      const count = core.conn_stats(this.id);
      if (count < 0) return null;
      const view = io();
      const v = new Float64Array(view.buffer.slice(view.byteOffset, view.byteOffset + count * 8));
      return {
        srttUs: v[0] ?? 0,
        minRttUs: v[1] ?? 0,
        bandwidth: v[2] ?? 0,
        packetsSent: v[3] ?? 0,
        packetsReceived: v[4] ?? 0,
        wireBytesSent: v[5] ?? 0,
        wireBytesReceived: v[6] ?? 0,
        retransmittedSegments: v[7] ?? 0,
        handshakeRttUs: v[8] ?? 0,
      };
    });
  }
}

export class BrowserWasmLink {
  closed = false;

  constructor(
    private readonly endpoint: BrowserWasmEndpoint,
    readonly id: number,
    readonly cost: number,
    private readonly sendDatagram: (datagram: Uint8Array) => void,
  ) {}

  get address(): LinkAddress {
    return { link: this.id };
  }

  deliver(datagram: Uint8Array): void {
    if (!this.closed) this.endpoint.receiveLink(this, datagram);
  }

  send(datagram: Uint8Array): void {
    if (!this.closed) this.sendDatagram(datagram);
  }

  close(): void {
    this.closed = true;
  }
}

export class BrowserWasmEndpoint extends TinyEvents {
  private readonly core: WasmExports;
  private readonly connections = new Map<number, BrowserWasmConnection>();
  private readonly epoch = performance.now();
  private readonly ephemerals = new Map<number, Uint8Array>();
  private readonly keys = new Map<number, Uint8Array>();
  private readonly links = new Map<number, BrowserWasmLink>();
  private nextLink = 1;
  private nextHandle = 1;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private microScheduled = false;
  private busy = false;
  private broken: Error | null = null;
  private panicMessage = '';
  private readonly ioOffset: number;
  private readonly addrOffset: number;
  readonly publicKey: Uint8Array;

  constructor(private readonly options: BrowserEndpointOptions) {
    super();
    this.publicKey = x25519PublicKey(options.identity);
    const instance = new WebAssembly.Instance(options.module, { host: this.hostImports() });
    this.core = instance.exports as unknown as WasmExports;
    this.ioOffset = this.core.io_ptr();
    this.addrOffset = this.core.addr_ptr();
    this.start();
  }

  now(): number {
    return Math.floor((performance.now() - this.epoch) * 1000);
  }

  createLink(send: (datagram: Uint8Array) => void, cost = 1): BrowserWasmLink {
    const link = new BrowserWasmLink(this, this.nextLink++, cost, send);
    this.links.set(link.id, link);
    return link;
  }

  connect(remotePublicKey: Uint8Array, peer: LinkAddress, payload: Uint8Array = new Uint8Array()): BrowserWasmConnection {
    const prologue = this.prologueBytes();
    const id =
      this.call((core, io, addr) => {
        const view = io();
        view.set(remotePublicKey.subarray(0, PUBLIC_KEY_LEN));
        view.set(prologue, PUBLIC_KEY_LEN);
        view.set(payload, PUBLIC_KEY_LEN + prologue.length);
        const link = this.links.get(peer.link);
        encodeLinkAddress(addr(), peer.link, link?.cost ?? 1);
        return core.connect(this.now(), prologue.length, payload.length);
      }) >>> 0;
    if (id === 0) throw new Error('handshake could not start');
    const connection = new BrowserWasmConnection(this, id, true, new Uint8Array(remotePublicKey));
    this.connections.set(id, connection);
    this.schedule();
    return connection;
  }

  receiveLink(link: BrowserWasmLink, datagram: Uint8Array): void {
    if (this.broken || datagram.length > IO_LEN || this.links.get(link.id) !== link) return;
    try {
      const now = this.now();
      this.call((core, io, addr) => {
        io().set(datagram);
        encodeLinkAddress(addr(), link.id, link.cost);
        core.datagram(now, datagram.length);
      });
    } catch (error) {
      this.fail(error);
      return;
    }
    this.schedule();
  }

  close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.microScheduled = false;
    for (const connection of [...this.connections.values()]) {
      this.closeConnection(connection, 'endpoint');
    }
    if (!this.broken) this.flush(this.now());
    this.broken ??= new Error('endpoint closed');
    for (const link of this.links.values()) link.close();
    this.links.clear();
    this.keys.clear();
    this.ephemerals.clear();
    return Promise.resolve();
  }

  schedule(): void {
    if (this.microScheduled || this.broken) return;
    this.microScheduled = true;
    queueMicrotask(() => {
      this.microScheduled = false;
      this.pump();
    });
  }

  closeConnection(connection: BrowserWasmConnection, reason: CloseReason): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection.id);
    if (!this.broken) {
      this.call((core) => core.close(connection.id));
      this.schedule();
    }
    connection.emit('close', reason);
  }

  call<T>(run: (core: WasmExports, io: () => Uint8Array, addr: () => Uint8Array) => T): T {
    if (this.broken) throw this.broken;
    if (this.busy) throw new Error('agent-net endpoint re-entered from callback');
    this.busy = true;
    try {
      return run(this.core, this.io, this.addr);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        const wrapped = new Error(`agent-net core trapped: ${this.panicMessage || error.message}`);
        this.busy = false;
        this.fail(wrapped);
        throw wrapped;
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private readonly io = () => new Uint8Array(this.core.memory.buffer, this.ioOffset, IO_LEN);
  private readonly addr = () => new Uint8Array(this.core.memory.buffer, this.addrOffset, ADDR_LEN);

  private prologueBytes(): Uint8Array {
    return typeof this.options.prologue === 'string' ? utf8(this.options.prologue) : this.options.prologue;
  }

  private start(): void {
    const { maxPacketSize = 1400, recovery = 'auto', bandwidthShare = 'full', accept } = this.options;
    const sendPacketSize = Math.min(this.options.sendPacketSize ?? maxPacketSize, maxPacketSize);
    const recoveryCode = { auto: 0, lean: 1, fast: 2 }[recovery];
    const shareCode = { full: 0, fair: 1 }[bandwidthShare];
    this.call((core, io) => {
      io().set(this.publicKey);
      if (core.init(maxPacketSize, sendPacketSize, recoveryCode, shareCode) !== 0) {
        throw new Error('invalid endpoint options');
      }
      if (!accept) return;
      const prologue = this.prologueBytes();
      const payload = accept.payload ?? new Uint8Array();
      io().set(prologue);
      io().set(payload, prologue.length);
      core.listen(prologue.length, payload.length);
    });
  }

  private pump(): void {
    if (this.broken) return;
    try {
      const now = this.now();
      this.call((core) => core.tick(now));
      for (;;) {
        const id = this.call((core) => core.accept()) >>> 0;
        if (id === 0) break;
        const key = this.call((core, io) =>
          core.conn_remote_static(id) === PUBLIC_KEY_LEN ? io().slice(0, PUBLIC_KEY_LEN) : null,
        );
        if (!key) continue;
        const connection = new BrowserWasmConnection(this, id, false, key);
        this.connections.set(id, connection);
        this.emit('connection', connection);
      }
      for (const connection of [...this.connections.values()]) this.service(connection, now);
      this.flush(now);
      this.armTimer();
    } catch (error) {
      this.fail(error);
    }
  }

  private service(connection: BrowserWasmConnection, now: number): void {
    for (let rounds = 0; !connection.closed; rounds += 1) {
      const state = this.call((core) => core.conn_state(connection.id));
      if ((state & STATE_EXISTS) === 0 || (state & STATE_DEAD) !== 0) {
        this.closeConnection(connection, (state & STATE_PEER_CLOSED) !== 0 ? 'peer' : 'dead');
        return;
      }
      if (!connection.established && (state & STATE_ESTABLISHED) !== 0) {
        connection.established = true;
        connection.emit('established');
        continue;
      }
      let progressed = false;
      for (;;) {
        const event = this.call((core) => core.conn_poll_event(connection.id));
        if (event < 0) break;
        progressed = true;
        if (event >= FINISHED_FLAG) {
          const id = event - FINISHED_FLAG;
          const stream = connection.recvStreams.get(id);
          connection.recvStreams.delete(id);
          stream?.emit('end');
        } else if (!connection.recvStreams.has(event)) {
          const stream = new BrowserRecvStream(event);
          connection.recvStreams.set(event, stream);
          connection.emit('stream', stream);
        }
      }
      for (const id of [0, ...connection.recvStreams.keys()]) {
        for (;;) {
          if (connection.closed) return;
          const data = this.call((core, io) => {
            const len = core.conn_recv(connection.id, now, id);
            return len > 0 ? io().slice(0, len) : null;
          });
          if (!data) break;
          progressed = true;
          if (id === 0) connection.emit('data', data);
          else connection.recvStreams.get(id)?.emit('data', data);
        }
      }
      let drained = false;
      for (const stream of connection.sendStreams.values()) {
        if (connection.closed) return;
        if (this.call((core, io) => stream.drain(core, io, now))) drained = true;
      }
      if (drained) {
        progressed = true;
        connection.emit('drain');
      }
      if (!progressed || rounds > 64) return;
    }
  }

  private flush(now: number): void {
    for (;;) {
      const packet = this.call((core, io, addr) => {
        const len = core.transmit(now);
        return len < 0 ? null : { data: io().slice(0, len), to: decodeLinkAddress(addr()) };
      });
      if (!packet) return;
      if (packet.to) {
        this.links.get(packet.to.link)?.send(packet.data);
      }
    }
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const at = this.call((core) => core.next_wake());
    if (at < 0) return;
    const delayUs = at - this.now();
    if (delayUs <= 0) {
      this.schedule();
      return;
    }
    const ms = Math.max(1, Math.ceil(delayUs / 1000));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, delayUs < TIMER_GRANULARITY_US ? 1 : ms);
  }

  private fail(error: unknown): void {
    if (this.broken) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    this.broken = failure;
    void this.close();
    this.emit('error', failure);
  }

  private hostImports(): Record<string, (...args: number[]) => number | void> {
    const memory = () => new Uint8Array(this.core.memory.buffer);
    const bytes = (ptr: number, len: number) => new Uint8Array(this.core.memory.buffer, ptr, len);
    const nonceOf = (high: number, low: number) => {
      const nonce = new Uint8Array(12);
      const dv = new DataView(nonce.buffer);
      dv.setUint32(4, high >>> 0, false);
      dv.setUint32(8, low >>> 0, false);
      return nonce;
    };
    const handle = () => this.nextHandle++;
    const keyOf = (id: number) => {
      const key = this.keys.get(id);
      if (!key) throw new Error(`unknown key ${id}`);
      return key;
    };

    return {
      random: (ptr, len) => {
        memory().set(randomBytes(len), ptr);
      },
      panic: (ptr, len) => {
        this.panicMessage = decodeUtf8(bytes(ptr, len));
      },
      ephemeral_new: (publicOut) => {
        const { privateKey, publicKey } = x25519GenerateKeyPair();
        memory().set(publicKey, publicOut);
        const id = handle();
        this.ephemerals.set(id, privateKey);
        return id;
      },
      ephemeral_drop: (id) => {
        this.ephemerals.get(id)?.fill(0);
        this.ephemerals.delete(id);
      },
      dh_static: (peer, out) => {
        const shared = x25519SharedSecret(this.options.identity, bytes(peer, PUBLIC_KEY_LEN).slice());
        if (!shared) return 0;
        memory().set(shared, out);
        return 1;
      },
      dh_ephemeral: (id, peer, out) => {
        const secret = this.ephemerals.get(id);
        if (!secret) return 0;
        const shared = x25519SharedSecret(secret, bytes(peer, PUBLIC_KEY_LEN).slice());
        if (!shared) return 0;
        memory().set(shared, out);
        return 1;
      },
      sha256: (ptr, len, out) => {
        memory().set(sha256Bytes(bytes(ptr, len).slice()), out);
      },
      hmac_sha256: (key, ptr, len, out) => {
        memory().set(hmacSha256Bytes(bytes(key, 32).slice(), bytes(ptr, len).slice()), out);
      },
      key_new: (ptr) => {
        const id = handle();
        this.keys.set(id, bytes(ptr, 32).slice());
        return id;
      },
      key_drop: (id) => {
        this.keys.get(id)?.fill(0);
        this.keys.delete(id);
      },
      seal: (id, high, low, ad, adLen, buffer, len, tagOut) => {
        const aad = bytes(ad, adLen).slice();
        const plain = bytes(buffer, len).slice();
        const { ciphertext, tag } = aes256GcmSeal(keyOf(id), nonceOf(high, low), aad, plain);
        memory().set(ciphertext, buffer);
        memory().set(tag, tagOut);
      },
      open: (id, high, low, ad, adLen, buffer, len, tagPtr) => {
        const aad = bytes(ad, adLen).slice();
        const cipher = bytes(buffer, len).slice();
        const tag = bytes(tagPtr, 16).slice();
        const opened = aes256GcmOpen(keyOf(id), nonceOf(high, low), aad, cipher, tag);
        if (!opened) return 0;
        memory().set(opened, buffer);
        return 1;
      },
      admit: (remote, payload, payloadLen, address) => {
        const admit = this.options.accept?.admit;
        if (!admit) return 0;
        try {
          const from = decodeLinkAddress(bytes(address, ADDR_LEN).slice());
          if (!from) return 0;
          return admit({
            publicKey: bytes(remote, PUBLIC_KEY_LEN).slice(),
            payload: bytes(payload, payloadLen).slice(),
            from,
          })
            ? 1
            : 0;
        } catch {
          return 0;
        }
      },
    };
  }
}
