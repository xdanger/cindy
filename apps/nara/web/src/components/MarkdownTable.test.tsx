// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { readSelectionContent } from '../selectionContent';
import { MarkdownProse } from './MarkdownProse';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const draw = (text: string, streaming = false) =>
  act(() =>
    root.render(
      <I18nProvider>
        <MarkdownProse text={text} streaming={streaming} />
      </I18nProvider>,
    ),
  );

const wrap = () => container.querySelector<HTMLElement>('.nara-table-wrap')!;
const arrows = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.nara-table-pagers button'));
const growing = () => container.querySelector('.nara-table-frame')!.classList.contains('is-growing');

const TABLE = '| 谁 | 应该看到 |\n| --- | ---: |\n| 同事 | 被拒绝 |\n';

function layOut(clientWidth: number, scrollWidth: number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(clientWidth);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(scrollWidth);
}

describe('Tables in a reply', () => {
  it('sorts cells by how much they may wrap, counting wide characters and formatted text', () => {
    const cells = [
      '同事',
      '`answer slowly` ok',
      '正常回答，**上次就是坏在这里**',
      'twenty-two latin chars',
      '在「自动化」里新建一条，模型选 `ruk`，点「立即运行」',
      '![](https://example.com/a.png)',
      '说明'.repeat(40),
    ];
    draw(`| ${cells.map(() => 'h').join(' | ')} |\n|${' --- |'.repeat(cells.length)}\n| ${cells.join(' | ')} |`);
    expect(Array.from(container.querySelectorAll('td'), (cell) => cell.className)).toEqual([
      '', '', 'is-phrase', 'is-phrase', 'is-sentence', 'is-sentence', 'is-paragraph',
    ]);
  });

  it('keeps column alignment', () => {
    draw(TABLE);
    expect(Array.from(container.querySelectorAll<HTMLElement>('th, td'), (cell) => cell.style.textAlign)).toEqual([
      '', 'right', '', 'right',
    ]);
  });

  it('is a plain table when everything fits', () => {
    layOut(700, 700);
    draw(TABLE);
    expect(wrap().className).toBe('nara-table-wrap');
    expect(wrap().hasAttribute('tabindex')).toBe(false);
    expect(arrows()).toEqual([]);
  });

  it('marks the sides that hold more columns, and follows the scroll position', () => {
    layOut(400, 1000);
    draw(TABLE);
    const scrollTo = (left: number) =>
      act(() => {
        wrap().scrollLeft = left;
        wrap().dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    const state = () => [
      wrap().classList.contains('can-scroll-left'),
      wrap().classList.contains('can-scroll-right'),
      ...arrows().map((arrow) => !arrow.disabled),
    ];
    expect(wrap().tabIndex).toBe(0);
    expect(wrap().getAttribute('aria-label')).toBeTruthy();
    expect(state()).toEqual([false, true, false, true]);
    scrollTo(300);
    expect(state()).toEqual([true, true, true, true]);
    scrollTo(600);
    expect(state()).toEqual([true, false, true, false]);
  });

  it('pages with the arrows and leaves the focus on the table for the keyboard', () => {
    layOut(400, 1000);
    draw(TABLE);
    const scrollBy = vi.fn();
    wrap().scrollBy = scrollBy;
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => void arrows()[1]!.dispatchEvent(press));
    expect(press.defaultPrevented).toBe(true);
    act(() => arrows()[1]!.click());
    expect(document.activeElement).toBe(wrap());
    expect(scrollBy).toHaveBeenLastCalledWith(expect.objectContaining({ left: 280 }));
  });

  it('counts as growing only until something follows it or the reply ends', () => {
    draw(TABLE, true);
    expect(growing()).toBe(true);
    const table = container.querySelector('table');
    draw(`${TABLE}\n之后的正文`, true);
    expect(growing()).toBe(false);
    expect(container.querySelector('table')).toBe(table);

    draw(TABLE);
    expect(growing()).toBe(false);
  });

  it('stays settled when a later definition makes the whole reply one block again', () => {
    draw(`见[文档][docs]。\n\n${TABLE}\n之后的正文。\n\n[docs]: https://example.com\n\n继续`, true);
    expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(growing()).toBe(false);
  });

  it('turns a tap on an arrow into a page, not a tap on the link beneath it', () => {
    layOut(400, 1000);
    draw('| 谁 | 链接 |\n| --- | --- |\n| 同事 | [文档](https://example.com) |');
    const scrollBy = vi.fn();
    wrap().scrollBy = scrollBy;
    arrows()[1]!.getBoundingClientRect = () => new DOMRect(370, 40, 26, 26);
    const link = container.querySelector('a')!;
    const tap = (clientX: number) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX, clientY: 50 });
      act(() => void link.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(tap(380)).toBe(true);
    expect(scrollBy).toHaveBeenCalledTimes(1);
    tap(200);
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('copies as Markdown without its scroll arrows', () => {
    layOut(400, 1000);
    draw(`前文\n\n${TABLE}\n后文`);
    expect(arrows()).toHaveLength(2);
    const range = document.createRange();
    range.selectNodeContents(container);
    const { markdown, html } = readSelectionContent(range, container);
    expect(markdown).toBe('前文\n\n| 谁 | 应该看到 |\n| --- | ---: |\n| 同事 | 被拒绝 |\n\n后文');
    expect(html).not.toMatch(/<button|<svg/);
  });
});
