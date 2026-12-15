import { describe, expect, it } from 'vitest';
import {
  COLOR_BLIND_STORAGE_KEY,
  COLOR_PALETTES,
  COLOR_PALETTE_IDS,
  DEFAULT_COLOR_PALETTE,
  DEFAULT_TEXT_SIZE,
  PALETTE_STORAGE_KEY,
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

describe('Amp color palettes and appearance preferences', () => {
  it('defines all 7 Amp color palettes and 5 text sizes with complete i18n copy and hex metadata', () => {
    expect(COLOR_PALETTE_IDS).toEqual([
      'theme-0',
      'theme-1',
      'theme-2',
      'theme-3',
      'theme-4',
      'theme-5',
      'theme-6',
    ]);
    expect(COLOR_PALETTES).toHaveLength(7);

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

  it('defaults to Downtown and preserves an explicit Remarkable Dusk selection', () => {
    const storage = makeMemoryStorage();
    expect(readColorPalette(storage)).toBe('theme-4');
    persistColorPalette('theme-3', storage);
    expect(storage.getItem(PALETTE_STORAGE_KEY)).toBe('theme-3');
    expect(readColorPalette(storage)).toBe('theme-3');
    persistColorPalette('theme-4', storage);
    expect(storage.getItem(PALETTE_STORAGE_KEY)).toBeNull();
  });

  it('persists and restores theme mode, palette, text size, and color-blindness preferences safely', () => {
    const storage = makeMemoryStorage();

    expect(readThemeMode(storage)).toBe('system');
    expect(readColorPalette(storage)).toBe(DEFAULT_COLOR_PALETTE);
    expect(readTextSize(storage)).toBe(DEFAULT_TEXT_SIZE);
    expect(readColorBlind(storage)).toBe(false);

    persistThemeMode('dark', storage);
    persistColorPalette('theme-5', storage);
    persistTextSize('x-large', storage);
    persistColorBlind(true, storage);

    expect(storage.dump()).toEqual({
      [THEME_STORAGE_KEY]: 'dark',
      [PALETTE_STORAGE_KEY]: 'theme-5',
      [TEXT_SIZE_STORAGE_KEY]: 'x-large',
      [COLOR_BLIND_STORAGE_KEY]: '1',
    });

    expect(readThemeMode(storage)).toBe('dark');
    expect(readColorPalette(storage)).toBe('theme-5');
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
    expect(() => persistColorPalette('theme-6', brokenStorage)).not.toThrow();
    expect(() => persistTextSize('large', brokenStorage)).not.toThrow();
    expect(() => persistColorBlind(true, brokenStorage)).not.toThrow();
    expect(readColorPalette(brokenStorage)).toBe(DEFAULT_COLOR_PALETTE);
  });

  it('applies DOM attributes cleanly for palette, text size, and color-blindness filters', () => {
    const root = makeFakeElement() as unknown as HTMLElement;

    applyPaletteToRoot(root, 'theme-6');
    expect(root.getAttribute('data-palette')).toBe('theme-6');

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

      const lightsOut = getColorPalette('theme-6');
      syncThemeColorMeta('system', { light: lightsOut.lightShell, dark: lightsOut.darkShell });
      expect(lightMeta.getAttribute('content')).toBe('#f7f7f7');
      expect(lightMeta.getAttribute('media')).toBe('(prefers-color-scheme: light)');
      expect(darkMeta.getAttribute('content')).toBe('#000000');
      expect(darkMeta.getAttribute('media')).toBe('(prefers-color-scheme: dark)');

      const navy = getColorPalette('theme-5');
      syncThemeColorMeta('dark', { light: navy.lightShell, dark: navy.darkShell });
      expect(lightMeta.getAttribute('content')).toBe('#090f16');
      expect(lightMeta.getAttribute('media')).toBeNull();
      expect(darkMeta.getAttribute('content')).toBe('#090f16');
      expect(darkMeta.getAttribute('media')).toBeNull();
    } finally {
      (globalThis as { document: unknown }).document = prevDoc;
    }
  });

  // Basis: Amp aligns shell (--space-thread-layout-canvas) and main inset surface
  // (--app-surface-background) so the inset pane is always brighter than the outer shell
  // in both light and dark modes (except AMOLED true-black theme-6).
  // Coverage gap: Previously appearance.ts inverted dark-mode elevation (darkShell > darkSurface).
  // Minimal failing input: Any non-AMOLED palette where darkSurface luminance <= darkShell luminance.
  // Tier: unit
  it('preserves Amp shell-vs-surface elevation polarity across all 7 palettes', () => {
    const luminance = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      const r = (n >> 16) & 0xff;
      const g = (n >> 8) & 0xff;
      const b = n & 0xff;
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };

    for (const pal of COLOR_PALETTES) {
      expect(pal.lightSurface).toMatch(/^#[0-9a-f]{6}$/i);
      expect(pal.darkSurface).toMatch(/^#[0-9a-f]{6}$/i);
      expect(luminance(pal.lightSurface)).toBeGreaterThan(luminance(pal.lightShell));
      if (pal.id === 'theme-6') {
        expect(pal.darkShell).toBe('#000000');
        expect(pal.darkSurface).toBe('#000000');
      } else {
        expect(luminance(pal.darkSurface)).toBeGreaterThan(luminance(pal.darkShell));
      }
    }
  });
});
