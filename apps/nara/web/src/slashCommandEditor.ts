/**
 * ProseMirror slash-command trigger detection, pill decoration, and range replacement
 * for Nara's MarkdownComposer.
 *
 * Aligns 1:1 with Desktop's `composerTrigger.ts` and `SlashCommandDecoration.ts`:
 * - `/` triggers at paragraph start or after whitespace (including `hardBreak`), with no
 *   whitespace between `/` and caret, outside code blocks and inline code.
 * - `、` (U+3001, Chinese IME `/` key) triggers ONLY as the first character of the document
 *   (`from === 1`), untouched while typing and replaced with ASCII `/name ` only on selection.
 * - Confirmed `/command` tokens stay plain editable text in the document and receive a
 *   `.slash-cmd-pill` decoration (hiding `skill:` / `cindy:` runtime prefixes via
 *   `.slash-cmd-runtime-prefix`).
 */
import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { slashCommandRuntimePrefixLength } from '@cindy/maker-shared/composer-palette';
import type { NaraSlashCommand } from './slashCommands';

export type SlashTriggerState =
  | { kind: 'slash'; query: string; from: number }
  | { kind: 'none' };

export function slashTriggersEqual(a: SlashTriggerState, b: SlashTriggerState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'none' || b.kind === 'none') return true;
  return a.from === b.from && a.query === b.query;
}

const SLASH_IME_ALIAS_CHARS = ['、'] as const;

function isCaretInInlineCode(state: EditorState): boolean {
  const codeMark = state.schema.marks.code;
  if (!codeMark) return false;
  const { $from } = state.selection;
  const marks = state.storedMarks ?? $from.marks();
  return Boolean(codeMark.isInSet(marks));
}

export function readTriggerTextBeforeCaret(state: EditorState): string | null {
  const { selection } = state;
  if (!selection.empty) return null;

  const $pos = state.doc.resolve(selection.from);
  const parent = $pos.parent;
  if (parent.type.name !== 'paragraph') return null;
  if (isCaretInInlineCode(state)) return null;

  const offsetInParent = $pos.parentOffset;
  let textSoFar = '';
  let consumed = 0;
  parent.forEach((child) => {
    if (consumed >= offsetInParent) return;
    const size = child.nodeSize;
    if (child.isText) {
      const remaining = offsetInParent - consumed;
      const slice = (child.text ?? '').slice(0, remaining);
      if (child.marks.some((mark) => mark.type.name === 'code')) {
        // Inline code spans act as hard boundaries so `/foo` inside code never leaks out.
        textSoFar = '';
      } else {
        textSoFar += slice;
      }
      consumed += slice.length;
    } else {
      if (child.type.name === 'hardBreak') {
        textSoFar += '\n';
      } else {
        textSoFar = '';
      }
      consumed += size;
    }
  });
  return textSoFar;
}

export function detectSlashTrigger(state: EditorState): SlashTriggerState {
  const textSoFar = readTriggerTextBeforeCaret(state);
  if (textSoFar === null) return { kind: 'none' };
  const pos = state.selection.from;

  const slashIdx = textSoFar.lastIndexOf('/');
  if (slashIdx >= 0) {
    const beforeSlash = slashIdx === 0 ? '' : textSoFar[slashIdx - 1]!;
    const slashAllowed = slashIdx === 0 || /\s/.test(beforeSlash);
    const afterSlash = textSoFar.slice(slashIdx + 1);
    if (slashAllowed && !/\s/.test(afterSlash)) {
      return {
        kind: 'slash',
        query: afterSlash,
        from: pos - (textSoFar.length - slashIdx),
      };
    }
  }

  // Leading Chinese IME alias `、` (U+3001) only at document position 1.
  const firstChar = textSoFar[0];
  if (firstChar !== undefined && (SLASH_IME_ALIAS_CHARS as readonly string[]).includes(firstChar)) {
    const from = pos - textSoFar.length;
    const afterAlias = textSoFar.slice(1);
    if (from === 1 && !/\s/.test(afterAlias)) {
      return {
        kind: 'slash',
        query: afterAlias,
        from,
      };
    }
  }

  return { kind: 'none' };
}

// ─── Slash Command Pill Decoration ──────────────────────────────────────────

const PLUGIN_KEY = new PluginKey<SlashCommandPluginState>('naraSlashCommandDecoration');
const META_KEY = 'naraSlashCommandDecoration';
const REBUILD_META_KEY = 'naraSlashCommandDecorationRebuild';

export type SlashCommandRosterItem = Pick<NaraSlashCommand, 'name' | 'description'> & {
  runtimeCommandName?: string;
};
export type SlashCommandRoster = ReadonlyArray<SlashCommandRosterItem>;

interface SlashCommandPluginState {
  commands: SlashCommandRoster;
  decorations: DecorationSet;
  deferredForComposition: boolean;
}

export interface SlashCommandMatch {
  from: number;
  to: number;
  command: SlashCommandRosterItem;
}

