import { Fragment, type Node as PMNode, type Slice } from '@tiptap/pm/model';
import { docHasSendableText } from './shared';

function formatInlineCode(text: string): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      current += 1;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

type EmphasisMark = 'strike' | 'bold' | 'italic';

const EMPHASIS_ORDER: readonly EmphasisMark[] = ['strike', 'bold', 'italic'];
const EMPHASIS_DELIMITER: Record<EmphasisMark, string> = {
  strike: '~~',
  bold: '**',
  italic: '*',
};

function serializeInlineFragment(fragment: Fragment): string {
  interface InlineSegment {
    kind: 'text' | 'break';
    text: string;
    code: boolean;
    bold: boolean;
    italic: boolean;
    strike: boolean;
  }

  const segments: InlineSegment[] = [];
  fragment.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      segments.push({
        kind: 'break',
        text: '\n',
        code: false,
        bold: false,
        italic: false,
        strike: false,
      });
      return;
    }
    if (!child.isText || !child.text) return;
    const hasMark = (name: string) => child.marks.some((m) => m.type.name === name);
    const code = hasMark('code');
    segments.push({
      kind: 'text',
      text: child.text,
      code,
      bold: !code && hasMark('bold'),
      italic: !code && hasMark('italic'),
      strike: !code && hasMark('strike'),
    });
  });

  const merged: InlineSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.kind === 'text' &&
      seg.kind === 'text' &&
      prev.code === seg.code &&
      prev.bold === seg.bold &&
      prev.italic === seg.italic &&
      prev.strike === seg.strike
    ) {
      prev.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }

  const hasEmphasis = (seg: InlineSegment, mark: EmphasisMark): boolean =>
    seg.kind === 'text' && !seg.code && seg[mark];

  const markRunLength = (startIdx: number, mark: EmphasisMark): number => {
    let len = 0;
    for (let j = startIdx; j < merged.length; j += 1) {
      if (!hasEmphasis(merged[j]!, mark)) break;
      len += 1;
    }
    return len;
  };

  let out = '';
  const openMarks: EmphasisMark[] = [];

  const closeTopMark = () => {
    const mark = openMarks.pop();
    if (!mark) return;
    const delim = EMPHASIS_DELIMITER[mark];
    const trailMatch = /([ \t]+)$/.exec(out);
    if (trailMatch) {
      out = out.slice(0, -trailMatch[1]!.length) + delim + trailMatch[1]!;
    } else {
      out += delim;
    }
  };

  const closeDownTo = (targetLen: number) => {
    while (openMarks.length > targetLen) {
      closeTopMark();
    }
  };

  for (let i = 0; i < merged.length; i += 1) {
    const seg = merged[i]!;
    if (seg.kind === 'break') {
      closeDownTo(0);
      out += '\n';
      continue;
    }
    if (seg.code) {
      closeDownTo(0);
      out += formatInlineCode(seg.text);
      continue;
    }

    const activeSet = new Set<EmphasisMark>();
    for (const mark of EMPHASIS_ORDER) {
      if (seg[mark]) activeSet.add(mark);
    }

    if (!/\S/.test(seg.text) && openMarks.length === 0) {
      const anyContinues = [...activeSet].some((m) => markRunLength(i, m) > 1);
      if (!anyContinues) {
        out += seg.text;
        continue;
      }
    }

    let keepCount = openMarks.length;
    for (let k = 0; k < openMarks.length; k += 1) {
      if (!activeSet.has(openMarks[k]!)) {
        keepCount = k;
        break;
      }
    }
    closeDownTo(keepCount);

    const toOpen = EMPHASIS_ORDER.filter((m) => activeSet.has(m) && !openMarks.includes(m));
    toOpen.sort((a, b) => {
      const diff = markRunLength(i, b) - markRunLength(i, a);
      if (diff !== 0) return diff;
      return EMPHASIS_ORDER.indexOf(a) - EMPHASIS_ORDER.indexOf(b);
    });

    let text = seg.text;
    if (toOpen.length > 0 && openMarks.length === 0) {
      const leadMatch = /^([ \t]+)/.exec(text);
      if (leadMatch) {
        out += leadMatch[1]!;
        text = text.slice(leadMatch[1]!.length);
      }
    }

    for (const mark of toOpen) {
      openMarks.push(mark);
      out += EMPHASIS_DELIMITER[mark];
    }

    out += text;
  }

  closeDownTo(0);
  return out;
}

function serializeInlineContent(parent: PMNode): string {
  return serializeInlineFragment(parent.content);
}

