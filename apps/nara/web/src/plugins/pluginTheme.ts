import { readNaraColorScheme, type NaraColorScheme } from '../mcpApps/hostTheme';

export interface PluginSandboxTheme {
  theme: NaraColorScheme;
  dark: boolean;
  colors: Record<string, string>;
}

function isSafeCssValue(value: string): boolean {
  return value.length > 0 && value.length <= 160 && !/[<>{}@;\\]/.test(value);
}

export function readPluginSandboxTheme(root?: HTMLElement | null): PluginSandboxTheme {
  const theme = readNaraColorScheme();
  const dark = theme === 'dark';
  const fallback = dark
    ? {
        bg: '#0e0c17',
        surface: '#1d1d20',
        elevated: '#242428',
        subtle: '#2a2a2f',
        border: 'rgba(255, 255, 255, 0.1)',
        borderStrong: 'rgba(255, 255, 255, 0.16)',
        fg: '#ececef',
        fgSecondary: '#b4b4bc',
        fgMuted: '#8a8a94',
        accent: '#6fa8ff',
        accentSoft: 'rgba(111, 168, 255, 0.16)',
        ctaBg: '#f7f5fd',
        ctaFg: '#0e0c17',
        green: '#4ade80',
        red: '#f87171',
        amber: '#fbbf24',
      }
    : {
        bg: '#fbfafe',
        surface: '#ffffff',
        elevated: '#ffffff',
        subtle: '#f1f1ee',
        border: 'rgba(20, 20, 20, 0.09)',
        borderStrong: 'rgba(20, 20, 20, 0.16)',
        fg: '#171428',
        fgSecondary: '#403a51',
        fgMuted: '#5a546a',
        accent: '#2563eb',
        accentSoft: 'rgba(37, 99, 235, 0.1)',
        ctaBg: '#171428',
        ctaFg: '#fbfafe',
        green: '#059669',
        red: '#dc2626',
        amber: '#a07013',
      };

  const read = (name: string, fb: string): string => {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fb;
    const val = getComputedStyle(root ?? document.documentElement).getPropertyValue(name).trim();
    return isSafeCssValue(val) ? val : fb;
  };

  const bg = read('--nara-background', fallback.bg);
  const surface = read('--nara-surface', fallback.surface);
  const elevated = read('--nara-elevated', fallback.elevated);
  const subtle = read('--nara-subtle', fallback.subtle);
  const hover = read('--nara-hover', subtle);
  const border = read('--nara-border', fallback.border);
  const borderStrong = read('--nara-border-strong', fallback.borderStrong);
  const fg = read('--nara-fg', fallback.fg);
  const fgSecondary = read('--nara-fg-secondary', fallback.fgSecondary);
  const fgMuted = read('--nara-fg-muted', fallback.fgMuted);
  const accent = read('--nara-accent', fallback.accent);
  const accentSoft = read('--nara-accent-soft', fallback.accentSoft);
  const green = read('--nara-green', fallback.green);
  const red = read('--nara-red', fallback.red);
  const amber = read('--nara-amber', fallback.amber);
  const ctaBg = read('--nara-cta-bg', fallback.ctaBg);
  const ctaFg = read('--nara-cta-fg', fallback.ctaFg);

  const colors: Record<string, string> = {
    'panel-bg': bg,
    surface,
    'surface-elevated': elevated,
    'surface-chip': subtle,
    'surface-hover': hover,
    'settings-theme-card-bg': surface,
    'border-default': border,
    border,
    'border-strong': borderStrong,
    'text-primary': fg,
    'text-secondary': fgSecondary,
    'text-secondary-mid': fgSecondary,
    'text-tertiary': fgMuted,
    'text-placeholder': fgMuted,
    text: fg,
    muted: fgMuted,
    bg,
    accent,
    'accent-soft': accentSoft,
    'accent-cta-bg': ctaBg,
    'accent-pure-cta-fg': ctaFg,
    'status-success': green,
    'status-warning': amber,
    'status-bar-accent': accent,
    'error-fg': red,
    'error-bg': dark ? 'rgba(248, 113, 113, 0.14)' : 'rgba(220, 38, 38, 0.08)',
    'error-border': dark ? 'rgba(248, 113, 113, 0.35)' : 'rgba(220, 38, 38, 0.28)',
    'focus-ring': accent,
    'focus-ring-soft': accentSoft,
    'msg-tool-card-bg': elevated,
    'msg-tool-card-border': border,
    'msg-tool-card-text': fg,
    'msg-tool-card-chevron': fgMuted,
  };

  return { theme, dark, colors };
}