function previousInlineAllowsSlash(parent: PMNode, childIndex: number): boolean {
  if (childIndex === 0) return true;
  const previous = parent.child(childIndex - 1);
  if (!previous.isText) return true;
  return /\s$/.test(previous.text ?? '');
}

function nextInlineEndsSlashRun(parent: PMNode, childIndex: number): boolean {
  if (childIndex + 1 >= parent.childCount) return true;
  const next = parent.child(childIndex + 1);
  if (!next.isText) return true;
  return /^\s/.test(next.text ?? '');
}

export function findSlashCommandMatches(
  doc: PMNode,
  commands: SlashCommandRoster,
): SlashCommandMatch[] {
  if (commands.length === 0) return [];
  const byName = new Map<string, SlashCommandRosterItem>();
  for (const command of commands) {
    const name = command.name.trim();
    if (name) byName.set(name.toLowerCase(), command);
    const runtime = command.runtimeCommandName?.trim();
    if (runtime) byName.set(runtime.toLowerCase(), command);
  }
  if (byName.size === 0) return [];

  const matches: SlashCommandMatch[] = [];
  doc.descendants((node, pos, parent, index) => {
    if (node.type.spec.code) return false;
    if (!node.isText || !parent) return true;
    if (node.marks.some((mark) => mark.type.name === 'code')) return true;
    const text = node.text ?? '';
    const run = /\/(\S+)/g;
    let candidate: RegExpExecArray | null;
    while ((candidate = run.exec(text)) !== null) {
      const start = candidate.index;
      const end = start + candidate[0].length;
      const startsAtBoundary =
        start > 0 ? /\s/.test(text[start - 1]!) : previousInlineAllowsSlash(parent, index);
      if (!startsAtBoundary) continue;
      const endsAtBoundary =
        end < text.length ? /\s/.test(text[end]!) : nextInlineEndsSlashRun(parent, index);
      if (!endsAtBoundary) continue;
      const command = byName.get(candidate[1]!.toLowerCase());
      if (!command) continue;
      matches.push({ from: pos + start, to: pos + end, command });
    }
    return true;
  });
  return matches;
}

function slashPillAttrs(command: SlashCommandRosterItem): Record<string, string> {
  return {
    class: 'slash-cmd-pill',
    'data-slash-command': command.name,
    ...(command.description ? { title: command.description } : {}),
  };
}

