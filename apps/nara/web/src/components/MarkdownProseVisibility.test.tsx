// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

vi.mock('./DesktopMediaViews', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DesktopMediaViews')>();
  return {
    ...actual,
    DesktopVideoPreview: ({ visible }: { visible?: boolean }) => (
      <span data-testid="video" data-visible={String(visible)} />
    ),
    DesktopMarkdownImage: ({ visible }: { visible?: boolean }) => (
      <span data-testid="image" data-visible={String(visible)} />
    ),
  };
});

import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';

describe('MarkdownProse visibility', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('passes visibility to media without remounting links', () => {
    const base: MarkdownMediaContext = {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: '/repo',
      onPreviewFile: vi.fn(),
    };
    const text = '![clip](clip.mp4) ![shot](https://example.com/a.png) [spec](docs/spec.md)';
    const render = (visible: boolean) =>
      act(() => {
        root.render(<MarkdownProse text={text} mediaContext={{ ...base, visible }} />);
      });

    render(true);
    const link = container.querySelector('button.nara-md-file-link');
    expect(container.querySelector('[data-testid="video"]')!.getAttribute('data-visible')).toBe('true');
    expect(container.querySelector('[data-testid="image"]')!.getAttribute('data-visible')).toBe('true');

    render(false);
    expect(container.querySelector('[data-testid="video"]')!.getAttribute('data-visible')).toBe('false');
    expect(container.querySelector('[data-testid="image"]')!.getAttribute('data-visible')).toBe('false');
    expect(container.querySelector('button.nara-md-file-link')).toBe(link);
  });
});
