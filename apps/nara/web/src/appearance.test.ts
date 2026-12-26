import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COLOR_BLIND_STORAGE_KEY,
  COLOR_PALETTES,
  COLOR_PALETTE_IDS,
  DEFAULT_COLOR_PALETTE,
  DEFAULT_TEXT_SIZE,
  PALETTE_STORAGE_KEY,
  RENAMED_COLOR_PALETTES,
  TEXT_SIZES,
  TEXT_SIZE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyColorBlindToRoot,
  applyPaletteToRoot,
  applyTextSizeToRoot,
  getColorPalette,
  persistColorBlind,
  persistColorPalette,
  persistTextSize,
  persistThemeMode,
  readColorBlind,
  readColorPalette,
  readTextSize,
  readThemeMode,
} from './appearance';
import { en } from './i18n/en';
import zhCN from './i18n/locales/zh-CN';
import { syncThemeColorMeta } from './pwa';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    removeItem(key: string): void {
      map.delete(key);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(map.entries());
    },
  };
}

function makeFakeElement() {
  const attrs = new Map<string, string>();
  return {
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
  };
}

type Rgb = [number, number, number];

const STATUS_COLORS = ['green', 'blue', 'amber', 'red'] as const;
const COLOR_BLINDNESS: Record<string, readonly Rgb[]> = {
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
};

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const themesCss = fs
  .readFileSync(path.join(srcDir, 'themes.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** Every `--nara-*` declaration in blocks whose selector list contains `selector`. */
function tokensOf(selector: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const [, prelude, body] of themesCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!prelude!.split(',').some((part) => part.trim() === selector)) continue;
    for (const [, name, value] of body!.matchAll(/--nara-([\w-]+):\s*([^;]+);/g)) tokens[name!] = value!.trim();
  }
  return tokens;
}

function paletteTokens(id: string, mode: 'light' | 'dark'): Record<string, string> {
  const dark = '[data-theme="dark"]';
  const tokens = {
    ...tokensOf(':root'),
    ...(mode === 'dark' ? tokensOf(`:root${dark}`) : {}),
    ...tokensOf(`:root${mode === 'dark' ? dark : ''}[data-palette="${id}"]`),
  };
  const resolve = (value: string): string => {
    const alias = /^var\(--nara-([\w-]+)\)$/.exec(value);
    return alias ? resolve(tokens[alias[1]!]!) : value;
  };
  return Object.fromEntries(Object.entries(tokens).map(([name, value]) => [name, resolve(value)]));
}

function filterTokens(mode: 'light' | 'dark'): Record<string, string> {
  return tokensOf(`:root${mode === 'dark' ? '[data-theme="dark"]' : ''}[data-color-filters="on"]`);
}

