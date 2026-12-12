// @vitest-environment jsdom
// Basis: the selection toolbar quotes and copies whatever part of the transcript the reader selected; the Markdown and HTML it hands on come from readSelectionContent, read off the rendered DOM rather than the message source.
// Coverage gap: new module; no other test reads a DOM range back into Markdown.
// Minimal failing input: a range starting mid-way through a formatted phrase, a list or a code block, where a plain copy of the range loses the surrounding formatting, and a code block whose header controls sit inside the range.
// Tier: unit
import { afterEach, describe, expect, it } from 'vitest';
import { isSelectionLeftOut, quoteMarkdown, readSelectionContent } from './selectionContent';

const TRANSCRIPT = `
<div class="nara-msg-assistant"><div class="nara-prose">
<h2>Plan</h2>
<p>Run <strong>all the tests</strong> with <code>pnpm test</code>, see
<a href="https://example.com/docs">the docs</a>.</p>
<ol><li>first</li><li>second <em>step</em></li><li>third</li></ol>
<div class="nara-code-block"><div class="nara-code-head"><span>ts</span><button>Copy</button></div>
<div class="nara-code-body"><pre><code class="language-ts">const a = 1;
const b = 2;</code></pre></div></div>
<div class="nara-table-wrap"><table><thead><tr><th>Name</th><th style="text-align: right">Cost</th></tr></thead>
<tbody><tr><td>a|b</td><td>$9</td></tr></tbody></table></div>
<blockquote><p>quoted</p></blockquote>
</div><div class="nara-msg-action-bar"><button>Copy message</button><span>2 minutes ago</span></div></div>
<div class="nara-msg-user-row"><div class="nara-msg-user-text"><p>thanks</p></div></div>
`;

function mount(html = TRANSCRIPT): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.appendChild(root);
  return root;
}

/** The first text node under `root` containing `needle`, with the offset of `needle` in it. */
function locate(root: HTMLElement, needle: string): [Text, number] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const index = (node as Text).data.indexOf(needle);
    if (index >= 0) return [node as Text, index];
  }
  throw new Error(`text not found: ${needle}`);
}

