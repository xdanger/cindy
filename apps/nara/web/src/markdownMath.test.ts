import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import { joinBlocksAcrossDisplayMath, normalizeMarkdownMath } from './markdownMath';
import { MARKDOWN_SYNTAX_PLUGINS } from './markdownStreamBlocks';

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
}

const parser = unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();
const read = (text: string): Node[] => (parser.parse(normalizeMarkdownMath(text)) as Node).children ?? [];

function find(nodes: readonly Node[], type: string): Node[] {
  return nodes.flatMap((node) => [...(node.type === type ? [node] : []), ...find(node.children ?? [], type)]);
}

describe('normalizeMarkdownMath', () => {
  it.each([
    ['indented code', 'Intro.\n\n    echo $$HOME$$ \\(x\\)\n\nAfter.'],
    ['a fence inside a quote', '> ~~~\n> \\(x\\) and $$y$$\n> ~~~'],
    ['a fence inside a list item', '- step\n\n  ```\n  \\[x\\] $$y$$\n  ```'],
  ])('leaves %s exactly as written', (_name, text) => {
    expect(normalizeMarkdownMath(text)).toBe(text);
  });

  it('keeps a bracket formula inside the quote it was written in', () => {
    const [quote, ...rest] = read('> \\[x=1\\]\n\nAfter.');
    expect(quote?.type).toBe('blockquote');
    expect(find([quote!], 'math').map((node) => node.value)).toEqual(['x=1']);
    expect(rest.map((node) => node.type)).toEqual(['paragraph']);
  });

  it('keeps a multi-line bracket formula inside its quote, without the quote markers in the TeX', () => {
    const [quote] = read('> Energy:\n> \\[\n> E = mc^2\n> \\]\n> holds.');
    expect(quote?.type).toBe('blockquote');
    expect(find([quote!], 'math').map((node) => node.value)).toEqual(['E = mc^2']);
    expect(find([quote!], 'text').map((node) => node.value)).toEqual(['Energy:', 'holds.']);
  });

  it('keeps a bracket formula inside its list item', () => {
    const [list] = read('- \\[x = 1\\]\n- second \\(y\\)\n\n1. third\n   \\[\n   z\n   \\]');
    expect(list?.type).toBe('list');
    const items = find([list!], 'listItem');
    expect(items).toHaveLength(2);
    expect(find([items[0]!], 'math').map((node) => node.value)).toEqual(['x = 1']);
    expect(find([items[1]!], 'inlineMath').map((node) => node.value)).toEqual(['y']);
    const ordered = read('1. third\n   \\[\n   z\n   \\]');
    expect(ordered[0]?.type).toBe('list');
    expect(find(ordered, 'math').map((node) => node.value)).toEqual(['z']);
  });

  it('keeps a bracket formula whole when a line inside it looks like a list item', () => {
    const nodes = read('Then\n\\[\nx = a\n- b\n\\]\nholds.');
    expect(find(nodes, 'list')).toEqual([]);
    expect(find(nodes, 'math').map((node) => node.value)).toEqual(['x = a\n- b']);
  });

  it('keeps a dollar formula whole when a line inside it looks like a list item', () => {
    const nodes = read('Calculation: $$\nx^2\n- 1\n$$\n\n**Result**: positive.');
    expect(find(nodes, 'list')).toEqual([]);
    expect(find(nodes, 'math').map((node) => node.value)).toEqual(['x^2\n- 1']);
    expect(find(nodes, 'strong').length).toBe(1);
  });

  it('keeps the code indentation after a list marker followed by five spaces', () => {
    const text = '-     echo \\(x\\)\n- \\(y\\)';
    const [list] = read(text);
    expect(find([list!], 'code').map((node) => node.value)).toEqual(['echo \\(x\\)']);
    expect(find([list!], 'inlineMath').map((node) => node.value)).toEqual(['y']);
  });

  it('leaves a code span after an escaped backtick as written', () => {
    const nodes = read('A \\` tick, then `echo \\(x\\)` and \\(y\\).');
    expect(find(nodes, 'inlineCode').map((node) => node.value)).toEqual(['echo \\(x\\)']);
    expect(find(nodes, 'inlineMath').map((node) => node.value)).toEqual(['y']);
  });

  it('leaves a list item whose marker is followed by a tab as written', () => {
    const text = '-\t\\[x=y\\]\n- next';
    expect(normalizeMarkdownMath(text)).toBe(text);
  });

  it('keeps code after an unmatched bracket as written', () => {
    const text = 'Literal \\[ here.\n\n    echo \\(x\\)\n\nAnd \\(y\\).';
    const nodes = read(text);
    expect(find(nodes, 'code').map((node) => node.value)).toEqual(['echo \\(x\\)']);
    expect(find(nodes, 'inlineMath').map((node) => node.value)).toEqual(['y']);
  });

  it.each([
    ['label', '[Doc\npage](https://example.com/$$/file)\nThen $$x$$.'],
    ['address', '[doc](\nhttps://example.com/$$/file\n)\nThen $$x$$.'],
  ])('leaves dollars alone in a link whose %s wraps onto the next line', (_name, text) => {
    const nodes = read(text);
    expect(find(nodes, 'link').map((node) => node.url)).toEqual(['https://example.com/$$/file']);
    expect(find(nodes, 'inlineMath').map((node) => node.value)).toEqual(['x']);
    expect(find(nodes, 'math')).toEqual([]);
  });

  it('typesets a formula inside a link label and keeps the link', () => {
    const nodes = read('[The \\(x^2\\) axis](https://example.com/$$/a) and [\\[Schedule\\] run](https://example.com/b)');
    expect(find(nodes, 'link').map((node) => node.url)).toEqual(['https://example.com/$$/a', 'https://example.com/b']);
    expect(find(nodes, 'inlineMath').map((node) => node.value)).toEqual(['x^2']);
    expect(find(nodes, 'math')).toEqual([]);
  });

  it.each([
    ['a task item', '- [x] \\[x=1\\]\n- [ ] other'],
    ['a pasted-bullet item', '• \\[x=1\\]\n• other'],
  ])('leaves the structure of %s holding a block formula as written', (_name, text) => {
    expect(normalizeMarkdownMath(text)).toBe(text);
  });

  it('leaves dollars in a link address alone', () => {
    const nodes = read('[Doc](https://example.com/$$/file)\nThen $$x$$.');
    expect(find(nodes, 'link').map((node) => node.url)).toEqual(['https://example.com/$$/file']);
    expect(find(nodes, 'inlineMath').map((node) => node.value)).toEqual(['x']);
  });

  it('still rewrites top-level formulas the way desktop does', () => {
    expect(find(read('推导:\n\\[\nx = 1\n\\]'), 'math').map((node) => node.value)).toEqual(['x = 1']);
    expect(find(read('前文\n$$I_n = \\frac{n-1}{n}$$\n后文'), 'math').map((node) => node.value)).toEqual([
      'I_n = \\frac{n-1}{n}',
    ]);
  });

  it('reads an escaped dollar inside a formula as part of it', () => {
    expect(find(read('Let $x=\\$y$ hold, and $a \\\\$ too.'), 'inlineMath').map((node) => node.value)).toEqual([
      'x=\\$y',
      'a \\\\',
    ]);
  });

  it('returns text without any math hint untouched', () => {
    const text = '> quoted\n\n- item with $5 and $10\n\n    code';
    expect(normalizeMarkdownMath(text)).toBe(text);
  });
});

