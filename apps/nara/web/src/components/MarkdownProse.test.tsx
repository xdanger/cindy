// @vitest-environment jsdom
// Basis: Sent user messages in Nara's ThreadView previously rendered `item.text` as raw plain text inside `.nara-msg-user-text`, so Markdown authored in MarkdownComposer (such as inline code `` `nara` ``) displayed literal backticks after sending.
// Coverage gap: No existing Nara test rendered `TranscriptItemRow` (user messages) or `MarkdownProse` to verify WYSIWYG composer Markdown parity, cross-mark links, inert image handling, bounded large/deeply-nested fallbacks, or localized code-block copy controls.
// Minimal failing input: Rendering `TranscriptItemRow` for a user item with ``看下 `nara` 网页版登录`` produced literal `` `nara` `` instead of `<code>nara</code>`; edge cases include `> `.repeat(4000) stack overflow, `\r`-delimited lines, `src/**/*.ts and lib/**/*.tsx` globs, `[the **API** docs](url)`, CJK-punctuated URLs, and IPv6 `http://[::1]`.
// Tier: unit (jsdom required by ThreadView's browser runtime imports)
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import { I18nProvider, loadLocaleCatalog } from '../i18n';
import type { TranscriptItem } from '../transcriptModel';
import { MarkdownProse } from './MarkdownProse';
import { TranscriptItemRow } from './ThreadView';

function parseHtml(html: string): HTMLDivElement {
  const container = document.createElement('div');
  container.innerHTML = html;
  return container;
}

function renderUserMessage(text: string): HTMLDivElement {
  const item: TranscriptItem = {
    kind: 'user',
    key: 'u-1',
    text,
  };
  const html = renderToStaticMarkup(
    <I18nProvider>
      <TranscriptItemRow
        item={item}
        executorId="exec-1"
        executorOnline
        visible
        onPreviewImage={() => {}}
      />
    </I18nProvider>,
  );
  return parseHtml(html);
}

