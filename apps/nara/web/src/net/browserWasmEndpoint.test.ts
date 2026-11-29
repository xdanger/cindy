import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { identityFromSeed } from '../../../../../packages/agent-net-relay/src/identity.ts';
import { toBase64Url } from '@cindy/agent-net/portable';
import {
  browserTransferCodec,
  deriveIdentityFromSeed,
  randomBytes,
  x25519GenerateKeyPair,
} from './browserCrypto';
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
});
