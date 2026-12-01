import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import {
  createMarkdownComposerExtensions,
  isSelectionInsideInlineCode,
  looksLikeMarkdown,
  parseMarkdownToDoc,
  parseMarkdownToSlice,
  serializeDocToMarkdown,
  serializeSliceToMarkdown,
} from '../markdownComposerSchema';
import { extractClipboardFiles, hasDraggedFiles } from './ComposerAttachments';
import { isImeComposing } from './ComposerPickers';

export interface MarkdownComposerHandle {
  focus: (position?: 'start' | 'end') => void;
  clear: () => void;
}

export interface MarkdownComposerProps {
  value: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  onChange: (value: string) => void;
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

export const MarkdownComposer = forwardRef<MarkdownComposerHandle, MarkdownComposerProps>(
  function MarkdownComposer(
    {
      value,
      placeholder = '',
      disabled = false,
      className = '',
      ariaLabel,
      onChange,
      onSubmit,
      onPasteFiles,
    },
    ref,
  ) {
    const placeholderRef = useRef(placeholder);
    placeholderRef.current = placeholder;
    const disabledRef = useRef(disabled);
    disabledRef.current = disabled;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onSubmitRef = useRef(onSubmit);
    onSubmitRef.current = onSubmit;
    const onPasteFilesRef = useRef(onPasteFiles);
    onPasteFilesRef.current = onPasteFiles;

    const lastEmittedRef = useRef(value);
    const suppressUpdateRef = useRef(false);
    const pendingExternalValueRef = useRef<string | null>(null);

    const extensions = useMemo(
      () => createMarkdownComposerExtensions(() => placeholderRef.current),
      [],
    );

    const accessibleName = ariaLabel ?? (placeholder || undefined);

    const editor = useEditor({
      extensions,
      editable: !disabled,
      editorProps: {
        attributes: {
          class: 'nara-md-editor',
          role: 'textbox',
          'aria-multiline': 'true',
          ...(accessibleName ? { 'aria-label': accessibleName } : {}),
        },
        clipboardTextSerializer(slice) {
          return serializeSliceToMarkdown(slice);
        },
        handleKeyDown(_view, event) {
          if (disabledRef.current) return true;
          if (isImeComposing(event)) return false;
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            onSubmitRef.current?.();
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
      },
      onCreate({ editor: createdEditor }) {
        if (value) {
          suppressUpdateRef.current = true;
          try {
            const doc = parseMarkdownToDoc(value, createdEditor.schema);
            const tr = createdEditor.state.tr.replaceWith(
              0,
              createdEditor.state.doc.content.size,
              doc.content,
            );
            tr.setMeta('addToHistory', false);
            createdEditor.view.dispatch(tr);
            lastEmittedRef.current = value;
          } finally {
            suppressUpdateRef.current = false;
          }
        }
      },
      onUpdate({ editor: updatedEditor }) {
        if (suppressUpdateRef.current) return;
        const md = serializeDocToMarkdown(updatedEditor.state.doc);
        if (md !== lastEmittedRef.current) {
          lastEmittedRef.current = md;
          pendingExternalValueRef.current = null;
          onChangeRef.current(md);
        }
      },
    });

    // Keep placeholder decoration synced when placeholder text changes (locale, streaming, offline).
    useEffect(() => {
      if (!editor) return;
      const tr = editor.state.tr.setMeta('addToHistory', false);
      editor.view.dispatch(tr);
    }, [editor, placeholder]);

    // Keep editable state synced with `disabled` prop.
    useEffect(() => {
      if (!editor) return;
      editor.setEditable(!disabled, false);
    }, [editor, disabled]);

    // Keep aria-label and aria-disabled synced.
    useEffect(() => {
      if (!editor) return;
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
    }, [editor, accessibleName, disabled]);

    // Sync external programmatic `value` changes (draft restore, cross-window sync, thread switch, queue edit, clear).
    const applyExternalValue = useRef<(nextValue: string) => void>(() => undefined);
    applyExternalValue.current = (nextValue: string) => {
      if (!editor) return;
      if (nextValue === lastEmittedRef.current) return;
      if (editor.view.composing) {
        pendingExternalValueRef.current = nextValue;
        return;
      }
      pendingExternalValueRef.current = null;
      lastEmittedRef.current = nextValue;
      const nextDoc = parseMarkdownToDoc(nextValue, editor.schema);
      if (editor.state.doc.eq(nextDoc)) return;
      suppressUpdateRef.current = true;
      try {
        const wasFocused = editor.isFocused;
        const prevPos = editor.state.selection.to;
        const tr = editor.state.tr.replaceWith(
          0,
          editor.state.doc.content.size,
          nextDoc.content,
        );
        tr.setMeta('addToHistory', false);
        if (wasFocused) {
          const clampedPos = Math.min(prevPos, tr.doc.content.size);
          tr.setSelection(TextSelection.near(tr.doc.resolve(clampedPos)));
        } else {
          tr.setSelection(TextSelection.atEnd(tr.doc));
        }
        editor.view.dispatch(tr);
      } finally {
        suppressUpdateRef.current = false;
      }
    };

    useEffect(() => {
      applyExternalValue.current(value);
    }, [editor, value]);

    // Flush any deferred external sync update once IME composition finishes.
    useEffect(() => {
      if (!editor) return;
      const dom = editor.view.dom;
      const onCompositionEnd = () => {
        const pending = pendingExternalValueRef.current;
        if (pending !== null) {
          pendingExternalValueRef.current = null;
          queueMicrotask(() => applyExternalValue.current(pending));
        }
      };
      dom.addEventListener('compositionend', onCompositionEnd);
      return () => dom.removeEventListener('compositionend', onCompositionEnd);
    }, [editor]);

    useImperativeHandle(
      ref,
      () => ({
        focus(position) {
          if (!editor || disabledRef.current) return;
          if (position === 'end') {
            editor.commands.focus('end');
          } else if (position === 'start') {
            editor.commands.focus('start');
          } else {
            editor.commands.focus();
          }
        },
        clear() {
          if (!editor) return;
          const emptyDoc = parseMarkdownToDoc('', editor.schema);
          lastEmittedRef.current = '';
          if (editor.state.doc.eq(emptyDoc)) return;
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
        },
      }),
      [editor],
    );

    return (
      <div
        className={`nara-md-composer ${className} ${disabled ? 'is-disabled' : ''}`.trim()}
        onMouseDown={(e) => {
          if (disabled || !editor) return;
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