function serializeCodeBlock(node: PMNode): string {
  const language = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
  const body = node.textContent;
  let maxBackticks = 2;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length;
  }
  const fence = '`'.repeat(maxBackticks + 1);
  return `${fence}${language}\n${body}\n${fence}`;
}

function serializeBlockNode(node: PMNode, indent = ''): string {
  switch (node.type.name) {
    case 'paragraph': {
      const text = serializeInlineContent(node);
      return indent ? `${indent}${text}` : text;
    }
    case 'heading': {
      const level = Math.min(3, Math.max(1, Number(node.attrs.level) || 1));
      const prefix = `${'#'.repeat(level)} `;
      return `${indent}${prefix}${serializeInlineContent(node)}`;
    }
    case 'codeBlock': {
      const raw = serializeCodeBlock(node);
      if (!indent) return raw;
      return raw
        .split('\n')
        .map((line) => (line ? `${indent}${line}` : ''))
        .join('\n');
    }
    case 'blockquote': {
      const innerLines: string[] = [];
      node.forEach((child) => {
        innerLines.push(...serializeBlockNode(child).split('\n'));
      });
      return innerLines
        .map((line) => (line ? `${indent}> ${line}` : `${indent}>`))
        .join('\n');
    }
    case 'bulletList': {
      const marker =
        node.attrs.marker === '*' || node.attrs.marker === '+' ? node.attrs.marker : '-';
      const lines: string[] = [];
      node.forEach((item) => {
        lines.push(...serializeListItem(item, `${marker} `, indent));
      });
      return lines.join('\n');
    }
    case 'orderedList': {
      const start =
        Number.isInteger(Number(node.attrs.start)) && Number(node.attrs.start) > 0
          ? Number(node.attrs.start)
          : 1;
      const lines: string[] = [];
      let idx = 0;
      node.forEach((item) => {
        lines.push(...serializeListItem(item, `${start + idx}. `, indent));
        idx += 1;
      });
      return lines.join('\n');
    }
    default: {
      return `${indent}${node.textContent}`;
    }
  }
}

function serializeListItem(item: PMNode, markerPrefix: string, indent: string): string[] {
  const lines: string[] = [];
  const childIndent = `${indent}${' '.repeat(markerPrefix.length)}`;
  item.forEach((child, _offset, index) => {
    if (index === 0 && child.type.name === 'paragraph') {
      const text = serializeInlineContent(child);
      const subLines = text.split('\n');
      lines.push(`${indent}${markerPrefix}${subLines[0] ?? ''}`);
      for (let k = 1; k < subLines.length; k += 1) {
        lines.push(`${childIndent}${subLines[k]}`);
      }
      return;
    }
    lines.push(...serializeBlockNode(child, childIndent).split('\n'));
  });
  return lines;
}

export function serializeFragmentToMarkdown(fragment: Fragment): string {
  if (fragment.childCount === 0) return '';
  let allInline = true;
  fragment.forEach((child) => {
    if (!child.isInline) allInline = false;
  });
  if (allInline) {
    return serializeInlineFragment(fragment);
  }
  const lines: string[] = [];
  fragment.forEach((child) => {
    if (child.isInline) {
      lines.push(serializeInlineFragment(Fragment.from(child)));
    } else if (child.type.name === 'listItem') {
      lines.push(...serializeListItem(child, '- ', ''));
    } else {
      lines.push(serializeBlockNode(child));
    }
  });
  return lines.join('\n');
}

export function serializeSliceToMarkdown(slice: Slice): string {
  let fragment = slice.content;
  let openStart = slice.openStart;
  let openEnd = slice.openEnd;
  while (fragment.childCount === 1 && openStart > 0 && openEnd > 0) {
    const only = fragment.firstChild!;
    if (only.type.name === 'codeBlock') {
      return only.textContent;
    }
    if (only.type.name === 'paragraph' || only.type.name === 'heading') {
      return serializeInlineFragment(only.content);
    }
    if (
      only.type.name === 'blockquote' ||
      only.type.name === 'bulletList' ||
      only.type.name === 'orderedList' ||
      only.type.name === 'listItem'
    ) {
      fragment = only.content;
      openStart -= 1;
      openEnd -= 1;
      continue;
    }
    break;
  }
  return serializeFragmentToMarkdown(fragment);
}

export function serializeDocToMarkdown(doc: PMNode): string {
  if (!docHasSendableText(doc)) {
    return '';
  }
  return serializeFragmentToMarkdown(doc.content);
}
