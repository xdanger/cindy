// Basis: images sent with a message used to render at whatever size each happened to be, so a
//   message with two screenshots showed two heights and its row jumped when they loaded. Every
//   tile now shares one height, and only its width and crop follow the image.
// Coverage gap: new module; no test covered which shape a tile takes for an image of a given size.
// Minimal failing input: a 64×64 icon must sit at its own size instead of being blown up to fill
//   the tile; a phone screenshot must keep its top when cropped; a banner must not stretch the row;
//   a row of ten names with focus on it must move on ArrowRight, or the last names stay out of reach.
// Tier: unit (pure functions)
import { describe, expect, it } from 'vitest';
import {
  MEDIA_TILE_DEFAULT_RATIO,
  mediaSizeKey,
  mediaStripScrollTarget,
  mediaTileHeight,
  recallMediaSize,
  rememberMediaSize,
  resolveMediaTileGeometry,
} from './messageMedia';

describe('resolveMediaTileGeometry', () => {
  it.each([
    ['a screenshot keeps its own shape', { width: 1440, height: 900 }, 176, { ratio: 1.6, fit: 'cover', anchor: 'center' }],
    ['a phone screenshot is cropped from the top', { width: 780, height: 1688 }, 104, { ratio: 0.7, fit: 'cover', anchor: 'top' }],
    ['a banner is cropped instead of stretching the row', { width: 1600, height: 300 }, 104, { ratio: 2.4, fit: 'cover', anchor: 'center' }],
    ['an icon keeps its own size in a square tile', { width: 64, height: 64 }, 104, { ratio: 1, fit: 'natural', anchor: 'center' }],
    ['a short strip keeps its own size in a wide tile', { width: 300, height: 60 }, 176, { ratio: 2.4, fit: 'natural', anchor: 'center' }],
    ['a long thin screenshot is cropped from the top, not shown as a sliver', { width: 64, height: 1024 }, 176, { ratio: 0.7, fit: 'cover', anchor: 'top' }],
    ['an image slightly smaller than the tile still fills it', { width: 240, height: 150 }, 176, { ratio: 1.6, fit: 'cover', anchor: 'center' }],
    ['an image that has not reported a size holds the default shape', null, 104, { ratio: MEDIA_TILE_DEFAULT_RATIO, fit: 'cover', anchor: 'center' }],
    ['a broken size holds the default shape', { width: 0, height: 0 }, 104, { ratio: MEDIA_TILE_DEFAULT_RATIO, fit: 'cover', anchor: 'center' }],
  ] as const)('%s', (_name, size, tileHeight, expected) => {
    const geometry = resolveMediaTileGeometry(size, tileHeight);
    expect(geometry.fit).toBe(expected.fit);
    expect(geometry.anchor).toBe(expected.anchor);
    expect(geometry.ratio).toBeCloseTo(expected.ratio, 4);
  });
});

describe('mediaTileHeight', () => {
  it('gives fewer images more room', () => {
    expect(mediaTileHeight(1)).toBeGreaterThan(mediaTileHeight(2));
    expect(mediaTileHeight(2)).toBeGreaterThan(mediaTileHeight(3));
    expect(mediaTileHeight(12)).toBe(mediaTileHeight(3));
  });
});

describe('mediaStripScrollTarget', () => {
  const row = { scrollLeft: 0, clientWidth: 400, scrollWidth: 1000 };

  it('moves half of what is visible per arrow key and stops at either end', () => {
    expect(mediaStripScrollTarget('ArrowRight', row)).toBe(200);
    expect(mediaStripScrollTarget('ArrowRight', { ...row, scrollLeft: 500 })).toBe(600);
    expect(mediaStripScrollTarget('ArrowLeft', { ...row, scrollLeft: 120 })).toBe(0);
  });

  it('jumps to either end', () => {
    expect(mediaStripScrollTarget('End', row)).toBe(600);
    expect(mediaStripScrollTarget('Home', { ...row, scrollLeft: 600 })).toBe(0);
  });

  it('leaves a key that would not move the row to the page', () => {
    expect(mediaStripScrollTarget('ArrowLeft', row)).toBeNull();
    expect(mediaStripScrollTarget('ArrowRight', { ...row, scrollLeft: 600 })).toBeNull();
    expect(mediaStripScrollTarget('ArrowDown', row)).toBeNull();
    expect(mediaStripScrollTarget('ArrowRight', { ...row, scrollWidth: 400 })).toBeNull();
  });
});

describe('mediaSizeKey', () => {
  it('treats the same path on two devices or in two messages as different images', () => {
    const base = { url: '/workspace/screenshots/latest.png', executorId: 'mac-a', scope: 'msg-1' };
    expect(mediaSizeKey(base)).not.toBe(mediaSizeKey({ ...base, executorId: 'mac-b' }));
    expect(mediaSizeKey(base)).not.toBe(mediaSizeKey({ ...base, scope: 'msg-2' }));
  });

  it('treats the same bytes as one image wherever they are', () => {
    const a = mediaSizeKey({ sha256: 'abc', url: '/a.png', executorId: 'mac-a', scope: 'msg-1' });
    const b = mediaSizeKey({ sha256: 'abc', url: '/b.png', executorId: 'mac-b', scope: 'msg-2' });
    expect(a).toBe(b);
  });

  it('does not carry an inline image in its key', () => {
    const inline = `data:image/png;base64,${'A'.repeat(200_000)}`;
    const other = `data:image/png;base64,${'B'.repeat(200_000)}`;
    const key = mediaSizeKey({ url: inline, executorId: 'mac-a' });
    expect(key.length).toBeLessThan(80);
    expect(key).not.toBe(mediaSizeKey({ url: other, executorId: 'mac-a' }));
  });
});

describe('remembered sizes', () => {
  it('returns the size an image reported and ignores a broken one', () => {
    rememberMediaSize('sha256:abc', { width: 1200, height: 760 });
    rememberMediaSize('sha256:broken', { width: 0, height: 760 });
    expect(recallMediaSize('sha256:abc')).toEqual({ width: 1200, height: 760 });
    expect(recallMediaSize('sha256:broken')).toBeNull();
  });
});
