import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { identityFromSeed } from '../../../../../packages/agent-net-relay/src/identity.ts';
import { createCoreTransport } from '../../../../../packages/agent-net/src/transport.ts';
import { AGENT_NET_SESSION_V2 } from '../../../../../packages/agent-net/src/types.ts';
import { toBase64Url, type PeerChannel, type SocketUplink } from '@cindy/agent-net/portable';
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
});
