import type { Mark as PMMark, Node as PMNode, Schema } from '@tiptap/pm/model';

export interface ParseMarkdownOptions {
  preserveUrls?: boolean;
}

const BARE_URL_CHARS =
  '[^\\s<>\'"\\u3000-\\u3002\\u3008-\\u3011\\u3014-\\u301f\\u2018-\\u201f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65]';
const BARE_URL_AT_START_RE = new RegExp(`^https?:\\/\\/${BARE_URL_CHARS}+`);
const MD_URL_AT_START_RE = /^https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*/;
const TRAILING_URL_PUNCT_RE = /[.,;:!?'"\}]$/;

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function addMarkUnique(marks: readonly PMMark[], mark: PMMark): PMMark[] {
  if (marks.some((m) => m.type === mark.type)) return [...marks];
  return [...marks, mark];
}

export function trimBareUrl(raw: string): { url: string; trailing: string } {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(') openParen += 1;
    else if (ch === ')') closeParen += 1;
    else if (ch === '[') openBracket += 1;
    else if (ch === ']') closeBracket += 1;
  }

  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (TRAILING_URL_PUNCT_RE.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      continue;
    }
    if (ch === ']' && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

function matchUrlAt(
  text: string,
  idx: number,
): { length: number; isExplicitDestination: boolean } | null {
  if (!text.startsWith('https://', idx) && !text.startsWith('http://', idx)) return null;
  const isExplicitDestination = idx >= 2 && text[idx - 2] === ']' && text[idx - 1] === '(';
  if (isExplicitDestination) {
    const match = MD_URL_AT_START_RE.exec(text.slice(idx));
    return match ? { length: match[0].length, isExplicitDestination: true } : null;
  }
  const match = BARE_URL_AT_START_RE.exec(text.slice(idx));
  if (!match) return null;
  const { url } = trimBareUrl(match[0]);
  return url ? { length: url.length, isExplicitDestination: false } : null;
}

export function isRecursiveGlobDoubleStar(text: string, idx: number): boolean {
  const prev = text[idx - 1];
  if (text[idx + 2] !== '/') return false;
  if (prev === '/') return true;
  if (
    prev === undefined ||
    prev === ' ' ||
    prev === '\t' ||
    prev === ',' ||
    prev === ';' ||
    prev === '(' ||
    prev === '[' ||
    prev === '{' ||
    prev === '='
  ) {
    let end = idx + 3;
    while (end < text.length && !/[\s,;()[\]{}=]/.test(text[end]!)) {
      end += 1;
    }
    const tokenBody = text
      .slice(idx + 3, end)
      .replace(/\*\*[.,:!?'"”’。，！？]*$/, '');
    return tokenBody.includes('*') || tokenBody.includes('?');
  }
  return false;
}

function countNonOverlapping(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function findClosingBackticks(text: string, from: number, tickCount: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0;
      while (i + run < text.length && text[i + run] === '`') run += 1;
      if (run === tickCount) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findMatchingDelimiter(
  text: string,
  from: number,
  delimiter: string,
  opts?: { singleStar?: boolean; preserveUrls?: boolean },
): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingBackticks(text, i + ticks, ticks);
      if (closeIdx >= 0) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    if (opts?.preserveUrls && text[i] === 'h') {
      const urlMatch = matchUrlAt(text, i);
      if (urlMatch) {
        let skipLen = urlMatch.length;
        if (!urlMatch.isExplicitDestination) {
          const rawUrl = text.slice(i, i + urlMatch.length);
          if (
            rawUrl.endsWith(delimiter) &&
            countNonOverlapping(rawUrl, delimiter) % 2 === 1
          ) {
            skipLen -= delimiter.length;
          }
        }
        if (skipLen > 0) {
          i += skipLen;
          continue;
        }
      }
    }

    if (text.startsWith(delimiter, i)) {
      const prev = text[i - 1];
      if (opts?.singleStar) {
        const next = text[i + 1];
        if (
          prev !== '*' &&
          next !== '*' &&
          prev !== ' ' &&
          prev !== '\t' &&
          prev !== '/' &&
          !isAsciiAlphaNum(next)
        ) {
          return i;
        }
      } else if (prev === ' ' || prev === '\t') {
        i += 1;
        continue;
      } else if (delimiter === '**') {
        if (isRecursiveGlobDoubleStar(text, i)) {
          i += 2;
          continue;
        }
        let runEnd = i;
        while (runEnd < text.length && text[runEnd] === '*') runEnd += 1;
        return runEnd - 2;
      } else {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

export function parseInlineToNodes(
  text: string,
  schema: Schema,
  activeMarks: readonly PMMark[] = [],
  opts?: ParseMarkdownOptions,
): PMNode[] {
  if (!text) return [];
  const nodes: PMNode[] = [];
  let plainBuffer = '';
  const failedFrom = { '***': Infinity, '**': Infinity, '~~': Infinity, '*': Infinity };
  const failedBacktickFrom = new Map<number, number>();
  const preserveUrls = Boolean(opts?.preserveUrls);

  const findDelim = (
    searchFrom: number,
    delim: '***' | '**' | '~~' | '*',
    singleStar = false,
  ): number => {
    if (searchFrom >= failedFrom[delim]) return -1;
    const found = findMatchingDelimiter(text, searchFrom, delim, {
      singleStar,
      preserveUrls,
    });
    if (found < 0 && searchFrom < failedFrom[delim]) {
      failedFrom[delim] = searchFrom;
    }
    return found;
  };

  const flushPlain = () => {
    if (!plainBuffer) return;
    nodes.push(schema.text(plainBuffer, activeMarks));
    plainBuffer = '';
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const searchFrom = i + ticks;
      const minFailed = failedBacktickFrom.get(ticks) ?? Infinity;
      const closeIdx =
        searchFrom >= minFailed ? -1 : findClosingBackticks(text, searchFrom, ticks);
      if (closeIdx < 0 && searchFrom < minFailed) {
        failedBacktickFrom.set(ticks, searchFrom);
      }
      if (closeIdx > searchFrom && schema.marks.code) {
        let codeContent = text.slice(searchFrom, closeIdx);
        if (
          codeContent.length >= 2 &&
          codeContent.startsWith(' ') &&
          codeContent.endsWith(' ') &&
          /[^ ]/.test(codeContent)
        ) {
          codeContent = codeContent.slice(1, -1);
        }
        if (codeContent.length > 0) {
          flushPlain();
          nodes.push(schema.text(codeContent, [schema.marks.code.create()]));
          i = closeIdx + ticks;
          continue;
        }
      }
      plainBuffer += text.slice(i, searchFrom);
      i = searchFrom;
      continue;
    }

    if (preserveUrls && ch === 'h') {
      const urlMatch = matchUrlAt(text, i);
      if (urlMatch) {
        plainBuffer += text.slice(i, i + urlMatch.length);
        i += urlMatch.length;
        continue;
      }
    }

    if (
      text.startsWith('***', i) &&
      text[i + 3] !== '*' &&
      text[i + 3] !== ' ' &&
      text[i + 3] !== '\t' &&
      schema.marks.bold &&
      schema.marks.italic
    ) {
      const closeTriple = findDelim(i + 3, '***');
      if (closeTriple > i + 3) {
        flushPlain();
        const inner = text.slice(i + 3, closeTriple);
        const nextMarks = addMarkUnique(
          addMarkUnique(activeMarks, schema.marks.bold.create()),
          schema.marks.italic.create(),
        );
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeTriple + 3;
        continue;
      }
      const innerDoubleClose = findDelim(i + 3, '**');
      if (innerDoubleClose > i + 3) {
        const outerSingleClose = findDelim(innerDoubleClose + 2, '*', true);
        if (outerSingleClose > innerDoubleClose + 2) {
          flushPlain();
          const inner = text.slice(i + 1, outerSingleClose);
          const nextMarks = addMarkUnique(activeMarks, schema.marks.italic.create());
          nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
          i = outerSingleClose + 1;
          continue;
        }
      }
      const innerSingleClose = findDelim(i + 3, '*', true);
      if (innerSingleClose > i + 3) {
        const outerDoubleClose = findDelim(innerSingleClose + 1, '**');
        if (outerDoubleClose > innerSingleClose + 1) {
          flushPlain();
          const inner = text.slice(i + 2, outerDoubleClose);
          const nextMarks = addMarkUnique(activeMarks, schema.marks.bold.create());
          nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
          i = outerDoubleClose + 2;
          continue;
        }
      }
    }

    if (
      text.startsWith('**', i) &&
      !isRecursiveGlobDoubleStar(text, i) &&
      text[i + 2] !== '*' &&
      text[i + 2] !== ' ' &&
      text[i + 2] !== '\t' &&
      schema.marks.bold
    ) {
      const closeIdx = findDelim(i + 2, '**');
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = text.slice(i + 2, closeIdx);
        const nextMarks = addMarkUnique(activeMarks, schema.marks.bold.create());
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeIdx + 2;
        continue;
      }
    }

    if (
      text.startsWith('~~', i) &&
      text[i + 2] !== '~' &&
      text[i + 2] !== ' ' &&
      text[i + 2] !== '\t' &&
      schema.marks.strike
    ) {
      const closeIdx = findDelim(i + 2, '~~');
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = text.slice(i + 2, closeIdx);
        const nextMarks = addMarkUnique(activeMarks, schema.marks.strike.create());
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeIdx + 2;
        continue;
      }
    }

    if (
      ch === '*' &&
      text[i - 1] !== '*' &&
      text[i - 1] !== '/' &&
      text[i + 1] !== '*' &&
      text[i + 1] !== ' ' &&
      text[i + 1] !== '\t' &&
      !isAsciiAlphaNum(text[i - 1]) &&
      schema.marks.italic
    ) {
      const closeIdx = findDelim(i + 1, '*', true);
      if (closeIdx > i + 1) {
        flushPlain();
        const inner = text.slice(i + 1, closeIdx);
        const nextMarks = addMarkUnique(activeMarks, schema.marks.italic.create());
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeIdx + 1;
        continue;
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}
