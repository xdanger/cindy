import { createElement, useEffect, useState } from 'react';
import { PROJECT_ICON_COLORS } from '@cindy/maker-shared/project-alias-sync';
import { projectSymbolDrawing, type ProjectSymbolName } from '@cindy/maker-shared/project-symbol-icons';
import { loadProjectImage } from '../projectImages';

const COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'gray',
  'pink',
  'coral',
  'teal',
  'indigo',
  'white',
] as const;
type Color = (typeof COLORS)[number] | 'default';

/** White cannot tell two generated identities apart, so it is only ever an explicit choice. */
const GENERATED_COLORS = COLORS.slice(0, -1);

function parseTinted(value: string, prefix: string): { body: string; color: Color } | null {
  if (!value.startsWith(prefix)) return null;
  const [body = '', color = 'default', ...rest] = value.slice(prefix.length).split(':');
  if (rest.length > 0 || !body) return null;
  if (color === 'default' || (COLORS as readonly string[]).includes(color)) return { body, color: color as Color };
  return (PROJECT_ICON_COLORS as readonly string[]).includes(color) ? { body, color: 'default' } : null;
}

/**
 * The initials and color a project without an icon gets. Same rule as the desktop
 * (`defaultProjectLetters` / `defaultProjectColor` in maker-shared), so a project looks the same
 * on both.
 */
export function generatedProjectIdentity(name: string): { letters: string; color: Color } {
  const normalized = name.normalize('NFKC');
  const words = normalized.replace(/([a-z0-9])([A-Z])/g, '$1 $2').match(/[\p{L}\p{N}]+/gu) ?? [];
  let letters = 'P';
  if (words.length > 0) {
    const first = Array.from(words[0]!);
    const wide = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(first[0]!);
    const initials =
      words.length > 1
        ? first[0]! + Array.from(words[words.length - 1]!)[0]!
        : first.slice(0, wide ? 2 : 1).join('');
    letters = Array.from(initials.toUpperCase()).slice(0, 2).join('');
  }
  const seed = normalized.trim().toLocaleLowerCase('en-US') || 'project';
  let index = 0;
  for (const glyph of seed) index = (index * 31 + glyph.codePointAt(0)!) % GENERATED_COLORS.length;
  return { letters, color: GENERATED_COLORS[index]! };
}

function useProjectImage(icon: string | null, deviceId: string, dir: string): string | null {
  const wanted = icon?.startsWith('cindy-media://') ? icon : null;
  const [loaded, setLoaded] = useState<{ key: string; src: string | null } | null>(null);
  const key = wanted ? `${deviceId}\u0000${dir}\u0000${wanted}` : null;
  useEffect(() => {
    if (!wanted || !key) return;
    let live = true;
    void loadProjectImage(deviceId, dir, wanted).then((src) => {
      if (live) setLoaded({ key, src });
    });
    return () => {
      live = false;
    };
  }, [wanted, key, deviceId, dir]);
  return key && loaded?.key === key ? loaded.src : null;
}

export function ProjectIcon({
  icon,
  name,
  deviceId,
  dir,
  size = 28,
  inline = false,
}: {
  icon: string | null;
  name: string;
  deviceId: string;
  dir: string;
  size?: number;
  inline?: boolean;
}) {
  const image = useProjectImage(icon, deviceId, dir);
  const textScale = (text: string) => (Array.from(text).length < 2 ? 0.64 : 0.57);
  const frame = (color: Color, body: React.ReactNode, extra = '', inlineScale = 0.64) => (
    <span
      className={`nara-project-icon${extra}${inline ? ' is-inline' : ''}`}
      data-color={color}
      style={{
        width: inline && inlineScale < 0.64 ? 'auto' : size,
        minWidth: size,
        height: size,
        paddingInline: inline && inlineScale < 0.64 ? 2 : undefined,
        fontSize: Math.round(size * (inline ? (extra === ' is-emoji' ? 0.86 : inlineScale) : 0.42)),
      }}
      aria-hidden="true"
    >
      {body}
    </span>
  );

  if (image) return frame('default', <img src={image} alt="" />, ' is-image');

  const symbol = icon ? parseTinted(icon, 'symbol:') : null;
  if (symbol) {
    let drawing: ReturnType<typeof projectSymbolDrawing> | null = null;
    try {
      drawing = projectSymbolDrawing(symbol.body as ProjectSymbolName, symbol.color);
    } catch {
      drawing = null;
    }
    if (drawing?.node) {
      const glyph = inline ? size : Math.round(size * 0.58);
      return frame(
        symbol.color,
        <svg
          width={glyph}
          height={glyph}
          viewBox="0 0 24 24"
          fill={drawing.filled ? 'currentColor' : 'none'}
          stroke={drawing.filled ? 'none' : 'currentColor'}
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {drawing.node.map(([tag, attrs], index) => createElement(tag, { ...attrs, key: index }))}
        </svg>,
        ' is-symbol',
      );
    }
  }

  const letters = icon ? parseTinted(icon, 'text:') : null;
  if (letters) return frame(letters.color, letters.body, '', textScale(letters.body));

  // Anything else the device stores as an icon is a single emoji.
  if (icon && !icon.includes(':')) return frame('default', icon, ' is-emoji');

  const generated = generatedProjectIdentity(name);
  return frame(generated.color, generated.letters, '', textScale(generated.letters));
}
