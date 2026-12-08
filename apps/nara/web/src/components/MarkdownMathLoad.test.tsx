// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const katexImport = vi.hoisted(() => ({ failures: 1 }));
vi.mock('katex', async (importOriginal) => {
  if (katexImport.failures > 0) {
    katexImport.failures -= 1;
    throw new Error('chunk load failed');
  }
  return importOriginal();
});

import { loadKatex } from '../katexLoader';
import { MarkdownMath } from './MarkdownMath';

it('typesets a formula mounted while KaTeX failed to load once a later load succeeds', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => root.render(<MarkdownMath tex="E=mc^2" display={false} writing={false} />));
  await act(async () => {
    await loadKatex().catch(() => {});
  });
  expect(container.querySelector('.katex')).toBeNull();
  expect(container.querySelector('.nara-math-source')?.textContent).toBe('E=mc^2');
  await act(async () => {
    await loadKatex();
  });
  expect(container.querySelector('.nara-math-inline .katex')).not.toBeNull();
  expect(container.querySelector('.nara-math-source')).toBeNull();
  act(() => root.unmount());
});
