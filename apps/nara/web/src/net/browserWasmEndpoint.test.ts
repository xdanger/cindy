import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { identityFromSeed } from '../../../../../packages/agent-net-relay/src/identity.ts';
import { createCoreTransport } from '../../../../../packages/agent-net/src/transport.ts';
import { AGENT_NET_SESSION_V2 } from '../../../../../packages/agent-net/src/types.ts';
import {
  toBase64Url,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type PeerChannel,
  type SocketUplink,
} from '@cindy/agent-net/portable';
import {
  browserTransferCodec,
  deriveIdentityFromSeed,
  randomBytes,
  x25519GenerateKeyPair,
} from './browserCrypto';
import { createBrowserCoreTransport } from './browserTransport';
import { BrowserWasmEndpoint, type BrowserRecvStream, type BrowserWasmConnection } from './browserWasmEndpoint';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_WASM_PATH = path.resolve(__dirname, '../../../../../packages/agent-net-core/prebuilt/core.wasm');

describe('Browser WASM E2EE Agent-Net runtime', () => {
  it('derives identical Ed25519 signingKey and X25519 transportKey as Node identityFromSeed', () => {
    const seed = toBase64Url(randomBytes(32));
    const context = 'nara-interop-test-slot';
    const deviceId = 'web-device-interop-1';

    const nodeId = identityFromSeed(context, seed, deviceId);
    const browserId = deriveIdentityFromSeed(context, seed, deviceId);

    expect(browserId.signingKey).toBe(nodeId.signingKey);
    expect(browserId.transportKey).toBe(nodeId.transportKey);
  });

  it('completes a real Noise handshake and encrypted stream transfer over core.wasm', async () => {
    const wasmBytes = fs.readFileSync(CORE_WASM_PATH);
    const module = await WebAssembly.compile(wasmBytes);

    const aliceKeys = x25519GenerateKeyPair();
    const bobKeys = x25519GenerateKeyPair();

    const prologue = 'cindy/agent-net/device-link/2';
    const alice = new BrowserWasmEndpoint({
      identity: aliceKeys.privateKey,
      prologue,
      module,
      accept: { admit: () => true },
    });
    const bob = new BrowserWasmEndpoint({
      identity: bobKeys.privateKey,
      prologue,
      module,
      accept: { admit: () => true },
    });

    // Wire two virtual links to each other asynchronously
    let aliceToBob!: ReturnType<BrowserWasmEndpoint['createLink']>;
    let bobToAlice!: ReturnType<BrowserWasmEndpoint['createLink']>;
    aliceToBob = alice.createLink((datagram) => {
      queueMicrotask(() => bobToAlice.deliver(datagram.slice()));
    }, 1);
    bobToAlice = bob.createLink((datagram) => {
      queueMicrotask(() => aliceToBob.deliver(datagram.slice()));
    }, 1);

    const received = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for encrypted stream')), 5_000);
      bob.on('connection', (conn: BrowserWasmConnection) => {
        conn.on('stream', (stream: BrowserRecvStream) => {
          const chunks: Uint8Array[] = [];
          stream.on('data', (data: Uint8Array) => chunks.push(data));
          stream.on('end', () => {
            clearTimeout(timer);
            const total = chunks.reduce((acc, c) => acc + c.length, 0);
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.length;
            }
            resolve(new TextDecoder().decode(merged));
          });
        });
      });
    });

    const conn = alice.connect(bob.publicKey, aliceToBob.address);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('handshake timed out')), 5_000);
      conn.once('established', () => {
        clearTimeout(timer);
        resolve();
      });
      conn.once('close', (reason: string) => {
        clearTimeout(timer);
        reject(new Error(`connection closed: ${reason}`));
      });
    });

    const stream = conn.openStream('normal');
    const payload = 'Hello from runcindy.com Browser WASM E2EE! 你好 Cindy';
    stream.write(new TextEncoder().encode(payload));
    stream.finish();

    await expect(received).resolves.toBe(payload);

    await alice.close();
    await bob.close();
  });

  it('roundtrips gzip and raw deflate transfer codecs with bounds', () => {
    const sample = JSON.stringify({ hello: 'runcindy', items: Array.from({ length: 40 }, (_, i) => i) });
    const gz = browserTransferCodec.gzipBase64!(sample);
    expect(browserTransferCodec.gunzipBase64!(gz, 10_000)).toBe(sample);

    const dict = '{"type":"event","sessionId":"';
    const def = browserTransferCodec.deflateRawBase64!(sample, dict);
    expect(browserTransferCodec.inflateRawBase64!(def, 10_000, dict)).toBe(sample);
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 `createBrowserCoreTransport`（Nara）与真实 `createCoreTransport`（Desktop）
  //   经 `core.wasm` 握手后互相 `declareSessions(['presence-v1', AGENT_NET_SESSION_V2])`，
  //   双端触发 `onSessionCapable`、识别 `presence-v1` 与 `agent-net-session-v2`，并通过三条会话通道及
  //   v2 正文流双向收发完整字节。
  // - Bug／规则依据：生产 2026-12-03 `SYNC_TIMEOUT`（`d402185cd1`, `fb91c61fd2abfa03`）根因之一：
  //   `browserTransport.ts` 本地写错 `AGENT_NET_SESSION_V1/V2` 与流类型字节，导致与 Desktop 永不激活
  //   Agent-Net 会话且每次建链空等 4s `RELAY_SESSION_GRACE_MAX_MS`。
  // - 现有覆盖缺口：此前仅测试裸 `BrowserWasmEndpoint` 原始流，未验证 `BrowserCoreChannel` 与真实
  //   `CoreChannel` 的会话协商、通道字节与 v2 正文流互通。
  // - 最小失败输入：双端各呼叫 `declareSessions(['presence-v1', AGENT_NET_SESSION_V2])`，等待 `onSessionCapable`
  //   并双向发送 `control`/`normal`/`background` 帧与 72 KiB 正文流。
  // - tier：unit（进程内内存转发 `SocketUplink`，无真实网络或子进程，耗时 <1s）。
  it(
    'negotiates Agent-Net session v1/v2 and exchanges lane + body streams with Node CoreTransport',
    async () => {
      const wasmBytes = fs.readFileSync(CORE_WASM_PATH);
      const coreModule = await WebAssembly.compile(wasmBytes);
      const browserKeys = x25519GenerateKeyPair();

      const browserDeviceId = 'nara-web-1';
      const desktopDeviceId = 'desktop-host-1';

      let onBrowserDatagram: ((deviceId: string, data: Uint8Array) => void) | null = null;
      let onDesktopDatagram: ((deviceId: string, data: Uint8Array) => void) | null = null;

      const makeUplink = (
        selfId: string,
        deliverToPeer: (fromId: string, data: Uint8Array) => void,
        register: (fn: (deviceId: string, data: Uint8Array) => void) => void,
      ): SocketUplink => ({
        kind: 'agent-net',
        devices: [],
        send: (_targetDeviceId, data) => {
          const copy = data.slice();
          queueMicrotask(() => deliverToPeer(selfId, copy));
        },
        presence: () => undefined,
        onDatagram: (receive) => register(receive),
        on: () => undefined,
        once: () => undefined,
        close: () => undefined,
      });

      const browserUplink = makeUplink(
        browserDeviceId,
        (fromId, data) => onDesktopDatagram?.(fromId, data),
        (fn) => {
          onBrowserDatagram = fn;
        },
      );
      const desktopUplink = makeUplink(
        desktopDeviceId,
        (fromId, data) => onBrowserDatagram?.(fromId, data),
        (fn) => {
          onDesktopDatagram = fn;
        },
      );

      let resolveIncomingDesktop!: (ch: PeerChannel) => void;
      const incomingDesktop = new Promise<PeerChannel>((resolve) => {
        resolveIncomingDesktop = resolve;
      });

      let browserTransportId = '';
      const desktopTransport = await createCoreTransport({
        udp: false,
        module: coreModule,
        relay: { deviceId: desktopDeviceId, uplink: desktopUplink },
        admit: () => true,
        relayIdOf: (id) => (id === browserTransportId ? browserDeviceId : undefined),
        onIncoming: (ch) => resolveIncomingDesktop(ch),
      });
      onTestFinished(async () => {
        await desktopTransport.close();
      });

      const browserTransport = await createBrowserCoreTransport({
        transportPrivateKey: browserKeys.privateKey,
        coreModule,
        relay: { deviceId: browserDeviceId, uplink: browserUplink },
        admit: () => true,
        relayIdOf: (id) => (id === desktopTransport.id ? desktopDeviceId : undefined),
        onIncoming: () => undefined,
      });
      onTestFinished(async () => {
        await browserTransport.close();
      });
      browserTransportId = browserTransport.id;

      const [browserChannel, desktopChannel] = await Promise.all([
        browserTransport.connect({
          id: desktopTransport.id,
          dial: { relayId: desktopDeviceId },
        }),
        incomingDesktop,
      ]);
      onTestFinished(() => {
        browserChannel.close({ drain: false });
        desktopChannel.close({ drain: false });
      });

      const waitSessionCapable = (ch: PeerChannel) =>
        new Promise<void>((resolve) => {
          ch.onSessionCapable!(() => resolve());
        });

      const browserCapable = waitSessionCapable(browserChannel);
      const desktopCapable = waitSessionCapable(desktopChannel);

      browserChannel.declareSessions!(['presence-v1', AGENT_NET_SESSION_V2]);
      desktopChannel.declareSessions!(['presence-v1', AGENT_NET_SESSION_V2]);

      await Promise.all([browserCapable, desktopCapable]);

      expect(browserChannel.sessionFeatures!()).toContain('presence-v1');
      expect(browserChannel.sessionFeatures!()).toContain(AGENT_NET_SESSION_V2);
      expect(desktopChannel.sessionFeatures!()).toContain('presence-v1');
      expect(desktopChannel.sessionFeatures!()).toContain(AGENT_NET_SESSION_V2);

      const browserWire = browserChannel.sessionWire!();
      const desktopWire = desktopChannel.sessionWire!();
      expect(browserWire).not.toBeNull();
      expect(desktopWire).not.toBeNull();

      // Verify all three session lanes (`control`, `normal`, `background`) bidirectionally.
      const lanes = ['control', 'normal', 'background'] as const;
      const collectLanes = (wire: NonNullable<typeof browserWire>) => {
        const seen = new Map<string, string>();
        return new Promise<Map<string, string>>((resolve) => {
          wire.onData((lane, bytes) => {
            seen.set(lane, (seen.get(lane) ?? '') + new TextDecoder().decode(bytes));
            if (lanes.every((l) => seen.get(l)?.endsWith(':ok'))) resolve(seen);
          });
        });
      };

      const desktopLanesDone = collectLanes(desktopWire!);
      const browserLanesDone = collectLanes(browserWire!);

      for (const lane of lanes) {
        browserWire!.write(lane, new TextEncoder().encode(`b2d:${lane}:ok`));
        desktopWire!.write(lane, new TextEncoder().encode(`d2b:${lane}:ok`));
      }

      const [desktopLanes, browserLanes] = await Promise.all([desktopLanesDone, browserLanesDone]);
      for (const lane of lanes) {
        expect(desktopLanes.get(lane)).toBe(`b2d:${lane}:ok`);
        expect(browserLanes.get(lane)).toBe(`d2b:${lane}:ok`);
      }

      // Verify session v2 body streams (`0x33` + 4-byte BE key + payload + FIN) bidirectionally.
      const makePayload = (seed: number, length: number): Uint8Array => {
        const buf = new Uint8Array(length);
        for (let i = 0; i < length; i += 1) buf[i] = (seed + i * 31) & 0xff;
        return buf;
      };
      const collectBody = (wire: NonNullable<typeof browserWire>, expectedKey: number) =>
        new Promise<Uint8Array>((resolve) => {
          const chunks: Uint8Array[] = [];
          wire.onBody!((key, bytes) => {
            if (key !== expectedKey) return;
            if (bytes === null) {
              const total = chunks.reduce((acc, c) => acc + c.length, 0);
              const out = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                out.set(c, off);
                off += c.length;
              }
              resolve(out);
              return;
            }
            chunks.push(bytes);
          });
        });

      const b2dBody = makePayload(7, 72 * 1024);
      const d2bBody = makePayload(19, 72 * 1024);
      const desktopBodyDone = collectBody(desktopWire!, 0x10203040);
      const browserBodyDone = collectBody(browserWire!, 0x50607080);

      const b2dWriter = browserWire!.openBody!('normal', 0x10203040);
      const d2bWriter = desktopWire!.openBody!('normal', 0x50607080);
      expect(b2dWriter).not.toBeNull();
      expect(d2bWriter).not.toBeNull();
      b2dWriter!.write(b2dBody);
      b2dWriter!.finish();
      d2bWriter!.write(d2bBody);
      d2bWriter!.finish();

      const [gotDesktopBody, gotBrowserBody] = await Promise.all([desktopBodyDone, browserBodyDone]);
      expect(gotDesktopBody).toEqual(b2dBody);
      expect(gotBrowserBody).toEqual(d2bBody);
    },
    5_000,
  );

  // 测试价值
  // - 生产入口与可观察结果：真实 `createCoreTransport`（Desktop）向 `createBrowserCoreTransport`（Nara）发起入站拨号，
  //   并在确认包到达前出现第二条未确认的 Noise Initiation（0x81）时，Browser 侧 `onIncoming` 仅在已确认连接完成
  //   `established` 后触发一次，不会因未确认副本误替换已建连通道而在 `session ready` 后 0ms 自杀关闭。
  // - Bug／规则依据：生产 2026-12-04 3/3 必现 `SYNC_OFFLINE`（`f19cd0f47d`，iPhone Safari 唤醒重连）：
  //   美中跨洋 Relay RTT ~600ms > `core.wasm` 200ms 握手重传间隔，`browserTransport.ts` 未等待 `established` 即调用
  //   `onIncoming`，导致未确认的 0x81 副本被 `AgentNetSocket.adopt` 立即采纳并关闭前一条通道，在 Desktop 端连续出现
  //   `agent-net session ready` 与 `code=DEVICE_OFFLINE` 同毫秒断开循环。
  // - 现有覆盖缺口：此前仅有 Browser 主动拨号且无并发未确认握手的测试，未覆盖 Desktop 拨号 Browser 与未确认 Initiation 场景。
  // - 最小失败输入：Desktop 发起 dial #1（保留其 0x82 回包待释放）并再发起 dial #2（按目标连接号永久丢弃其 0x82 回包），
  //   按 `AgentNetSocket.adopt` 语义在收到后续 `onIncoming` 时关闭前一条通道。
  // - tier：unit（内存转发 `SocketUplink` + 真实 `core.wasm`，事件驱动无真实等待，耗时 <1s）。
  it(
    'only emits onIncoming after established so unconfirmed Noise initiations do not kill the live channel',
    async () => {
      const wasmBytes = fs.readFileSync(CORE_WASM_PATH);
      const coreModule = await WebAssembly.compile(wasmBytes);
      const browserKeys = x25519GenerateKeyPair();

      const browserDeviceId = 'nara-web-inbound-1';
      const desktopDeviceId = 'desktop-host-inbound-1';

      let onBrowserDatagram: ((deviceId: string, data: Uint8Array) => void) | null = null;
      let onDesktopDatagram: ((deviceId: string, data: Uint8Array) => void) | null = null;

      // Noise Response (0x82) carries the initiator's 4-byte connection id at bytes [1..5].
      const responseDestKey = (packet: Uint8Array): string =>
        Array.from(packet.subarray(1, 5), (b) => b.toString(16).padStart(2, '0')).join('');

      let dial1DestKey: string | null = null;
      let releaseDial1 = false;
      let resolveDial1Response!: (packet: Uint8Array) => void;
      const dial1ResponseReady = new Promise<Uint8Array>((resolve) => {
        resolveDial1Response = resolve;
      });
      let resolveDial2Response!: () => void;
      const dial2ResponseReady = new Promise<void>((resolve) => {
        resolveDial2Response = resolve;
      });
      let sawDial2Response = false;

      const browserUplink: SocketUplink = {
        kind: 'agent-net',
        devices: [],
        send: (_targetDeviceId, data) => {
          const copy = data.slice();
          if (copy[0] === 0x82) {
            const destKey = responseDestKey(copy);
            if (dial1DestKey === null) {
              dial1DestKey = destKey;
              resolveDial1Response(copy);
              return;
            }
            if (destKey !== dial1DestKey) {
              // Permanently drop dial #2's 0x82 responses (including any retransmissions)
              // so dial #2 remains unconfirmed for the entire test.
              if (!sawDial2Response) {
                sawDial2Response = true;
                resolveDial2Response();
              }
              return;
            }
            if (!releaseDial1) return;
          }
          queueMicrotask(() => onDesktopDatagram?.(browserDeviceId, copy));
        },
        presence: () => undefined,
        onDatagram: (receive) => {
          onBrowserDatagram = receive;
        },
        on: () => undefined,
        once: () => undefined,
        close: () => undefined,
      };

      const desktopUplink: SocketUplink = {
        kind: 'agent-net',
        devices: [],
        send: (_targetDeviceId, data) => {
          const copy = data.slice();
          queueMicrotask(() => onBrowserDatagram?.(desktopDeviceId, copy));
        },
        presence: () => undefined,
        onDatagram: (receive) => {
          onDesktopDatagram = receive;
        },
        on: () => undefined,
        once: () => undefined,
        close: () => undefined,
      };

      let browserTransportId = '';
      const desktopTransport = await createCoreTransport({
        udp: false,
        module: coreModule,
        relay: { deviceId: desktopDeviceId, uplink: desktopUplink },
        admit: () => true,
        relayIdOf: (id) => (id === browserTransportId ? browserDeviceId : undefined),
        onIncoming: () => undefined,
      });
      onTestFinished(async () => {
        await desktopTransport.close();
      });

      const incomingBrowserChannels: PeerChannel[] = [];
      let activeBrowserChannel: PeerChannel | null = null;
      let resolveReconnectBrowser!: (ch: PeerChannel) => void;
      const reconnectBrowserChannel = new Promise<PeerChannel>((resolve) => {
        resolveReconnectBrowser = resolve;
      });

      const browserTransport = await createBrowserCoreTransport({
        transportPrivateKey: browserKeys.privateKey,
        coreModule,
        relay: { deviceId: browserDeviceId, uplink: browserUplink },
        admit: () => true,
        relayIdOf: (id) => (id === desktopTransport.id ? desktopDeviceId : undefined),
        onIncoming: (channel) => {
          incomingBrowserChannels.push(channel);
          // Mirror AgentNetSocket.adopt(): a newer inbound adoption gracefully closes the previous channel.
          const prev = activeBrowserChannel;
          activeBrowserChannel = channel;
          prev?.close();
          channel.declareSessions?.(['presence-v1', AGENT_NET_SESSION_V2]);
          if (incomingBrowserChannels.length === 1) resolveReconnectBrowser(channel);
        },
      });
      onTestFinished(async () => {
        await browserTransport.close();
      });
      browserTransportId = browserTransport.id;

      // Start dial #1 (will be confirmed) and wait for Browser's 0x82 response.
      const dial1Promise = desktopTransport.connect({
        id: browserTransport.id,
        dial: { relayId: browserDeviceId },
      });
      // Prevent unhandled rejection if an earlier assertion fails before dial1Promise is awaited.
      const dial1Settled = dial1Promise.catch(() => null);
      let unconfirmedDial2: Promise<PeerChannel | null> = Promise.resolve(null);
      onTestFinished(async () => {
        for (const ch of incomingBrowserChannels) ch.close({ drain: false });
        await desktopTransport.close();
        await Promise.all([dial1Settled, unconfirmedDial2]);
      });
      const responseForDial1 = await dial1ResponseReady;

      // Fire dial #2 (whose 0x82 responses are permanently dropped so it stays unconfirmed).
      unconfirmedDial2 = desktopTransport
        .connect({
          id: browserTransport.id,
          dial: { relayId: browserDeviceId },
        })
        .catch(() => null);
      await dial2ResponseReady;

      // Neither unconfirmed dial may be adopted before confirmation Packet 3 arrives.
      expect(incomingBrowserChannels).toHaveLength(0);

      // Release dial #1's 0x82 response so Desktop confirms dial #1.
      releaseDial1 = true;
      onDesktopDatagram?.(browserDeviceId, responseForDial1);

      const desktopChannel = await dial1Promise;
      onTestFinished(() => {
        desktopChannel.close({ drain: false });
      });

      let desktopClosed = false;
      desktopChannel.onClose(() => {
        desktopClosed = true;
      });
      desktopChannel.declareSessions!(['presence-v1', AGENT_NET_SESSION_V2]);

      const desktopSessionReady = new Promise<void>((resolve) => {
        desktopChannel.onSessionCapable!(() => resolve());
      });

      const browserChannel = await reconnectBrowserChannel;
      await desktopSessionReady;

      const browserSessionReady = new Promise<void>((resolve) => {
        browserChannel.onSessionCapable!(() => resolve());
      });
      await browserSessionReady;

      const desktopWire = desktopChannel.sessionWire!();
      const browserWire = browserChannel.sessionWire!();
      expect(desktopWire).not.toBeNull();
      expect(browserWire).not.toBeNull();

      // Complete a full bidirectional session round-trip so any queued close/FIN frames
      // from a premature replacement would already have been flushed and observed.
      const receivedOnDesktop = new Promise<string>((resolve) => {
        desktopWire!.onData((_lane, bytes) => resolve(new TextDecoder().decode(bytes)));
      });
      const receivedOnBrowser = new Promise<string>((resolve) => {
        browserWire!.onData((_lane, bytes) => resolve(new TextDecoder().decode(bytes)));
      });
      browserWire!.write('control', new TextEncoder().encode('alive-after-unconfirmed'));
      await expect(receivedOnDesktop).resolves.toBe('alive-after-unconfirmed');
      desktopWire!.write('control', new TextEncoder().encode('ack-alive'));
      await expect(receivedOnBrowser).resolves.toBe('ack-alive');

      expect(incomingBrowserChannels).toHaveLength(1);
      expect(desktopClosed).toBe(false);
    },
    5_000,
  );

  // 测试价值
  // - 生产入口与可观察结果：当旧连接上仍有处于 active 状态但已黑洞化的 WebRTC DataChannel（如 iOS 休眠唤醒后），
  //   Desktop 通过 Relay 发起的新 Noise 握手回包（0x82）必须绕过 WebRTC overlay 直接走 Relay 上行，在旧 WebRTC
  //   3.5s ping 超时前完成建链并由新连接替换旧连接。
  // - Bug／规则依据：生产 2026-12-04 3/3 iPhone Safari 唤醒日志均在唤醒后额外空等 4.6–5.7s 才收到首条握手回复，
  //   因 `browserTransport.ts` `linkFor` 把所有出站数据报（含 0x81/0x82/0x83 握手包）塞进已失效的旧 WebRTC DataChannel。
  // - 现有覆盖缺口：此前无任何测试覆盖 WebRTC overlay active 且黑洞丢包时的入站重连握手。
  // - 最小失败输入：在假时钟下先激活假 WebRTC DataChannel，再令其静默吞包并静音旧通道关闭包，随后由 Desktop 经
  //   Relay 发起新 `connect()`，断言在推进假时钟不足 1s（远小于 3.5s ping 超时）内即经 Relay 发出 0x82 并完成接管。
  // - tier：unit（假时钟 + 内存转发 + 真实 `core.wasm` + fake WebRTC runtime，耗时 <1s）。
  it(
    'bypasses a blackholed active WebRTC overlay for Noise handshake datagrams on reconnect',
    async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
      });
      onTestFinished(() => {
        vi.useRealTimers();
      });

      const advanceUntil = async (predicate: () => boolean, maxMs: number, stepMs = 25): Promise<number> => {
        let elapsed = 0;
        while (!predicate() && elapsed < maxMs) {
          await vi.advanceTimersByTimeAsync(stepMs);
          elapsed += stepMs;
        }
        return elapsed;
      };

      const wasmBytes = fs.readFileSync(CORE_WASM_PATH);
      const coreModule = await WebAssembly.compile(wasmBytes);
      const browserKeys = x25519GenerateKeyPair();

      const browserDeviceId = 'nara-web-rtc-1';
      const desktopDeviceId = 'desktop-host-rtc-1';

      let onBrowserDatagram: ((deviceId: string, data: Uint8Array) => void) | null = null;
      let onDesktopDatagram: ((deviceId: string, data: Uint8Array) => void) | null = null;
      const browserRelayPacketTypes: number[] = [];

      const browserUplink: SocketUplink = {
        kind: 'agent-net',
        devices: [],
        send: (_targetDeviceId, data) => {
          const copy = data.slice();
          if (copy.length > 0) browserRelayPacketTypes.push(copy[0]!);
          // 25ms fake one-way (~50ms RTT) so WebRTC direct (~0ms) beats Relay + 15ms hysteresis.
          setTimeout(() => onDesktopDatagram?.(browserDeviceId, copy), 25);
        },
        presence: () => undefined,
        onDatagram: (receive) => {
          onBrowserDatagram = receive;
        },
        on: () => undefined,
        once: () => undefined,
        close: () => undefined,
      };

      const desktopUplink: SocketUplink = {
        kind: 'agent-net',
        devices: [],
        send: (_targetDeviceId, data) => {
          const copy = data.slice();
          setTimeout(() => onBrowserDatagram?.(desktopDeviceId, copy), 25);
        },
        presence: () => undefined,
        onDatagram: (receive) => {
          onDesktopDatagram = receive;
        },
        on: () => undefined,
        once: () => undefined,
        close: () => undefined,
      };

      let blackholeWebRtc = false;
      type RtcCallbacks = Parameters<AgentNetRtcRuntime['create']>[1];
      const peersById = new Map<string, { initiator?: RtcCallbacks; responder?: RtcCallbacks }>();

      const makePairedWebRtcRuntimes = () => {
        const initiatorRuntime: AgentNetRtcRuntime = {
          create(id, callbacks) {
            const pair = peersById.get(id) ?? {};
            pair.initiator = callbacks;
            peersById.set(id, pair);
            let closed = false;
            const session: AgentNetRtcSession = {
              async offer() {
                return 'v=0\r\nfake-offer';
              },
              async accept() {
                throw new Error('unexpected accept on initiator');
              },
              async answer() {
                queueMicrotask(() => {
                  if (!closed) callbacks.open({ route: 'direct' });
                });
              },
              send(frame) {
                if (closed) return false;
                if (blackholeWebRtc) return true; // Silently blackhole like a dead post-sleep iOS DataChannel
                const copy = frame.slice();
                queueMicrotask(() => {
                  if (!closed) peersById.get(id)?.responder?.datagram(copy);
                });
                return true;
              },
              close() {
                closed = true;
              },
            };
            return session;
          },
        };

        const responderRuntime: AgentNetRtcRuntime = {
          create(id, callbacks) {
            const pair = peersById.get(id) ?? {};
            pair.responder = callbacks;
            peersById.set(id, pair);
            let closed = false;
            const session: AgentNetRtcSession = {
              async offer() {
                throw new Error('unexpected offer on responder');
              },
              async accept() {
                queueMicrotask(() => {
                  if (!closed) callbacks.open({ route: 'direct' });
                });
                return 'v=0\r\nfake-answer';
              },
              async answer() {
                // responder does not call answer()
              },
              send(frame) {
                if (closed) return false;
                if (blackholeWebRtc) return true;
                const copy = frame.slice();
                queueMicrotask(() => {
                  if (!closed) peersById.get(id)?.initiator?.datagram(copy);
                });
                return true;
              },
              close() {
                closed = true;
              },
            };
            return session;
          },
        };

        return { initiatorRuntime, responderRuntime };
      };

      const { initiatorRuntime, responderRuntime } = makePairedWebRtcRuntimes();

      let browserTransportId = '';
      const desktopTransport = await createCoreTransport({
        udp: false,
        module: coreModule,
        relay: { deviceId: desktopDeviceId, uplink: desktopUplink },
        admit: () => true,
        relayIdOf: (id) => (id === browserTransportId ? browserDeviceId : undefined),
        webrtcRuntime: responderRuntime,
        webrtcRole: 'responder',
        onIncoming: () => undefined,
      });
      onTestFinished(async () => {
        await desktopTransport.close();
      });

      const incomingBrowserChannels: PeerChannel[] = [];
      let activeBrowserChannel: PeerChannel | null = null;
      const browserTransport = await createBrowserCoreTransport({
        transportPrivateKey: browserKeys.privateKey,
        coreModule,
        relay: { deviceId: browserDeviceId, uplink: browserUplink },
        admit: () => true,
        relayIdOf: (id) => (id === desktopTransport.id ? desktopDeviceId : undefined),
        webrtcRuntime: initiatorRuntime,
        webrtcRole: 'initiator',
        onIncoming: (channel) => {
          incomingBrowserChannels.push(channel);
          const prev = activeBrowserChannel;
          activeBrowserChannel = channel;
          prev?.close();
          channel.onAdopted?.();
        },
      });
      onTestFinished(async () => {
        await browserTransport.close();
      });
      browserTransportId = browserTransport.id;

      // 1. Establish initial channel and advance fake clock until WebRTC overlay activates ('direct').
      let desktopChannel1: PeerChannel | null = null;
      let desktopChannel2: PeerChannel | null = null;
      const connect1 = desktopTransport
        .connect({
          id: browserTransport.id,
          dial: { relayId: browserDeviceId },
        })
        .then((ch) => {
          desktopChannel1 = ch;
          ch.onAdopted?.();
          return ch;
        })
        .catch(() => null);
      let connect2: Promise<PeerChannel | null> = Promise.resolve(null);
      onTestFinished(async () => {
        desktopChannel1?.close({ drain: false });
        desktopChannel2?.close({ drain: false });
        for (const ch of incomingBrowserChannels) ch.close({ drain: false });
        await desktopTransport.close();
        await Promise.all([connect1, connect2]);
      });

      await advanceUntil(() => desktopChannel1 !== null && activeBrowserChannel?.path?.() === 'direct', 2_000);
      expect(desktopChannel1).not.toBeNull();
      expect(activeBrowserChannel?.path?.()).toBe('direct');

      // 2. Simulate iOS sleep: the pre-sleep WebRTC DataChannel silently blackholes all sends while
      //    staying 'active' on Browser, and Desktop drops channel 1 without its close packets reaching
      //    Browser (so Browser still holds C_old + the active-but-blackholed WebRTC overlay).
      blackholeWebRtc = true;
      const savedOnBrowser = onBrowserDatagram;
      onBrowserDatagram = null;
      desktopChannel1!.close({ drain: false });
      await vi.advanceTimersByTimeAsync(75);
      onBrowserDatagram = savedOnBrowser;
      expect(activeBrowserChannel?.path?.()).toBe('direct');
      browserRelayPacketTypes.length = 0;

      // 3. Desktop dials Browser again over Relay while Browser's stale WebRTC overlay is still active.
      //    Browser MUST bypass WebRTC for the 0x82 Noise Response so the dial succeeds well before
      //    Desktop's 3s connect timeout and the 3.5s WebRTC ping timeout.
      connect2 = desktopTransport
        .connect({
          id: browserTransport.id,
          dial: { relayId: browserDeviceId },
        })
        .then((ch) => {
          desktopChannel2 = ch;
          return ch;
        })
        .catch(() => null);

      const fakeElapsedMs = await advanceUntil(
        () => desktopChannel2 !== null && incomingBrowserChannels.length >= 2,
        1_000,
      );

      expect(browserRelayPacketTypes).toContain(0x82);
      expect(fakeElapsedMs).toBeLessThan(1_000);
      expect(desktopChannel2).not.toBeNull();
      expect(incomingBrowserChannels).toHaveLength(2);
      expect(activeBrowserChannel?.path?.()).toBe('relay');
    },
    5_000,
  );
});