describe('joinBlocksAcrossDisplayMath', () => {
  const blocks = (...texts: string[]) => {
    let start = 0;
    return texts.map((text) => {
      const block = { start, text };
      start += text.length;
      return block;
    });
  };

  it('joins the blocks a bracket formula spans and leaves the rest apart', () => {
    expect(joinBlocksAcrossDisplayMath(blocks('A.\n\n', '\\[\nx=1\n\n', 'y=2\n\\]\n\n', 'B.\n')).map((block) => block.text)).toEqual([
      'A.\n\n',
      '\\[\nx=1\n\ny=2\n\\]\n\n',
      'B.\n',
    ]);
  });

  it('joins the blocks of a bracket formula opened mid-line, but not after a bracket in a code span', () => {
    expect(joinBlocksAcrossDisplayMath(blocks('Intro \\[\nx=1\n\n', 'y=2\n\\]\n\n', 'B.\n')).map((block) => block.text)).toEqual([
      'Intro \\[\nx=1\n\ny=2\n\\]\n\n',
      'B.\n',
    ]);
    const texts = ['Use `\\[` and \\\\[ literally.\n\n', 'A.\n'];
    expect(joinBlocksAcrossDisplayMath(blocks(...texts)).map((block) => block.text)).toEqual(texts);
  });

  it('joins the blocks of a dollar formula opened mid-line', () => {
    expect(joinBlocksAcrossDisplayMath(blocks('Intro $$x=1\n', '$$\nAfter.\n')).map((block) => block.text)).toEqual([
      'Intro $$x=1\n$$\nAfter.\n',
    ]);
    const texts = ['Inline $$a$$ and `$$` stay.\n\n', 'A.\n'];
    expect(joinBlocksAcrossDisplayMath(blocks(...texts)).map((block) => block.text)).toEqual(texts);
  });

  it('ignores a bracket that opens a line inside a code block', () => {
    const texts = ['```re\n\\[a-z\n```\n\n', 'A.\n\n', 'B.\n'];
    expect(joinBlocksAcrossDisplayMath(blocks(...texts)).map((block) => block.text)).toEqual(texts);
  });
});
