import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mirrorDarkThemeCss } from '../mirrorDarkThemeCss';
import { COLOR_PALETTES, DEFAULT_COLOR_PALETTE, RENAMED_COLOR_PALETTES, getColorPalette } from './appearance';

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(srcDir, '..');

function normalizeDecls(block: string): string[] {
  return block
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

describe('mirrorDarkThemeCss', () => {
  it('mirrors top-level and comma-separated dark root rules into prefers-color-scheme media queries', () => {
    const input = [
      ':root {',
      '  --a: 1;',
      '}',
      '',
      ':root[data-theme="dark"],',
      ':root[data-theme="dark"][data-palette] {',
      '  --a: 2;',
      '}',
      '',
    ].join('\n');

    expect(mirrorDarkThemeCss(input)).toBe(
      [
        ':root {',
        '  --a: 1;',
        '}',
        '',
        ':root[data-theme="dark"],',
        ':root[data-theme="dark"][data-palette] {',
        '  --a: 2;',
        '}',
        '',
        '@media (prefers-color-scheme: dark) {',
        '  :root:not([data-theme="light"]),',
        '  :root:not([data-theme="light"])[data-palette] {',
        '    --a: 2;',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('mirrors nested dark rules inside @supports blocks', () => {
    const input = [
      '@supports (color: color-mix(in srgb, white 50%, black)) {',
      '  :root[data-theme="dark"][data-color-filters="on"] {',
      '    --c: blue;',
      '  }',
      '}',
    ].join('\n');

    const output = mirrorDarkThemeCss(input);
    expect(output).toContain(
      '@media (prefers-color-scheme: dark) {\n    :root:not([data-theme="light"])[data-color-filters="on"] {\n      --c: blue;\n    }\n  }',
    );
  });

  it('mirrors unquoted, spaced, and case-flagged dark attribute spellings and rejects ambiguous ones', () => {
    const input = [
      ':root[data-theme=dark] { --a: 1; }',
      ':root[ data-theme = "dark" ] { --b: 2; }',
      ':root[data-theme=\'dark\' i] { --c: 3; }',
    ].join('\n');
    const output = mirrorDarkThemeCss(input);
    expect(output.match(/@media \(prefers-color-scheme: dark\)/g)).toHaveLength(3);
    expect(output).toContain(':root:not([data-theme="light"]) { --a: 1; }');
    expect(output).toContain(':root:not([data-theme="light"]) { --b: 2; }');
    expect(output).toContain(':root:not([data-theme="light"]) { --c: 3; }');

    expect(() => mirrorDarkThemeCss(':root[data-theme^="da"] { --a: 1; }')).toThrow(/Unsupported data-theme selector/);
    expect(() => mirrorDarkThemeCss(':root-extra[data-theme="dark"] { --a: 1; }')).toThrow(
      /Unsupported dark-theme selector/,
    );
    expect(() => mirrorDarkThemeCss(':root:not([data-theme="dark"]) { --a: 1; }')).toThrow(
      /Unsupported dark-theme selector/,
    );
  });

  it('rejects manual prefers-color-scheme dark blocks and mixed selector lists', () => {
    expect(() =>
      mirrorDarkThemeCss('@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --a: 1; } }'),
    ).toThrow(/Do not author @media \(prefers-color-scheme: dark\)/);
    expect(() =>
      mirrorDarkThemeCss(':root[data-theme="dark"], .other { --a: 1; }'),
    ).toThrow(/Mixed dark-theme/);
    expect(() => mirrorDarkThemeCss(':root[data-theme="dark"] { --a: 1;')).toThrow(/Unterminated CSS block/);
  });

  it('expands every dark-mode block in web/src/themes.css with exact declaration parity', () => {
    const source = fs.readFileSync(path.join(srcDir, 'themes.css'), 'utf8');
    const expanded = mirrorDarkThemeCss(source).replace(/\/\*[\s\S]*?\*\//g, '');

    const darkBlocks = [
      ...expanded.matchAll(/(:root\[\s*data-theme\s*=\s*(?:(["'])dark\2|dark)(?:\s+[is])?\s*\][^{]*)\{([^{}]+)\}/gi),
    ];
    const mediaBlocks = [
      ...expanded.matchAll(/@media \(prefers-color-scheme: dark\)\s*\{\s*([^{]+)\{([^{}]+)\}\s*\}/g),
    ];

    // One block per palette, plus derived tokens and the color-blindness filter, each with a
    // second block for browsers that support color-mix().
    expect(darkBlocks).toHaveLength(COLOR_PALETTES.length + 4);
    expect(mediaBlocks).toHaveLength(darkBlocks.length);
    for (let i = 0; i < darkBlocks.length; i += 1) {
      const darkDecls = normalizeDecls(darkBlocks[i]![3]!);
      const mediaDecls = normalizeDecls(mediaBlocks[i]![2]!);
      expect(mediaDecls).toEqual(darkDecls);
    }
  });

  it('aligns boot, root and PWA fallback colors with the default palette', () => {
    const palette = getColorPalette(DEFAULT_COLOR_PALETTE);
    const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(webDir, 'public/site.webmanifest'), 'utf8'));
    expect(html).toContain(`? savedPalette : '${palette.id}'`);
    for (const [shell, surface] of [
      [palette.lightShell, palette.lightSurface],
      [palette.darkShell, palette.darkSurface],
    ]) {
      expect(html).toContain(`name="theme-color" content="${shell}"`);
      expect(html).toContain(`--boot-shell: ${shell};`);
      expect(html).toContain(`--boot-surface: ${surface};`);
    }
    expect(manifest.theme_color).toBe(palette.darkSurface);
    expect(manifest.background_color).toBe(palette.darkSurface);
  });

  it('keeps pre-paint palette shell and surface colors in web/index.html aligned with themes.css', () => {
    const themesCss = fs.readFileSync(path.join(srcDir, 'themes.css'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    const entryRe =
      /'([a-z-]+)':\s*\{\s*l:\s*'(#[0-9a-f]{6})',\s*d:\s*'(#[0-9a-f]{6})',\s*ls:\s*'(#[0-9a-f]{6})',\s*ds:\s*'(#[0-9a-f]{6})'\s*\}/gi;
    const htmlEntries = [...indexHtml.matchAll(entryRe)];
    expect(htmlEntries.map((entry) => entry[1])).toEqual(COLOR_PALETTES.map((p) => p.id));
    const renamed = [...indexHtml.matchAll(/'(theme-\d)': '([a-z-]+)'/g)].map(([, from, to]) => [from, to]);
    expect(Object.fromEntries(renamed)).toEqual(RENAMED_COLOR_PALETTES);

    const readToken = (selector: string, token: string): string | null => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const blockMatch = new RegExp(`${escaped}\\s*\\{([^{}]+)\\}`).exec(themesCss);
      if (!blockMatch) return null;
      const tokenMatch = new RegExp(`${token}:\\s*(#[0-9a-f]{6})\\s*;`, 'i').exec(blockMatch[1]!);
      return tokenMatch?.[1]?.toLowerCase() ?? null;
    };

    for (const [, id, lightShell, darkShell, lightSurface, darkSurface] of htmlEntries) {
      expect(readToken(`:root[data-palette="${id}"]`, '--nara-shell')).toBe(lightShell!.toLowerCase());
      expect(readToken(`:root[data-palette="${id}"]`, '--nara-surface')).toBe(lightSurface!.toLowerCase());
      expect(readToken(`:root[data-theme="dark"][data-palette="${id}"]`, '--nara-shell')).toBe(
        darkShell!.toLowerCase(),
      );
      expect(readToken(`:root[data-theme="dark"][data-palette="${id}"]`, '--nara-surface')).toBe(
        darkSurface!.toLowerCase(),
      );
    }
  });

  it('resolves every @import in styles.css and confines numeric z-index literals to tokens.css', () => {
    const manifest = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8');
    const imports = manifest
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = /^@import '\.\/(styles\/[a-z0-9-]+\.css)';$/.exec(line);
        expect(match).not.toBeNull();
        return match![1]!;
      });

    expect(imports[0]).toBe('styles/tokens.css');
    const stylesOnDisk = fs
      .readdirSync(path.join(srcDir, 'styles'))
      .filter((name) => name.endsWith('.css'))
      .map((name) => `styles/${name}`)
      .sort();
    expect([...imports].sort()).toEqual(stylesOnDisk);

    const zTokens = new Set(
      [...fs.readFileSync(path.join(srcDir, 'styles/tokens.css'), 'utf8').matchAll(/(--nara-z-[a-z-]+)\s*:\s*\d+;/g)].map(
        (match) => match[1]!,
      ),
    );
    expect(zTokens.size).toBeGreaterThan(0);

    for (const rel of imports) {
      const content = fs.readFileSync(path.join(srcDir, rel), 'utf8');
      const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '');
      const opens = (stripped.match(/\{/g) ?? []).length;
      const closes = (stripped.match(/\}/g) ?? []).length;
      expect(opens, `balanced braces in ${rel}`).toBe(closes);
      if (rel === 'styles/tokens.css') continue;
      for (const match of stripped.matchAll(/z-index\s*:\s*([^;]+);/g)) {
        const value = match[1]!.trim();
        const varMatch = /^var\((--nara-z-[a-z-]+)\)$/.exec(value);
        expect(varMatch, `expected semantic --nara-z-* token in ${rel}, got z-index: ${value}`).not.toBeNull();
        expect(zTokens.has(varMatch![1]!), `defined z-index token ${varMatch![1]}`).toBe(true);
      }
    }
  });
});
