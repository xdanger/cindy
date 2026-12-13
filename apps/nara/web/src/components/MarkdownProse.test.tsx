// @vitest-environment jsdom
// Basis: Sent user messages in Nara's ThreadView previously rendered `item.text` as raw plain text inside `.nara-msg-user-text`, so Markdown authored in MarkdownComposer (such as inline code `` `nara` ``) displayed literal backticks after sending.
// Coverage gap: No existing Nara test rendered `TranscriptItemRow` (user messages) or `MarkdownProse` to verify WYSIWYG composer Markdown parity, cross-mark links, inert image handling, bounded large/deeply-nested fallbacks, or localized code-block copy controls.
// Minimal failing input: Rendering `TranscriptItemRow` for a user item with ``看下 `nara` 网页版登录`` produced literal `` `nara` `` instead of `<code>nara</code>`; edge cases include `> `.repeat(4000) stack overflow, `\r`-delimited lines, `src/**/*.ts and lib/**/*.tsx` globs, `[the **API** docs](url)`, CJK-punctuated URLs, and IPv6 `http://[::1]`.
// Tier: unit (jsdom required by ThreadView's browser runtime imports)
//
// Basis (streaming): a reply that is still streaming was re-read from its first character on every
// update, so a long reply cost O(N²) and dropped frames. A long growing reply is now read as
// finished blocks plus the block being written, and read whole once it stops growing.
// Coverage gap: nothing drew a reply while it grows, so neither a wrong cut (a broken table, a
// fence split at its blank line, an unlinked reference) nor a return to re-reading everything
// would have failed a test.
// Minimal failing input: a long reply followed by "```ts\na\n\nb\n```" arriving in
// pieces, compared after each piece with the same text drawn whole.
//
// Basis (code blocks): a `mermaid` block in a document or a reply showed its source and never its
// diagram, and no code block was coloured. A `mermaid` block is now drawn, and any other block is
// coloured by the file viewer's highlighter.
// Coverage gap: nothing drew a code block past its copy button, so neither the diagram, the
// return to source when one cannot be drawn, nor what happens while a block is still being
// written (drawn or coloured again at every step) would have failed a test.
// Minimal failing input: "```mermaid\nflowchart LR\n  A --> B\n```"; the same block arriving a
// line at a time; a "```ts" block gaining a line.
// Tier: unit (jsdom). Mermaid itself is replaced: it measures text, which jsdom cannot.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Counts the Markdown handed to the reader; the reader itself is the real one.
const markdownRead = vi.hoisted(() => ({ chars: 0 }));
vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>();
  const { createElement } = await import('react');
  const Counted = (props: Parameters<typeof actual.default>[0]) => {
    markdownRead.chars += String(props.children ?? '').length;
    return createElement(actual.default, props);
  };
  return { ...actual, default: Counted };
});

// Mermaid's part: a source holding "broken" cannot be read, any other is drawn. `called` lets a
// test wait for the library to be reached, which the first time involves loading it.
const mermaidCalls = vi.hoisted(() => {
  const state = {
    parsed: [] as string[],
    waiting: [] as (() => void)[],
    called: (): Promise<void> => new Promise<void>((resolve) => state.waiting.push(resolve)),
  };
  return state;
});
vi.mock('mermaid', () => ({
  default: {
    initialize: () => {},
    parse: async (source: string) => {
      mermaidCalls.parsed.push(source);
      mermaidCalls.waiting.splice(0).forEach((resolve) => resolve());
      if (source.includes('broken')) throw new Error('parse');
    },
    mermaidAPI: {
      // What Mermaid parsed: `PICTURE` stands for an image node and `ICON` for a participant's
      // picture, however the source spells them.
      getDiagramFromText: async (source: string) => ({
        db: {
          getData: () => ({ nodes: source.includes('PICTURE') ? [{ img: 'a.png' }] : [{}] }),
          getActors: () =>
            new Map([['A', { properties: { icon: source.includes('ICON') ? 'https://example.com/a.png' : '@embedded' } }]]),
        },
      }),
    },
    render: async (id: string, source: string) => ({
      svg: `<svg id="${id}" width="100%" style="max-width: 640px;" data-source="${source.length}"></svg>`,
    }),
  },
}));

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

