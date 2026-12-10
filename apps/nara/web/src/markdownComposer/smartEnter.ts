import type { Node as PMNode } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { DEFAULT_COMPOSER_SEND_MODE, type ComposerSendMode } from '../shortcuts';
import {
  docHasSendableText,
  isFenceClosingLine,
  isParagraphOpeningCodeFence,
  matchFenceOpening,
} from './shared';

export type ComposerEnterAction = 'submit' | 'ignore' | 'passthrough';

export interface ComposerEnterKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

export interface ComposerEnterOptions {
  sendMode?: ComposerSendMode;
  hasAttachments?: boolean;
  touchOnly?: boolean;
}

export function isComposerDocMultiline(doc: PMNode): boolean {
  if (doc.childCount !== 1) {
    return true;
  }
  const only = doc.firstChild;
  if (!only || only.type.name !== 'paragraph') {
    return true;
  }
  let hasBreak = false;
  only.descendants((node) => {
    if (hasBreak) return false;
    if (node.type.name === 'hardBreak') {
      hasBreak = true;
      return false;
    }
    if (node.isText && node.text && node.text.includes('\n')) {
      hasBreak = true;
      return false;
    }
    return true;
  });
  return hasBreak;
}

export function canPlainEnterSendDoc(doc: PMNode): boolean {
  if (isComposerDocMultiline(doc)) return false;
  const only = doc.firstChild;
  return Boolean(only && !isParagraphOpeningCodeFence(only));
}

function isInsideUnclosedParagraphFence(state: EditorState): boolean {
  const { $from } = state.selection;
  const parentDepth = $from.depth - 1;
  if (parentDepth < 0) return false;
  const container = $from.node(parentDepth);
  const currentIdx = $from.index(parentDepth);
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (let i = 0; i <= currentIdx; i += 1) {
    const child = container.child(i);
    if (child.type.name !== 'paragraph') {
      openFence = null;
      continue;
    }
    if (openFence) {
      if (isFenceClosingLine(child.textContent, openFence.char, openFence.length)) {
        openFence = null;
      }
    } else if (isParagraphOpeningCodeFence(child)) {
      const opening = matchFenceOpening(child.textContent);
      if (opening) {
        openFence = { char: opening.char, length: opening.length };
      }
    }
  }
  return openFence !== null;
}

export function canPlainEnterSendState(
  state: EditorState,
  sendMode: ComposerSendMode = DEFAULT_COMPOSER_SEND_MODE,
): boolean {
  if (sendMode === 'mod-enter') return false;
  const parent = state.selection.$from.parent;
  if (
    parent.type.spec.code ||
    isParagraphOpeningCodeFence(parent) ||
    isInsideUnclosedParagraphFence(state)
  ) {
    return false;
  }
  if (sendMode === 'enter') return true;
  return !isComposerDocMultiline(state.doc);
}

export function resolveComposerEnterAction(
  state: EditorState,
  event: ComposerEnterKeyEvent,
  options: ComposerEnterOptions = {},
): ComposerEnterAction {
  if (event.key !== 'Enter') return 'passthrough';
  if (event.isComposing) return 'passthrough';

  const isModifierEnter = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
  if (isModifierEnter) {
    return event.repeat ? 'ignore' : 'submit';
  }

  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || options.touchOnly) {
    return 'passthrough';
  }

  const sendMode = options.sendMode ?? DEFAULT_COMPOSER_SEND_MODE;
  if (!canPlainEnterSendState(state, sendMode)) {
    return 'passthrough';
  }

  if (event.repeat) {
    return 'ignore';
  }
  if (!docHasSendableText(state.doc) && !options.hasAttachments) {
    return 'ignore';
  }
  return 'submit';
}
