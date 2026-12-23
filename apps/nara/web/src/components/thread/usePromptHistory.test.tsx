// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { TranscriptItem } from '../../transcriptModel';
import type { MarkdownComposerHandle } from '../MarkdownComposer';
import { usePromptHistory } from './usePromptHistory';

it('moves inside a recalled prompt before it moves to another one', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const draftRef = { current: '' };
  let atEdge = false;
  const replaceText = vi.fn((text: string) => (draftRef.current = text));
  const composerRef = {
    current: { replaceText, isCaretAtEdge: () => atEdge } as unknown as MarkdownComposerHandle,
  };
  const items = ['first', 'line one\nline two'].map((text) => ({ kind: 'user', text }));
  const itemsRef = { current: items as unknown as TranscriptItem[] };
  let recall: (event: KeyboardEvent) => boolean = () => false;
  function Probe() {
    recall = usePromptHistory({ threadId: 't', itemsRef, draftRef, blocked: false, composerRef });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Probe />));
  const press = (key: string) => recall(new KeyboardEvent('keydown', { key }));
  expect(press('ArrowUp')).toBe(true);
  expect(press('ArrowUp')).toBe(false);
  expect(draftRef.current).toBe('line one\nline two');
  atEdge = true;
  expect(press('ArrowUp')).toBe(true);
  expect(draftRef.current).toBe('first');
  await act(async () => root.unmount());
});
