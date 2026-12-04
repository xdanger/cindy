/**
 * Appearance preferences for RunCindy (Nara):
 * - Color scheme (`system` | `light` | `dark`)
 * - All 7 Amp color palettes (`theme-0` .. `theme-6`)
 * - Text size scaling (`small` | `default` | `large` | `x-large` | `xx-large`)
 * - Color-blindness accommodation (`color-filters`)
 */
import type { MessageKey } from './i18n/en';
import type { ThemeMode } from './pwa';

export const COLOR_PALETTE_IDS = [
  'theme-0',
  'theme-1',
  'theme-2',
  'theme-3',
  'theme-4',
  'theme-5',
  'theme-6',
] as const;

export type ColorPaletteId = (typeof COLOR_PALETTE_IDS)[number];

/** Default matches Nara's original purple-tinted Remarkable Dusk palette. */
export const DEFAULT_COLOR_PALETTE: ColorPaletteId = 'theme-3';

export interface ColorPaletteDefinition {
  id: ColorPaletteId;
  nameKey: MessageKey;
  descKey: MessageKey;
  /** Diagonal split swatch colors: [top-left light, bottom-right dark]. */
  swatch: readonly [string, string];
  /** Shell background colors used for PWA/browser `<meta name="theme-color">` and boot paint. */
  lightShell: string;
  darkShell: string;
  lightSurface: string;
  darkSurface: string;
}

export const COLOR_PALETTES: readonly ColorPaletteDefinition[] = [
  {
    id: 'theme-0',
    nameKey: 'settings.appearance.palette.theme0.name',
    descKey: 'settings.appearance.palette.theme0.desc',
    swatch: ['#b4d3b8', '#4f8457'],
    lightShell: '#f0f5ed',
    darkShell: '#070c0c',
    lightSurface: '#f9fdf6',
    darkSurface: '#0c1516',
  },
  {
    id: 'theme-1',
    nameKey: 'settings.appearance.palette.theme1.name',
    descKey: 'settings.appearance.palette.theme1.desc',
    swatch: ['#d9d9d9', '#4d4d4d'],
    lightShell: '#f3f3f3',
    darkShell: '#0a0a0a',
    lightSurface: '#fcfcfc',
    darkSurface: '#121212',
  },
  {
    id: 'theme-2',
    nameKey: 'settings.appearance.palette.theme2.name',
    descKey: 'settings.appearance.palette.theme2.desc',
    swatch: ['#f1cecc', '#da1710'],
    lightShell: '#faefee',
    darkShell: '#170a0b',
    lightSurface: '#fff9f8',
    darkSurface: '#211112',
  },
  {
    id: 'theme-3',
    nameKey: 'settings.appearance.palette.theme3.name',
    descKey: 'settings.appearance.palette.theme3.desc',
    swatch: ['#a28fe1', '#462b7e'],
    lightShell: '#f3f1f8',
    darkShell: '#14111f',
    lightSurface: '#fbfafe',
    darkSurface: '#1e1a2e',
  },
  {
    id: 'theme-4',
    nameKey: 'settings.appearance.palette.theme4.name',
    descKey: 'settings.appearance.palette.theme4.desc',
    swatch: ['#ffd54a', '#090d12'],
    lightShell: '#f3f3ed',
    darkShell: '#090e14',
    lightSurface: '#fcfbf6',
    darkSurface: '#0f161e',
  },
  {
    id: 'theme-5',
    nameKey: 'settings.appearance.palette.theme5.name',
    descKey: 'settings.appearance.palette.theme5.desc',
    swatch: ['#2877aa', '#082a49'],
    lightShell: '#eef1f5',
    darkShell: '#090f16',
    lightSurface: '#f8f9fc',
    darkSurface: '#111a25',
  },
  {
    id: 'theme-6',
    nameKey: 'settings.appearance.palette.theme6.name',
    descKey: 'settings.appearance.palette.theme6.desc',
    swatch: ['#ffffff', '#000000'],
    lightShell: '#f7f7f7',
    darkShell: '#000000',
    lightSurface: '#ffffff',
    darkSurface: '#000000',
  },
] as const;

export const COLOR_PALETTE_MAP: Readonly<Record<ColorPaletteId, ColorPaletteDefinition>> =
  Object.fromEntries(COLOR_PALETTES.map((p) => [p.id, p])) as Record<
    ColorPaletteId,
    ColorPaletteDefinition
  >;

export const TEXT_SIZE_IDS = ['small', 'default', 'large', 'x-large', 'xx-large'] as const;
export type TextSize = (typeof TEXT_SIZE_IDS)[number];
export const DEFAULT_TEXT_SIZE: TextSize = 'default';