/** A range from the start of `from` to the end of `to`. */
function select(root: HTMLElement, from: string, to: string): Range {
  const range = document.createRange();
  const [startNode, startOffset] = locate(root, from);
  const [endNode, endOffset] = locate(root, to);
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset + to.length);
  return range;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('readSelectionContent', () => {
  it('reads a selection across blocks and messages as Markdown, without the controls around them', () => {
    const root = mount();
    const { markdown, html, text } = readSelectionContent(select(root, 'Plan', 'thanks'), root);

    expect(markdown).toBe(
      [
        '## Plan',
        'Run **all the tests** with `pnpm test`, see [the docs](https://example.com/docs).',
        '1. first\n2. second *step*\n3. third',
        '```ts\nconst a = 1;\nconst b = 2;\n```',
        '| Name | Cost |\n| --- | ---: |\n| a\\|b | $9 |',
        '> quoted',
        'thanks',
      ].join('\n\n'),
    );
    expect(html).toContain('<h2>Plan</h2>');
    expect(html).toContain('<a href="https://example.com/docs">the docs</a>');
    expect(html).toContain('<ol><li>first</li>');
    expect(html).toContain('const a = 1;\nconst b = 2;</code></pre>');
    // The code block header and the message action bar are controls, not content.
    expect(html).not.toMatch(/Copy|minutes ago|class=/);
    expect(text).toBe(
      [
        'Plan\n',
        'Run all the tests with pnpm test, see the docs.\n',
        'first\nsecond step\nthird\n',
        'const a = 1;\nconst b = 2;\n',
        'Name\tCost\na|b\t$9\n',
        'quoted\n',
        'thanks',
      ].join('\n'),
    );
  });

  it.each([
    ['inside a bold phrase', 'the tests', 'the tests', '**the tests**'],
    ['from inside a bold phrase into plain text', 'tests', 'with', '**tests** with'],
    ['from the second list item on', 'second', 'third', '2. second *step*\n3. third'],
    ['within one line of a code block', 'a = 1', 'a = 1', '`a = 1`'],
    ['across lines of a code block', 'a = 1', 'const b', '```ts\na = 1;\nconst b\n```'],
    ['within one table row', 'a|b', '$9', '| a\\|b | $9 |\n| --- | --- |'],
  ])('keeps the formatting around a selection made %s', (_name, from, to, expected) => {
    const root = mount();
    expect(readSelectionContent(select(root, from, to), root).markdown).toBe(expected);
  });

  it.each([
    [
      'leaves out what a closed disclosure hides',
      '<p>before</p><details><summary>More</summary><p>hidden body</p></details><p>after</p>',
      'before',
      'after',
      'before\n\nMore\n\nafter',
    ],
    [
      'keeps values under their headers when a table is entered part-way through a row',
      '<table><thead><tr><th>A</th><th>B</th><th>C</th></tr></thead><tbody><tr><td>D</td><td>E</td><td>F</td></tr></tbody></table>',
      'B',
      'E',
      '|  | B | C |\n| --- | --- | --- |\n| D | E |  |',
    ],
    [
      'keeps the quote around paragraphs selected inside it',
      '<blockquote><p>one</p><p>two</p></blockquote>',
      'one',
      'two',
      '> one\n>\n> two',
    ],
    [
      'numbers a list from zero when it starts there',
      '<ol start="0"><li>zero</li><li>one</li><li>two</li></ol>',
      'one',
      'two',
      '1. one\n2. two',
    ],
    [
      'fences code longer than any run of backticks inside it',
      '<pre><code>a\n  ```\nb</code></pre><p>tail</p>',
      'a',
      'tail',
      '````\na\n  ```\nb\n````\n\ntail',
    ],
    [
      'reads a drawn diagram as the source it was drawn from',
      '<p>before</p><div class="nara-code-diagram" data-diagram-source="graph TD\n  A--&gt;B"><svg><text>A</text></svg></div><p>after</p>',
      'before',
      'after',
      'before\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nafter',
    ],
    [
      'reads typeset formulas as their TeX source',
      '<p>Mass <span class="nara-math-inline" data-math-source="E=mc^2"><span class="katex"><math><semantics><mi>E</mi><annotation>E=mc^2</annotation></semantics></math><span aria-hidden="true">E</span></span></span> holds</p><div class="nara-math-block" data-math-source="\\frac{1}{2}"><span class="katex-display"><math><mn>1</mn></math></span></div><p>after</p>',
      'Mass',
      'after',
      'Mass $E=mc^2$ holds\n\n```math\n\\frac{1}{2}\n```\n\nafter',
    ],
    [
      'continues list numbering when the selection runs on past the list',
      '<ol><li>one</li><li>two</li><li>three</li></ol><p>tail</p>',
      'two',
      'tail',
      '2. two\n3. three\n\ntail',
    ],
    [
      'keeps the line breaks and indentation of preformatted text',
      '<div style="white-space: pre-wrap">one\n    three</div>',
      'one',
      'three',
      'one\n    three',
    ],
  ])('%s', (_name, html, from, to, expected) => {
    const root = mount(html);
    expect(readSelectionContent(select(root, from, to), root).markdown).toBe(expected);
  });

  it('reads a selection made inside a formula as the whole formula', () => {
    const root = mount('<p>Mass <span class="nara-math-inline" data-math-source="E=mc^2"><span class="katex"><span aria-hidden="true">E=mc</span></span></span> holds</p>');
    const range = select(root, 'E=mc', 'E=mc');
    expect(isSelectionLeftOut(range, root)).toBe(false);
    expect(readSelectionContent(range, root)).toEqual({ markdown: '$E=mc^2$', html: '$E=mc^2$', text: '$E=mc^2$' });
  });

  it('keeps the indentation and blank lines of code in the plain text', () => {
    const root = mount('<pre><code>    if x:\n\n\n        y()\n</code></pre>');
    expect(readSelectionContent(select(root, '    if', 'y()'), root).text).toBe('    if x:\n\n\n        y()');
  });

  it('finds nothing to read in a selection made inside a control', () => {
    const root = mount('<div class="nara-code-head"><span>python</span></div><pre><code>x = 1</code></pre>');
    const range = select(root, 'python', 'python');
    expect(isSelectionLeftOut(range, root)).toBe(true);
    expect(readSelectionContent(range, root)).toEqual({ markdown: '', html: '', text: '' });
    expect(isSelectionLeftOut(select(root, 'x = 1', 'x = 1'), root)).toBe(false);
  });

  it('reads only the part inside the transcript when the selection runs past its end', () => {
    const root = mount();
    const transcript = root.querySelector<HTMLElement>('.nara-msg-user-row')!;
    const range = select(root, 'quoted', 'thanks');
    expect(readSelectionContent(range, transcript).markdown).toBe('thanks');
  });

  it('escapes brackets in plain link text and image alt text without corrupting nested inline code', () => {
    const root = mount(
      '<p>Check <a href="https://example.com/docs">see <code>items[0]</code> [v1\\a]</a> and <a href="https://example.com/pic"><img src="https://example.com/a.png" alt="a]b" /></a> and <a href="https://example.com/blob"><img src="blob:https://example.com/1" alt="c]d" /></a> now</p>',
    );
    const range = select(root, 'Check', 'now');
    expect(readSelectionContent(range, root).markdown).toBe(
      'Check [see `items[0]` \\[v1\\\\a\\]](https://example.com/docs) and [![a\\]b](https://example.com/a.png)](https://example.com/pic) and [c\\]d](https://example.com/blob) now',
    );
  });
});

describe('quoteMarkdown', () => {
  it('quotes every line, leaving blank ones as bare markers', () => {
    expect(quoteMarkdown('one\r\n\r\n- two\n  three')).toBe('> one\n>\n> - two\n>   three');
  });
});