import { highlightSource } from '../fileHighlight';
import { I18nProvider, loadLocaleCatalog } from '../i18n';
import type { TranscriptItem } from '../transcriptModel';
import { MarkdownProse, MarkdownResizedContext } from './MarkdownProse';
import { NaraLinkNavigationProvider } from './NaraLink';
import { TranscriptItemRow } from './thread/TranscriptItemRow';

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

  // Test value:
  // - Production entry & observable result: `TranscriptItemRow` (user bare + explicit Markdown links) and `MarkdownProse` (with and without `mediaContext`) omit `target="_blank"` on same-origin Nara SPA links and `#hash` anchors and route plain left-clicks via `NaraLinkNavigationProvider`, while keeping `target="_blank"` for external URLs and same-origin non-SPA endpoints.
  // - Bug basis: Clicking a RunCindy thread link inside a web message popped open a new browser window/tab.
  // - Coverage gap: Prior tests only asserted `target="_blank"` on cross-origin `example.com` links.
  // - Minimal failing input: A user message containing `${window.location.origin}/threads/exec-1/sess-2#msg=m-1`.
  // - Tier: unit
  it('opens same-origin Nara links in-app instead of target=_blank while preserving modifier clicks and external links', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const origin = window.location.origin;
    const bareThreadUrl = `${origin}/threads/exec-1/sess-2#msg=m-1`;
    const explicitSettingsUrl = `${origin}/settings/general`;
    const proxyUrl = `${origin}/proxy/health`;
    const externalUrl = 'https://example.com/docs';
    const onNavigate = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <NaraLinkNavigationProvider onNavigate={onNavigate}>
              <TranscriptItemRow
                item={{
                  kind: 'user',
                  key: 'u-internal',
                  text: `看下 ${bareThreadUrl} 和 [设置](${explicitSettingsUrl})，以及 ${proxyUrl} 和 ${externalUrl}`,
                }}
                executorId="exec-1"
                executorOnline
                visible
                onPreviewImage={() => {}}
              />
              <MarkdownProse
                text={`[同源会话](${bareThreadUrl}) [桌面上下文设置](/settings/shortcuts) [配置](/settings/config.json) [报告](/threads/project/report.html) [编码报告](/threads/project/report%2Ehtml) [本地文件](/etc/hosts) [页内锚点](#sec-1) [外链](${externalUrl})`}
                mediaContext={{ executorId: 'exec-1', executorOnline: true }}
              />
              <MarkdownProse text={`[无上下文设置](/settings/shortcuts)`} />
            </NaraLinkNavigationProvider>
          </I18nProvider>,
        );
      });

      const anchors = Array.from(host.querySelectorAll<HTMLAnchorElement>('a'));
      const byHref = (href: string) => anchors.filter((a) => a.getAttribute('href') === href);

      const bareLink = byHref(bareThreadUrl)[0]!;
      const settingsLink = byHref(explicitSettingsUrl)[0]!;
      const assistantInternalLink = byHref(bareThreadUrl)[1]!;
      const desktopContextRouteLink = byHref('/settings/shortcuts')[0]!;
      const hashLink = byHref('#sec-1')[0]!;
      const baseInternalLink = byHref('/settings/shortcuts')[1]!;
      const proxyLink = byHref(proxyUrl)[0]!;
      const externalLink = byHref(externalUrl)[0]!;
      const desktopFileButtons = Array.from(
        host.querySelectorAll<HTMLButtonElement>('button.nara-md-file-link'),
      );
      expect(desktopFileButtons.map((b) => b.textContent)).toEqual(['配置', '报告', '编码报告', '本地文件']);

      for (const internal of [
        bareLink,
        settingsLink,
        assistantInternalLink,
        desktopContextRouteLink,
        hashLink,
        baseInternalLink,
      ]) {
        expect(internal.getAttribute('target')).toBeNull();
        expect(internal.getAttribute('rel')).toBeNull();
      }
      for (const external of [proxyLink, externalLink]) {
        expect(external.getAttribute('target')).toBe('_blank');
        expect(external.getAttribute('rel')).toBe('noreferrer noopener');
      }

      // Plain left-click triggers SPA navigation and cancels full page reload
      const plainClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      await act(async () => {
        bareLink.dispatchEvent(plainClick);
      });
      expect(plainClick.defaultPrevented).toBe(true);
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(onNavigate).toHaveBeenLastCalledWith({
        route: { kind: 'threads', statusMode: 'active', threadId: 'exec-1::sess-2' },
        hash: '#msg=m-1',
        href: '/threads/exec-1/sess-2#msg=m-1',
      });

      // Cmd/Ctrl+click and middle-click keep native browser new-tab behavior.
      // Capture `defaultPrevented` after React's root handler, then cancel jsdom's unimplemented navigation.
      const preventedBeforeDoc: boolean[] = [];
      const captureAfterReact = (e: Event) => {
        preventedBeforeDoc.push(e.defaultPrevented);
        e.preventDefault();
      };
      document.addEventListener('click', captureAfterReact);
      try {
        await act(async () => {
          bareLink.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true }),
          );
          bareLink.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true, button: 1 }),
          );
        });
      } finally {
        document.removeEventListener('click', captureAfterReact);
      }
      expect(preventedBeforeDoc).toEqual([false, false]);
      expect(onNavigate).toHaveBeenCalledTimes(1);

      // Assistant MarkdownProse link (with and without mediaContext, including root-relative Nara routes) also routes in-app
      await act(async () => {
        assistantInternalLink.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
        );
        desktopContextRouteLink.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
        );
        baseInternalLink.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      expect(onNavigate).toHaveBeenCalledTimes(4);
      expect(onNavigate).toHaveBeenNthCalledWith(3, {
        route: { kind: 'settings', section: 'shortcuts' },
        hash: '',
        href: '/settings/shortcuts',
      });
      expect(onNavigate).toHaveBeenLastCalledWith({
        route: { kind: 'settings', section: 'shortcuts' },
        hash: '',
        href: '/settings/shortcuts',
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});

