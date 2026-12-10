/**
 * Appearance preferences for RunCindy (Nara):
 * - Color scheme (`system` | `light` | `dark`)
 * - All 7 Amp color palettes (`theme-0` .. `theme-6`)
 * - Text size scaling (`small` | `default` | `large` | `x-large` | `xx-large`)
 * - Color-blindness accommodation (`color-filters`)
 */
import type { MessageKey } from './i18n/en';
import type { ThemeMode } from './pwa';
import { createScopedStore, type StorageReader, type StorageWriter } from './scopedStorage';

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

const themeModeStore = createScopedStore<ThemeMode>({
  key: THEME_STORAGE_KEY,
  defaultValue: 'system',
  decode: (raw) => (raw === 'light' || raw === 'dark' ? raw : 'system'),
  encode: (theme) => (theme === 'system' ? null : theme),
});

const colorPaletteStore = createScopedStore<ColorPaletteId>({
  key: PALETTE_STORAGE_KEY,
  defaultValue: DEFAULT_COLOR_PALETTE,
  decode: (raw) => (isColorPaletteId(raw) ? raw : DEFAULT_COLOR_PALETTE),
  encode: (palette) => (palette === DEFAULT_COLOR_PALETTE ? null : palette),
});

const textSizeStore = createScopedStore<TextSize>({
  key: TEXT_SIZE_STORAGE_KEY,
  defaultValue: DEFAULT_TEXT_SIZE,
  decode: (raw) => (isTextSize(raw) ? raw : DEFAULT_TEXT_SIZE),
  encode: (textSize) => (textSize === DEFAULT_TEXT_SIZE ? null : textSize),
});

const colorBlindStore = createScopedStore<boolean>({
  key: COLOR_BLIND_STORAGE_KEY,
  defaultValue: false,
  decode: (raw) => raw === '1',
  encode: (enabled) => (enabled ? '1' : null),
});

const readOpts = (storage: StorageReader | null | undefined) =>
  storage !== undefined ? { storage } : undefined;
const writeOpts = (storage: StorageWriter | null | undefined) =>
  storage !== undefined ? { storage } : undefined;

export const readThemeMode = (storage?: StorageReader | null): ThemeMode =>
  themeModeStore.get(readOpts(storage));

export const readColorPalette = (storage?: StorageReader | null): ColorPaletteId =>
  colorPaletteStore.get(readOpts(storage));

export const readTextSize = (storage?: StorageReader | null): TextSize =>
  textSizeStore.get(readOpts(storage));

export const readColorBlind = (storage?: StorageReader | null): boolean =>
  colorBlindStore.get(readOpts(storage));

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

export const persistThemeMode = (theme: ThemeMode, storage?: StorageWriter | null): void =>
  void themeModeStore.set(theme, writeOpts(storage));

export const persistColorPalette = (palette: ColorPaletteId, storage?: StorageWriter | null): void =>
  void colorPaletteStore.set(palette, writeOpts(storage));

export const persistTextSize = (textSize: TextSize, storage?: StorageWriter | null): void =>
  void textSizeStore.set(textSize, writeOpts(storage));

export const persistColorBlind = (enabled: boolean, storage?: StorageWriter | null): void =>
  void colorBlindStore.set(enabled, writeOpts(storage));
