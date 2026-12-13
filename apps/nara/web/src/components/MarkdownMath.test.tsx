// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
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

import { I18nProvider } from '../i18n';
import { loadKatex } from '../katexLoader';
import { MarkdownProse, MarkdownResizedContext } from './MarkdownProse';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

const draw = (text: string, streaming = false) =>
  act(() =>
    root.render(
      <I18nProvider>
        <MarkdownProse text={text} streaming={streaming} />
      </I18nProvider>,
    ),
  );

const typesetCount = () => container.querySelectorAll('.katex').length;
const displayCount = () => container.querySelectorAll('.nara-math-block .katex-display').length;
const sources = () => Array.from(container.querySelectorAll('.nara-math-source'), (el) => el.textContent);

describe('Formulas in a reply', () => {
  it('shows the source until KaTeX arrives, then typesets it and reports each block that changed height once', async () => {
    const offsetHeight = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.querySelector('.katex') ? 40 : 20;
      });
    const resized = vi.fn();
    act(() =>
      root.render(
        <I18nProvider>
          <MarkdownResizedContext.Provider value={resized}>
            <MarkdownProse text={'爱因斯坦说 $E=mc^2$，$a^2$。\n\n$$\n\\frac{1}{2}\n$$'} />
          </MarkdownResizedContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(typesetCount()).toBe(0);
    expect(sources()).toEqual(['E=mc^2', 'a^2', '\\frac{1}{2}']);
    await act(async () => {
      await loadKatex();
    });
    expect(container.querySelector('.nara-math-inline .katex')).not.toBeNull();
    expect(displayCount()).toBe(1);
    expect(sources()).toEqual([]);
    expect(container.querySelector('.nara-math-inline')?.getAttribute('data-math-source')).toBe('E=mc^2');
    expect(resized.mock.calls.map(([block, grewBy]) => [(block as HTMLElement).tagName, grewBy])).toEqual([
      ['P', 20],
      ['DIV', 20],
    ]);
    act(() =>
      root.render(
        <I18nProvider>
          <MarkdownResizedContext.Provider value={resized}>
            <MarkdownProse text={'爱因斯坦说 $E=mc^2$，$a^2$。\n\n$$\n\\frac{1}{2}\n$$\n\nMore.'} />
          </MarkdownResizedContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(resized).toHaveBeenCalledTimes(2);
    offsetHeight.mockRestore();
  });

  describe('once KaTeX has loaded', () => {
    beforeEach(async () => {
      await loadKatex();
    });

    it.each([
      ['inline dollars', '爱因斯坦说 $E=mc^2$。', 1, 0],
      ['inline parentheses', '圆面积 \\(A = \\pi r^2\\) 公式', 1, 0],
      ['a dollar block', '$$\n\\int_0^1 x\\,dx = \\frac{1}{2}\n$$', 1, 1],
      ['a bracket block', '推导:\n\\[\nx = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}\n\\]', 1, 1],
      ['a one-line dollar block between paragraphs', '前文\n$$I_n = \\frac{n-1}{n} I_{n-2}$$\n后文', 1, 1],
      ['a math fence', '```math\na^2 + b^2 = c^2\n```', 1, 1],
      ['a block whose source holds a blank line', 'Before\n\n$$\na = 1\n\nb = 2\n$$\n\nAfter', 1, 1],
    ])('typesets %s', (_name, text, inline, display) => {
      draw(text);
      expect(typesetCount()).toBe(inline);
      expect(displayCount()).toBe(display);
      expect(sources()).toEqual([]);
    });

    it('keeps currency as text and leaves code, links and bold between two amounts intact', () => {
      draw('价格在 $5 和 $10 之间；环境变量 `$HOME`；需支付 $100 查看 **[账单详情](https://example.com/bill)** 的 NZ$5M 凭证。');
      expect(typesetCount()).toBe(0);
      expect(container.textContent).toContain('$5 和 $10');
      expect(container.querySelector('code')?.textContent).toBe('$HOME');
      expect(container.querySelector('strong a')?.textContent).toBe('账单详情');
      expect(container.textContent).toContain('NZ$5M');
    });

    it('typesets a real formula that follows an amount on the same line', () => {
      draw('花了 $5 买了 $x+1$ 个苹果。');
      expect(container.textContent).toContain('$5');
      expect(container.querySelectorAll('.nara-math-inline').length).toBe(1);
      expect(container.querySelector('.nara-math-inline')?.getAttribute('data-math-source')).toBe('x+1');
    });

    it('reads escaped brackets in link labels, tables and lists as text, not as a formula', () => {
      draw(
        [
          '| 类别 | 说明 |',
          '| --- | --- |',
          '| 任务 | 如 [\\[Schedule\\] 每日汇总](https://example.com/a) 等 |',
          '',
          '1. [\\[飞书\\] 805a77](https://example.com/b) 待确认。',
          '2. 核对 GST（$11,629.25）入账，付款码 `GST31032027`。',
        ].join('\n'),
      );
      expect(typesetCount()).toBe(0);
      expect(container.querySelector('table')).not.toBeNull();
      const links = Array.from(container.querySelectorAll('a'), (a) => a.textContent);
      expect(links).toEqual(['[Schedule] 每日汇总', '[飞书] 805a77']);
      expect(container.querySelectorAll('li').length).toBe(2);
      expect(container.querySelector('li code')?.textContent).toBe('GST31032027');
    });

    it('leaves delimiters inside code spans and code blocks alone', () => {
      draw('用 `$x$` 与 `\\(y\\)`\n\n```\n$E=mc^2$ \\(x\\)\n```');
      expect(typesetCount()).toBe(0);
      expect(container.querySelector('p code')?.textContent).toBe('$x$');
    });

    it('shows the source of a formula that cannot be typeset, in the text colour', () => {
      draw('Bad $\\frac{$ here\n\n$$\n\\frac{1}{\n$$');
      expect(typesetCount()).toBe(0);
      expect(container.querySelector('.katex-error')).toBeNull();
      expect(sources()).toEqual(['\\frac{', '\\frac{1}{']);
      expect(container.querySelector('.nara-math-source.is-writing')).toBeNull();
    });

    it('never shows a broken drawing while a block formula arrives, and ends on the final one', () => {
      const pieces = ['Result:\n\n$$\n', '\\frac{1}{', '2} + ', '\\sqrt{', 'x}', '\n$$\n\nDone.'];
      let text = '';
      let drawnOnce = false;
      for (const piece of pieces) {
        text += piece;
        expect(() => draw(text, true)).not.toThrow();
        expect(container.querySelector('.katex-error')).toBeNull();
        if (drawnOnce) expect(displayCount()).toBe(1);
        drawnOnce ||= displayCount() > 0;
      }
      const whileWriting = container.querySelector('.nara-math-block')?.getAttribute('data-math-source');
      draw(text, false);
      expect(displayCount()).toBe(1);
      expect(whileWriting).toBe('\\frac{1}{2} + \\sqrt{x}');
      expect(container.querySelector('.nara-math-block')?.getAttribute('data-math-source')).toBe('\\frac{1}{2} + \\sqrt{x}');
    });

    it('keeps the last drawing of a formula while it is being written past a point it cannot be typeset', () => {
      draw('$$\n\\frac{1}{2}', true);
      expect(displayCount()).toBe(1);
      const drawn = container.querySelector('.nara-math-block')?.innerHTML;
      draw('$$\n\\frac{1}{2} + \\frac{', true);
      expect(displayCount()).toBe(1);
      expect(container.querySelector('.nara-math-block')?.innerHTML).toBe(drawn);
      expect(container.querySelector('.nara-math-block')?.getAttribute('data-math-source')).toBe('\\frac{1}{2}');
      draw('$$\n\\frac{1}{2} + \\frac{', false);
      expect(displayCount()).toBe(0);
      expect(sources()).toEqual(['\\frac{1}{2} + \\frac{']);
    });

    it('ends a long reply that arrives in pieces on the same drawing as the whole reply', () => {
      const opening = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} opens the reply.\n\n`).join('');
      const doc = `${opening}So \\(a^2\\) grows:\n\\[\nx = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}\n\\]\nand $$y = 1$$ holds.\n\n$$\nz\n\n= 2\n$$\n\nDone at $5.\n`;
      for (let end = opening.length; end < doc.length; end += 9) {
        expect(() => draw(doc.slice(0, end), true)).not.toThrow();
      }
      draw(doc, true);
      draw(doc, false);
      const streamed = container.innerHTML;
      const whole = document.createElement('div');
      const wholeRoot = createRoot(whole);
      act(() =>
        wholeRoot.render(
          <I18nProvider>
            <MarkdownProse text={doc} />
          </I18nProvider>,
        ),
      );
      expect(streamed).toBe(whole.innerHTML);
      expect(whole.querySelectorAll('.nara-math-inline').length).toBe(2);
      expect(whole.querySelectorAll('.nara-math-block .katex-display').length).toBe(2);
      act(() => wholeRoot.unmount());
    });

    it('settles a streamed bracket formula holding a blank line on the same drawing as a fresh render', () => {
      const opening = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} opens the reply.\n\n`).join('');
      const doc = `${opening}\\[\nx=1\n\ny=2\n\\]\n\nAfter.\n`;
      for (let end = opening.length; end <= doc.length; end += 3) draw(doc.slice(0, end), true);
      draw(doc, true);
      draw(doc, false);
      expect(displayCount()).toBe(1);
      expect(container.querySelector('.nara-math-block')?.getAttribute('data-math-source')).toBe('x=1\n\ny=2');
      const settled = container.innerHTML;
      act(() => root.unmount());
      root = createRoot(container);
      draw(doc, false);
      expect(container.innerHTML).toBe(settled);
    });

    it('settles a streamed formula opened mid-line and holding a blank line on the same drawing as the whole reply', () => {
      const opening = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} opens the reply.\n\n`).join('');
      const doc = `${opening}Intro \\[\nx=1\n\ny=2\n\\]\n\nAfter.\n`;
      for (let end = opening.length; end <= doc.length; end += 3) draw(doc.slice(0, end), true);
      draw(doc, true);
      draw(doc, false);
      const streamed = container.innerHTML;
      act(() => root.unmount());
      root = createRoot(container);
      draw(doc, false);
      expect(streamed).toBe(container.innerHTML);
      expect(displayCount()).toBe(1);
      expect(container.querySelector('.nara-math-block')?.getAttribute('data-math-source')).toBe('x=1\n\ny=2');
    });

    it('settles a streamed dollar formula opened mid-line on the same drawing as the whole reply', () => {
      const opening = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} opens the reply.\n\n`).join('');
      const doc = `${opening}Intro $$x=1\n$$\nAfter.\n`;
      for (let end = opening.length; end <= doc.length; end += 2) draw(doc.slice(0, end), true);
      draw(doc, true);
      draw(doc, false);
      const streamed = container.innerHTML;
      act(() => root.unmount());
      root = createRoot(container);
      draw(doc, false);
      expect(streamed).toBe(container.innerHTML);
      expect(container.textContent).toContain('After.');
      expect(container.querySelector('.nara-math-block')?.getAttribute('data-math-source')).toBe('x=1');
    });

    it('lets an inline formula wider than its line scroll on its own', () => {
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return { width: this.classList.contains('katex-base') ? (this.textContent ?? '').length * 20 : 0 } as DOMRect;
      });
      const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
      draw('Wide $\\frac{a+b+c+d+e+f+g+h}{2}$ and short $x$.');
      const formulas = Array.from(container.querySelectorAll('.nara-math-inline'));
      expect(formulas.map((el) => el.classList.contains('is-wide'))).toEqual([true, false]);
      rect.mockRestore();
      width.mockRestore();
    });

    it('marks the source of a formula still being written so it reads as unfinished', () => {
      draw('$$\n\\frac{', true);
      expect(container.querySelector('.nara-math-source.is-writing')?.textContent).toBe('\\frac{');
    });

    it('reads a long reply with many loose dollars in linear time', () => {
      const started = Date.now();
      draw('$5 '.repeat(20000));
      expect(Date.now() - started).toBeLessThan(3000);
      expect(typesetCount()).toBe(0);
    });
  });
});
