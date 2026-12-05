/**
 * How the images sent with a message are laid out: every tile in a message shares one height, so
 * screenshots of any size line up as a strip and the row never changes height while they load.
 */

/** Tile height in CSS px for a message carrying this many images: the fewer, the more room each gets. */
export function mediaTileHeight(count: number): number {
  if (count <= 1) return 176;
  if (count === 2) return 132;
  return 104;
}

/** Width-to-height ratio a tile holds until its image has reported a size. */
export const MEDIA_TILE_DEFAULT_RATIO = 4 / 3;

const MIN_RATIO = 0.7;
const MAX_RATIO = 2.4;
/** Past this enlargement a small image turns to mush, so it is shown at its own size instead. */
const MAX_UPSCALE = 1.5;

export interface MediaTileGeometry {
  /** Tile width divided by tile height. */
  ratio: number;
  /** `cover` fills the tile; `natural` centers an image too small to fill it. */
  fit: 'cover' | 'natural';
  /** A tall image cropped to fit keeps its top, where a screenshot's header is. */
  anchor: 'center' | 'top';
}

export interface MediaNaturalSize {
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function resolveMediaTileGeometry(
  size: MediaNaturalSize | null | undefined,
  tileHeight: number,
): MediaTileGeometry {
  const width = size?.width ?? 0;
  const height = size?.height ?? 0;
  if (!(width > 0) || !(height > 0) || !(tileHeight > 0)) {
    return { ratio: MEDIA_TILE_DEFAULT_RATIO, fit: 'cover', anchor: 'center' };
  }
  const aspect = width / height;
  const ratio = clamp(aspect, MIN_RATIO, MAX_RATIO);
  const tileWidth = ratio * tileHeight;
  const upscale = Math.max(tileWidth / width, tileHeight / height);
  // Small means small on both sides: a long, thin screenshot is still cropped like any other, and
  // a preview the device scaled down keeps its long side, so it is not mistaken for an icon.
  const small = Math.max(width, height) <= Math.max(tileWidth, tileHeight) * MAX_UPSCALE;
  if (small && upscale > MAX_UPSCALE) {
    // A small image sits in a tile at least square, so an icon does not get a sliver of a frame.
    return { ratio: clamp(aspect, 1, MAX_RATIO), fit: 'natural', anchor: 'center' };
  }
  return { ratio, fit: 'cover', anchor: aspect < MIN_RATIO ? 'top' : 'center' };
}

/**
 * Where a focused row scrolls to when a key is pressed, or null when the key does not move it.
 * Browsers disagree on whether arrow keys scroll a focused row sideways, so the row answers them
 * itself: half of what is visible per press, which brings in new tiles and keeps some in view.
 */
export function mediaStripScrollTarget(
  key: string,
  row: { scrollLeft: number; clientWidth: number; scrollWidth: number },
): number | null {
  const max = Math.max(0, row.scrollWidth - row.clientWidth);
  const step = Math.max(1, row.clientWidth / 2);
  let target: number;
  if (key === 'ArrowRight') target = row.scrollLeft + step;
  else if (key === 'ArrowLeft') target = row.scrollLeft - step;
  else if (key === 'Home') target = 0;
  else if (key === 'End') target = max;
  else return null;
  target = clamp(target, 0, max);
  return Math.abs(target - row.scrollLeft) < 1 ? null : target;
}

/** Stands in for a long inline image so remembering its size does not keep its bytes alive. */
function compactUrl(url: string): string {
  if (url.length <= 512) return url;
  const step = Math.max(1, Math.floor(url.length / 512));
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i += step) {
    hash = Math.imul(hash ^ url.charCodeAt(i), 0x01000193);
  }
  return `long:${url.length}:${(hash >>> 0).toString(36)}`;
}

/**
 * Names an image for size memory. Bytes with a digest are the same image anywhere; a path means
 * something only on the device and in the message it came from.
 */
export function mediaSizeKey(image: {
  sha256?: string;
  url: string;
  executorId: string;
  scope?: string;
}): string {
  if (image.sha256) return `sha256:${image.sha256}`;
  return `${image.executorId}\n${image.scope ?? ''}\n${compactUrl(image.url)}`;
}

const SIZE_MEMORY_LIMIT = 400;
const sizeMemory = new Map<string, MediaNaturalSize>();

/** The size an image reported earlier, so a row shown again opens at its settled width. */
export function recallMediaSize(key: string): MediaNaturalSize | null {
  return sizeMemory.get(key) ?? null;
}

export function rememberMediaSize(key: string, size: MediaNaturalSize): void {
  if (!(size.width > 0) || !(size.height > 0)) return;
  sizeMemory.delete(key);
  sizeMemory.set(key, { width: size.width, height: size.height });
  if (sizeMemory.size > SIZE_MEMORY_LIMIT) {
    const oldest = sizeMemory.keys().next().value;
    if (oldest !== undefined) sizeMemory.delete(oldest);
  }
}
