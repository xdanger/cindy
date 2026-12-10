const GROUPING_AT_RULES = new Set([
  'media',
  'supports',
  'layer',
  'container',
  'scope',
  'starting-style',
]);

const DARK_THEME_ATTR_RE = /\[\s*data-theme\s*=\s*(?:(["'])dark\1|dark)(?:\s+[is])?\s*\]/gi;
const ANY_DATA_THEME_ATTR_RE = /\[\s*data-theme(?=[\s~|^$*=\]])/i;
const LIGHT_ONLY_NOT_RE = /:not\(\s*\[\s*data-theme\s*=\s*(?:(["'])light\1|light)(?:\s+[is])?\s*\]\s*\)/gi;
const ROOT_PREFIX_RE = /^:root(?![a-z0-9_-])/i;
const DARK_SCHEME_MEDIA_RE = /^@media\b[\s\S]*prefers-color-scheme\s*:\s*dark\b/i;

function skipComment(css: string, start: number): number {
  const end = css.indexOf('*/', start + 2);
  if (end < 0) {
    throw new Error(`Unterminated CSS comment at offset ${start}`);
  }
  return end + 2;
}

function skipString(css: string, start: number): number {
  const quote = css[start];
  let index = start + 1;
  while (index < css.length) {
    const ch = css[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) {
      return index + 1;
    }
    index += 1;
  }
  throw new Error(`Unterminated CSS string at offset ${start}`);
}

function findMatchingBrace(css: string, openBrace: number): number {
  let depth = 1;
  let index = openBrace + 1;
  while (index < css.length) {
    const ch = css[index];
    if (ch === '/' && css[index + 1] === '*') {
      index = skipComment(css, index);
      continue;
    }
    if (ch === '"' || ch === "'") {
      index = skipString(css, index);
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
    index += 1;
  }
  throw new Error(`Unterminated CSS block starting at offset ${openBrace}`);
}

function splitLeadingTrivia(segment: string): { leading: string; content: string } {
  let index = 0;
  while (index < segment.length) {
    const ch = segment[index];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      index += 1;
      continue;
    }
    if (ch === '/' && segment[index + 1] === '*') {
      index = skipComment(segment, index);
      continue;
    }
    break;
  }
  return {
    leading: segment.slice(0, index),
    content: segment.slice(index),
  };
}

function stripComments(css: string): string {
  let out = '';
  let index = 0;
  while (index < css.length) {
    const ch = css[index];
    if (ch === '/' && css[index + 1] === '*') {
      index = skipComment(css, index);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipString(css, index);
      out += css.slice(index, end);
      index = end;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function splitSelectorList(prelude: string): string[] {
  const selectors: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let index = 0;
  while (index < prelude.length) {
    const ch = prelude[index];
    if (ch === '"' || ch === "'") {
      index = skipString(prelude, index);
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth -= 1;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth -= 1;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      selectors.push(prelude.slice(start, index).trim());
      start = index + 1;
    }
    index += 1;
  }
  selectors.push(prelude.slice(start).trim());
  return selectors.filter(Boolean);
}

function toSystemDarkSelectorList(prelude: string): string[] | null {
  const selectors = splitSelectorList(stripComments(prelude));
  if (selectors.length === 0) return null;
  let matchedCount = 0;
  const mirrored = selectors.map((selector) => {
    const matches = [...selector.matchAll(DARK_THEME_ATTR_RE)];
    if (matches.length === 0) {
      const withoutLightNot = selector.replace(LIGHT_ONLY_NOT_RE, '');
      if (ANY_DATA_THEME_ATTR_RE.test(withoutLightNot)) {
        throw new Error(`Unsupported data-theme selector in themes.css: ${selector}`);
      }
      return null;
    }
    if (matches.length > 1 || !ROOT_PREFIX_RE.test(selector) || /:not\([^)]*data-theme/i.test(selector)) {
      throw new Error(`Unsupported dark-theme selector in themes.css: ${selector}`);
    }
    const candidate = selector.replace(DARK_THEME_ATTR_RE, ':not([data-theme="light"])');
    if (ANY_DATA_THEME_ATTR_RE.test(candidate.replace(LIGHT_ONLY_NOT_RE, ''))) {
      throw new Error(`Unsupported data-theme selector in themes.css: ${selector}`);
    }
    matchedCount += 1;
    return candidate;
  });
  if (matchedCount === 0) return null;
  if (matchedCount !== selectors.length) {
    throw new Error(`Mixed dark-theme and non-dark selector list in themes.css: ${prelude.trim()}`);
  }
  return mirrored as string[];
}

function indentBlockBody(body: string, extraIndent: string): string {
  return body.replace(/\n/g, `\n${extraIndent}`).replace(/\n[ \t]+(?=\n)/g, '\n');
}

function trailingIndentOf(leading: string): string {
  const lastNewline = leading.lastIndexOf('\n');
  const tail = lastNewline >= 0 ? leading.slice(lastNewline + 1) : leading;
  return /^[ \t]*$/.test(tail) ? tail : '';
}

function transformBlockList(css: string): string {
  let out = '';
  let segmentStart = 0;
  let index = 0;

  while (index < css.length) {
    const ch = css[index];
    if (ch === '/' && css[index + 1] === '*') {
      index = skipComment(css, index);
      continue;
    }
    if (ch === '"' || ch === "'") {
      index = skipString(css, index);
      continue;
    }
    if (ch === ';') {
      out += css.slice(segmentStart, index + 1);
      index += 1;
      segmentStart = index;
      continue;
    }
    if (ch === '}') {
      throw new Error(`Unexpected closing brace at offset ${index}`);
    }
    if (ch === '{') {
      const closeBrace = findMatchingBrace(css, index);
      const rawPrelude = css.slice(segmentStart, index);
      const body = css.slice(index + 1, closeBrace);
      const { leading, content } = splitLeadingTrivia(rawPrelude);
      const normalizedPrelude = stripComments(content).trim();

      if (normalizedPrelude.startsWith('@')) {
        if (DARK_SCHEME_MEDIA_RE.test(normalizedPrelude)) {
          throw new Error(
            'Do not author @media (prefers-color-scheme: dark) manually in themes.css; define :root[data-theme="dark"] once and let mirrorDarkThemeCss emit the media query.',
          );
        }
        const atNameMatch = /^@([a-z-]+)/i.exec(normalizedPrelude);
        const atName = atNameMatch?.[1]?.toLowerCase() ?? '';
        const nextBody = GROUPING_AT_RULES.has(atName) ? transformBlockList(body) : body;
        out += `${rawPrelude}{${nextBody}}`;
      } else {
        const mirroredSelectors = toSystemDarkSelectorList(content);
        const originalRule = `${rawPrelude}{${body}}`;
        if (!mirroredSelectors) {
          out += originalRule;
        } else {
          const indent = trailingIndentOf(leading);
          const innerIndent = `${indent}  `;
          const selectorBlock = mirroredSelectors.join(`,\n${innerIndent}`);
          out +=
            originalRule +
            `\n\n${indent}@media (prefers-color-scheme: dark) {\n${innerIndent}${selectorBlock} {${indentBlockBody(body, '  ')}}\n${indent}}`;
        }
      }

      index = closeBrace + 1;
      segmentStart = index;
      continue;
    }
    index += 1;
  }

  out += css.slice(segmentStart);
  return out;
}

export function mirrorDarkThemeCss(css: string): string {
  return transformBlockList(css);
}