function rgb(hex: string): Rgb {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Expected a hex color, got ${hex}`);
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

const triple = (value: string) => value.split(' ').map(Number) as Rgb;
const linear = (c: number) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: Rgb) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const blend = (top: Rgb, alpha: number, under: Rgb) =>
  under.map((c, i) => c * (1 - alpha) + top[i]! * alpha) as Rgb;

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** An `rgb(r g b / alpha)` fill painted over a solid color. */
function fillOver(fill: string, under: Rgb): Rgb {
  const [r, g, b, alpha] = fill.match(/[\d.]+/g)!.map(Number) as [number, number, number, number];
  return blend([r, g, b], alpha, under);
}

/** Every backdrop text sits on, including the hovered and selected rows over the shell. */
function surfacesOf(t: Record<string, string>): Record<string, Rgb> {
  const shell = rgb(t.shell!);
  return {
    ...Object.fromEntries(
      ['shell', 'surface', 'elevated', 'background', 'input-bg', 'subtle', 'code-bg'].map((k) => [k, rgb(t[k]!)]),
    ),
    hovered: blend(triple(t.ink!), 0.06, shell),
    selected: fillOver(t.selected!, shell),
  };
}

function simulate(color: Rgb, matrix: readonly Rgb[]): Rgb {
  const lin = color.map(linear);
  return matrix.map((row) => Math.max(0, row.reduce((sum, k, i) => sum + k * lin[i]!, 0))) as Rgb;
}

/** OKLab from linear-light RGB. */
function oklab([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

describe('color palettes and appearance preferences', () => {
  it('defines 6 color palettes and 5 text sizes with complete i18n copy and hex metadata', () => {
    expect(COLOR_PALETTES.map((p) => p.id)).toEqual([...COLOR_PALETTE_IDS]);
    expect(COLOR_PALETTES).toHaveLength(6);

    for (const pal of COLOR_PALETTES) {
      expect(en[pal.nameKey]).toBeTruthy();
      expect(en[pal.descKey]).toBeTruthy();
      expect(zhCN[pal.nameKey]).toBeTruthy();
      expect(zhCN[pal.descKey]).toBeTruthy();
      expect(pal.swatch[0]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(pal.swatch[1]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(pal.lightShell).toMatch(/^#[0-9a-f]{6}$/i);
      expect(pal.darkShell).toMatch(/^#[0-9a-f]{6}$/i);
      expect(getColorPalette(pal.id)).toBe(pal);
    }

    expect(TEXT_SIZES.map((s) => s.id)).toEqual([
      'small',
      'default',
      'large',
      'x-large',
      'xx-large',
    ]);
    for (const size of TEXT_SIZES) {
      expect(en[size.labelKey]).toBeTruthy();
      expect(zhCN[size.labelKey]).toBeTruthy();
      expect(size.scale).toBeGreaterThan(0);
    }
  });

  it('defaults to Paper & Ink and preserves an explicit selection', () => {
    const storage = makeMemoryStorage();
    expect(readColorPalette(storage)).toBe('paper');
    persistColorPalette('wisteria', storage);
    expect(storage.getItem(PALETTE_STORAGE_KEY)).toBe('wisteria');
    expect(readColorPalette(storage)).toBe('wisteria');
    persistColorPalette('paper', storage);
    expect(storage.getItem(PALETTE_STORAGE_KEY)).toBeNull();
  });

  it('carries every palette saved by earlier versions over to its replacement', () => {
    const storage = makeMemoryStorage();
    const carried = Object.keys(RENAMED_COLOR_PALETTES).map((saved) => {
      storage.setItem(PALETTE_STORAGE_KEY, saved);
      return [saved, readColorPalette(storage)];
    });
    expect(Object.fromEntries(carried)).toEqual({
      'theme-0': 'moss',
      'theme-1': 'mono',
      'theme-2': 'black-cat',
      'theme-3': 'wisteria',
      'theme-4': 'paper',
      'theme-5': 'rim-light',
      'theme-6': 'mono',
    });
    for (const unknown of ['theme-99', 'constructor', '']) {
      storage.setItem(PALETTE_STORAGE_KEY, unknown);
      expect(readColorPalette(storage)).toBe('paper');
    }
  });

  // Basis: Safari 15.3 and Chrome 92 lack Object.hasOwn. The store swallows a throwing decoder, so
  // the saved palette would silently reset to the default.
  it('carries saved palettes over in browsers without Object.hasOwn', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object, 'hasOwn')!;
    const storage = makeMemoryStorage();
    storage.setItem(PALETTE_STORAGE_KEY, 'theme-3');
    try {
      delete (Object as { hasOwn?: unknown }).hasOwn;
      expect(readColorPalette(storage)).toBe('wisteria');
    } finally {
      Object.defineProperty(Object, 'hasOwn', descriptor);
    }
  });

  it('persists and restores theme mode, palette, text size, and color-blindness preferences safely', () => {
    const storage = makeMemoryStorage();

    expect(readThemeMode(storage)).toBe('system');
    expect(readColorPalette(storage)).toBe(DEFAULT_COLOR_PALETTE);
    expect(readTextSize(storage)).toBe(DEFAULT_TEXT_SIZE);
    expect(readColorBlind(storage)).toBe(false);

    persistThemeMode('dark', storage);
    persistColorPalette('rim-light', storage);
    persistTextSize('x-large', storage);
    persistColorBlind(true, storage);

    expect(storage.dump()).toEqual({
      [THEME_STORAGE_KEY]: 'dark',
      [PALETTE_STORAGE_KEY]: 'rim-light',
      [TEXT_SIZE_STORAGE_KEY]: 'x-large',
      [COLOR_BLIND_STORAGE_KEY]: '1',
    });

    expect(readThemeMode(storage)).toBe('dark');
    expect(readColorPalette(storage)).toBe('rim-light');
    expect(readTextSize(storage)).toBe('x-large');
    expect(readColorBlind(storage)).toBe(true);

    // Resetting back to defaults cleans up localStorage keys
    persistThemeMode('system', storage);
    persistColorPalette(DEFAULT_COLOR_PALETTE, storage);
    persistTextSize(DEFAULT_TEXT_SIZE, storage);
    persistColorBlind(false, storage);
    expect(storage.dump()).toEqual({});

    // Invalid or throwing storage falls back safely to defaults
    storage.setItem(THEME_STORAGE_KEY, 'neon');
    storage.setItem(PALETTE_STORAGE_KEY, 'theme-99');
    storage.setItem(TEXT_SIZE_STORAGE_KEY, 'gigantic');
    storage.setItem(COLOR_BLIND_STORAGE_KEY, 'yes');
    expect(readThemeMode(storage)).toBe('system');
    expect(readColorPalette(storage)).toBe(DEFAULT_COLOR_PALETTE);
    expect(readTextSize(storage)).toBe(DEFAULT_TEXT_SIZE);
    expect(readColorBlind(storage)).toBe(false);

    const brokenStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(() => persistThemeMode('light', brokenStorage)).not.toThrow();
    expect(() => persistColorPalette('mono', brokenStorage)).not.toThrow();
    expect(() => persistTextSize('large', brokenStorage)).not.toThrow();
    expect(() => persistColorBlind(true, brokenStorage)).not.toThrow();
    expect(readColorPalette(brokenStorage)).toBe(DEFAULT_COLOR_PALETTE);
  });

  it('applies DOM attributes cleanly for palette, text size, and color-blindness filters', () => {
    const root = makeFakeElement() as unknown as HTMLElement;

    applyPaletteToRoot(root, 'mono');
    expect(root.getAttribute('data-palette')).toBe('mono');

    applyTextSizeToRoot(root, 'large');
    expect(root.getAttribute('data-text-size')).toBe('large');
    applyTextSizeToRoot(root, 'default');
    expect(root.getAttribute('data-text-size')).toBeNull();

    applyColorBlindToRoot(root, true);
    expect(root.getAttribute('data-color-filters')).toBe('on');
    applyColorBlindToRoot(root, false);
    expect(root.getAttribute('data-color-filters')).toBeNull();
  });

  it('syncs theme-color meta tags with the active palette shell colors', () => {
    const lightMeta = makeFakeElement();
    const darkMeta = makeFakeElement();
    const prevDoc = globalThis.document;
    try {
      (globalThis as { document: unknown }).document = {
        querySelector: (selector: string) => {
          if (selector === 'meta[data-nara-theme-color="light"]') return lightMeta;
          if (selector === 'meta[data-nara-theme-color="dark"]') return darkMeta;
          return null;
        },
      };

      const defaults = getColorPalette(DEFAULT_COLOR_PALETTE);
      syncThemeColorMeta('system');
      expect(lightMeta.getAttribute('content')).toBe(defaults.lightShell);
      expect(darkMeta.getAttribute('content')).toBe(defaults.darkShell);

      const mono = getColorPalette('mono');
      syncThemeColorMeta('system', { light: mono.lightShell, dark: mono.darkShell });
      expect(lightMeta.getAttribute('content')).toBe('#f1f1f1');
      expect(lightMeta.getAttribute('media')).toBe('(prefers-color-scheme: light)');
      expect(darkMeta.getAttribute('content')).toBe('#000000');
      expect(darkMeta.getAttribute('media')).toBe('(prefers-color-scheme: dark)');

      const rimLight = getColorPalette('rim-light');
      syncThemeColorMeta('dark', { light: rimLight.lightShell, dark: rimLight.darkShell });
      expect(lightMeta.getAttribute('content')).toBe('#0a0e1b');
      expect(lightMeta.getAttribute('media')).toBeNull();
      expect(darkMeta.getAttribute('content')).toBe('#0a0e1b');
      expect(darkMeta.getAttribute('media')).toBeNull();
    } finally {
      (globalThis as { document: unknown }).document = prevDoc;
    }
  });

  // Basis: the inset panel reads as raised only when it is brighter than the frame around it, in
  // both modes. Black & White is the exception: its dark mode is true black throughout.
  it('keeps the inset panel brighter than the shell in every palette', () => {
    for (const pal of COLOR_PALETTES) {
      expect(luminance(rgb(pal.lightSurface)), pal.id).toBeGreaterThan(luminance(rgb(pal.lightShell)));
      if (pal.id === 'mono') {
        expect([pal.darkShell, pal.darkSurface]).toEqual(['#000000', '#000000']);
      } else {
        expect(luminance(rgb(pal.darkSurface)), pal.id).toBeGreaterThan(luminance(rgb(pal.darkShell)));
      }
    }
  });

  it('keeps text size scales in step with themes.css', () => {
    for (const { id, scale } of TEXT_SIZES) {
      const block = id === 'default' ? ':root' : `:root[data-text-size="${id}"]`;
      expect(tokensOf(block)['text-scale'], id).toBe(String(scale));
    }
  });

  describe.each(COLOR_PALETTE_IDS)('%s contrast', (id) => {
    it.each(['light', 'dark'] as const)('clears WCAG AA in %s mode', (mode) => {
      const t = paletteTokens(id, mode);
      const surfaces = surfacesOf(t);
      const low: string[] = [];
      const check = (label: string, ink: Rgb, paper: Rgb) => {
        const ratio = contrast(ink, paper);
        if (ratio < 4.5) low.push(`${label} ${ratio.toFixed(2)}`);
      };

      const inks = ['fg', 'fg-secondary', 'fg-muted', 'blue', 'green', 'amber', 'red', 'purple', 'ring'];
      for (const [name, paper] of Object.entries(surfaces)) {
        for (const ink of inks) check(`${ink} on ${name}`, rgb(t[ink]!), paper);
      }
      for (const name of ['shell', 'surface', 'background', 'input-bg']) {
        check(`placeholder on ${name}`, rgb(t['fg-placeholder']!), rgb(t[name]!));
      }
      check('primary button', rgb(t['cta-fg']!), rgb(t['cta-bg']!));
      check('primary button hovered', rgb(t['cta-fg']!), rgb(t['cta-hover']!));
      check('secondary', rgb(t['secondary-fg']!), rgb(t['secondary-bg']!));
      for (const status of ['blue', 'green', 'amber', 'red']) {
        check(`text on solid ${status}`, rgb(t['on-status']!), rgb(t[status]!));
      }
      for (const [name, value] of Object.entries(t)) {
        if (name.startsWith('buddy-hue-')) check(`initials on ${name}`, rgb(t['buddy-ink']!), rgb(value));
      }
      for (const status of ['green', 'red']) {
        for (const base of ['surface', 'code-bg']) {
          const row = blend(rgb(t[status]!), 0.12, rgb(t[base]!));
          for (const ink of ['fg', status]) check(`${ink} on ${status} diff row`, rgb(t[ink]!), row);
        }
      }
      expect(low).toEqual([]);
    });

    it.each(['light', 'dark'] as const)('keeps your messages findable and readable in %s mode', (mode) => {
      const t = paletteTokens(id, mode);
      const bubble = rgb(t['user-bubble-bg']!);
      expect(contrast(bubble, rgb(t.surface!))).toBeGreaterThanOrEqual(1.2);

      // Inline code, quotes and tiles inside the bubble share this fill.
      const filled = fillOver(t['user-bubble-fill']!, bubble);
      const raised = rgb(t['user-bubble-raised']!);
      for (const paper of [bubble, filled, raised]) {
        expect(contrast(rgb(t['user-bubble-fg']!), paper)).toBeGreaterThanOrEqual(4.5);
      }
      for (const ink of ['fg-secondary', 'fg-muted', 'blue', 'green', 'amber', 'red', 'purple', 'ring']) {
        const color = rgb(t[`user-bubble-${ink}`]!);
        for (const paper of [bubble, filled]) expect(contrast(color, paper), ink).toBeGreaterThanOrEqual(4.5);
      }

      // A message still waiting to send is drawn at 78% opacity, with its links mixed toward the text.
      const page = rgb(t.surface!);
      const fg = rgb(t['user-bubble-fg']!);
      const link = blend(rgb(t['user-bubble-blue']!), 0.45, fg);
      for (const ink of [fg, link]) {
        expect(contrast(blend(ink, 0.78, page), blend(bubble, 0.78, page))).toBeGreaterThanOrEqual(4.5);
      }
    });

    it.each(['light', 'dark'] as const)('keeps color-blindness status colors readable in %s mode', (mode) => {
      const t = paletteTokens(id, mode);
      const filtered = filterTokens(mode);
      for (const [name, paper] of Object.entries(surfacesOf(t))) {
        for (const status of STATUS_COLORS) {
          expect(contrast(rgb(filtered[status]!), paper), `${status} on ${name}`).toBeGreaterThanOrEqual(4.5);
        }
      }

      const inBubble = { ...filtered, ...tokensOf(`:root[data-palette="${id}"][data-color-filters="on"]`) };
      const bubble = rgb(t['user-bubble-bg']!);
      for (const paper of [bubble, fillOver(t['user-bubble-fill']!, bubble)]) {
        for (const status of STATUS_COLORS) {
          const color = rgb(inBubble[`user-bubble-${status}`] ?? filtered[status]!);
          expect(contrast(color, paper), `${status} in a bubble`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  });

  // Basis: Black Cat's bubble is dark on a light page, so any page fill it inherits hides the text
  // on top of it. Minimal failing input: a quote (`--nara-card`) inside your own group message.
  it('re-declares every page fill, border and text color inside a message bubble', () => {
    const css = fs.readFileSync(path.join(srcDir, 'styles/transcript.css'), 'utf8');
    const bubble = /\.nara-msg-user-bubble:not\([^{]*\{([^}]*--nara-ink[^}]*)\}/.exec(css)![1]!;
    const names = ['fg', 'fg-secondary', 'fg-muted', 'surface', 'elevated', 'raised', 'card', 'subtle', 'well', 'hover'];
    names.push('selected', 'border', 'border-strong', 'code-bg', 'code-header', 'code-border', 'inline-code-bg');
    names.push('blue', 'green', 'amber', 'red', 'purple', 'ring');
    for (const name of names) expect(bubble).toContain(`--nara-${name}: `);
  });

  // Basis: Direct, Relay · TURN and Relay · WS use green, blue and amber, and failures use red, so
  // all four must stay apart for red-green color blindness (Machado 2009, full severity).
  // Minimal failing input: a blue success next to a blue or violet neighbor, about 1 unit apart.
  it.each(['light', 'dark'] as const)('separates all status colors under simulated color blindness in %s mode', (mode) => {
    const filtered = filterTokens(mode);
    for (const [kind, matrix] of Object.entries(COLOR_BLINDNESS)) {
      const seen = STATUS_COLORS.map((status) => oklab(simulate(rgb(filtered[status]!), matrix)));
      for (let i = 0; i < seen.length; i += 1) {
        for (let j = i + 1; j < seen.length; j += 1) {
          const distance = Math.hypot(...seen[i]!.map((v, k) => v - seen[j]![k]!)) * 100;
          expect(distance, `${kind}: ${STATUS_COLORS[i]} vs ${STATUS_COLORS[j]}`).toBeGreaterThan(9);
        }
      }
    }
  });
});
