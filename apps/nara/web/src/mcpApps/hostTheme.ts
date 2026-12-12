import { MCP_APP_MAX_HEIGHT } from '@cindy/maker-shared/mcp-app-controller';

export type NaraColorScheme = 'light' | 'dark';

export function readNaraColorScheme(): NaraColorScheme {
  if (typeof document === 'undefined') return 'light';
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'dark' || explicit === 'light') return explicit;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function readNaraHostStyleVariables(root?: HTMLElement | null): Record<string, string> {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return {};
  const target = root ?? document.documentElement;
  const style = getComputedStyle(target);
  const readVar = (name: string) => style.getPropertyValue(name).trim();
  const entries: Array<[string, string]> = [
    ['--color-background-primary', readVar('--nara-surface') || readVar('--nara-background')],
    ['--color-background-secondary', readVar('--nara-elevated') || readVar('--nara-surface')],
    ['--color-background-tertiary', readVar('--nara-hover') || readVar('--nara-subtle')],
    ['--color-text-primary', readVar('--nara-fg')],
    ['--color-text-secondary', readVar('--nara-fg-secondary')],
    ['--color-text-tertiary', readVar('--nara-fg-muted')],
    ['--color-border-primary', readVar('--nara-border-strong') || readVar('--nara-border')],
    ['--color-border-secondary', readVar('--nara-border')],
    ['--color-text-danger', readVar('--nara-red')],
    ['--color-text-warning', readVar('--nara-amber')],
    ['--font-sans', readVar('--font-sans') || style.fontFamily],
    ['--font-mono', readVar('--font-mono')],
    ['--border-radius-md', '8px'],
  ];
  const variables: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (value) variables[key] = value;
  }
  return variables;
}

export function buildMcpAppHostContext(
  locale: string,
  element: HTMLElement | null,
  fixed = false,
): Record<string, unknown> {
  const theme = readNaraColorScheme();
  const hover =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(hover: hover)').matches
      : true;
  const touch = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;
  const width = element ? Math.round(element.clientWidth) : 0;
  const height = element ? Math.round(element.clientHeight) : 0;
  const containerDimensions =
    fixed && width > 0 && height > 0
      ? { width, height }
      : !fixed
        ? { ...(width > 0 ? { width } : {}), maxHeight: MCP_APP_MAX_HEIGHT }
        : undefined;

  return {
    platform: 'web',
    theme,
    locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: 'Cindy',
    deviceCapabilities: { touch, hover },
    ...(containerDimensions ? { containerDimensions } : {}),
    styles: {
      variables: readNaraHostStyleVariables(),
    },
  };
}

export function observeNaraHostTheme(onChange: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          onChange();
        })
      : null;
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-palette', 'data-text-size', 'data-color-filters', 'class', 'style'],
  });
  const media =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  const handleMedia = () => onChange();
  if (media) {
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', handleMedia);
    } else if (typeof media.addListener === 'function') {
      media.addListener(handleMedia);
    }
  }
  return () => {
    observer?.disconnect();
    if (media) {
      if (typeof media.removeEventListener === 'function') {
        media.removeEventListener('change', handleMedia);
      } else if (typeof media.removeListener === 'function') {
        media.removeListener(handleMedia);
      }
    }
  };
}
