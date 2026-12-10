import { Slice, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { parseInlineToNodes, type ParseMarkdownOptions } from './parseInline';
import { isFenceClosingLine, matchFenceOpening } from './shared';

interface ParsedListLine {
  kind: 'bullet' | 'ordered';
  indent: number;
  markerWidth: number;
  marker: string;
  start: number;
  content: string;
}

function expandedIndent(prefix: string): number {
  let width = 0;
  for (const ch of prefix) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

function matchListLine(line: string): ParsedListLine | null {
  const bullet = /^([ \t]*)([-*+])([ \t]+)(.*)$/.exec(line);
  if (bullet) {
    const marker = bullet[2] ?? '-';
    const sep = bullet[3] ?? ' ';
    return {
      kind: 'bullet',
      indent: expandedIndent(bullet[1] ?? ''),
      markerWidth: marker.length + expandedIndent(sep),
      marker,
      start: 1,
      content: bullet[4] ?? '',
    };
  }
  const ordered = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/.exec(line);
  if (ordered) {
    const digits = ordered[2] ?? '1';
    const sep = ordered[3] ?? ' ';
    return {
      kind: 'ordered',
      indent: expandedIndent(ordered[1] ?? ''),
      markerWidth: digits.length + 1 + expandedIndent(sep),
      marker: '.',
      start: Math.max(1, Number(digits) || 1),
      content: ordered[4] ?? '',
    };
  }
  return null;
}

function stripIndentWidth(line: string, width: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < width) {
    const ch = line[idx];
    if (ch === ' ') {
      removed += 1;
      idx += 1;
    } else if (ch === '\t') {
      removed += 2;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function parseLinesToBlocks(
  lines: readonly string[],
  schema: Schema,
  opts?: ParseMarkdownOptions,
): PMNode[] {
  const blocks: PMNode[] = [];
  const paragraphType = schema.nodes.paragraph!;
  const headingType = schema.nodes.heading!;
  const codeBlockType = schema.nodes.codeBlock!;
  const blockquoteType = schema.nodes.blockquote!;
  const bulletListType = schema.nodes.bulletList!;
  const orderedListType = schema.nodes.orderedList!;
  const listItemType = schema.nodes.listItem!;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    const fence = matchFenceOpening(line);
    if (fence) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (isFenceClosingLine(lines[j]!, fence.char, fence.length)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx >= 0) {
        const codeText = lines.slice(i + 1, closeIdx).join('\n');
        blocks.push(
          codeBlockType.create(
            { language: fence.language },
            codeText ? schema.text(codeText) : null,
          ),
        );
        i = closeIdx + 1;
        continue;
      }
    }

    const headingMatch = /^(#{1,3})[ \t]+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2] ?? '';
      blocks.push(headingType.create({ level }, parseInlineToNodes(content, schema, [], opts)));
      i += 1;
      continue;
    }

    if (/^>(?:[ \t]|$)/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>(?:[ \t]|$)/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>[ \t]?/, ''));
        i += 1;
      }
      const innerBlocks = parseLinesToBlocks(quoteLines, schema, opts);
      blocks.push(
        blockquoteType.create(null, innerBlocks.length > 0 ? innerBlocks : [paragraphType.create()]),
      );
      continue;
    }

    const firstList = matchListLine(line);
    if (firstList && firstList.indent <= 3) {
      const listKind = firstList.kind;
      const baseIndent = firstList.indent;
      const firstMarker = firstList.marker;
      const firstStart = firstList.start;
      const items: PMNode[] = [];

      while (i < lines.length) {
        const itemLine = matchListLine(lines[i]!);
        if (!itemLine || itemLine.kind !== listKind || itemLine.indent !== baseIndent) {
          break;
        }
        if (listKind === 'ordered' && itemLine.start !== firstStart + items.length) {
          break;
        }
        const itemParagraph = paragraphType.create(
          null,
          parseInlineToNodes(itemLine.content, schema, [], opts),
        );
        i += 1;

        const requiredNestedIndent = baseIndent + itemLine.markerWidth;
        const nestedLines: string[] = [];
        let activeFence: { char: '`' | '~'; length: number } | null = null;
        while (i < lines.length) {
          const next = lines[i]!;
          if (activeFence) {
            const stripped = stripIndentWidth(next, requiredNestedIndent);
            nestedLines.push(stripped);
            if (isFenceClosingLine(stripped, activeFence.char, activeFence.length)) {
              activeFence = null;
            }
            i += 1;
            continue;
          }
          if (next === '') break;
          const leadingWs = /^[ \t]*/.exec(next)?.[0] ?? '';
          const nextIndent = expandedIndent(leadingWs);
          if (nextIndent >= requiredNestedIndent) {
            const stripped = stripIndentWidth(next, requiredNestedIndent);
            const openedFence = matchFenceOpening(stripped);
            if (openedFence) {
              for (let j = i + 1; j < lines.length; j += 1) {
                if (
                  isFenceClosingLine(
                    stripIndentWidth(lines[j]!, requiredNestedIndent),
                    openedFence.char,
                    openedFence.length,
                  )
                ) {
                  activeFence = { char: openedFence.char, length: openedFence.length };
                  break;
                }
              }
            }
            nestedLines.push(stripped);
            i += 1;
            continue;
          }
          break;
        }

        const itemChildren: PMNode[] = [itemParagraph];
        if (nestedLines.length > 0) {
          itemChildren.push(...parseLinesToBlocks(nestedLines, schema, opts));
        }
        items.push(listItemType.create(null, itemChildren));
      }

      if (listKind === 'bullet') {
        blocks.push(bulletListType.create({ marker: firstMarker }, items));
      } else {
        blocks.push(orderedListType.create({ start: firstStart }, items));
      }
      continue;
    }

    if (line === '') {
      blocks.push(paragraphType.create());
      i += 1;
      continue;
    }

    blocks.push(paragraphType.create(null, parseInlineToNodes(line, schema, [], opts)));
    i += 1;
  }

  return blocks;
}

export function parseMarkdownToDoc(
  markdown: string,
  schema: Schema,
  opts?: ParseMarkdownOptions,
): PMNode {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  if (!normalized) {
    return schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create()]);
  }
  const lines = normalized.split('\n');
  const blocks = parseLinesToBlocks(lines, schema, opts);
  return schema.nodes.doc!.create(
    null,
    blocks.length > 0 ? blocks : [schema.nodes.paragraph!.create()],
  );
}

export function parseMarkdownToSlice(markdown: string, schema: Schema): Slice {
  const doc = parseMarkdownToDoc(markdown, schema);
  if (doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph') {
    return new Slice(doc.firstChild.content, 0, 0);
  }
  const openStart = doc.firstChild?.type.name === 'paragraph' ? 1 : 0;
  const openEnd = doc.lastChild?.type.name === 'paragraph' ? 1 : 0;
  return new Slice(doc.content, openStart, openEnd);
}

export function looksLikeMarkdown(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n');
  return (
    /(?:^|\n) {0,3}(?:`{3,}|~{3,})/.test(normalized) ||
    /(?:^|\n)[ \t]*(?:[-*+]|\d+\.)[ \t]+\S/.test(normalized) ||
    /(?:^|\n)>[ \t]?\S/.test(normalized) ||
    /(?:^|\n)#{1,3}[ \t]+\S/.test(normalized) ||
    /`[^`\n]+`/.test(normalized) ||
    /\*\*(?!\s)(?:[^*\n]*\S)\*\*/.test(normalized) ||
    /~~(?!\s)(?:[^~\n]*\S)~~/.test(normalized)
  );
}
