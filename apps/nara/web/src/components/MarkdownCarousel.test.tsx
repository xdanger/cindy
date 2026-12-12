// @vitest-environment jsdom
import { act, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownCarouselBlock } from './MarkdownCarouselBlock';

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

import { I18nProvider } from '../i18n';
import { MarkdownProse } from './MarkdownProse';

describe('Markdown carousel fence', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  function renderMarkdown(text: string) {
    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownProse text={text} />
        </I18nProvider>,
      );
    });
  }

  it('splits slides on <!-- slide -->, navigates with buttons, dots, and arrow keys, and renders Markdown inside slides', () => {
    renderMarkdown(
      [
        '````carousel',
        '### First Slide',
        '',
        'Intro text',
        '<!-- slide -->',
        '```ts',
        '// <!-- slide --> inside code does not split',
        'const answer = 42;',
        '```',
        '<!-- slide -->',
        '**Final Slide**',
        '````',
      ].join('\n'),
    );

    const carousel = container.querySelector<HTMLElement>('[data-markdown-carousel]')!;
    expect(carousel).not.toBeNull();
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 3');
    expect(carousel.querySelector('h3')?.textContent).toBe('First Slide');

    const nextBtn = carousel.querySelector<HTMLButtonElement>('button[aria-label="Next slide"]')!;
    const prevBtn = carousel.querySelector<HTMLButtonElement>('button[aria-label="Previous slide"]')!;

    act(() => nextBtn.click());
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('2 / 3');
    expect(carousel.querySelector('code')?.textContent).toContain('const answer = 42;');

    act(() => {
      carousel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('3 / 3');
    expect(carousel.querySelector('strong')?.textContent).toBe('Final Slide');

    act(() => nextBtn.click());
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 3');

    act(() => prevBtn.click());
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('3 / 3');

    const dots = Array.from(carousel.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(dots).toHaveLength(3);
    act(() => dots[1]!.click());
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('2 / 3');
    expect(dots[1]!.getAttribute('aria-selected')).toBe('true');
  });

  it('hides controls for a single slide, falls back when empty, and prevents nested carousel recursion', () => {
    renderMarkdown('```carousel\nOnly one slide\n```');
    expect(container.querySelector('[data-markdown-carousel]')).not.toBeNull();
    expect(container.querySelector('[data-markdown-carousel-counter]')).toBeNull();

    renderMarkdown('```carousel\n   \n```');
    expect(container.querySelector('[data-markdown-carousel]')).toBeNull();
    expect(container.querySelector('.nara-code-block')).not.toBeNull();

    renderMarkdown('`````carousel\n````carousel\nInner\n<!-- slide -->\nSecond\n````\n`````');
    expect(container.querySelectorAll('[data-markdown-carousel]')).toHaveLength(1);
    expect(container.querySelector('.nara-code-block')).not.toBeNull();
  });

  it('ignores horizontal arrow keys dispatched inside a React portal child such as a lightbox', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownCarouselBlock
            raw={'Slide A\n<!-- slide -->\nSlide B'}
            fallback={null}
            renderSlide={(slide) => (
              <div>
                <span>{slide}</span>
                {createPortal(
                  <div data-portal-stage tabIndex={0}>
                    portal
                  </div>,
                  document.body,
                )}
              </div>
            )}
          />
        </I18nProvider>,
      );
    });

    const carousel = container.querySelector<HTMLElement>('[data-markdown-carousel]')!;
    const portalStage = document.body.querySelector<HTMLElement>('[data-portal-stage]')!;
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 2');

    act(() => {
      portalStage.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 2');
  });

  it('isolates stateful slide components when navigating between slides', () => {
    function SlideToggle({ label }: { label: string }) {
      const [toggled, setToggled] = useState(false);
      return (
        <button type="button" data-slide-toggle onClick={() => setToggled((prev) => !prev)}>
          {`${label}:${toggled ? 'on' : 'off'}`}
        </button>
      );
    }

    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownCarouselBlock
            raw={'Slide A\n<!-- slide -->\nSlide B'}
            fallback={null}
            renderSlide={(slide) => <SlideToggle label={slide.trim()} />}
          />
        </I18nProvider>,
      );
    });

    const toggleA = container.querySelector<HTMLButtonElement>('[data-slide-toggle]')!;
    expect(toggleA.textContent).toBe('Slide A:off');
    act(() => toggleA.click());
    expect(toggleA.textContent).toBe('Slide A:on');

    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Next slide"]')!;
    act(() => nextBtn.click());
    const toggleB = container.querySelector<HTMLButtonElement>('[data-slide-toggle]')!;
    expect(toggleB.textContent).toBe('Slide B:off');
  });

  it('preserves horizontal arrow keys for focused videos and interactive slide links, ignores modifiers, and moves dot tab focus', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownCarouselBlock
            raw={'Slide A\n<!-- slide -->\nSlide B\n<!-- slide -->\nSlide C'}
            fallback={null}
            renderSlide={(slide) => (
              <div>
                <video data-slide-video tabIndex={0} />
                <a href="https://example.com" data-slide-link>
                  Open
                </a>
                <span>{slide}</span>
              </div>
            )}
          />
        </I18nProvider>,
      );
    });

    const carousel = container.querySelector<HTMLElement>('[data-markdown-carousel]')!;
    const video = container.querySelector<HTMLVideoElement>('[data-slide-video]')!;
    act(() => {
      video.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 3');

    const link = container.querySelector<HTMLAnchorElement>('[data-slide-link]')!;
    act(() => {
      link.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 3');

    act(() => {
      carousel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('1 / 3');

    const dots = Array.from(carousel.querySelectorAll<HTMLButtonElement>('.nara-carousel-dot'));
    dots[0]!.focus();
    act(() => {
      dots[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('2 / 3');
    expect(document.activeElement).toBe(dots[1]);

    act(() => {
      dots[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(carousel.querySelector('[data-markdown-carousel-counter]')?.textContent).toBe('3 / 3');
    expect(document.activeElement).toBe(dots[2]);
  });
});