export interface TextSizeDefinition {
  id: TextSize;
  labelKey: MessageKey;
  scale: number;
}

export const TEXT_SIZES: readonly TextSizeDefinition[] = [
  { id: 'small', labelKey: 'settings.appearance.textSize.small', scale: 0.9 },
  { id: 'default', labelKey: 'settings.appearance.textSize.default', scale: 1 },
  { id: 'large', labelKey: 'settings.appearance.textSize.large', scale: 1.1 },
  { id: 'x-large', labelKey: 'settings.appearance.textSize.xlarge', scale: 1.25 },
  { id: 'xx-large', labelKey: 'settings.appearance.textSize.xxlarge', scale: 1.4 },
] as const;

export const THEME_STORAGE_KEY = 'nara_theme';
export const PALETTE_STORAGE_KEY = 'nara_palette';
export const TEXT_SIZE_STORAGE_KEY = 'nara_text_size';
export const COLOR_BLIND_STORAGE_KEY = 'nara_color_blind';

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isColorPaletteId(value: unknown): value is ColorPaletteId {
  return typeof value === 'string' && (COLOR_PALETTE_IDS as readonly string[]).includes(value);
}

export function isTextSize(value: unknown): value is TextSize {
  return typeof value === 'string' && (TEXT_SIZE_IDS as readonly string[]).includes(value);
}

export function getColorPalette(id: ColorPaletteId): ColorPaletteDefinition {
  return COLOR_PALETTE_MAP[id] ?? COLOR_PALETTE_MAP[DEFAULT_COLOR_PALETTE];
}

export function readThemeMode(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
): ThemeMode {
  if (!storage) return 'system';
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return raw === 'light' || raw === 'dark' ? raw : 'system';
  } catch {
    return 'system';
  }
}

export function readColorPalette(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
): ColorPaletteId {
  if (!storage) return DEFAULT_COLOR_PALETTE;
  try {
    const raw = storage.getItem(PALETTE_STORAGE_KEY);
    return isColorPaletteId(raw) ? raw : DEFAULT_COLOR_PALETTE;
  } catch {
    return DEFAULT_COLOR_PALETTE;
  }
}

export function readTextSize(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
): TextSize {
  if (!storage) return DEFAULT_TEXT_SIZE;
  try {
    const raw = storage.getItem(TEXT_SIZE_STORAGE_KEY);
    return isTextSize(raw) ? raw : DEFAULT_TEXT_SIZE;
  } catch {
    return DEFAULT_TEXT_SIZE;
  }
}

export function readColorBlind(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(COLOR_BLIND_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function applyPaletteToRoot(root: HTMLElement, palette: ColorPaletteId): void {
  root.setAttribute('data-palette', palette);
}

/** Marks Apple devices so CSS can match Amp's full-strength bubble glow on their high-density screens. */
export function applyAppleDeviceToRoot(root: HTMLElement, isApple: boolean): void {
  if (isApple) {
    root.setAttribute('data-apple-device', '');
  } else {
    root.removeAttribute('data-apple-device');
  }
}

export function applyTextSizeToRoot(root: HTMLElement, textSize: TextSize): void {
  if (textSize === 'default') {
    root.removeAttribute('data-text-size');
  } else {
    root.setAttribute('data-text-size', textSize);
  }
}

export function applyColorBlindToRoot(root: HTMLElement, enabled: boolean): void {
  if (enabled) {
    root.setAttribute('data-color-filters', 'on');
  } else {
    root.removeAttribute('data-color-filters');
  }
}

export function persistThemeMode(
  theme: ThemeMode,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    if (theme === 'system') {
      storage.removeItem(THEME_STORAGE_KEY);
    } else {
      storage.setItem(THEME_STORAGE_KEY, theme);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function persistColorPalette(
  palette: ColorPaletteId,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    if (palette === DEFAULT_COLOR_PALETTE) {
      storage.removeItem(PALETTE_STORAGE_KEY);
    } else {
      storage.setItem(PALETTE_STORAGE_KEY, palette);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function persistTextSize(
  textSize: TextSize,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    if (textSize === DEFAULT_TEXT_SIZE) {
      storage.removeItem(TEXT_SIZE_STORAGE_KEY);
    } else {
      storage.setItem(TEXT_SIZE_STORAGE_KEY, textSize);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function persistColorBlind(
  enabled: boolean,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = typeof window !== 'undefined'
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    if (enabled) {
      storage.setItem(COLOR_BLIND_STORAGE_KEY, '1');
    } else {
      storage.removeItem(COLOR_BLIND_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}
