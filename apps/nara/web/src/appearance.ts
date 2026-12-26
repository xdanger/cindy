/**
 * Appearance preferences for RunCindy (Nara):
 * - Color scheme (`system` | `light` | `dark`)
 * - Color palettes (base colors in `themes.css`)
 * - Text size scaling (`small` | `default` | `large` | `x-large` | `xx-large`)
 * - Color-blindness accommodation (`color-filters`)
 */
import type { MessageKey } from './i18n/en';
import type { ThemeMode } from './pwa';
import { createScopedStore, type StorageReader, type StorageWriter } from './scopedStorage';

export const COLOR_PALETTE_IDS = [
  'paper',
  'mono',
  'black-cat',
  'rim-light',
  'moss',
  'wisteria',
] as const;

export type ColorPaletteId = (typeof COLOR_PALETTE_IDS)[number];

export const DEFAULT_COLOR_PALETTE: ColorPaletteId = 'paper';

/**
 * Palette IDs saved by earlier versions, matched to the current palette of the same hue.
 * `web/index.html` repeats this map so the first paint already uses the right colors.
 */
export const RENAMED_COLOR_PALETTES: Readonly<Record<string, ColorPaletteId>> = {
  'theme-0': 'moss',
  'theme-1': 'mono',
  'theme-2': 'black-cat',
  'theme-3': 'wisteria',
  'theme-4': 'paper',
  'theme-5': 'rim-light',
  'theme-6': 'mono',
};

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
    id: 'paper',
    nameKey: 'settings.appearance.palette.paper.name',
    descKey: 'settings.appearance.palette.paper.desc',
    swatch: ['#e4e1d8', '#3c3f43'],
    lightShell: '#ededea',
    darkShell: '#111111',
    lightSurface: '#f9f9f6',
    darkSurface: '#181818',
  },
  {
    id: 'mono',
    nameKey: 'settings.appearance.palette.mono.name',
    descKey: 'settings.appearance.palette.mono.desc',
    swatch: ['#ffffff', '#000000'],
    lightShell: '#f1f1f1',
    darkShell: '#000000',
    lightSurface: '#ffffff',
    darkSurface: '#000000',
  },
  {
    id: 'black-cat',
    nameKey: 'settings.appearance.palette.blackCat.name',
    descKey: 'settings.appearance.palette.blackCat.desc',
    swatch: ['#df0c27', '#1b1919'],
    lightShell: '#f0eeee',
    darkShell: '#0c0b0b',
    lightSurface: '#ffffff',
    darkSurface: '#161414',
  },
  {
    id: 'rim-light',
    nameKey: 'settings.appearance.palette.rimLight.name',
    descKey: 'settings.appearance.palette.rimLight.desc',
    swatch: ['#8db7ff', '#2259cc'],
    lightShell: '#e6edf8',
    darkShell: '#0a0e1b',
    lightSurface: '#fafcff',
    darkSurface: '#10172a',
  },
  {
    id: 'moss',
    nameKey: 'settings.appearance.palette.moss.name',
    descKey: 'settings.appearance.palette.moss.desc',
    swatch: ['#b7cfb0', '#3f7a4d'],
    lightShell: '#e5ebe1',
    darkShell: '#0a0f0b',
    lightSurface: '#f7faf4',
    darkSurface: '#121913',
  },
  {
    id: 'wisteria',
    nameKey: 'settings.appearance.palette.wisteria.name',
    descKey: 'settings.appearance.palette.wisteria.desc',
    swatch: ['#cdb8fa', '#6540ad'],
    lightShell: '#e9e4f3',
    darkShell: '#0e0b16',
    lightSurface: '#faf8fd',
    darkSurface: '#181326',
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
  { id: 'small', labelKey: 'settings.appearance.textSize.small', scale: 0.875 },
  { id: 'default', labelKey: 'settings.appearance.textSize.default', scale: 1 },
  { id: 'large', labelKey: 'settings.appearance.textSize.large', scale: 1.125 },
  { id: 'x-large', labelKey: 'settings.appearance.textSize.xlarge', scale: 1.25 },
  { id: 'xx-large', labelKey: 'settings.appearance.textSize.xxlarge', scale: 1.375 },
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

function decodeColorPalette(raw: string | null): ColorPaletteId {
  if (isColorPaletteId(raw)) return raw;
  return raw !== null && Object.prototype.hasOwnProperty.call(RENAMED_COLOR_PALETTES, raw)
    ? RENAMED_COLOR_PALETTES[raw]!
    : DEFAULT_COLOR_PALETTE;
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
  decode: decodeColorPalette,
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
