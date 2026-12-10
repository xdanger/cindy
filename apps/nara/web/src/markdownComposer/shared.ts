import type { Node as PMNode } from '@tiptap/pm/model';
import {
  SHORTCUT_DEFINITIONS,
  loadShortcutOverrides,
  normalizeCombo,
  resolveShortcutBindings,
  type ShortcutOverrides,
} from '../shortcuts';

export interface CodeFenceOpening {
  char: '`' | '~';
  length: number;
  language: string;
}

export function isClaimedByGlobalInputShortcut(
  combo: string,
  overrides: ShortcutOverrides = loadShortcutOverrides(),
): boolean {
  const normalized = normalizeCombo(combo);
  const bindings = resolveShortcutBindings(overrides);
  return SHORTCUT_DEFINITIONS.some(
    (def) => def.id !== 'sendMessage' && def.allowInInput && bindings[def.id] === normalized,
  );
}

export function matchFenceOpening(line: string): CodeFenceOpening | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const info = (match[2] ?? '').trim();
  if (fence[0] === '`' && info.includes('`')) return null;
  return {
    char: fence[0] as '`' | '~',
    length: fence.length,
    language: info,
  };
}

export function isFenceClosingLine(line: string, char: '`' | '~', minLength: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, '').replace(/[ \t]+$/, '');
  if (trimmed.length < minLength) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

export function isParagraphOpeningCodeFence(paragraph: PMNode): boolean {
  if (paragraph.type.name !== 'paragraph' || paragraph.childCount === 0) return false;
  let hasInlineCode = false;
  paragraph.forEach((child) => {
    if (child.marks.some((mark) => mark.type.name === 'code')) {
      hasInlineCode = true;
    }
  });
  if (hasInlineCode) return false;
  return matchFenceOpening(paragraph.textContent) !== null;
}

export function docHasSendableText(doc: PMNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.isText && node.text && /\S/.test(node.text)) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}
