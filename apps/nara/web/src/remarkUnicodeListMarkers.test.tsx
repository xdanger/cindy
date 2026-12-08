// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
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

import { MarkdownProse } from './components/MarkdownProse';
import { I18nProvider } from './i18n';
import { MARKDOWN_SYNTAX_PLUGINS } from './markdownStreamBlocks';

interface PositionedNode {
  type: string;
  url?: string;
  children?: PositionedNode[];
  position?: { start: { offset?: number; line: number; column: number } };
}

function findAll(node: PositionedNode, type: string): PositionedNode[] {
  const own = node.type === type ? [node] : [];
  return [...own, ...(node.children ?? []).flatMap((child) => findAll(child, type))];
}

describe('lists pasted from rich text', () => {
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

  it.each([false, true])('renders pasted mixed list markers in a quote (streaming: %s)', (streaming) => {
    draw(
      ['整理后的消息：', '', '> 1. 调用说明：', '>    ◦ **国内**', '>      ▪ 细节', '>    ◦ 海外', '> 2. 后续工作'].join('\n'),
      streaming,
    );
    const ordered = container.querySelector('blockquote > ol');
    expect(ordered?.children).toHaveLength(2);
    const nested = ordered?.querySelector('li > ul');
    expect(nested?.children).toHaveLength(2);
    expect(nested?.querySelector('li > strong')?.textContent).toBe('国内');
    expect(nested?.querySelector(':scope > li > ul > li')?.textContent?.trim()).toBe('细节');
    expect(nested?.lastElementChild?.textContent?.trim()).toBe('海外');
  });

  it('does not split a loose pasted list while streaming or change literal bullets', () => {
    draw(
      [
        '• 第一项',
        '',
        '• 第二项',
        '',
        '正文里的 ◦ 是字面字符。[多行链接',
        '◦ 链接标记](https://example.com)',
        '',
        '> ```text',
        '> ◦ 引用里的代码',
        '> ```',
        '',
        '    • 缩进代码',
      ].join('\n'),
      true,
    );
    const lists = container.querySelectorAll('ul');
    expect(lists).toHaveLength(1);
    expect(lists[0]!.children).toHaveLength(2);
    expect(container.textContent).toContain('正文里的 ◦ 是字面字符。');
    expect(container.querySelector('a')?.textContent).toContain('◦ 链接标记');
    expect(container.querySelector('blockquote pre')?.textContent).toContain('◦ 引用里的代码');
    expect(container.querySelectorAll('pre')[1]?.textContent).toContain('• 缩进代码');
  });

  it.each([
    { content: '• 父项\n\n    ◦ 子项', selector: '.nara-prose > ul' },
    { content: '• 父项\n\n ◦ 子项', selector: '.nara-prose > ul' },
    { content: '> 1. 父项\n>\n>  ◦ 子项\n>   ▪ 孙项', selector: 'blockquote > ol', grandchild: true },
  ])('renders a loose child from pasted indentation: $content', ({ content, selector, grandchild }) => {
    draw(content);
    const child = container.querySelector(`${selector} > li > ul > li`);
    expect(child?.textContent?.trim().split('\n')[0]).toBe('子项');
    if (grandchild) expect(child?.querySelector('ul > li')?.textContent?.trim()).toBe('孙项');
  });

  it('keeps a pasted em-space child with its parent during streaming', () => {
    draw('• 父项\n\n ◦ 子项', true);
    expect(container.querySelector('.nara-prose > ul > li > ul > li')?.textContent?.trim()).toBe('子项');
  });

  it('does not invent a parent for a partial selection', () => {
    draw('父项\n\n ◦ 只选了子项文本');
    expect(container.querySelector('ul, pre')).toBeNull();
    expect(container.textContent).toContain(' ◦ 只选了子项文本');
  });
});

describe('source positions after widening pasted indentation', () => {
  const parser = unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();

  it('keeps original offsets on the expanded line and on later lines', () => {
    const child = '![Child](</tmp/child shot.png>)';
    const later = '![Later](</tmp/later shot.png>)';
    const markdown = `• Parent\r\n\r\n ◦ ${child}\r\n\r\n${later}`;
    const tree = parser.parse(markdown) as PositionedNode;
    expect(findAll(tree, 'listItem')).toHaveLength(2);
    expect(findAll(tree, 'image').map((image) => [image.url, image.position?.start.offset])).toEqual([
      ['/tmp/child shot.png', markdown.indexOf(child)],
      ['/tmp/later shot.png', markdown.indexOf(later)],
    ]);
  });
});