function buildDecorations(doc: PMNode, commands: SlashCommandRoster): DecorationSet {
  const matches = findSlashCommandMatches(doc, commands);
  if (matches.length === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  for (const match of matches) {
    const token = doc.textBetween(match.from, match.to);
    const prefixLength = slashCommandRuntimePrefixLength(token, match.command);
    if (prefixLength > 0) {
      decorations.push(
        Decoration.inline(match.from + 1, match.from + 1 + prefixLength, {
          class: 'slash-cmd-runtime-prefix',
        }),
      );
    }
    decorations.push(Decoration.inline(match.from, match.to, slashPillAttrs(match.command)));
  }
  return DecorationSet.create(doc, decorations);
}

export function commandPaletteReplacementNames(command: NaraSlashCommand): string[] {
  const names = [command.name];
  if (command.kind === 'desktop' && command.label) names.push(command.label);
  if (command.kind === 'agent-skill' && command.runtimeCommandName) {
    names.push(command.runtimeCommandName);
  }
  return names;
}

/**
 * Resolve the end position of the slash run owned by the active palette query.
 * Preserves draft text after the caret unless it completes the selected command at a boundary.
 */
export function resolveSlashCommandRunEnd(
  doc: PMNode,
  from: number,
  query: string,
  commandNames: readonly string[],
): number {
  const cursorEnd = from + 1 + query.length;
  if (!query) return cursorEnd;

  let $cursor;
  try {
    $cursor = doc.resolve(cursorEnd);
  } catch {
    return cursorEnd;
  }
  const parent = $cursor.parent;
  const queryLower = query.toLowerCase();

  for (const rawName of commandNames) {
    const name = rawName.trim();
    if (!name.toLowerCase().startsWith(queryLower)) continue;
    const suffix = name.slice(query.length);
    if (!suffix) return cursorEnd;

    const suffixEnd = $cursor.parentOffset + suffix.length;
    if (suffixEnd > parent.content.size) continue;
    const actualSuffix = parent.textBetween($cursor.parentOffset, suffixEnd, '\n', '\0');
    if (actualSuffix.toLowerCase() !== suffix.toLowerCase()) continue;

    const next = suffixEnd < parent.content.size ? parent.childAfter(suffixEnd) : null;
    const nextNode = next?.node;
    const nextOffset = next?.offset;
    let followingWhitespaceLength = 0;
    if (nextNode?.isText && nextOffset !== undefined) {
      const nextCharacter = (nextNode.text ?? '')[suffixEnd - nextOffset];
      if (nextCharacter && !/\s/.test(nextCharacter)) continue;
      if (nextCharacter) followingWhitespaceLength = nextCharacter.length;
    }
    return cursorEnd + suffix.length + followingWhitespaceLength;
  }

  return cursorEnd;
}

export function replaceSlashCommandRunWithText(
  tr: Transaction,
  schema: Schema,
  from: number,
  to: number,
  commandName: string,
): Transaction {
  return tr.replaceWith(from, to, schema.text(`/${commandName} `));
}

export function setSlashCommandRoster(editor: Editor | null, commands: SlashCommandRoster): void {
  if (!editor || editor.isDestroyed) return;
  const current = PLUGIN_KEY.getState(editor.state);
  if (current && current.commands === commands) return;
  const tr = editor.state.tr.setMeta(META_KEY, commands).setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

const REBUILD_POLL_MS = 25;
const MAX_REBUILD_POLLS = 20;

export function hasDeferredSlashDecorations(editor: Editor | null): boolean {
  if (!editor || editor.isDestroyed) return false;
  return Boolean(PLUGIN_KEY.getState(editor.state)?.deferredForComposition);
}

export function flushDeferredSlashDecorations(editor: Editor | null): void {
  if (!editor || editor.isDestroyed || editor.view.composing) return;
  if (!PLUGIN_KEY.getState(editor.state)?.deferredForComposition) return;
  const tr = editor.state.tr.setMeta(REBUILD_META_KEY, true).setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

export function createSlashCommandPlugin(): Plugin<SlashCommandPluginState> {
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRebuildTimer = () => {
    if (rebuildTimer !== null) {
      clearTimeout(rebuildTimer);
      rebuildTimer = null;
    }
  };
  const scheduleRebuild = (
    view: EditorView,
    delayMs: number,
    attempt = 0,
    forceRestart = false,
  ) => {
    if (forceRestart) {
      clearRebuildTimer();
    } else if (rebuildTimer !== null) {
      return;
    }
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null;
      if (view.isDestroyed) return;
      if (!PLUGIN_KEY.getState(view.state)?.deferredForComposition) return;
      if (view.composing) {
        if (attempt < MAX_REBUILD_POLLS) {
          scheduleRebuild(view, REBUILD_POLL_MS, attempt + 1, true);
        }
        return;
      }
      view.dispatch(
        view.state.tr.setMeta(REBUILD_META_KEY, true).setMeta('addToHistory', false),
      );
    }, delayMs);
  };
  const recoverWhenSettled = (view: EditorView) => {
    if (!view.composing && PLUGIN_KEY.getState(view.state)?.deferredForComposition) {
      scheduleRebuild(view, 0, 0, true);
    }
    return false;
  };
  return new Plugin<SlashCommandPluginState>({
    key: PLUGIN_KEY,
    state: {
      init(_config, state): SlashCommandPluginState {
        return {
          commands: [],
          decorations: buildDecorations(state.doc, []),
          deferredForComposition: false,
        };
      },
      apply(tr, old): SlashCommandPluginState {
        const roster = tr.getMeta(META_KEY) as SlashCommandRoster | undefined;
        if (roster) {
          return {
            commands: roster,
            decorations: buildDecorations(tr.doc, roster),
            deferredForComposition: false,
          };
        }
        if (tr.getMeta(REBUILD_META_KEY) === true) {
          return {
            commands: old.commands,
            decorations: buildDecorations(tr.doc, old.commands),
            deferredForComposition: false,
          };
        }
        if (!tr.docChanged) return old;
        if (tr.getMeta('composition')) {
          return {
            commands: old.commands,
            decorations: old.decorations.map(tr.mapping, tr.doc),
            deferredForComposition: true,
          };
        }
        return {
          commands: old.commands,
          decorations: buildDecorations(tr.doc, old.commands),
          deferredForComposition: false,
        };
      },
    },
    props: {
      decorations(state) {
        const set = PLUGIN_KEY.getState(state)?.decorations;
        return set && set !== DecorationSet.empty ? set : null;
      },
      handleDOMEvents: {
        compositionstart() {
          clearRebuildTimer();
          return false;
        },
        compositionend(view) {
          scheduleRebuild(view, 0, 0, true);
          return false;
        },
        input(view) {
          return recoverWhenSettled(view);
        },
        focus(view) {
          return recoverWhenSettled(view);
        },
        blur(view) {
          return recoverWhenSettled(view);
        },
      },
    },
    view() {
      return {
        update(nextView) {
          if (!PLUGIN_KEY.getState(nextView.state)?.deferredForComposition) {
            clearRebuildTimer();
            return;
          }
          if (nextView.composing) {
            scheduleRebuild(nextView, REBUILD_POLL_MS, 0, false);
          } else {
            scheduleRebuild(nextView, 0, 0, true);
          }
        },
        destroy() {
          clearRebuildTimer();
        },
      };
    },
  });
}

export const SlashCommandDecoration = Extension.create({
  name: 'slashCommandDecoration',

  addProseMirrorPlugins() {
    return [createSlashCommandPlugin()];
  },
});
