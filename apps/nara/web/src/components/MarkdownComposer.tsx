import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { Editor, EditorOptions } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import {
  canPlainEnterSendState,
  createMarkdownComposerExtensions,
  isSelectionInsideInlineCode,
  looksLikeMarkdown,
  parseMarkdownToDoc,
  parseMarkdownToSlice,
  resolveComposerEnterAction,
  serializeDocToMarkdown,
  serializeSliceToMarkdown,
} from '../markdownComposerSchema';
import { quoteMarkdown } from '../selectionContent';
import { DEFAULT_COMPOSER_SEND_MODE, type ComposerSendMode } from '../shortcuts';
import {
  NO_AT_TRIGGER,
  atTriggersEqual,
  detectAtTrigger,
  type AtTriggerState,
} from '../atMentionEditor';
import { isSlashCommandUnavailable, type NaraSlashCommand } from '../slashCommands';
import {
  commandPaletteReplacementNames,
  detectSlashTrigger,
  flushDeferredSlashDecorations,
  hasDeferredSlashDecorations,
  replaceSlashCommandRunWithText,
  resolveSlashCommandRunEnd,
  setSlashCommandRoster,
  slashTriggersEqual,
  type SlashCommandRoster,
  type SlashTriggerState,
} from '../slashCommandEditor';
import { extractClipboardFiles, hasDraggedFiles } from './ComposerAttachments';
import { isImeComposing } from '../ime';

type VirtualKeyboardLike = {
  boundingRect?: { height?: number };
  addEventListener?: (type: 'geometrychange', listener: () => void) => void;
  removeEventListener?: (type: 'geometrychange', listener: () => void) => void;
};

function getVirtualKeyboard(): VirtualKeyboardLike | undefined {
  if (typeof navigator === 'undefined') return undefined;
  return (navigator as Navigator & { virtualKeyboard?: VirtualKeyboardLike }).virtualKeyboard;
}

export function isTouchOnlyPointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
}

export function isVirtualKeyboardActive(): boolean {
  if (typeof window === 'undefined') return false;
  if (isTouchOnlyPointer()) return true;
  if ((getVirtualKeyboard()?.boundingRect?.height ?? 0) > 0) {
    return true;
  }
  const vv = window.visualViewport;
  if (
    vv &&
    typeof navigator !== 'undefined' &&
    navigator.maxTouchPoints > 0 &&
    window.innerHeight - vv.height > 120
  ) {
    return true;
  }
  return false;
}

export function useVirtualKeyboardActive(): boolean {
  const [active, setActive] = useState(isVirtualKeyboardActive);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setActive(isVirtualKeyboardActive());
    update();
    const cleanups: Array<() => void> = [];
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(hover: none) and (pointer: coarse)');
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', update);
        cleanups.push(() => mq.removeEventListener('change', update));
      } else {
        mq.addListener(update);
        cleanups.push(() => mq.removeListener(update));
      }
    }
    const vk = getVirtualKeyboard();
    if (vk?.addEventListener && vk.removeEventListener) {
      vk.addEventListener('geometrychange', update);
      cleanups.push(() => vk.removeEventListener?.('geometrychange', update));
    }
    const vv = window.visualViewport;
    if (vv && typeof vv.addEventListener === 'function') {
      vv.addEventListener('resize', update);
      cleanups.push(() => vv.removeEventListener('resize', update));
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, []);
  return active;
}

export interface MarkdownComposerHandle {
  focus: (position?: 'start' | 'end') => void;
  clear: () => void;
  /**
   * Adds `markdown` as a quote under whatever is already written, then leaves the caret on a
   * plain line below it. False when the composer cannot take it right now.
   */
  insertQuote: (markdown: string) => boolean;
  insertSlashCommand: (
    trigger: { from: number; query: string },
    command: NaraSlashCommand,
  ) => boolean;
  replaceRun: (run: { from: number; query: string }, text: string) => boolean;
  replaceText: (markdown: string) => string | null;
  isCaretAtEdge: (direction: 'up' | 'down') => boolean;
}

export interface MarkdownComposerChangeMeta {
  composing: boolean;
  dirty: boolean;
}

export interface MarkdownComposerCompositionEnd {
  committed: boolean;
  value: string;
}

export interface MarkdownComposerProps {
  value: string;
  valueVersion?: number;
  placeholder?: string;
  disabled?: boolean;
  sendMode?: ComposerSendMode;
  hasAttachments?: boolean;
  className?: string;
  ariaLabel?: string;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  ariaExpanded?: boolean;
  slashCommands?: SlashCommandRoster;
  onChange: (value: string, meta?: MarkdownComposerChangeMeta) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: (result: MarkdownComposerCompositionEnd) => boolean | void;
  onPlainEnterSendChange?: (plainEnterSends: boolean) => void;
  onSlashTriggerChange?: (trigger: SlashTriggerState) => void;
  onAtTriggerChange?: (trigger: AtTriggerState) => void;
  onKeyDownIntercept?: (event: KeyboardEvent) => boolean;
  onSubmit?: () => void;
  onPasteFiles?: (files: File[]) => void;
}

