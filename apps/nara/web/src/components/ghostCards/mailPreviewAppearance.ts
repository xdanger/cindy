import { mailReadingColor } from '@cindy/maker-shared/mail-text-edit';

const AUTHORED_STYLE_ATTR = 'data-cindy-mail-authored-style';

function rememberMailPreviewPaint(el: Element, style = el.getAttribute('style')): void {
  if (el.hasAttribute(AUTHORED_STYLE_ATTR)) return;
  el.setAttribute(
    AUTHORED_STYLE_ATTR,
    JSON.stringify(
      el.tagName === 'A'
        ? { style, href: el.getAttribute('href'), role: el.getAttribute('role') }
        : style,
    ),
  );
}

export function mailPreviewLinkUrl(value: string | null): string | undefined {
  try {
    const url = new URL(value || '');
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url.href;
    }
  } catch {
  }
  return undefined;
}

export function restoreMailPreviewPaint(root: Element): void {
  for (const el of [root, ...root.querySelectorAll(`[${AUTHORED_STYLE_ATTR}]`)]) {
    const encoded = el.getAttribute(AUTHORED_STYLE_ATTR);
    if (encoded === null) continue;
    el.removeAttribute(AUTHORED_STYLE_ATTR);
    try {
      const original: unknown = JSON.parse(encoded);
      const attributes =
        original && typeof original === 'object' ? (original as Record<string, unknown>) : { style: original };
      for (const name of ['style', 'href', 'role']) {
        const value = attributes[name];
        if (value === null) el.removeAttribute(name);
        else if (typeof value === 'string') el.setAttribute(name, value);
      }
    } catch {
    }
  }
}

function isHostDarkTheme(host: Document): boolean {
  const root = host.documentElement;
  const themeAttr = root.getAttribute('data-theme');
  if (themeAttr === 'dark') return true;
  if (themeAttr === 'light') return false;
  if (root.classList.contains('dark')) return true;
  const win = host.defaultView;
  if (win && typeof win.matchMedia === 'function') {
    return win.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

function parseRgbColor(color: string): { brightness: number; neutral: boolean } | null {
  const rgb = color.match(/^rgba?\(([^)]+)\)/)?.[1]?.split(/[, /]+/).map(Number);
  if (!rgb || rgb.length < 3 || rgb[3] === 0) return null;
  if (rgb.slice(0, 3).some((channel) => !Number.isFinite(channel))) return null;
  return {
    brightness: (rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722) / 255,
    neutral: Math.max(rgb[0]!, rgb[1]!, rgb[2]!) - Math.min(rgb[0]!, rgb[1]!, rgb[2]!) <= 16,
  };
}

export function followMailPreviewTheme(
  doc: Document,
  host: Document,
  reading = false,
): () => void {
  const restore = () => restoreMailPreviewPaint(doc.documentElement);
  const paintLinks = () => {
    if (!reading) return;
    for (const link of doc.querySelectorAll<HTMLElement>('a')) {
      rememberMailPreviewPaint(link);
      const clickable = Boolean(mailPreviewLinkUrl(link.getAttribute('href')));
      if (!clickable) {
        link.removeAttribute('href');
        if (link.getAttribute('role')?.toLowerCase().split(/\s+/).includes('link')) {
          link.removeAttribute('role');
        }
      }
      link.style.setProperty('text-decoration', clickable ? 'underline' : 'none', 'important');
      link.style.setProperty('cursor', clickable ? 'pointer' : 'text', 'important');
    }
  };

  let previous = '';
  const paint = () => {
    const hostWin = host.defaultView;
    const root = host.documentElement;
    const theme = hostWin ? hostWin.getComputedStyle(root) : null;
    const dark = isHostDarkTheme(host);
    const surface =
      theme?.getPropertyValue('--nara-elevated').trim() ||
      theme?.getPropertyValue('--nara-surface').trim() ||
      (dark ? '#1c1a27' : '#fbfafe');
    const text =
      theme?.getPropertyValue('--nara-fg').trim() ||
      (dark ? '#f0edf7' : '#171428');
    const border =
      theme?.getPropertyValue('--nara-border').trim() || '';
    const key = JSON.stringify([dark, surface, text, border]);
    if (key === previous) return;
    previous = key;
    restore();
    if (!dark || !surface || !text || !doc.defaultView) {
      paintLinks();
      return;
    }

    const nodes = Array.from(doc.querySelectorAll<HTMLElement>('html, body, body *')).filter(
      (el) => el.tagName !== 'IMG',
    );
    const authored = nodes.map((el) => {
      const css = doc.defaultView!.getComputedStyle(el);
      return {
        el,
        style: el.getAttribute('style'),
        color: css.color,
        background: css.backgroundColor,
        image: css.backgroundImage,
        border: css.borderTopColor,
        borders: [
          css.borderTopColor,
          css.borderRightColor,
          css.borderBottomColor,
          css.borderLeftColor,
        ] as const,
      };
    });

    for (const entry of authored) {
      const { el } = entry;
      rememberMailPreviewPaint(el, entry.style);
      const set = (name: string, value: string) => el.style.setProperty(name, value, 'important');
      if (reading) {
        const palette = { surface, text };
        if (entry.image && entry.image !== 'none') set('background-image', 'none');
        set('background-color', mailReadingColor(entry.background, 'background', palette));
        set('color', mailReadingColor(entry.color, 'text', palette));
        (['top', 'right', 'bottom', 'left'] as const).forEach((side, index) =>
          set(`border-${side}-color`, mailReadingColor(entry.borders[index], 'background', palette)),
        );
        continue;
      }
      const background = parseRgbColor(entry.background);
      const foreground = parseRgbColor(entry.color);
      if (background && background.brightness > 0.25) {
        set(
          'background-color',
          background.neutral ? surface : `color-mix(in srgb, ${surface} 92%, ${entry.background})`,
        );
      }
      if (foreground && foreground.brightness < 0.72) {
        set(
          'color',
          foreground.neutral ? text : `color-mix(in srgb, ${text} 80%, ${entry.color})`,
        );
      }
      if (border && parseRgbColor(entry.border)) {
        set('border-color', `color-mix(in srgb, ${border} 75%, ${entry.border})`);
      }
      if (entry.image && entry.image !== 'none') set('background-image', 'none');
    }

    doc.documentElement.style.setProperty('color-scheme', 'dark', 'important');
    doc.documentElement.style.setProperty('background-color', surface, 'important');
    paintLinks();
  };

  paint();
  const observer =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(paint) : null;
  observer?.observe(host.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme'],
  });
  const media =
    host.defaultView && typeof host.defaultView.matchMedia === 'function'
      ? host.defaultView.matchMedia('(prefers-color-scheme: dark)')
      : null;
  media?.addEventListener?.('change', paint);

  return () => {
    observer?.disconnect();
    media?.removeEventListener?.('change', paint);
    restore();
  };
}