describe('A long assistant reply while it streams', () => {
  const opening = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} opens the reply with a line of plain prose.\n\n`).join('');

  function assistantRow(text: string, streaming: boolean): React.ReactElement {
    const item: TranscriptItem = { kind: 'assistant', key: 'a-1', text };
    return (
      <I18nProvider>
        <TranscriptItemRow item={item} executorId="" executorOnline visible streaming={streaming} />
      </I18nProvider>
    );
  }

  it.each([
    [
      'code, tables, lists and quotes',
      [
        '## Steps\n\n',
        '```ts\nconst first = 1;\n\nconst second = 2;\n```\n\n',
        '| Name | Value |\n| --- | ---: |\n| a | 1 |\n| b | 2 |\n\n',
        '1. Install it\n\n   ```sh\n   pnpm install\n\n   pnpm build\n   ```\n\n2. Run it\n   - with care\n\n     and patience\n\n',
        '> A quoted line\nthat runs on\n\n> Another quote\n\n',
        // Shown as text, so the line break between the two blocks is a visible space.
        '<details>\n\n<summary>More</summary>\n\n',
        'Closing words with **bold** and `code`.\n',
      ].join(''),
      0.25,
      0,
    ],
    [
      'a reference and a footnote defined at the end',
      'See [the docs][docs] for more.[^1]\n\nA middle paragraph.\n\nAnother one.\n\n[docs]: https://example.com/docs\n\n[^1]: The note.\n\nClosing words.\n',
      // Read whole from the moment the first definition arrives: it saves little, and that one
      // step redraws the reply, whose references turn into links.
      1,
      1,
    ],
  ])('draws %s the same as the whole reply at every step, and ends on the whole reply', (_name, rest, share, redraws) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    // The same text drawn without `streaming`: how every update was drawn before.
    const whole = document.createElement('div');
    const wholeRoot = createRoot(whole);
    const doc = opening + rest;
    let readWhileStreaming = 0;
    let readIfWhole = 0;
    let drawnBefore: Element[] = [];
    let redrawn = 0;
    try {
      for (let end = opening.length; end < doc.length + 23; end += 23) {
        const text = doc.slice(0, end);
        markdownRead.chars = 0;
        act(() => root.render(assistantRow(text, true)));
        readWhileStreaming += markdownRead.chars;
        readIfWhole += text.length;
        act(() => wholeRoot.render(assistantRow(text, false)));
        expect(container.innerHTML).toBe(whole.innerHTML);
        // What was drawn stays in place while the reply grows; only the block being written and
        // the one before it may still be redrawn. A control in an earlier block is never reset.
        if (drawnBefore.slice(0, -2).some((element) => !container.contains(element))) redrawn += 1;
        drawnBefore = Array.from(container.querySelectorAll('.nara-prose > *'));
      }
      // Finishing keeps what is on screen: a control inside, such as a running download or a
      // code block's copy state, is the same one as before.
      const drawn = Array.from(container.querySelectorAll('.nara-prose > *'));
      act(() => root.render(assistantRow(doc, false)));
      expect(container.innerHTML).toBe(whole.innerHTML);
      expect(Array.from(container.querySelectorAll('.nara-prose > *'))).toEqual(drawn);
    } finally {
      act(() => root.unmount());
      act(() => wholeRoot.unmount());
    }
    expect(redrawn).toBe(redraws);
    // Each update reads the block being written, not the reply from its start.
    expect(readWhileStreaming).toBeLessThan(readIfWhole * share);
  });
});

describe('Code blocks in Markdown', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    mermaidCalls.parsed.length = 0;
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  const draw = (text: string, streaming = false) =>
    act(() =>
      root.render(
        <I18nProvider>
          <MarkdownProse text={text} streaming={streaming} />
        </I18nProvider>,
      ),
    );
  /** Moves the clock, and lets every promise already settled run its course. */
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  /** Longer than a diagram waits for its source to settle. */
  const DIAGRAM_SETTLED_MS = 1_000;
  const diagram = () => container.querySelector('.nara-code-diagram svg');
  const shownSource = () => container.querySelector('.nara-code-body code')?.textContent ?? null;

  it.each([
    ['draws a mermaid block as its diagram', 'flowchart LR\n  A --> B', true],
    ['shows the source of a mermaid block that cannot be drawn', 'flowchart LR\n  broken', false],
    // A participant may be called `img`: only what loads a picture keeps a diagram from being drawn.
    ['draws a mermaid block that only mentions a picture', 'sequenceDiagram\n  Client->>img: resize', true],
    // The text does not show these two; what Mermaid parsed does.
    ['shows the source of a mermaid block with an image node', 'flowchart LR\n  PICTURE', false],
    ['shows the source of a mermaid block with a participant picture', 'sequenceDiagram\n  ICON->>B: hi', false],
  ])('%s', async (_name, source, drawn) => {
    const reached = mermaidCalls.called();
    const resized = vi.fn();
    act(() =>
      root.render(
        <I18nProvider>
          <MarkdownResizedContext.Provider value={resized}>
            <MarkdownProse text={`Before\n\n\`\`\`mermaid\n${source}\n\`\`\`\n`} />
          </MarkdownResizedContext.Provider>
        </I18nProvider>,
      ),
    );
    // Until the diagram is ready the source is readable, and the block says it is working.
    expect(shownSource()).toBe(source);
    expect(container.querySelector('.nara-code-head .nara-spin')).not.toBeNull();
    await act(() => reached);
    await pass(0);
    expect(diagram() !== null).toBe(drawn);
    // The width it was drawn for is kept, so a narrow column scrolls it instead of shrinking it away.
    expect(container.querySelector<HTMLElement>('.nara-code-diagram')?.style.getPropertyValue('--nara-diagram-width')).toBe(
      drawn ? '640px' : undefined,
    );
    expect(shownSource()).toBe(drawn ? null : source);
    expect(container.querySelector('.nara-code-head .nara-spin')).toBeNull();
    // The transcript is told when, and only when, the block changed height by being drawn: that
    // call is what keeps a reader at the end of a reply whose last block is a diagram.
    expect(resized.mock.calls).toEqual(drawn ? [[container.querySelector('.nara-code-block'), 0]] : []);
    // Either way the block keeps its name and its copy button.
    expect(container.querySelector('.nara-code-lang')?.textContent).toBe('mermaid');
    expect(container.querySelector('.nara-code-copy')).not.toBeNull();
  });

  it.each([
    // A message someone sent stays as inert as its images.
    [
      'in a user message',
      () =>
        root.render(
          <I18nProvider>
            <TranscriptItemRow
              item={{ kind: 'user', key: 'u-1', text: '```mermaid\nflowchart LR\n  A --> B\n```' }}
              executorId="exec-1"
              executorOnline
              visible
            />
          </I18nProvider>,
        ),
    ],
    // The browser would fetch the picture itself, from wherever the source says.
    ...[
      'A["<img src=a.png>"]',
      'style A fill:url(https://example.com/a.svg#p)',
      'A["<span style=background-image:url(/a.png)>x</span>"]',
    ].map(
      (node): [string, () => void] => [
        `that asks for a picture with ${node}`,
        () => root.render(<MarkdownProse text={`\`\`\`mermaid\nflowchart LR\n  A --> B\n  ${node}\n\`\`\``} />),
      ],
    ),
    // Past its size limit Mermaid draws a notice instead of failing, which would hide the source.
    [
      'longer than Mermaid reads',
      () => root.render(<MarkdownProse text={`\`\`\`mermaid\nflowchart LR\n${'  A --> B\n'.repeat(5_100)}\`\`\`\n`} />),
    ],
  ])('leaves a mermaid block %s as its source and never hands it to Mermaid', async (_name, show) => {
    act(show);
    await pass(DIAGRAM_SETTLED_MS);
    expect(shownSource()).toContain('flowchart LR\n  A --> B');
    expect(container.querySelector('.nara-code-diagram')).toBeNull();
    expect(container.querySelector('.nara-spin')).toBeNull();
    expect(mermaidCalls.parsed).toEqual([]);
  });

  it('draws a mermaid block being written only once its source has stopped changing', async () => {
    const source = 'flowchart LR\n  A --> B\n  B --> C';
    for (let end = 14; end < source.length; end += 6) {
      draw(`\`\`\`mermaid\n${source.slice(0, end)}`, true);
      await pass(399);
    }
    draw(`\`\`\`mermaid\n${source}\n\`\`\``, true);
    await pass(399);
    // Every step is a diagram Mermaid could read; none was handed to it.
    expect(mermaidCalls.parsed).toEqual([]);
    expect(shownSource()).toBe(source);
    const reached = mermaidCalls.called();
    await pass(1);
    await act(() => reached);
    await pass(0);
    expect(mermaidCalls.parsed).toEqual([source]);
    expect(diagram()).not.toBeNull();
  });

  it('colours a code block, keeps lines coloured while it grows, and colours again no more than once per interval', async () => {
    const colouredWords = () =>
      Array.from(container.querySelectorAll('.nara-code-body code span[style]'), (span) => span.textContent);
    // The grammar is loaded ahead, so the block's own colouring needs no file from here on.
    vi.useRealTimers();
    await highlightSource({ lang: 'typescript', lines: [''], signal: new AbortController().signal, onChunk: () => {} });
    vi.useFakeTimers();

    const fence = (code: string) => `\`\`\`ts\n${code}`;
    draw(`${fence('const first = 1;')}\n\`\`\`\n\n\`\`\`text\nconst plain = 1;\n\`\`\`\n`, true);
    await pass(0);
    expect(colouredWords()).toContain('const');
    expect(colouredWords()).not.toContain('plain');
    // Selecting or copying the block gives the code as written.
    expect(shownSource()).toBe('const first = 1;');
    expect(mermaidCalls.parsed).toEqual([]);

    const firstLine = Array.from(container.querySelectorAll('.nara-code-body code span[style]'));
    draw(fence('const first = 1;\nlet second = 2;'), true);
    await pass(149);
    // The new line waits for its turn; the line above it is the same one, still coloured.
    expect(colouredWords()).not.toContain('let');
    expect(firstLine.every((span) => container.contains(span))).toBe(true);
    await pass(1);
    expect(colouredWords()).toContain('let');
    expect(firstLine.every((span) => container.contains(span))).toBe(true);
    expect(shownSource()).toBe('const first = 1;\nlet second = 2;');

    // A very long block is coloured for its opening and plain after it, still whole as text.
    const long = Array.from({ length: 2_003 }, (_, index) => `const v${index} = ${index};`).join('\n');
    draw(`${fence(long)}\n\`\`\``);
    expect(shownSource()).toBe(long);
    const code = container.querySelector('.nara-code-body code')!;
    expect(code.lastChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(code.lastChild?.textContent).toBe('\nconst v2000 = 2000;\nconst v2001 = 2001;\nconst v2002 = 2002;');
  });

  it('suppresses privileged links, handoff blocks, internal routes, and local file actions when allowPrivilegedLinks is false', () => {
    const restricted = parseHtml(
      renderToStaticMarkup(
        <I18nProvider>
          <MarkdownProse
            allowPrivilegedLinks={false}
            mediaContext={{ executorId: 'exec-1', executorOnline: true }}
            text={[
              '[Settings](cindy://settings?tab=providers)',
              '[SpacedSettings](< cindy://settings-link/providers?device=dev-1>)',
              '[SpacedXdt](< xdt-maker://settings?tab=providers>)',
              '[Route](/settings/shortcuts)',
              '[Local](/etc/hosts)',
              '![Shot](/tmp/shot.png)',
              'Session `cindy:session:sess-1`',
              '[Docs](https://example.com/docs)',
              '',
              '```cindy-handoff',
              '{"sessionId":"sess-1","title":"Other"}',
              '```',
            ].join('\n\n')}
          />
        </I18nProvider>,
      ),
    );
    const links = Array.from(restricted.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/docs']);
    expect(restricted.textContent).toContain('SpacedSettings');
    expect(restricted.textContent).toContain('SpacedXdt');
    expect(restricted.querySelector('button.nara-md-file-link')).toBeNull();
    expect(restricted.querySelector('.nara-session-handoff')).toBeNull();
    expect(restricted.querySelector('img')).toBeNull();
    expect(restricted.querySelector('.nara-code-block .nara-code-lang')?.textContent).toBe('cindy-handoff');
  });
});