function hasSemanticRichHtml(html: string): boolean {
  if (!html) return false;
  // Our schema does not support tables; fall back to plain text so tab/newline boundaries survive.
  if (/<table\b/i.test(html)) {
    return false;
  }
  // Ignore syntax-highlighted code dumps from editors (e.g. VS Code wraps plain code in styled divs/spans).
  if (/class=["'][^"']*\b(?:ace_|monaco|view-lines|cm-line)\b/i.test(html)) {
    return false;
  }
  return /<(?:ul|ol|li|pre|code|blockquote|strong|b|em|i|s|del|strike|h[1-6])\b/i.test(html);
}

function hasMountedView(editor: Editor | null): editor is Editor {
  // In Tiptap v3, `editor.isDestroyed` returns `this.editorView?.isDestroyed ?? true`, so a false
  // result guarantees `editor.view` is backed by a mounted ProseMirror view rather than the
  // throwing proxy returned while unmounted or after `scheduleDestroy()` / `destroy()`.
  return editor !== null && !editor.isDestroyed;
}

const VIEW_COMPOSE_END_POLL_MS = 25;
const MAX_VIEW_COMPOSE_END_POLLS = 20;
const MAX_UNACKED_EMITS = 128;

function isNonCompositionInput(event: Event): boolean {
  const inputEvent = event as InputEvent;
  if (inputEvent.isComposing) return false;
  const type = inputEvent.inputType;
  return (
    type !== 'insertCompositionText' &&
    type !== 'deleteCompositionText' &&
    type !== 'insertFromComposition' &&
    type !== 'deleteByComposition'
  );
}

export const MarkdownComposer = forwardRef<MarkdownComposerHandle, MarkdownComposerProps>(
  function MarkdownComposer(
    {
      value,
      valueVersion,
      placeholder = '',
      disabled = false,
      sendMode = DEFAULT_COMPOSER_SEND_MODE,
      hasAttachments = false,
      className = '',
      ariaLabel,
      ariaControls,
      ariaActiveDescendant,
      ariaExpanded,
      slashCommands,
      onChange,
      onCompositionStart,
      onCompositionEnd,
      onPlainEnterSendChange,
      onSlashTriggerChange,
      onAtTriggerChange,
      onKeyDownIntercept,
      onSubmit,
      onPasteFiles,
    },
    ref,
  ) {
    const placeholderRef = useRef(placeholder);
    placeholderRef.current = placeholder;
    const disabledRef = useRef(disabled);
    disabledRef.current = disabled;
    const sendModeRef = useRef(sendMode);
    sendModeRef.current = sendMode;
    const hasAttachmentsRef = useRef(hasAttachments);
    hasAttachmentsRef.current = hasAttachments;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onCompositionStartRef = useRef(onCompositionStart);
    onCompositionStartRef.current = onCompositionStart;
    const onCompositionEndRef = useRef(onCompositionEnd);
    onCompositionEndRef.current = onCompositionEnd;
    const onPlainEnterSendChangeRef = useRef(onPlainEnterSendChange);
    onPlainEnterSendChangeRef.current = onPlainEnterSendChange;
    const onSlashTriggerChangeRef = useRef(onSlashTriggerChange);
    onSlashTriggerChangeRef.current = onSlashTriggerChange;
    const onAtTriggerChangeRef = useRef(onAtTriggerChange);
    onAtTriggerChangeRef.current = onAtTriggerChange;
    const onKeyDownInterceptRef = useRef(onKeyDownIntercept);
    onKeyDownInterceptRef.current = onKeyDownIntercept;
    const onSubmitRef = useRef(onSubmit);
    onSubmitRef.current = onSubmit;
    const onPasteFilesRef = useRef(onPasteFiles);
    onPasteFilesRef.current = onPasteFiles;

    const valueRef = useRef(value);
    valueRef.current = value;
    const valueVersionRef = useRef(valueVersion);
    valueVersionRef.current = valueVersion;
    const editorRef = useRef<Editor | null>(null);
    const appliedEditorRef = useRef<Editor | null>(null);
    const appliedValueVersionRef = useRef(valueVersion);
    const lastEmittedRef = useRef(value);
    const lastCanonicalMdRef = useRef(value);
    const unackedEmitsRef = useRef<string[]>([]);
    const lastPlaceholderRef = useRef(placeholder);
    const pendingPlaceholderSyncRef = useRef(false);
    const pendingSlashCommandsRef = useRef<SlashCommandRoster | null>(null);
    const compositionBaselineMdRef = useRef<string | null>(null);
    const lastPlainEnterSendsRef = useRef<boolean | null>(null);
    const lastSlashTriggerRef = useRef<SlashTriggerState>({ kind: 'none' });
    const lastAtTriggerRef = useRef<AtTriggerState>(NO_AT_TRIGGER);
    const suppressUpdateRef = useRef(false);
    const pendingExternalRef = useRef<{ value: string; force: boolean } | null>(null);
    const compositionActiveRef = useRef(false);
    const imeComposingRef = useRef(false);
    const compositionSettlingRef = useRef(false);
    const awaitingViewComposeEndRef = useRef(false);
    const pendingSettledMarkdownRef = useRef<string | null>(null);
    const compositionEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const viewComposeEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const flushCompositionEndRef = useRef<() => void>(() => undefined);
    const tryDrainDeferredRef = useRef<
      (target: Editor, opts?: { allowForcedOverwrite?: boolean }) => boolean
    >(() => false);

    const recordLocalEmit = (md: string) => {
      lastEmittedRef.current = md;
      lastCanonicalMdRef.current = md;
      if (valueVersionRef.current === undefined) {
        if (md === valueRef.current) {
          unackedEmitsRef.current.length = 0;
        } else {
          unackedEmitsRef.current.push(md);
          if (unackedEmitsRef.current.length > MAX_UNACKED_EMITS) {
            unackedEmitsRef.current.splice(0, unackedEmitsRef.current.length - MAX_UNACKED_EMITS);
          }
        }
      }
    };

    const clearCompositionEndTimer = () => {
      if (compositionEndTimerRef.current !== null) {
        clearTimeout(compositionEndTimerRef.current);
        compositionEndTimerRef.current = null;
      }
    };

    const clearViewComposeEndTimer = () => {
      if (viewComposeEndTimerRef.current !== null) {
        clearTimeout(viewComposeEndTimerRef.current);
        viewComposeEndTimerRef.current = null;
      }
    };

    const isViewStillComposing = (target: Editor | null): boolean => {
      if (!hasMountedView(target) || !target.view.composing) {
        awaitingViewComposeEndRef.current = false;
        return false;
      }
      return true;
    };

    const isExternalSyncBlocked = (target: Editor): boolean =>
      imeComposingRef.current || compositionSettlingRef.current || isViewStillComposing(target);

    const isOutboundComposing = (target: Editor): boolean => {
      if (imeComposingRef.current || compositionSettlingRef.current) return true;
      if (!isViewStillComposing(target)) return false;
      return !awaitingViewComposeEndRef.current;
    };

    const beginComposition = (target: Editor, captureLiveDoc: boolean) => {
      if (compositionActiveRef.current) return;
      compositionActiveRef.current = true;
      compositionBaselineMdRef.current = captureLiveDoc
        ? serializeDocToMarkdown(target.state.doc)
        : lastCanonicalMdRef.current;
      onCompositionStartRef.current?.();
    };

    const syncPlainEnterSend = (state: Parameters<typeof canPlainEnterSendState>[0]) => {
      const next = canPlainEnterSendState(state, sendModeRef.current);
      if (next !== lastPlainEnterSendsRef.current) {
        lastPlainEnterSendsRef.current = next;
        onPlainEnterSendChangeRef.current?.(next);
      }
    };

    const syncAtTrigger = (state: Parameters<typeof detectAtTrigger>[0]) => {
      if (!onAtTriggerChangeRef.current) return;
      const next = disabledRef.current ? NO_AT_TRIGGER : detectAtTrigger(state);
      if (atTriggersEqual(lastAtTriggerRef.current, next)) return;
      lastAtTriggerRef.current = next;
      onAtTriggerChangeRef.current(next);
    };

    const syncSlashTrigger = (state: Parameters<typeof detectSlashTrigger>[0]) => {
      syncAtTrigger(state);
      if (!onSlashTriggerChangeRef.current) return;
      const next = disabledRef.current ? ({ kind: 'none' } as const) : detectSlashTrigger(state);
      if (!slashTriggersEqual(lastSlashTriggerRef.current, next)) {
        lastSlashTriggerRef.current = next;
        onSlashTriggerChangeRef.current(next);
      }
    };

    const extensions = useMemo(
      () => createMarkdownComposerExtensions(() => placeholderRef.current),
      [],
    );

    const accessibleName = ariaLabel ?? (placeholder || undefined);

    // Keep editorProps referentially stable so Tiptap's `useEditor` render effect does not call
    // `editor.setOptions()` (and ProseMirror `view.setProps()`/`updateState()`) on every keystroke.
    // Dynamic `aria-label` and `aria-disabled` attributes are synced by the dedicated effect below.
    const editorProps = useMemo<NonNullable<EditorOptions['editorProps']>>(
      () => ({
        attributes: {
          class: 'nara-md-editor',
          role: 'textbox',
          'aria-multiline': 'true',
        },
        clipboardTextSerializer(slice) {
          return serializeSliceToMarkdown(slice);
        },
        handleKeyDown(view, event) {
          if (disabledRef.current) return true;
          if (isImeComposing(event)) return false;
          if (
            (imeComposingRef.current || compositionActiveRef.current) &&
            !compositionSettlingRef.current
          ) {
            if (isViewStillComposing(editorRef.current)) return false;
            flushCompositionEndRef.current();
          }
          if (onKeyDownInterceptRef.current?.(event)) {
            return true;
          }
          const action = resolveComposerEnterAction(view.state, event, {
            sendMode: sendModeRef.current,
            hasAttachments: hasAttachmentsRef.current,
            touchOnly: isVirtualKeyboardActive(),
          });
          if (action === 'submit') {
            event.preventDefault();
            onSubmitRef.current?.();
            return true;
          }
          if (action === 'ignore') {
            event.preventDefault();
            return true;
          }
          return false;
        },
        handlePaste(view, event) {
          if (disabledRef.current) return true;
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;

          const files = extractClipboardFiles(clipboardData);
          const plainText = clipboardData.getData('text/plain') ?? '';
          if (files.length > 0) {
            onPasteFilesRef.current?.(files);
            if (!plainText) {
              event.preventDefault();
              return true;
            }
          }

          if (!plainText) return false;

          // Inside a code block, always paste literal plain text.
          if (view.state.selection.$from.parent.type.spec.code) {
            const normalized = plainText.replace(/\r\n?/g, '\n');
            view.dispatch(view.state.tr.insertText(normalized).scrollIntoView());
            return true;
          }

          // Inside an existing inline code span, insert literal text preserving the code mark.
          if (isSelectionInsideInlineCode(view.state)) {
            const codeMark = view.state.schema.marks.code;
            const literal = plainText.replace(/[\r\n]+/g, ' ');
            if (codeMark && literal) {
              view.dispatch(
                view.state.tr
                  .replaceSelectionWith(view.state.schema.text(literal, [codeMark.create()]), false)
                  .scrollIntoView(),
              );
            }
            return true;
          }

          const html = clipboardData.getData('text/html') ?? '';
          if (!looksLikeMarkdown(plainText) && hasSemanticRichHtml(html)) {
            return false;
          }

          const slice = parseMarkdownToSlice(plainText, view.state.schema);
          view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
          return true;
        },
        handleDrop(_view, event) {
          if (hasDraggedFiles(event.dataTransfer)) {
            // Prevent ProseMirror from inserting dropped file URLs while letting the
            // outer composer container handle attachment uploads.
            return true;
          }
          return false;
        },
      }),
      [],
    );

    const editor = useEditor({
      extensions,
      editable: !disabled,
      editorProps,
      onCreate({ editor: createdEditor }) {
        if (!hasMountedView(createdEditor)) return;
        const initialValue = valueRef.current;
        appliedEditorRef.current = createdEditor;
        appliedValueVersionRef.current = valueVersionRef.current;
        unackedEmitsRef.current.length = 0;
        lastPlaceholderRef.current = placeholderRef.current;
        if (initialValue) {
          suppressUpdateRef.current = true;
          try {
            const doc = parseMarkdownToDoc(initialValue, createdEditor.schema);
            const tr = createdEditor.state.tr.replaceWith(
              0,
              createdEditor.state.doc.content.size,
              doc.content,
            );
            tr.setMeta('addToHistory', false);
            createdEditor.view.dispatch(tr);
            lastEmittedRef.current = initialValue;
          } finally {
            suppressUpdateRef.current = false;
          }
        }
        lastCanonicalMdRef.current = serializeDocToMarkdown(createdEditor.state.doc);
        syncPlainEnterSend(createdEditor.state);
        syncSlashTrigger(createdEditor.state);
      },
      onSelectionUpdate({ editor: updatedEditor }) {
        tryDrainDeferredRef.current(updatedEditor, { allowForcedOverwrite: false });
        syncPlainEnterSend(updatedEditor.state);
        if (!isOutboundComposing(updatedEditor)) {
          syncSlashTrigger(updatedEditor.state);
        }
      },
      onUpdate({ editor: updatedEditor }) {
        if (suppressUpdateRef.current) return;
        if (tryDrainDeferredRef.current(updatedEditor, { allowForcedOverwrite: false })) return;
        const md = serializeDocToMarkdown(updatedEditor.state.doc);
        if (isOutboundComposing(updatedEditor)) {
          beginComposition(updatedEditor, false);
          if (compositionSettlingRef.current) {
            pendingSettledMarkdownRef.current = md;
          }
          syncPlainEnterSend(updatedEditor.state);
          if (md !== lastEmittedRef.current) {
            const dirty = md !== (compositionBaselineMdRef.current ?? lastCanonicalMdRef.current);
            recordLocalEmit(md);
            onChangeRef.current(md, { composing: true, dirty });
          }
          return;
        }
        if (compositionActiveRef.current) {
          if (md !== lastEmittedRef.current) {
            const dirty = md !== (compositionBaselineMdRef.current ?? lastCanonicalMdRef.current);
            recordLocalEmit(md);
            onChangeRef.current(md, { composing: true, dirty });
          }
          flushCompositionEndRef.current();
          return;
        }
        syncPlainEnterSend(updatedEditor.state);
        syncSlashTrigger(updatedEditor.state);
        if (md !== lastEmittedRef.current) {
          recordLocalEmit(md);
          pendingExternalRef.current = null;
          onChangeRef.current(md, { composing: false, dirty: true });
        }
      },
    });
    editorRef.current = editor;

    const flushDeferredAuxEffects = (target: Editor) => {
      if (!hasMountedView(target) || isExternalSyncBlocked(target)) return;
      if (pendingSlashCommandsRef.current !== null) {
        const nextRoster = pendingSlashCommandsRef.current;
        pendingSlashCommandsRef.current = null;
        setSlashCommandRoster(target, nextRoster);
      }
      flushDeferredSlashDecorations(target);
      if (pendingPlaceholderSyncRef.current) {
        pendingPlaceholderSyncRef.current = false;
        if (target.isEmpty) {
          target.view.dispatch(target.state.tr.setMeta('addToHistory', false));
        }
      }
    };

    const hasDeferredPostComposeWork = (target: Editor | null) =>
      pendingExternalRef.current !== null ||
      pendingSlashCommandsRef.current !== null ||
      pendingPlaceholderSyncRef.current ||
      hasDeferredSlashDecorations(target);

    const tryDrainDeferredAfterViewComposeEnd = (
      target: Editor,
      opts?: { allowForcedOverwrite?: boolean },
    ): boolean => {
      if (!hasMountedView(target)) return false;
      if (imeComposingRef.current || compositionSettlingRef.current) return false;
      if (!hasDeferredPostComposeWork(target)) return false;
      if (isViewStillComposing(target)) return false;
      clearViewComposeEndTimer();
      flushDeferredAuxEffects(target);
      const pending = pendingExternalRef.current;
      if (pending === null) return false;
      const allowForcedOverwrite = opts?.allowForcedOverwrite !== false;
      const currentMd = serializeDocToMarkdown(target.state.doc);
      if ((!pending.force || !allowForcedOverwrite) && currentMd !== lastCanonicalMdRef.current) {
        pendingExternalRef.current = null;
        return false;
      }
      pendingExternalRef.current = null;
      applyExternalValue.current(pending.value);
      return true;
    };
    tryDrainDeferredRef.current = tryDrainDeferredAfterViewComposeEnd;

    const schedulePostComposeFlush = (attempt = 0) => {
      if (viewComposeEndTimerRef.current !== null || attempt >= MAX_VIEW_COMPOSE_END_POLLS) return;
      viewComposeEndTimerRef.current = setTimeout(() => {
        viewComposeEndTimerRef.current = null;
        const currentEditor = editorRef.current;
        if (!hasMountedView(currentEditor)) return;
        if (imeComposingRef.current || compositionSettlingRef.current) return;
        if (!hasDeferredPostComposeWork(currentEditor)) return;
        if (isViewStillComposing(currentEditor)) {
          schedulePostComposeFlush(attempt + 1);
          return;
        }
        tryDrainDeferredAfterViewComposeEnd(currentEditor);
      }, VIEW_COMPOSE_END_POLL_MS);
    };

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      if (placeholder === lastPlaceholderRef.current) return;
      lastPlaceholderRef.current = placeholder;
      if (!editor.isEmpty) {
        pendingPlaceholderSyncRef.current = false;
        return;
      }
      if (isExternalSyncBlocked(editor)) {
        pendingPlaceholderSyncRef.current = true;
        if (!imeComposingRef.current && !compositionSettlingRef.current) {
          schedulePostComposeFlush();
        }
        return;
      }
      pendingPlaceholderSyncRef.current = false;
      const tr = editor.state.tr.setMeta('addToHistory', false);
      editor.view.dispatch(tr);
    }, [editor, placeholder]);

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      if (editor.isEditable !== !disabled) {
        editor.setEditable(!disabled, false);
      }
      syncSlashTrigger(editor.state);
    }, [editor, disabled]);

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      const nextCommands = slashCommands ?? [];
      if (isExternalSyncBlocked(editor)) {
        pendingSlashCommandsRef.current = nextCommands;
        if (!imeComposingRef.current && !compositionSettlingRef.current) {
          schedulePostComposeFlush();
        }
        return;
      }
      pendingSlashCommandsRef.current = null;
      setSlashCommandRoster(editor, nextCommands);
    }, [editor, slashCommands]);

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      syncPlainEnterSend(editor.state);
    }, [editor, sendMode]);

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      const dom = editor.view.dom;
      if (accessibleName) {
        dom.setAttribute('aria-label', accessibleName);
      } else {
        dom.removeAttribute('aria-label');
      }
      if (disabled) {
        dom.setAttribute('aria-disabled', 'true');
      } else {
        dom.removeAttribute('aria-disabled');
      }
      if (ariaExpanded && ariaControls) {
        dom.setAttribute('aria-haspopup', 'listbox');
        dom.setAttribute('aria-expanded', 'true');
        dom.setAttribute('aria-controls', ariaControls);
        if (ariaActiveDescendant) {
          dom.setAttribute('aria-activedescendant', ariaActiveDescendant);
        } else {
          dom.removeAttribute('aria-activedescendant');
        }
      } else {
        dom.removeAttribute('aria-haspopup');
        dom.removeAttribute('aria-expanded');
        dom.removeAttribute('aria-controls');
        dom.removeAttribute('aria-activedescendant');
      }
    }, [editor, accessibleName, disabled, ariaExpanded, ariaControls, ariaActiveDescendant]);

    const applyExternalValue = useRef<(nextValue: string) => void>(() => undefined);
    applyExternalValue.current = (nextValue: string) => {
      if (!hasMountedView(editor)) return;
      if (isExternalSyncBlocked(editor)) {
        if (valueVersionRef.current !== undefined || nextValue !== lastEmittedRef.current) {
          pendingExternalRef.current = {
            value: nextValue,
            force: pendingExternalRef.current?.force === true,
          };
          if (!imeComposingRef.current && !compositionSettlingRef.current) {
            schedulePostComposeFlush();
          }
        }
        return;
      }
      if (nextValue === lastEmittedRef.current) {
        pendingExternalRef.current = null;
        return;
      }
      pendingExternalRef.current = null;
      unackedEmitsRef.current.length = 0;
      lastEmittedRef.current = nextValue;
      const normalizedNext = nextValue.replace(/\r\n?/g, '\n');
      const currentMd = serializeDocToMarkdown(editor.state.doc);
      if (normalizedNext !== '' && currentMd === normalizedNext) {
        lastCanonicalMdRef.current = currentMd;
        syncPlainEnterSend(editor.state);
        syncSlashTrigger(editor.state);
        return;
      }
      const nextDoc = parseMarkdownToDoc(nextValue, editor.schema);
      if (editor.state.doc.eq(nextDoc)) {
        lastCanonicalMdRef.current = currentMd;
        syncPlainEnterSend(editor.state);
        syncSlashTrigger(editor.state);
        return;
      }
      suppressUpdateRef.current = true;
      try {
        const wasFocused = editor.isFocused;
        const oldSelection = editor.state.selection;
        const oldDocEnd = TextSelection.atEnd(editor.state.doc).to;
        const wasCollapsedAtEnd = oldSelection.empty && oldSelection.to >= oldDocEnd;
        const prevPos = oldSelection.to;
        const tr = editor.state.tr.replaceWith(
          0,
          editor.state.doc.content.size,
          nextDoc.content,
        );
        tr.setMeta('addToHistory', false);
        if (wasFocused && !wasCollapsedAtEnd) {
          const clampedPos = Math.min(prevPos, tr.doc.content.size);
          tr.setSelection(TextSelection.near(tr.doc.resolve(clampedPos)));
        } else {
          tr.setSelection(TextSelection.atEnd(tr.doc));
        }
        editor.view.dispatch(tr);
      } finally {
        suppressUpdateRef.current = false;
      }
      lastCanonicalMdRef.current = serializeDocToMarkdown(editor.state.doc);
      syncPlainEnterSend(editor.state);
      syncSlashTrigger(editor.state);
    };

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      if (appliedEditorRef.current !== editor) {
        appliedEditorRef.current = editor;
        appliedValueVersionRef.current = valueVersion;
        unackedEmitsRef.current.length = 0;
        applyExternalValue.current(value);
        return;
      }
      if (valueVersion !== undefined) {
        if (valueVersion === appliedValueVersionRef.current) return;
        appliedValueVersionRef.current = valueVersion;
        applyExternalValue.current(value);
        return;
      }
      if (value === lastEmittedRef.current) {
        unackedEmitsRef.current.length = 0;
        if (!isExternalSyncBlocked(editor)) {
          pendingExternalRef.current = null;
        }
        return;
      }
      const echoIndex = unackedEmitsRef.current.indexOf(value);
      if (echoIndex >= 0) {
        unackedEmitsRef.current.splice(0, echoIndex + 1);
        return;
      }
      unackedEmitsRef.current.length = 0;
      applyExternalValue.current(value);
    }, [editor, value, valueVersion]);

    useEffect(() => {
      if (!hasMountedView(editor)) return;
      const dom = editor.view.dom;
      const flushCompositionEnd = (opts?: { deferPendingExternal?: boolean }) => {
        clearCompositionEndTimer();
        imeComposingRef.current = false;
        compositionSettlingRef.current = false;
        pendingSettledMarkdownRef.current = null;
        if (!hasMountedView(editor)) return;
        const viewComposing = isViewStillComposing(editor);
        const currentMd = serializeDocToMarkdown(editor.state.doc);
        const baselineMd = compositionBaselineMdRef.current ?? lastCanonicalMdRef.current;
        compositionBaselineMdRef.current = null;
        const wasActive = compositionActiveRef.current;
        compositionActiveRef.current = false;
        const committed = wasActive && currentMd !== baselineMd;
        const accepted = wasActive
          ? onCompositionEndRef.current?.({ committed, value: currentMd }) !== false
          : false;
        if (committed && accepted) {
          pendingExternalRef.current = null;
          if (viewComposing) {
            if (hasDeferredPostComposeWork(editor)) schedulePostComposeFlush();
          } else {
            flushDeferredAuxEffects(editor);
          }
          syncPlainEnterSend(editor.state);
          syncSlashTrigger(editor.state);
          return;
        }
        const pending = pendingExternalRef.current;
        if (pending !== null) {
          const nextForce = pending.force || (committed && !accepted);
          if (viewComposing || opts?.deferPendingExternal) {
            pendingExternalRef.current = { value: pending.value, force: nextForce };
            schedulePostComposeFlush();
          } else {
            pendingExternalRef.current = null;
            flushDeferredAuxEffects(editor);
            applyExternalValue.current(pending.value);
          }
          return;
        }
        if (viewComposing) {
          if (hasDeferredPostComposeWork(editor)) schedulePostComposeFlush();
        } else {
          flushDeferredAuxEffects(editor);
        }
        syncPlainEnterSend(editor.state);
        syncSlashTrigger(editor.state);
      };
      flushCompositionEndRef.current = () => flushCompositionEnd();
      const onNativeCompositionStart = () => {
        clearViewComposeEndTimer();
        if (compositionSettlingRef.current) {
          clearCompositionEndTimer();
          compositionSettlingRef.current = false;
          pendingSettledMarkdownRef.current = null;
          if (compositionActiveRef.current && hasMountedView(editor)) {
            const currentMd = serializeDocToMarkdown(editor.state.doc);
            const baselineMd = compositionBaselineMdRef.current ?? lastCanonicalMdRef.current;
            compositionActiveRef.current = false;
            compositionBaselineMdRef.current = null;
            const committed = currentMd !== baselineMd;
            const accepted =
              onCompositionEndRef.current?.({ committed, value: currentMd }) !== false;
            if (committed && accepted) {
              pendingExternalRef.current = null;
            } else if (committed && !accepted && pendingExternalRef.current !== null) {
              pendingExternalRef.current = { value: pendingExternalRef.current.value, force: true };
            }
          }
        }
        imeComposingRef.current = true;
        awaitingViewComposeEndRef.current = false;
        if (hasMountedView(editor)) {
          beginComposition(editor, true);
        }
      };
      const onNativeCompositionUpdate = () => {
        clearCompositionEndTimer();
        clearViewComposeEndTimer();
        compositionSettlingRef.current = false;
        pendingSettledMarkdownRef.current = null;
        imeComposingRef.current = true;
        awaitingViewComposeEndRef.current = false;
        if (hasMountedView(editor)) {
          beginComposition(editor, false);
        }
      };
      const onNativeCompositionEnd = () => {
        imeComposingRef.current = false;
        compositionSettlingRef.current = true;
        awaitingViewComposeEndRef.current = isViewStillComposing(editor);
        pendingSettledMarkdownRef.current = hasMountedView(editor)
          ? serializeDocToMarkdown(editor.state.doc)
          : null;
        clearCompositionEndTimer();
        compositionEndTimerRef.current = setTimeout(flushCompositionEnd, 0);
      };
      const onNativeInput = (event: Event) => {
        if (
          (imeComposingRef.current || compositionActiveRef.current) &&
          !compositionSettlingRef.current &&
          isNonCompositionInput(event) &&
          !isViewStillComposing(editor)
        ) {
          const currentMd = hasMountedView(editor)
            ? serializeDocToMarkdown(editor.state.doc)
            : '';
          const baselineMd = compositionBaselineMdRef.current ?? lastCanonicalMdRef.current;
          if (currentMd === baselineMd) {
            onNativeCompositionEnd();
            return;
          }
          flushCompositionEnd({ deferPendingExternal: true });
        }
      };
      const onNativeBlur = () => {
        if (
          (imeComposingRef.current || compositionActiveRef.current) &&
          !compositionSettlingRef.current &&
          !isViewStillComposing(editor)
        ) {
          onNativeCompositionEnd();
          return;
        }
        tryDrainDeferredAfterViewComposeEnd(editor);
      };
      const onNativeKeyDown = (event: KeyboardEvent) => {
        if (disabledRef.current || isImeComposing(event)) return;
        if (pendingExternalRef.current?.force) {
          tryDrainDeferredAfterViewComposeEnd(editor, { allowForcedOverwrite: true });
        }
      };
      const onRecoverDeferred = () => {
        tryDrainDeferredAfterViewComposeEnd(editor);
      };
      dom.addEventListener('compositionstart', onNativeCompositionStart);
      dom.addEventListener('compositionupdate', onNativeCompositionUpdate);
      dom.addEventListener('compositionend', onNativeCompositionEnd);
      dom.addEventListener('input', onNativeInput);
      dom.addEventListener('keydown', onNativeKeyDown);
      dom.addEventListener('focus', onRecoverDeferred);
      dom.addEventListener('blur', onNativeBlur);
      return () => {
        const wasActive = compositionActiveRef.current;
        const wasSettling = compositionSettlingRef.current;
        const settledMarkdown = hasMountedView(editor)
          ? serializeDocToMarkdown(editor.state.doc)
          : pendingSettledMarkdownRef.current;
        const baselineMarkdown = compositionBaselineMdRef.current ?? lastCanonicalMdRef.current;
        flushCompositionEndRef.current = () => undefined;
        clearCompositionEndTimer();
        clearViewComposeEndTimer();
        compositionActiveRef.current = false;
        imeComposingRef.current = false;
        compositionSettlingRef.current = false;
        awaitingViewComposeEndRef.current = false;
        pendingExternalRef.current = null;
        pendingPlaceholderSyncRef.current = false;
        pendingSlashCommandsRef.current = null;
        pendingSettledMarkdownRef.current = null;
        compositionBaselineMdRef.current = null;
        dom.removeEventListener('compositionstart', onNativeCompositionStart);
        dom.removeEventListener('compositionupdate', onNativeCompositionUpdate);
        dom.removeEventListener('compositionend', onNativeCompositionEnd);
        dom.removeEventListener('input', onNativeInput);
        dom.removeEventListener('keydown', onNativeKeyDown);
        dom.removeEventListener('focus', onRecoverDeferred);
        dom.removeEventListener('blur', onNativeBlur);
        if (lastSlashTriggerRef.current.kind !== 'none') {
          lastSlashTriggerRef.current = { kind: 'none' };
          onSlashTriggerChangeRef.current?.({ kind: 'none' });
        }
        if (lastAtTriggerRef.current.kind !== 'none') {
          lastAtTriggerRef.current = NO_AT_TRIGGER;
          onAtTriggerChangeRef.current?.(NO_AT_TRIGGER);
        }
        if (wasActive) {
          const committed =
            wasSettling && settledMarkdown !== null && settledMarkdown !== baselineMarkdown;
          onCompositionEndRef.current?.({ committed, value: settledMarkdown ?? '' });
        }
      };
    }, [editor]);

    useImperativeHandle(
      ref,
      () => ({
        focus(position) {
          if (!hasMountedView(editor) || disabledRef.current) return;
          if (isExternalSyncBlocked(editor) && editor.isFocused) return;
          if (position === 'end') {
            editor.commands.focus('end');
          } else if (position === 'start') {
            editor.commands.focus('start');
          } else {
            editor.commands.focus();
          }
        },
        clear() {
          if (!hasMountedView(editor)) return;
          clearCompositionEndTimer();
          clearViewComposeEndTimer();
          compositionActiveRef.current = false;
          imeComposingRef.current = false;
          compositionSettlingRef.current = false;
          awaitingViewComposeEndRef.current = isViewStillComposing(editor);
          pendingSettledMarkdownRef.current = null;
          pendingExternalRef.current = null;
          unackedEmitsRef.current.length = 0;
          compositionBaselineMdRef.current = null;
          const emptyDoc = parseMarkdownToDoc('', editor.schema);
          lastEmittedRef.current = '';
          lastCanonicalMdRef.current = '';
          if (editor.state.doc.eq(emptyDoc)) {
            syncPlainEnterSend(editor.state);
            return;
          }
          suppressUpdateRef.current = true;
          try {
            const tr = editor.state.tr.replaceWith(
              0,
              editor.state.doc.content.size,
              emptyDoc.content,
            );
            tr.setMeta('addToHistory', false);
            tr.setSelection(TextSelection.atStart(tr.doc));
            editor.view.dispatch(tr);
          } finally {
            suppressUpdateRef.current = false;
          }
          syncPlainEnterSend(editor.state);
          syncSlashTrigger(editor.state);
        },
        insertQuote(markdown) {
          if (!hasMountedView(editor) || disabledRef.current || isExternalSyncBlocked(editor)) return false;
          const { schema, state } = editor;
          const paragraphType = schema.nodes.paragraph!;
          const blockquoteType = schema.nodes.blockquote!;
          const parsed = parseMarkdownToDoc(quoteMarkdown(markdown.trim()), schema).firstChild;
          if (!markdown.trim() || parsed?.type !== blockquoteType) return false;
          // Markdown parts its blocks with a blank line; here each line already stands alone.
          const quoted: PMNode[] = [];
          parsed.forEach((child) => {
            if (child.type !== paragraphType || child.content.size > 0) quoted.push(child);
          });
          if (quoted.length === 0) return false;
          const quote = Fragment.from(blockquoteType.create(null, quoted));

          // The quote goes right under the last line with something on it.
          const { doc } = state;
          let kept = doc.childCount;
          let from = doc.content.size;
          while (kept > 0) {
            const last = doc.child(kept - 1);
            if (last.type !== paragraphType || last.content.size > 0) break;
            from -= last.nodeSize;
            kept -= 1;
          }
          // Two quotes in a row would read back as one, so a blank line keeps them apart.
          const afterQuote = kept > 0 && doc.child(kept - 1).type === blockquoteType;
          const inserted = Fragment.from(afterQuote ? paragraphType.create() : null)
            .append(quote)
            .append(Fragment.from(paragraphType.create()));
          const tr = state.tr.replaceWith(from, doc.content.size, inserted);
          tr.setSelection(TextSelection.atEnd(tr.doc)).scrollIntoView();
          editor.view.dispatch(tr);
          editor.view.focus();
          return true;
        },
        insertSlashCommand(trigger, command) {
          if (
            !hasMountedView(editor) ||
            disabledRef.current ||
            isExternalSyncBlocked(editor) ||
            isSlashCommandUnavailable(command)
          ) {
            return false;
          }
          const runEnd = resolveSlashCommandRunEnd(
            editor.state.doc,
            trigger.from,
            trigger.query,
            commandPaletteReplacementNames(command),
          );
          if (trigger.from < 0 || runEnd > editor.state.doc.content.size || runEnd < trigger.from) {
            return false;
          }
          const applied = editor
            .chain()
            .focus()
            .command(({ tr }) => {
              replaceSlashCommandRunWithText(tr, editor.schema, trigger.from, runEnd, command.name);
              return true;
            })
            .run();
          if (applied) {
            syncSlashTrigger(editor.state);
          }
          return applied;
        },
        replaceRun(run, text) {
          if (!hasMountedView(editor) || disabledRef.current || isExternalSyncBlocked(editor)) {
            return false;
          }
          const to = run.from + 1 + run.query.length;
          if (run.from < 0 || to > editor.state.doc.content.size) return false;
          return editor
            .chain()
            .focus()
            .command(({ tr }) => {
              if (text) tr.replaceWith(run.from, to, editor.schema.text(text));
              else tr.delete(run.from, to);
              return true;
            })
            .run();
        },
        replaceText(markdown) {
          if (!hasMountedView(editor) || disabledRef.current || isExternalSyncBlocked(editor)) {
            return null;
          }
          const next = parseMarkdownToDoc(markdown, editor.schema);
          const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, next.content);
          tr.setSelection(TextSelection.atEnd(tr.doc)).scrollIntoView();
          editor.view.dispatch(tr);
          editor.view.focus();
          return serializeDocToMarkdown(editor.state.doc);
        },
        isCaretAtEdge(direction) {
          if (!hasMountedView(editor)) return false;
          const { doc, selection } = editor.state;
          const edge = direction === 'up' ? TextSelection.atStart(doc) : TextSelection.atEnd(doc);
          return (
            selection.empty &&
            selection.$from.sameParent(edge.$from) &&
            editor.view.endOfTextblock(direction)
          );
        },
      }),
      [editor],
    );

    return (
      <div
        className={`nara-md-composer ${className} ${disabled ? 'is-disabled' : ''}`.trim()}
        onMouseDown={(e) => {
          if (disabled || !hasMountedView(editor)) return;
          if (e.target === e.currentTarget) {
            e.preventDefault();
            editor.commands.focus('end');
          }
        }}
      >
        <EditorContent editor={editor} />
      </div>
    );
  },
);
