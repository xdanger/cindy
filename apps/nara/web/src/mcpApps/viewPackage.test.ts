import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { gzip } from 'pako';
import { buildDemoTarGzipPackage } from '../dev/demoMcpApps';
import {
  assertBrowserViewPackage,
  unpackBrowserViewPackage,
} from './viewPackage';

function buildRawTar(
  entries: ReadonlyArray<{
    name: string;
    content: Uint8Array;
    typeFlag?: number;
    corruptChecksum?: boolean;
    paxPath?: string;
  }>,
): Uint8Array {
  const writeOctal = (target: Uint8Array, offset: number, length: number, value: number) => {
    const encoded = value.toString(8).padStart(length - 1, '0');
    for (let i = 0; i < encoded.length && i < length - 1; i += 1) {
      target[offset + i] = encoded.charCodeAt(i);
    }
    target[offset + length - 1] = 0;
  };
  const writeAscii = (target: Uint8Array, offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) target[offset + i] = text.charCodeAt(i);
  };
  const makeHeader = (name: string, size: number, typeFlag: number, corruptChecksum = false) => {
    const header = new Uint8Array(512);
    writeAscii(header, 0, name);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, size);
    writeOctal(header, 136, 12, 0);
    header.fill(32, 148, 156);
    header[156] = typeFlag;
    writeAscii(header, 257, 'ustar\0');
    writeAscii(header, 263, '00');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    if (corruptChecksum) checksum += 7;
    writeOctal(header, 148, 7, checksum);
    header[155] = 32;
    return header;
  };
  const blocks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (const entry of entries) {
    if (entry.paxPath) {
      let line = ` path=${entry.paxPath}\n`;
      let total = line.length + 2;
      while (String(total).length + line.length !== total) {
        total = String(total).length + line.length;
      }
      const paxData = encoder.encode(`${total}${line}`);
      blocks.push(makeHeader('pax', paxData.length, 120));
      const paxBody = new Uint8Array(Math.ceil(paxData.length / 512) * 512);
      paxBody.set(paxData);
      blocks.push(paxBody);
    }
    blocks.push(makeHeader(entry.name, entry.content.length, entry.typeFlag ?? 48, entry.corruptChecksum));
    const body = new Uint8Array(Math.ceil(entry.content.length / 512) * 512);
    body.set(entry.content);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const len = blocks.reduce((sum, b) => sum + b.length, 0);
  const out = new Uint8Array(len);
  let pos = 0;
  for (const b of blocks) {
    out.set(b, pos);
    pos += b.length;
  }
  return out;
}

describe('browser view-package-v1 validation and unpacking', () => {
  it('unpacks a valid tar+gzip package with entry HTML, assets, and PAX paths', async () => {
    const pkg = buildDemoTarGzipPackage([
      { name: 'index.html', content: '<!doctype html><h1>Hello</h1>' },
      { name: 'assets/app.js', content: 'export const ok = 1;' },
      { name: 'assets/style.css', content: 'body { color: red; }' },
    ]);
    const descriptor = {
      format: 'tar+gzip' as const,
      ticket: '11111111-2222-4333-8444-555555555555',
      entry: 'index.html',
      size: pkg.bytes.length,
      sha256: pkg.sha256,
      installSha256: pkg.sha256,
    };
    assertBrowserViewPackage(descriptor);
    const half = Math.ceil(pkg.bytes.length / 2);
    const unpacked = await unpackBrowserViewPackage(descriptor, [
      pkg.bytes.subarray(0, half),
      pkg.bytes.subarray(half),
    ]);
    expect(unpacked.html).toBe('<!doctype html><h1>Hello</h1>');
    expect(unpacked.files.has('index.html')).toBe(false);
    expect(new TextDecoder().decode(unpacked.files.get('assets/app.js'))).toBe('export const ok = 1;');
    expect(new TextDecoder().decode(unpacked.files.get('assets/style.css'))).toBe('body { color: red; }');

    const longAsset = 'nested/folder/component_bundle_v1.js';
    const paxTar = gzip(
      buildRawTar([
        { name: 'index.html', content: new TextEncoder().encode('<p>ok</p>') },
        { name: 'short', paxPath: longAsset, content: new TextEncoder().encode('export default 2;') },
      ]),
    );
    const paxHash = bytesToHex(sha256(paxTar));
    const paxResult = await unpackBrowserViewPackage(
      { entry: 'index.html', size: paxTar.length, sha256: paxHash, installSha256: paxHash },
      [paxTar],
    );
    expect(new TextDecoder().decode(paxResult.files.get(longAsset))).toBe('export default 2;');
  });

  it('rejects tampered hashes, path traversal, disallowed assets, symlinks, and bad checksums', async () => {
    const valid = buildDemoTarGzipPackage([{ name: 'index.html', content: '<p>hi</p>' }]);
    await expect(
      unpackBrowserViewPackage(
        {
          entry: 'index.html',
          size: valid.bytes.length,
          sha256: '0'.repeat(64),
          installSha256: valid.sha256,
        },
        [valid.bytes],
      ),
    ).rejects.toThrow('MCP_APP_INVALID_VIEW_PACKAGE');

    expect(() =>
      assertBrowserViewPackage({
        format: 'tar+gzip',
        ticket: '11111111-2222-4333-8444-555555555555',
        entry: '../escape.html',
        size: 100,
        sha256: 'a'.repeat(64),
        installSha256: 'a'.repeat(64),
      }),
    ).toThrow('MCP_APP_INVALID_VIEW_PACKAGE');

    const badCases: Array<Parameters<typeof buildRawTar>[0]> = [
      [
        { name: 'index.html', content: new TextEncoder().encode('<p>a</p>') },
        { name: '../evil.js', content: new TextEncoder().encode('alert(1)') },
      ],
      [
        { name: 'index.html', content: new TextEncoder().encode('<p>a</p>') },
        { name: 'main.js', content: new TextEncoder().encode('evil()') },
      ],
      [
        { name: 'index.html', content: new TextEncoder().encode('<p>a</p>') },
        { name: 'payload.sh', content: new TextEncoder().encode('rm -rf /') },
      ],
      [
        { name: 'index.html', content: new TextEncoder().encode('<p>a</p>') },
        { name: 'link.js', content: new Uint8Array(0), typeFlag: 50 },
      ],
      [
        { name: 'index.html', content: new TextEncoder().encode('<p>a</p>'), corruptChecksum: true },
      ],
      [
        { name: 'index.html', content: new TextEncoder().encode('<p>a</p>') },
        { name: 'App.js', content: new TextEncoder().encode('1') },
        { name: 'app.js', content: new TextEncoder().encode('2') },
      ],
    ];

    for (const entries of badCases) {
      const compressed = gzip(buildRawTar(entries));
      const hash = bytesToHex(sha256(compressed));
      await expect(
        unpackBrowserViewPackage(
          { entry: 'index.html', size: compressed.length, sha256: hash, installSha256: hash },
          [compressed],
        ),
      ).rejects.toThrow('MCP_APP_INVALID_VIEW_PACKAGE');
    }
  });
});
