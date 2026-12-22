import type { Extensions } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { SlashCommandDecoration } from '../slashCommandEditor';
import {
  ComposerBlockquote,
  ComposerBulletList,
  ComposerCodeBlock,
  ComposerHardBreak,
  ComposerHeading,
  ComposerListItem,
  ComposerOrderedList,
} from './blocks';
import {
  ComposerBoldMark,
  ComposerCodeMark,
  ComposerItalicMark,
  ComposerStrikeMark,
} from './marks';
import { EmptyDocSelectionGuard } from './emptyDocSelectionGuard';

export function createMarkdownComposerExtensions(
  placeholder: string | (() => string),
): Extensions {
  return [
    Document,
    Paragraph,
    Text,
    ComposerHardBreak,
    History,
    ComposerHeading,
    ComposerCodeBlock,
    ComposerBlockquote,
    ComposerBulletList,
    ComposerOrderedList,
    ComposerListItem,
    ComposerCodeMark,
    ComposerBoldMark,
    ComposerItalicMark,
    ComposerStrikeMark,
    EmptyDocSelectionGuard,
    Placeholder.configure({
      placeholder: typeof placeholder === 'function' ? () => placeholder() : placeholder,
      emptyEditorClass: 'is-editor-empty',
      showOnlyWhenEditable: false,
    }),
    SlashCommandDecoration,
  ];
}