describe('User message Markdown rendering', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('renders inline code, formatting, formatted links, emphasis-bearing URLs, CJK-bounded URLs, full-width URLs, and IPv6 URLs', () => {
    const root = renderUserMessage(
      '看下 `nara` 网页版登录，支持 **加粗**、*斜体*、~~删除~~、[the **API** docs](https://example.com/docs)、[Search](https://example.com/search?q=**test**)、打开 https://example.com/docs，这是文档，日文 https://example.com/製品/第１版，本地 http://[::1]。',
    );
    const prose = root.querySelector('.nara-msg-user-text .nara-prose.nara-prose-user');
    expect(prose).not.toBeNull();

    const code = prose?.querySelector('code');
    expect(code?.textContent).toBe('nara');
    expect(prose?.textContent).not.toContain('`nara`');
    expect(prose?.querySelector('strong')?.textContent).toBe('加粗');
    expect(prose?.querySelector('em')?.textContent).toBe('斜体');
    expect(prose?.querySelector('del')?.textContent).toBe('删除');

    const links = Array.from(prose?.querySelectorAll('a') ?? []);
    expect(links.map((a) => [a.getAttribute('href'), a.textContent])).toEqual([
      ['https://example.com/docs', 'the API docs'],
      ['https://example.com/search?q=**test**', 'Search'],
      ['https://example.com/docs', 'https://example.com/docs'],
      ['https://example.com/製品/第１版', 'https://example.com/製品/第１版'],
      ['http://[::1]', 'http://[::1]'],
    ]);
    expect(links[0]?.querySelector('strong')?.textContent).toBe('API');
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noreferrer noopener');
    }

    // Emphasis/strikethrough wrapping bare URLs must keep closing delimiters for Markdown parsing
    const wrappedUrlRoot = renderUserMessage(
      '**https://example.com** *https://example.org* ~~https://example.net~~ **See https://example.com/?a=*b***',
    );
    expect(wrappedUrlRoot.querySelector('strong a')?.getAttribute('href')).toBe('https://example.com');
    expect(wrappedUrlRoot.querySelector('em a')?.getAttribute('href')).toBe('https://example.org');
    expect(wrappedUrlRoot.querySelector('del a')?.getAttribute('href')).toBe('https://example.net');
    const wrappedLinks = Array.from(wrappedUrlRoot.querySelectorAll('a'));
    expect(wrappedLinks[3]?.getAttribute('href')).toBe('https://example.com/?a=*b*');

    // Unclosed code fence must still protect emphasis-bearing URLs on subsequent lines
    const unclosedFenceRoot = renderUserMessage('```\n[Search](https://example.com/?q=**test**)');
    expect(unclosedFenceRoot.querySelector('.nara-prose-user a')?.getAttribute('href')).toBe(
      'https://example.com/?q=**test**',
    );

    // Recursive glob before a URL with ** must not flip openBold state and strip trailing ** from the URL
    const globBeforeUrlRoot = renderUserMessage(
      'src/**/*.ts https://example.com/?q=**test**, and **bold**',
    );
    expect(globBeforeUrlRoot.querySelector('.nara-prose-user a')?.getAttribute('href')).toBe(
      'https://example.com/?q=**test**',
    );
    expect(globBeforeUrlRoot.querySelector('.nara-prose-user strong')?.textContent).toBe('bold');

    // Bold spanning inline code and a URL must keep bold closed and URL clean
    const boldWithCodeAndUrlRoot = renderUserMessage('**See `code` https://example.com**');
    expect(boldWithCodeAndUrlRoot.querySelector('.nara-prose-user code')?.textContent).toBe('code');
    expect(boldWithCodeAndUrlRoot.querySelector('.nara-prose-user strong a')?.getAttribute('href')).toBe(
      'https://example.com',
    );

    // Unclosed fence inside blockquote must not pair with a fence outside blockquote to skip URL protection
    const crossQuoteFenceRoot = renderUserMessage(
      '> ```\n[Search](https://example.com/?q=**test**)\n```',
    );
    expect(crossQuoteFenceRoot.querySelector('.nara-prose-user a')?.getAttribute('href')).toBe(
      'https://example.com/?q=**test**',
    );

    // Bold containing a URL with paired trailing `**` followed by more bold text must keep URL intact
    const boldInternalUrlRoot = renderUserMessage(
      '**Search https://example.com/?q=**test** now** and ***first* rest**',
    );
    expect(boldInternalUrlRoot.querySelector('.nara-prose-user strong a')?.getAttribute('href')).toBe(
      'https://example.com/?q=**test**',
    );
    expect(boldInternalUrlRoot.querySelector('.nara-prose-user strong em')?.textContent).toBe('first');
    expect(boldInternalUrlRoot.querySelector('.nara-prose-user')?.textContent).toBe(
      'Search https://example.com/?q=**test** now and first rest',
    );
  });

  it('renders block constructs, nested code blocks untouched, and localizes the code-block copy button', async () => {
    localStorage.setItem('nara_locale', 'en');
    const enRoot = renderUserMessage(
      [
        '## Checklist',
        '- Check `SSO`',
        '  ```sh',
        '  cp src/*.ts out/',
        '  ```',
        'Then deploy.',
        '> Quoted note',
        'Normal follow-up',
      ].join('\n'),
    );
    const enProse = enRoot.querySelector('.nara-prose-user');
    expect(enProse?.querySelector('h2')?.textContent).toBe('Checklist');
    expect(enProse?.querySelectorAll('ul > li').length).toBe(1);
    expect(enProse?.querySelector('ul > li code')?.textContent).toBe('SSO');
    expect(enProse?.querySelector('.nara-code-block .nara-code-head span')?.textContent).toBe('sh');
    expect(enProse?.querySelector('.nara-code-copy')?.textContent).toBe('Copy');
    expect(enProse?.querySelector('.nara-code-block pre code.language-sh')?.textContent).toBe(
      'cp src/*.ts out/',
    );
    expect(enProse?.querySelector('blockquote p')?.textContent).toBe('Quoted note');
    const directParagraphs = Array.from(enProse?.querySelectorAll(':scope > p') ?? []);
    expect(directParagraphs.map((p) => p.textContent)).toEqual([
      'Then deploy.',
      'Normal follow-up',
    ]);

    await loadLocaleCatalog('zh-CN');
    localStorage.setItem('nara_locale', 'zh-CN');
    const zhRoot = renderUserMessage('```ts\nconst x = 1;\n```');
    expect(zhRoot.querySelector('.nara-code-copy')?.textContent).toBe('复制');
  });

  it('preserves non-consecutive ordered lists, recursive globs, punctuation-adjacent bold paths, and link-definition lines', () => {
    const listRoot = renderUserMessage('Intro\n1. Build failed\n37. Retry succeeded\n38. Verified');
    const orderedLists = Array.from(listRoot.querySelectorAll('.nara-prose-user > ol'));
    expect(orderedLists.length).toBe(2);
    expect(orderedLists[0]?.getAttribute('start')).toBeNull();
    expect(orderedLists[1]?.getAttribute('start')).toBe('37');
    expect(
      Array.from(orderedLists[1]?.querySelectorAll('li') ?? []).map((el) => el.textContent),
    ).toEqual(['Retry succeeded', 'Verified']);

    const globRoot = renderUserMessage(
      'Check **/*.ts **/*.tsx and **/*.ts,**/*.tsx and src/**/*.ts and lib/**/*.tsx',
    );
    expect(globRoot.querySelector('.nara-prose-user')?.textContent).toBe(
      'Check **/*.ts **/*.tsx and **/*.ts,**/*.tsx and src/**/*.ts and lib/**/*.tsx',
    );
    expect(globRoot.querySelector('.nara-prose-user strong')).toBeNull();
    expect(globRoot.querySelector('.nara-prose-user em')).toBeNull();

    const boldPathRoot = renderUserMessage(
      'Check **/*.ts and **bold**. See **/path/to/file**, please. **label:**/path',
    );
    expect(boldPathRoot.querySelector('.nara-prose-user')?.textContent).toContain(
      'Check **/*.ts and bold.',
    );
    expect(
      Array.from(boldPathRoot.querySelectorAll('.nara-prose-user strong')).map((el) => el.textContent),
    ).toEqual(['bold', '/path/to/file', 'label:']);

    const literalRoot = renderUserMessage('[project]: /home/me/project\nNote[^1]\n[^1]: detail');
    expect(literalRoot.querySelector('.nara-prose-user')?.textContent).toContain(
      '[project]: /home/me/project',
    );
    expect(literalRoot.querySelector('h2')).toBeNull();
  });

  it('keeps Markdown images inert and escapes raw HTML in user bubbles', () => {
    const root = renderUserMessage(
      'Look at ![diagram](https://example.invalid/diagram.png), [bad](javascript:alert(1)), and <script>alert(1)</script>',
    );
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('a')).toBeNull();
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('.nara-prose-user')?.textContent).toContain(
      '![diagram](https://example.invalid/diagram.png)',
    );
    expect(root.querySelector('.nara-prose-user')?.textContent).toContain(
      '<script>alert(1)</script>',
    );
  });

  it('preserves line breaks and falls back safely to plain text for oversized, CR-delimited, or deeply nested inputs', () => {
    const linesRoot = renderUserMessage('第一行\n第二行\n\n第二段');
    const paragraphs = Array.from(linesRoot.querySelectorAll('.nara-prose-user > p'));
    expect(paragraphs.length).toBe(4);
    expect(paragraphs[0]?.textContent).toBe('第一行');
    expect(paragraphs[1]?.textContent).toBe('第二行');
    expect(paragraphs[2]?.classList.contains('nara-prose-user-empty')).toBe(true);
    expect(paragraphs[3]?.textContent).toBe('第二段');

    // Oversized \n-delimited paste
    const largeLfRoot = renderUserMessage(Array.from({ length: 70_000 }, () => 'x').join('\n'));
    expect(largeLfRoot.querySelector('.nara-msg-user-plain')).not.toBeNull();
    expect(largeLfRoot.querySelector('.nara-prose-user')).toBeNull();

    // Standalone \r-delimited lines exceeding budget must also fall back
    const crRoot = renderUserMessage(`x${'\r'.repeat(1000)}x`);
    expect(crRoot.querySelector('.nara-msg-user-plain')).not.toBeNull();
    expect(crRoot.querySelector('.nara-prose-user')).toBeNull();

    // Deeply nested blockquote within char/line limits must not throw RangeError
    const deepQuoteRoot = renderUserMessage(`${'> '.repeat(4000)}quote`);
    expect(deepQuoteRoot.querySelector('.nara-msg-user-plain')?.textContent).toContain('quote');
    expect(deepQuoteRoot.querySelector('.nara-prose-user')).toBeNull();

    // Many unmatched `[` characters within budget must scan linearly without stalling
    const manyBrackets = `${'['.repeat(20_000)}[ok](https://runcindy.com)`;
    const bracketRoot = renderUserMessage(manyBrackets);
    expect(bracketRoot.querySelector('.nara-prose-user a')?.getAttribute('href')).toBe(
      'https://runcindy.com',
    );

    // Many unmatched trailing `)` after a bare URL must trim linearly without stalling
    const manyParensRoot = renderUserMessage(`https://example.com/${')'.repeat(23_000)}`);
    expect(manyParensRoot.querySelector('.nara-prose-user a')?.getAttribute('href')).toBe(
      'https://example.com/',
    );

    // Many unclosed `![` sequences before a URL must scan linearly without regex backtracking
    const manyImgOpenersRoot = renderUserMessage(`${'!['.repeat(11_980)}https://example.com/`);
    expect(manyImgOpenersRoot.querySelector('.nara-prose-user a')?.getAttribute('href')).toBe(
      'https://example.com/',
    );

    // Many unclosed italic openers (`*a ` x 7900) must parse linearly via failed-delimiter memoization
    const manyItalicsRoot = renderUserMessage('*a '.repeat(7_900));
    expect(manyItalicsRoot.querySelector('.nara-prose-user em')).toBeNull();

    // Many `(**/` glob candidates without closing parens must scan disjoint tokens in O(N)
    const manyGlobOpenersRoot = renderUserMessage('(**/a'.repeat(4_799));
    expect(manyGlobOpenersRoot.querySelector('.nara-prose-user')).not.toBeNull();
  });

  it('keeps assistant MarkdownProse behavior intact without leaking hast node props', () => {
    const root = parseHtml(
      renderToStaticMarkup(<MarkdownProse text={'Use `nara`\nsecond line'} />),
    );
    const code = root.querySelector('.nara-prose code');
    expect(code?.textContent).toBe('nara');
    expect(code?.hasAttribute('node')).toBe(false);
    expect(root.querySelectorAll('br').length).toBe(0);
  });
});
