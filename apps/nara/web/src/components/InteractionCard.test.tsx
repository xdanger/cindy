// @vitest-environment jsdom
// Basis: Pending interaction cards and inline transcript history cards must never expose raw JSON dumps, must show desktop-only guidance for opaque host confirmations, and must submit accurate structured decisions for remote-actionable interactions (permission, ask_user_question, plan_review, plugin_setup, and remote ghost_grant_confirm).
// Coverage gap: Nara had no component tests for InteractionCard or transcript ask_user/plan_review cards, allowing raw JSON fallbacks and missing interaction flows to ship unnoticed.
// Minimal failing input: Mounting InteractionCard with an opaque ghost_grant_confirm projection, a remote-enabled ghost_grant_confirm snapshot, an ask_user_question with ACP prefix + multiSelect, and a high-risk permission request.
// Tier: unit
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyAskUserCard } from '@cindy/maker-shared/interaction';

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
import {
  askUserDraftStore,
  clearAllInteractionDrafts,
  interactionSubmissionStore,
  parseRecommendedOption,
  planReviewDraftStore,
  splitOptionLabelLead,
} from '../interactionQuestionModel';
import { ThreadLiveStateStore } from '../net/threadLiveState';
import { buildTranscriptItems } from '../transcriptModel';
import type { PendingInteractionEntry } from '../types';
import type { MarkdownMediaContext } from './MarkdownProse';
import {
  CollapsedInteractionBar,
  InteractionCard,
  TranscriptAskUserCard,
  TranscriptPlanReviewCard,
} from './InteractionCard';

function setNativeInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('InteractionCard and transcript history cards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('nara-locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    clearAllInteractionDrafts();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const renderNode = (node: React.ReactNode) => {
    act(() => {
      root.render(<I18nProvider>{node}</I18nProvider>);
    });
  };

  it('renders opaque desktop-only ghost_grant_confirm cleanly without leaking raw JSON or opaque requestId', () => {
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ghost_grant_confirm',
        requestId: 'desktop-confirm-f2e66f72958d1733a55eeb1a88dc726de71db193088178f689209a7eea3b4bbb',
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={vi.fn(async () => {})} />);

    expect(container.textContent).toContain('File access confirmation');
    expect(container.textContent).toContain('Desktop');
    expect(container.textContent).toContain('Confirm in Cindy on your computer to continue.');
    expect(container.textContent).not.toContain('desktop-confirm-f2e66f7');
    expect(container.querySelector('pre')).toBeNull();
  });

  it('renders interactive ghost_grant_confirm when host sets remoteConfirmSupported and submits allowDirs', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ghost_grant_confirm',
        requestId: 'ghost-grant-1',
        remoteConfirmSupported: true,
        ghostId: 'cindy-github',
        ghostName: 'GitHub',
        lane: 'attachments',
        items: [
          {
            name: 'report.png',
            absPath: '/Users/demo/Desktop/report.png',
            size: 2048,
            mimeType: 'image/png',
          },
          { name: 'one', absPath: '/Users/demo/one', size: 0, isDirectory: true, fileCount: 1 },
          { name: 'two', absPath: '/Users/demo/two', size: 0, isDirectory: true, fileCount: 2 },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(
      [...container.querySelectorAll('.nara-icard-file-row')].slice(1).map((row) => row.textContent),
    ).toEqual([expect.stringMatching(/1 file(?!s)/), expect.stringMatching(/2 files/)]);
    expect(container.textContent).toContain('GitHub requests file access');
    expect(container.textContent).toContain('/Users/demo/Desktop/report.png');
    expect(container.textContent).toContain('2.0 KB');

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    act(() => {
      checkbox.click();
    });

    const allowBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Allow'),
    );
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn!.click();
    });

    expect(onResolve).toHaveBeenCalledWith('ghost-grant-1', {
      kind: 'ghost_grant_confirm',
      confirmed: true,
      allowDirs: true,
    });
  });

  it('strips ACP question prefix, avoids duplicate header, and submits selected option or custom answer', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'acp-elicitation-1',
        questions: [
          {
            id: 'q1',
            header: 'Which option do you prefer?',
            question: 'The agent has a question.\n\nWhich option do you prefer?',
            options: [
              { label: 'Option A', description: 'Fastest path' },
              { label: 'Option B' },
            ],
            multiSelect: false,
          },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).not.toContain('The agent has a question.');
    expect(container.querySelector('.nara-icard-qheader')).toBeNull();
    expect(container.textContent).toContain('Fastest path');

    const radioButtons = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    expect(radioButtons).toHaveLength(2);
    act(() => {
      radioButtons[0]!.click();
    });
    expect(radioButtons[0]!.getAttribute('aria-checked')).toBe('true');

    // Typing a custom answer clears single-select radio highlight and submits custom text.
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    act(() => {
      setNativeInputValue(input, 'Custom choice');
    });
    expect(radioButtons[0]!.getAttribute('aria-checked')).toBe('false');

    const submitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Submit'),
    );
    await act(async () => {
      submitBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith('acp-elicitation-1', {
      kind: 'ask_user_question',
      answers: { q1: 'Custom choice' },
    });
  });

  it('arms high-risk shell permissions for two-step confirmation before resolving', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-1',
        toolName: 'Bash',
        input: { command: 'git reset --hard HEAD' },
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('High risk');
    const allowBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Allow'),
    );
    expect(allowBtn).toBeDefined();

    // First click arms confirmation instead of immediately approving.
    await act(async () => {
      allowBtn!.click();
    });
    expect(onResolve).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Confirm allow');

    // Second click sends the allow decision.
    const confirmBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Confirm allow'),
    );
    await act(async () => {
      confirmBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith(
      'perm-1',
      expect.objectContaining({ kind: 'permission', behavior: 'allow' }),
    );
  });

  it('offers session-scoped Always allow for non-high-risk permissions', async () => {
    const onResolve = vi.fn(async () => {});
    const suggestion = { type: 'addRules', destination: 'session', rules: [{ toolName: 'Read' }] };
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-2',
        toolName: 'Read',
        input: { file_path: '/work/README.md' },
        suggestions: [suggestion],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    const alwaysBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Always allow'),
    );
    expect(alwaysBtn).toBeDefined();
    await act(async () => {
      alwaysBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith(
      'perm-2',
      expect.objectContaining({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [suggestion],
      }),
    );
  });

  it('renders plugin_setup steps and allows remote cancellation when cancel-only', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'plugin_setup',
        requestId: 'setup-1',
        revision: 2,
        ghost: { id: 'xd-feishu', name: 'XD Feishu' },
        steps: [
          { id: 's1', groupId: 'g1', groupMode: 'all', title: 'Sign in', description: '', phase: 'pending' },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('Set up XD Feishu');
    expect(container.textContent).toContain('Sign in');
    const cancelBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Cancel request'),
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith('setup-1', {
      kind: 'plugin_setup',
      action: 'cancel',
      expectedRevision: 2,
    });
  });

  it('renders links in questions, selected options, and free-text answers of TranscriptAskUserCard as anchors', () => {
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [
        {
          id: 'q1',
          question: 'Merge https://github.com/acme/app/pull/1?',
          options: [{ label: 'https://github.com/acme/app/pull/2 (Recommended)' }],
        },
        { id: 'q2', question: 'Notes?' },
      ],
      answers: {
        q1: 'https://github.com/acme/app/pull/2 (Recommended)',
        q2: 'Use https://github.com/acme/app/pull/12 and [docs](https://example.com/docs)',
      },
    });
    renderNode(<TranscriptAskUserCard classification={classification} />);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([
      'https://github.com/acme/app/pull/1',
      'https://github.com/acme/app/pull/2',
      'https://github.com/acme/app/pull/12',
      'https://example.com/docs',
    ]);
    expect(container.textContent).not.toContain('(Recommended)');
  });

  it('keeps question line breaks and opens question URLs and file paths like message prose', () => {
    const onPreviewFile = vi.fn();
    const question = 'Pick a layout.\nSee src/app/main.ts:12 and https://example.com/spec\nThen confirm.';
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'refs-1',
        questions: [{ id: 'q1', question, options: [{ label: 'A' }] }],
      },
    };
    const mediaContext = {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: '/repo',
      onPreviewFile,
    };
    renderNode(<InteractionCard entry={entry} mediaContext={mediaContext} onResolve={vi.fn()} />);

    const qtext = container.querySelector('.nara-icard-qtext')!;
    expect(qtext.textContent).toBe(question.replace(/\n/g, ''));
    expect([...qtext.querySelectorAll('p')].map((p) => p.textContent)).toEqual(question.split('\n'));
    expect([...qtext.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com/spec',
    ]);
    const fileLink = qtext.querySelector('button.nara-md-file-link') as HTMLButtonElement;
    expect(fileLink.textContent).toBe('src/app/main.ts:12');
    act(() => {
      fileLink.click();
    });
    expect(onPreviewFile).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'text', fileName: 'main.ts', absDir: '/repo/src/app', line: 12 }),
    );
    expect(container.querySelector('[role="radio"]')!.getAttribute('aria-checked')).toBe('false');

    renderNode(
      <InteractionCard entry={entry} mediaContext={{ ...mediaContext, visible: false }} onResolve={vi.fn()} />,
    );
    expect(qtext.querySelector('button.nara-md-file-link')).toBe(fileLink);

    renderNode(<InteractionCard entry={entry} onResolve={vi.fn()} />);
    expect(container.querySelector('.nara-icard-qtext')!.textContent).toBe(question.replace(/\n/g, ''));
    expect(container.querySelector('.nara-icard-qtext button')).toBeNull();
    expect(container.querySelectorAll('.nara-icard-qtext a')).toHaveLength(1);
  });

  it('leaves card shortcuts alone while a question reference has focus', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'refs-keys',
        questions: [
          { id: 'q1', question: 'See https://example.com/spec', multiSelect: true, options: [{ label: 'A' }] },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);
    act(() => {
      (container.querySelector('[role="checkbox"]') as HTMLButtonElement).click();
    });
    const link = container.querySelector('.nara-icard-qtext a') as HTMLAnchorElement;
    link.focus();
    await act(async () => {
      link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(onResolve).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it('keeps the focused preview control mounted while a viewer hides the card', () => {
    const onPreviewFile = vi.fn();
    const entry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'preview-focus',
        questions: [
          {
            id: 'q1',
            question: 'Which doc?',
            options: [{ label: 'Spec', preview: 'See [spec](docs/spec.md) and ![shot](shot.png)' }, { label: 'Other' }],
          },
        ],
      },
    } as unknown as PendingInteractionEntry;
    const mediaContext = { executorId: 'runner-1', executorOnline: true, workingDir: '/repo', onPreviewFile };
    renderNode(<InteractionCard entry={entry} mediaContext={{ ...mediaContext, visible: true }} onResolve={vi.fn()} />);
    const opener = container.querySelector('.nara-icard-option-preview button.nara-md-file-link') as HTMLButtonElement;
    opener.focus();
    act(() => {
      opener.click();
    });
    renderNode(<InteractionCard entry={entry} mediaContext={{ ...mediaContext, visible: false }} onResolve={vi.fn()} />);
    renderNode(<InteractionCard entry={entry} mediaContext={{ ...mediaContext, visible: true }} onResolve={vi.fn()} />);
    expect(opener.isConnected).toBe(true);
    expect(document.activeElement).toBe(opener);
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect(container.querySelector('[role="radio"]')!.getAttribute('aria-checked')).toBe('false');
  });

  it('shows option previews beside their option without selecting it', () => {
    const onResolve = vi.fn(async () => {});
    const entry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'preview-1',
        questions: [
          {
            id: 'q1',
            question: 'Which shape?',
            options: [
              { label: 'Compact', preview: '```ts\nconst size = "compact";\n```' },
              { label: 'Blank', preview: '   ' },
              { label: 'Box', preview: '┌──┐\n│ a │\n└──┘' },
              { label: 'Notes', preview: '1. **Ship** it\n2. Read [spec](https://example.com/spec)' },
              { label: 'Table', preview: '| a | b |\n| - | - |\n| [x](https://example.com/x) | 2 |' },
              { label: 'Tree table', preview: '| path | note |\n| --- | --- |\n| ├── src | [y](https://example.com/y) |' },
              { label: 'Fence and art', preview: '┌──┐\n└──┘\n```ts\nconst a = 1;\n```' },
              { label: 'Tree', preview: 'repo\n├── src\n└── app.ts' },
              { label: 'Indented', preview: 'Header\n    left   right' },
              { label: 'Single column', preview: '| Status |\n| --- |\n| Ready |' },
              { label: 'Huge', preview: `|${' '.repeat(50_000)}\n|` },
              { label: 'Odd', preview: 42 },
            ],
          },
        ],
      },
    } as unknown as PendingInteractionEntry;
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    const previews = [...container.querySelectorAll('.nara-icard-option-preview')];
    expect(previews).toHaveLength(10);
    expect(previews[8]!.querySelector('table td')!.textContent).toBe('Ready');
    expect(previews[9]!.querySelector('pre.nara-icard-option-preview-text')).toBeNull();
    expect(previews[3]!.querySelector('table a')!.getAttribute('href')).toBe('https://example.com/x');
    expect(previews[4]!.querySelector('pre')).toBeNull();
    expect(previews[4]!.querySelector('table td')!.textContent).toBe('├── src');
    expect(previews[4]!.querySelector('table a')!.getAttribute('href')).toBe('https://example.com/y');
    expect(previews[5]!.querySelector('pre.nara-icard-option-preview-text')).toBeNull();
    expect(previews[5]!.textContent).toContain('const a = 1;');
    expect(previews[6]!.querySelector('pre.nara-icard-option-preview-text')!.textContent).toBe(
      'repo\n├── src\n└── app.ts',
    );
    expect(previews[7]!.querySelector('pre.nara-icard-option-preview-text')!.textContent).toBe(
      'Header\n    left   right',
    );
    expect(previews[1]!.querySelector('pre')!.textContent).toBe('┌──┐\n│ a │\n└──┘');
    expect(previews[2]!.querySelector('pre')).toBeNull();
    expect(previews[2]!.querySelector('ol strong')!.textContent).toBe('Ship');
    expect(previews[2]!.querySelector('a')!.getAttribute('href')).toBe('https://example.com/spec');
    expect(previews[0]!.querySelector('code')!.textContent).toContain('const size = "compact";');
    expect(previews[0]!.closest('button')).toBeNull();
    const radios = [...container.querySelectorAll('[role="radio"]')];
    expect(previews[0]!.previousElementSibling).toBe(radios[0]);
    act(() => {
      (previews[0] as HTMLElement).click();
    });
    expect(radios[0]!.getAttribute('aria-checked')).toBe('false');
    expect(onResolve).not.toHaveBeenCalled();

    for (const overlayClass of ['nara-file-preview-backdrop', 'nara-lightbox-backdrop']) {
      const overlay = document.createElement('div');
      overlay.className = overlayClass;
      document.body.appendChild(overlay);
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      });
      overlay.remove();
      expect(radios[0]!.getAttribute('aria-checked')).toBe('false');
    }
    act(() => {
      previews[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect(radios[0]!.getAttribute('aria-checked')).toBe('false');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
  });

  it('renders history question text through the same reference path as the pending card', () => {
    const onPreviewFile = vi.fn();
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [
        {
          id: 'q1',
          question: 'Ship **both** changes?\nNotes in /repo/NOTES.md and `docs/a%20b.md`',
          options: [{ label: 'Yes' }],
        },
      ],
      answers: { q1: 'Yes' },
    });
    renderNode(
      <TranscriptAskUserCard
        classification={classification}
        mediaContext={{ executorId: 'runner-1', executorOnline: true, workingDir: '/repo', onPreviewFile }}
      />,
    );
    const questionEl = container.querySelector('.nara-tcard-question')!;
    expect(questionEl.textContent).toBe('Ship both changes?Notes in /repo/NOTES.md and docs/a%20b.md');
    expect(questionEl.querySelector('strong')!.textContent).toBe('both');
    expect(questionEl.querySelectorAll('p')).toHaveLength(2);
    const fileLinks = [...questionEl.querySelectorAll('button.nara-md-file-link')] as HTMLButtonElement[];
    expect(fileLinks.map((b) => b.textContent)).toEqual(['/repo/NOTES.md', 'docs/a%20b.md']);
    act(() => {
      fileLinks[0]!.click();
      fileLinks[1]!.click();
    });
    expect(onPreviewFile.mock.calls.map(([target]) => [target.fileName, target.absDir])).toEqual([
      ['NOTES.md', '/repo'],
      ['a%20b.md', '/repo/docs'],
    ]);
  });

  it('keeps web URLs, encoded file URLs, formatted file links and image syntax intact in question text', () => {
    const onPreviewFile = vi.fn();
    const question =
      '请看https://example.com/spec 与 [**design spec**](docs/spec.md)，file:///tmp/a%20b.md 和 ![diagram](https://example.com/d.png)';
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [{ id: 'q1', question, options: [{ label: 'Yes' }] }],
      answers: { q1: 'Yes' },
    });
    const mediaContext = { executorId: 'runner-1', executorOnline: true, workingDir: '/repo', onPreviewFile };
    renderNode(<TranscriptAskUserCard classification={classification} mediaContext={mediaContext} />);
    const questionEl = container.querySelector('.nara-tcard-question')!;
    expect([...questionEl.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com/spec',
    ]);
    expect(questionEl.textContent).toContain('![diagram](https://example.com/d.png)');
    const fileLinks = [...questionEl.querySelectorAll('button.nara-md-file-link')] as HTMLButtonElement[];
    expect(fileLinks.map((b) => b.textContent)).toEqual(['design spec', 'file:///tmp/a%20b.md']);
    expect(fileLinks[0]!.querySelector('strong')!.textContent).toBe('design spec');
    act(() => {
      fileLinks.forEach((b) => b.click());
    });
    expect(onPreviewFile.mock.calls.map(([target]) => [target.fileName, target.absDir])).toEqual([
      ['spec.md', '/repo/docs'],
      ['a b.md', '/tmp'],
    ]);

    renderNode(<TranscriptAskUserCard classification={classification} />);
    const plainEl = container.querySelector('.nara-tcard-question')!;
    expect(plainEl.querySelector('button')).toBeNull();
    expect(plainEl.textContent).toContain('[design spec](docs/spec.md)');
  });

  it('falls back to the written reference when a question path cannot open', () => {
    const onPreviewFile = vi.fn();
    const render = (question: string, mediaContext?: MarkdownMediaContext) => {
      const classification = classifyAskUserCard({
        status: 'answered',
        questions: [{ id: 'q1', question, options: [{ label: 'Yes' }] }],
        answers: { q1: 'Yes' },
      });
      renderNode(<TranscriptAskUserCard classification={classification} mediaContext={mediaContext} />);
      return container.querySelector('.nara-tcard-question')!;
    };

    const boundary = render('See https://example.org/spec—then decide');
    expect(boundary.querySelector('a')!.getAttribute('href')).toBe('https://example.org/spec');
    expect(boundary.textContent).toBe('See https://example.org/spec—then decide');

    const unresolved = render('Read [design](<docs/spec.md>) and `src/app.ts`', {
      executorId: 'runner-1',
      executorOnline: true,
      onPreviewFile,
    });
    expect(unresolved.querySelector('button')).toBeNull();
    expect(unresolved.textContent).toBe('Read [design](<docs/spec.md>) and src/app.ts');
    expect(unresolved.querySelector('code')!.textContent).toBe('src/app.ts');

    expect(render('Open `src/app.ts`').querySelector('code')!.textContent).toBe('src/app.ts');

    const windows = render('Open /e/work/spec.md', {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: 'E:\\work',
      onPreviewFile,
    });
    act(() => {
      (windows.querySelector('button.nara-md-file-link') as HTMLButtonElement).click();
    });
    expect(onPreviewFile).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(onPreviewFile.mock.calls[0]![0].fetchUrl)).toContain('E:\\work\\spec.md');

    const drive = render('[spec](/e/work/spec.md)', {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: 'E:\\work',
      onPreviewFile,
    });
    act(() => {
      (drive.querySelector('button.nara-md-file-link') as HTMLButtonElement).click();
    });
    expect(decodeURIComponent(onPreviewFile.mock.calls[1]![0].fetchUrl)).toContain('E:\\work\\spec.md');

    const routes = render('[Shortcuts](/settings/shortcuts), [service](//example.com:8443), [spec](docs/spec.md)', {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: '/workspace',
      remoteHostId: 'ssh-1',
      onPreviewFile,
    });
    expect([...routes.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/settings/shortcuts',
      '//example.com:8443',
    ]);
    expect(routes.textContent).toContain('[spec](docs/spec.md)');

    const offline = render('[Review](/threads/device/session?tab=review) then run `git diff src/app.ts`', {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: '/repo',
      onPreviewFile,
    });
    expect(offline.querySelector('a')!.getAttribute('href')).toBe('/threads/device/session?tab=review');
    expect(offline.querySelector('button')).toBeNull();
    expect(offline.querySelector('code')!.textContent).toBe('git diff src/app.ts');

    const spaced = render(
      '`docs/my final draft.md`, `git diff docs/a.md`, `./scripts/check --input docs/spec.md`, `./scripts/check docs/spec.md`, `/usr/bin/cat /etc/hosts`, `/bin/cat README.md`, `1.2.3`, `C:\\tools\\build.exe --dry-run`, `/Users/alice/My Documents/report.pdf`, `/projects/acme/Makefile`, [spec](docs/spec.md "Design"), [report](/threads/project/report.html:12), ![**diagram**](https://example.com/i.png "Diagram"), alice@example.com, [![d](https://example.com/i.png)](https://example.com/spec), `C:\\Program Files\\Cindy\\app.log`, ![**diagram**](https://example.com/a.png), ![see https://example.com/x](https://example.com/d.png "Diagram"), [report](/threads/project/report%2Ehtml), [build](scripts/build), [service](//example.com/path?q=1), Tool A / Tool B',
      { executorId: 'runner-1', executorOnline: true, workingDir: '/repo', onPreviewFile },
    );
    expect([...spaced.querySelectorAll('button.nara-md-file-link')].map((b) => b.getAttribute('title'))).toEqual([
      'Makefile',
      'spec.md',
      'report.html',
      'app.log',
      'report.html',
      'build',
    ]);
    expect([...spaced.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'docs/my final draft.md',
      'git diff docs/a.md',
      './scripts/check --input docs/spec.md',
      './scripts/check docs/spec.md',
      '/usr/bin/cat /etc/hosts',
      '/bin/cat README.md',
      '1.2.3',
      'C:\\tools\\build.exe --dry-run',
      '/Users/alice/My Documents/report.pdf',
    ]);
    expect(spaced.textContent).toContain('![diagram](https://example.com/a.png)');
    expect(spaced.textContent).toContain('![see https://example.com/x](https://example.com/d.png "Diagram")');
    expect([...spaced.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com/spec',
      '//example.com/path?q=1',
    ]);
    expect(spaced.querySelector('a')!.textContent).toBe('![d](https://example.com/i.png)');
    expect(render('[Shortcuts](/settings/shortcuts)').querySelector('a')!.getAttribute('href')).toBe(
      '/settings/shortcuts',
    );

    const versions = render('Upgrade from 1.2.3 to v2.0? [See reply](#msg=id:12)', {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: '/repo',
      onPreviewFile,
    });
    expect(versions.querySelector('button')).toBeNull();
    expect([...versions.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['#msg=id:12']);

    onPreviewFile.mockClear();
    const lines = render('Check `src/app.ts:42`, [notes](docs/notes.md#L7) and /repo/Makefile:3', {
      executorId: 'runner-1',
      executorOnline: true,
      workingDir: '/repo',
      onPreviewFile,
    });
    act(() => {
      lines.querySelectorAll<HTMLButtonElement>('button.nara-md-file-link').forEach((b) => b.click());
    });
    expect(onPreviewFile.mock.calls.map(([target]) => [target.fileName, target.line])).toEqual([
      ['app.ts', 42],
      ['notes.md', 7],
      ['Makefile', 3],
    ]);

    const onOpenSettingsLink = vi.fn(async () => {});
    const deep = render(
      '[earlier reply](/threads/dev-mac/task.v2#msg=m6) and [Providers](cindy://settings-link/providers?device=runner-1)',
      { executorId: 'runner-1', executorOnline: true, workingDir: '/repo', onPreviewFile, onOpenSettingsLink },
    );
    expect(deep.querySelector('a')!.getAttribute('href')).toBe('/threads/dev-mac/task.v2#msg=m6');
    act(() => {
      (deep.querySelector('button.nara-md-file-link') as HTMLButtonElement).click();
    });
    expect(onOpenSettingsLink).toHaveBeenCalledTimes(1);

    onPreviewFile.mockClear();
    const routed = render(
      '[Worker](/threads/dev-mac/task.v2?worker=w1), [Archived](/threads/dev-mac/task.v2?archived=1), [Open task](/threads/dev-mac/task.v2), `https://example.com/spec?version=2`, /threads/project/report.html:12 and `src/**/*.ts`, `src/{a,b}.ts`, `docs/[id].md`, `src/app.ts#L42`',
      { executorId: 'runner-1', executorOnline: true, workingDir: '/repo', onPreviewFile },
    );
    expect([...routed.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/threads/dev-mac/task.v2?worker=w1',
      '/threads/dev-mac/task.v2?archived=1',
      '/threads/dev-mac/task.v2',
      'https://example.com/spec?version=2',
    ]);
    expect([...routed.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'src/**/*.ts',
      'src/{a,b}.ts',
      'docs/[id].md',
    ]);
    act(() => {
      routed.querySelectorAll<HTMLButtonElement>('button.nara-md-file-link').forEach((b) => b.click());
    });
    expect(onPreviewFile.mock.calls.map(([target]) => [target.fileName, target.absDir, target.line])).toEqual([
      ['report.html', '/threads/project', 12],
      ['app.ts', '/repo/src', 42],
    ]);

    const idn = render('看 https://例子。测试/path 吧');
    expect(idn.querySelector('a')!.getAttribute('href')).toBe('https://例子。测试/path');
  });

  it('renders TranscriptAskUserCard and TranscriptPlanReviewCard cleanly without JSON', () => {
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [{ id: 'q1', question: 'Confirm `ghost_grant_confirm` scope?' }],
      answers: { q1: 'Do both' },
    });
    renderNode(
      <>
        <TranscriptAskUserCard classification={classification} />
        <TranscriptPlanReviewCard
          status="approved"
          plan="# Ready"
          planFilePath="/work/plan.md"
        />
      </>,
    );

    expect(container.textContent).toContain('Answered');
    expect(container.textContent).toContain('Do both');
    expect(container.textContent).toContain('Plan review');
    expect(container.textContent).toContain('Approved');
    expect(container.textContent).toContain('plan.md');
    expect(container.querySelector('.nara-tcard-toggle')?.getAttribute('aria-label')).toBe('Expand');
    expect(container.querySelector('pre')).toBeNull();
  });

  it('withholds Allow for unverified custom-market plugin installs and preserves IM source context', () => {
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-plugin-unverified',
        toolName: 'cindy.plugin.install',
        description: 'Feishu · Alice: Install helper\n\nInstall custom plugin',
        metadata: { imSourceDescription: 'Feishu · Alice: Install helper' },
        input: {
          ghost_id: 'custom-helper',
          version: '1.0.0',
          operation: 'install',
          origin: 'custom-market',
        },
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={vi.fn(async () => {})} />);

    expect(container.textContent).toContain('Feishu · Alice: Install helper');
    expect(container.textContent).toContain('verified repository');
    const buttons = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons.some((label) => label?.includes('Deny'))).toBe(true);
    expect(buttons.some((label) => label?.includes('Allow'))).toBe(false);
  });

  it('allows custom-market plugin installs when host provides a valid host/owner/repo source identity', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-plugin-verified',
        toolName: 'cindy.plugin.install',
        input: {
          ghost_id: 'custom-helper',
          version: '1.2.0',
          operation: 'install',
          origin: 'custom-market',
          source: {
            kind: 'git',
            repository: 'github.com/acme/plugins',
            ref: 'main',
            sourceId: '_abcDEF0123456789-xyzA',
          },
        },
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('github.com/acme/plugins (main)');
    const allowBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Allow'),
    );
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith(
      'perm-plugin-verified',
      expect.objectContaining({ kind: 'permission', behavior: 'allow' }),
    );
  });

  it('handles prototype-named and __proto__ question IDs safely across wizard steps when submitting and skipping', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'acp-proto-1',
        questions: [
          { id: '__proto__', question: 'Proto field?' },
          { id: 'constructor', question: 'Constructor name?' },
          { id: 'toString', question: 'Format?' },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    // Wizard renders one question at a time with 1/3 counter.
    expect(container.textContent).toContain('Proto field?');
    expect(container.textContent).not.toContain('Constructor name?');
    const q1Textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(q1Textarea).not.toBeNull();
    act(() => {
      setNativeInputValue(q1Textarea, 'proto-answer');
    });

    // Advance Q1 -> Q2, skip Q2 -> Q3, skip Q3 -> submits Q1 answer + skipped Q2/Q3.
    const nextBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Next'),
    ) as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    act(() => {
      nextBtn.click();
    });
    expect(container.textContent).toContain('Constructor name?');

    const skipQ2 = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Skip'),
    ) as HTMLButtonElement;
    act(() => {
      skipQ2.click();
    });
    expect(container.textContent).toContain('Format?');

    const skipQ3 = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Skip'),
    ) as HTMLButtonElement;
    await act(async () => {
      skipQ3.click();
    });
    expect(onResolve).toHaveBeenCalledTimes(1);
    const [, submittedDecision] = onResolve.mock.calls[0] as unknown as [
      string,
      { kind: string; answers: Record<string, string>; skippedKeys?: string[] },
    ];
    expect(submittedDecision.kind).toBe('ask_user_question');
    expect(Object.prototype.hasOwnProperty.call(submittedDecision.answers, '__proto__')).toBe(true);
    expect(submittedDecision.answers['__proto__']).toBe('proto-answer');
    expect(submittedDecision.skippedKeys).toEqual(['constructor', 'toString']);

    // Re-mounting a fresh request and skipping all 3 steps sends all prototype keys in skippedKeys.
    renderNode(
      <InteractionCard
        entry={{
          request: {
            kind: 'ask_user_question',
            requestId: 'acp-proto-2',
            questions: [
              { id: '__proto__', question: 'Proto field?' },
              { id: 'constructor', question: 'Constructor name?' },
              { id: 'toString', question: 'Format?' },
            ],
          },
        }}
        onResolve={onResolve}
      />,
    );
    for (let step = 0; step < 3; step += 1) {
      const skipBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Skip'),
      ) as HTMLButtonElement;
      await act(async () => {
        skipBtn.click();
      });
    }
    expect(onResolve).toHaveBeenLastCalledWith('acp-proto-2', {
      kind: 'ask_user_question',
      answers: {},
      skippedKeys: ['__proto__', 'constructor', 'toString'],
    });
  });

  it('steps through multi-question batches one at a time, lets users jump back and edit without auto-submitting, and requires explicit Submit on the last step', async () => {
    vi.useFakeTimers();
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'multi-step-1',
        questions: [
          {
            id: 'scope',
            header: 'Scope',
            question: 'Which layer should we update?',
            options: [{ label: 'Phase 1' }, { label: 'Phase 2' }],
          },
          {
            id: 'features',
            header: 'Features',
            question: 'Which checks to enable?',
            multiSelect: true,
            options: [{ label: 'Lint' }, { label: 'Tests' }],
          },
          {
            id: 'domain',
            header: 'Domain',
            question: 'How to handle staging domain?',
            options: [{ label: 'Mirror prod' }, { label: 'Keep current' }],
          },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} threadId="thread-1" onResolve={onResolve} />);

    // Step 1 visible; step 2/3 hidden.
    expect(container.textContent).toContain('Which layer should we update?');
    expect(container.textContent).not.toContain('Which checks to enable?');
    expect(container.querySelector('.nara-icard-step-counter')?.textContent).toBe('1/3');

    // Selecting single-select option on Q1 highlights immediately and advances after delay.
    const q1Radios = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    act(() => {
      q1Radios[0]!.click();
    });
    expect(q1Radios[0]!.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Which layer should we update?');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(container.textContent).toContain('Which checks to enable?');
    expect(container.querySelector('.nara-icard-step-counter')?.textContent).toBe('2/3');

    // Multi-select Q2: toggle both options and click Next.
    const q2Checks = [...container.querySelectorAll('[role="checkbox"]')] as HTMLButtonElement[];
    act(() => {
      q2Checks[0]!.click();
      q2Checks[1]!.click();
    });
    const nextBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Next'),
    ) as HTMLButtonElement;
    act(() => {
      nextBtn.click();
    });
    expect(container.textContent).toContain('How to handle staging domain?');

    // Final single-select Q3: clicking an option selects it WITHOUT auto-submitting.
    const q3Radios = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    act(() => {
      q3Radios[0]!.click();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onResolve).not.toHaveBeenCalled();
    expect(q3Radios[0]!.getAttribute('aria-checked')).toBe('true');

    // Jump back to Q1 via step segment tab and change answer: must NOT auto-submit.
    const stepTabs = [...container.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    expect(stepTabs).toHaveLength(3);
    act(() => {
      stepTabs[0]!.click();
    });
    expect(container.textContent).toContain('Which layer should we update?');
    const q1RadiosAgain = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    expect(q1RadiosAgain[0]!.getAttribute('aria-checked')).toBe('true');
    act(() => {
      q1RadiosAgain[1]!.click();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onResolve).not.toHaveBeenCalled();
    expect(q1RadiosAgain[1]!.getAttribute('aria-checked')).toBe('true');

    // Now click Submit right from Q1 (all questions addressed) and verify full payload.
    const submitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Submit'),
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    expect(onResolve).toHaveBeenCalledWith('multi-step-1', {
      kind: 'ask_user_question',
      answers: {
        scope: 'Phase 2',
        features: '["Lint","Tests"]',
        domain: 'Mirror prod',
      },
    });
  });

  it('strips textual Recommended markers into an icon-only UI cue while preserving raw option labels on submit', async () => {
    const rawRecLabel =
      '(Recommended) Phase 1 完整对齐（推荐）：域名迁移 + turn_started/stepIndex 预览校验 + Edge WS 预升级鉴权';
    const rawReasonLabel = 'Alt + 1..9（推荐，不占浏览器标签切换）';
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'rec-ui-1',
        questions: [
          {
            id: 'q-rec',
            question: 'Which approach?',
            options: [
              { label: rawRecLabel },
              { label: rawReasonLabel },
              { label: 'Plain option' },
            ],
          },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    const radios = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    expect(radios).toHaveLength(3);

    // First option: both "(Recommended)" and "（推荐）" stripped from text, icon badge + .is-recommended shown.
    expect(radios[0]!.classList.contains('is-recommended')).toBe(true);
    expect(radios[0]!.textContent).toContain('Phase 1 完整对齐：域名迁移');
    expect(radios[0]!.textContent).not.toContain('Recommended');
    expect(radios[0]!.textContent).not.toContain('推荐');
    expect(radios[0]!.querySelector('.nara-icard-rec-mark')?.getAttribute('aria-label')).toBe(
      'Recommended',
    );
    expect(radios[0]!.querySelector('.nara-icard-option-lead')?.textContent).toBe(
      'Phase 1 完整对齐',
    );

    // Second option: reason inside parentheses preserved, "推荐，" stripped.
    expect(radios[1]!.classList.contains('is-recommended')).toBe(true);
    expect(radios[1]!.textContent).toBe('Alt + 1..9（不占浏览器标签切换）');

    // Third option: not marked recommended.
    expect(radios[2]!.classList.contains('is-recommended')).toBe(false);
    expect(radios[2]!.querySelector('.nara-icard-rec-mark')).toBeNull();

    // Selecting and submitting the recommended option preserves the exact original raw label.
    act(() => {
      radios[0]!.click();
    });
    const submitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Submit'),
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    expect(onResolve).toHaveBeenCalledWith('rec-ui-1', {
      kind: 'ask_user_question',
      answers: { 'q-rec': rawRecLabel },
    });

    // Historical TranscriptAskUserCard strips "(Recommended)" / "（推荐）" ONLY when matching an offered option,
    // and preserves literal custom free-text answers verbatim.
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [
        {
          id: 'q-rec',
          question: 'Which approach?',
          options: [{ label: rawRecLabel }, { label: 'Plain option' }],
        },
        {
          id: 'q-custom',
          question: 'Release title?',
          options: [{ label: 'Default title' }],
        },
      ],
      answers: {
        'q-rec': rawRecLabel,
        'q-custom': 'Release Notes (Recommended)',
      },
    });
    renderNode(<TranscriptAskUserCard classification={classification} />);
    expect(container.textContent).toContain('Phase 1 完整对齐：域名迁移');
    expect(container.textContent).not.toContain('（推荐）');
    expect(container.textContent).toContain('Release Notes (Recommended)');

    // Edge cases in pure helpers: empty-after-strip fallback, inline code span preservation, URL guard.
    expect(parseRecommendedOption('(Recommended)')).toEqual({
      displayLabel: '(Recommended)',
      recommended: true,
    });
    expect(parseRecommendedOption('Keep `draft (Recommended).md`')).toEqual({
      displayLabel: 'Keep `draft (Recommended).md`',
      recommended: false,
    });
    expect(splitOptionLabelLead('https://example.com/very/long/path/that/exceeds/forty-four/chars')).toBeNull();
  });

  it('preserves multi-question draft across unmount/remount, keeps draft on failed submit, and supports keyboard selection + CollapsedInteractionBar', async () => {
    vi.useFakeTimers();
    let shouldFail = true;
    const onResolve = vi.fn(async () => {
      if (shouldFail) throw new Error('network');
    });
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'draft-persist-1',
        questions: [
          { id: 'q1', question: 'First?', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
          { id: 'q2', question: 'Second?', options: [{ label: 'Gamma' }, { label: 'Delta' }] },
        ],
      },
    };

    renderNode(<InteractionCard entry={entry} threadId="thread-draft" onResolve={onResolve} />);

    // Number key "1" selects first option and advances to Q2.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(container.textContent).toContain('Second?');

    // Unmount (e.g. collapsed into CollapsedInteractionBar) and check collapsed progress counter.
    const onExpand = vi.fn();
    renderNode(
      <CollapsedInteractionBar
        entry={entry}
        threadId="thread-draft"
        pendingCount={2}
        onExpand={onExpand}
      />,
    );
    expect(container.textContent).toContain('2/2');
    expect(container.textContent).toContain('Second?');
    expect(container.textContent).toContain('+1');
    act(() => {
      (container.querySelector('.nara-icard-mini') as HTMLButtonElement).click();
    });
    expect(onExpand).toHaveBeenCalledTimes(1);

    // Remount InteractionCard: restored at step 2 with Q1 still answered.
    renderNode(<InteractionCard entry={entry} threadId="thread-draft" onResolve={onResolve} />);
    expect(container.textContent).toContain('Second?');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    });

    // First submit fails: error shown and draft stays intact in store.
    const submitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Submit'),
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    expect(container.textContent).toContain('Could not send response');
    expect(askUserDraftStore.get('thread-draft', 'draft-persist-1')).not.toBeNull();

    // Retry succeeds: draft is cleared.
    shouldFail = false;
    await act(async () => {
      submitBtn.click();
    });
    expect(askUserDraftStore.get('thread-draft', 'draft-persist-1')).toBeNull();
  });

  it('scopes Cmd/Ctrl+Enter shortcuts to the focused card when Lead and Worker wizards are both mounted, preserves in-flight guard across remount, and keeps cleared draft after a failed final skip', async () => {
    const onLeadResolve = vi.fn(async () => {});
    const onWorkerResolve = vi.fn(async () => {});
    const leadEntry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'lead-ask-1',
        questions: [{ id: 'lq', question: 'Lead Q?', options: [{ label: 'Lead A' }] }],
      },
    };
    const workerEntry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'worker-ask-1',
        questions: [{ id: 'wq', question: 'Worker Q?', options: [{ label: 'Worker A' }] }],
      },
    };

    renderNode(
      <>
        <div className="nara-thread-panel">
          <InteractionCard entry={leadEntry} threadId="lead-1" onResolve={onLeadResolve} />
        </div>
        <div className="nara-orca-worker-pane">
          <InteractionCard entry={workerEntry} threadId="worker-1" onResolve={onWorkerResolve} />
        </div>
      </>,
    );

    const allRadios = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    act(() => {
      allRadios[0]!.click(); // select Lead A
      allRadios[1]!.click(); // select Worker A
      allRadios[1]!.focus(); // focus stays inside Worker card
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(onWorkerResolve).toHaveBeenCalledTimes(1);
    expect(onLeadResolve).not.toHaveBeenCalled();

    // In-flight guard survives unmount/remount while resolve promise is still pending.
    let settleSlow!: (err?: Error) => void;
    const onSlowResolve = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          settleSlow = (err?: Error) => (err ? reject(err) : resolve());
        }),
    );
    const slowEntry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'slow-skip-1',
        questions: [{ id: 'sq', question: 'Slow Q?', options: [{ label: 'Keep me' }] }],
      },
    };
    renderNode(<InteractionCard entry={slowEntry} threadId="thread-slow" onResolve={onSlowResolve} />);
    act(() => {
      (container.querySelector('[role="radio"]') as HTMLButtonElement).click();
    });
    // Now click Skip on the only question (clears selection and starts in-flight submit).
    const skipBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Skip'),
    ) as HTMLButtonElement;
    act(() => {
      skipBtn.click();
    });
    expect(onSlowResolve).toHaveBeenCalledTimes(1);

    // Unmount and remount before slow request finishes: button must stay disabled (submitting=true).
    renderNode(<div />);
    renderNode(<InteractionCard entry={slowEntry} threadId="thread-slow" onResolve={onSlowResolve} />);
    const skipBtnAfterRemount = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Skip'),
    ) as HTMLButtonElement;
    expect(skipBtnAfterRemount.disabled).toBe(true);

    // Reject the in-flight skip: error surfaces and previously cleared radio is NOT resurrected.
    await act(async () => {
      settleSlow(new Error('offline'));
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Could not send response');
    const radioAfterFail = container.querySelector('[role="radio"]') as HTMLButtonElement;
    expect(radioAfterFail.getAttribute('aria-checked')).toBe('false');
  });

  it('ignores Safari keyCode 229 IME Enter, respects external button focus, and persists PlanReview feedback drafts until sign-out clear', async () => {
    const onAskResolve = vi.fn(async () => {});
    const askEntry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'ime-focus-1',
        questions: [{ id: 'q1', question: 'Name?', options: [{ label: 'Alpha' }] }],
      },
    };
    renderNode(
      <>
        <header>
          <button type="button" data-testid="external-btn">
            Toolbar
          </button>
        </header>
        <InteractionCard entry={askEntry} threadId="t-ime" onResolve={onAskResolve} />
      </>,
    );

    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    act(() => {
      setNativeInputValue(input, 'Draft');
      input.focus();
    });
    // Safari IME confirmation reports keyCode 229 with isComposing === false: must NOT submit.
    await act(async () => {
      const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(imeEvent, 'keyCode', { value: 229 });
      input.dispatchEvent(imeEvent);
    });
    expect(onAskResolve).not.toHaveBeenCalled();

    // External toolbar button focused: Cmd+Enter must NOT submit the wizard.
    const extBtn = container.querySelector('[data-testid="external-btn"]') as HTMLButtonElement;
    act(() => {
      extBtn.focus();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(onAskResolve).not.toHaveBeenCalled();

    // PlanReview feedback draft survives unmount/remount and clears on sign-out clearAllInteractionDrafts().
    const planEntry: PendingInteractionEntry = {
      request: {
        kind: 'plan_review',
        requestId: 'plan-draft-1',
        plan: '# Plan\nStep 1',
      },
    };
    renderNode(<InteractionCard entry={planEntry} threadId="t-plan" onResolve={vi.fn(async () => {})} />);
    const reqChangesBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Request changes'),
    ) as HTMLButtonElement;
    act(() => {
      reqChangesBtn.click();
    });
    const planTextarea = container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      setNativeInputValue(planTextarea, 'Add rollback step');
    });

    // Unmount and remount: feedback and requestingChanges mode restored.
    renderNode(<div />);
    renderNode(<InteractionCard entry={planEntry} threadId="t-plan" onResolve={vi.fn(async () => {})} />);
    const restoredTextarea = container.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(restoredTextarea?.value).toBe('Add rollback step');
    expect(planReviewDraftStore.get('t-plan', 'plan-draft-1')?.feedback).toBe('Add rollback step');

    // Sign-out clears all drafts and submission state.
    clearAllInteractionDrafts();
    expect(planReviewDraftStore.get('t-plan', 'plan-draft-1')).toBeNull();
    expect(askUserDraftStore.get('t-ime', 'ime-focus-1')).toBeNull();
    expect(interactionSubmissionStore.get(interactionSubmissionStore.makeKey('t-ime', 'ime-focus-1')).submitting).toBe(false);

    // Cmd/Ctrl+Enter on Q1 of a 2-question wizard advances to Q2 instead of prematurely submitting,
    // and inert ancestors block keyboard shortcuts entirely.
    const onMultiResolve = vi.fn(async () => {});
    const twoQ: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'cmd-enter-guard-1',
        questions: [
          { id: 'a', question: 'Step one?', options: [{ label: 'One' }] },
          { id: 'b', question: 'Step two?', options: [{ label: 'Two' }] },
        ],
      },
    };
    renderNode(
      <div inert>
        <InteractionCard entry={twoQ} onResolve={onMultiResolve} />
      </div>,
    );
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect((container.querySelector('[role="radio"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('false');

    renderNode(<InteractionCard entry={twoQ} onResolve={onMultiResolve} />);
    const q1Input = container.querySelector('input[type="text"]') as HTMLInputElement;
    act(() => {
      setNativeInputValue(q1Input, 'Custom one');
      q1Input.focus();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(onMultiResolve).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Step two?');
  });

  it('renders image-only answered TranscriptAskUserCard as Answered without an Unanswered badge', () => {
    const singleClassification = classifyAskUserCard({
      status: 'answered',
      questions: [{ id: 'q1', question: 'Share a screenshot?' }],
      answers: {},
    });
    renderNode(
      <TranscriptAskUserCard
        classification={singleClassification}
        attachments={<div className="mock-image-attachment">shot.png</div>}
      />,
    );
    expect(container.querySelector('.nara-tcard-status')?.textContent).toBe('Answered');
    expect(container.querySelector('.nara-tcard-status')?.classList.contains('is-positive')).toBe(true);
    expect(container.textContent).not.toContain('Unanswered');
    expect(container.querySelector('.mock-image-attachment')?.textContent).toBe('shot.png');

    const multiClassification = classifyAskUserCard({
      status: 'answered',
      questions: [
        { id: 'q1', question: 'Mode?' },
        { id: 'q2', question: 'Reference image?' },
      ],
      answers: { q1: 'Dark' },
    });
    renderNode(
      <TranscriptAskUserCard
        classification={multiClassification}
        attachments={<div className="mock-image-attachment">ref.png</div>}
      />,
    );
    expect(container.querySelector('.nara-tcard-status')?.textContent).toBe('Answered');
    expect(container.textContent).toContain('Dark');
    expect(container.textContent).not.toContain('Unanswered');

    const desktopItems = buildTranscriptItems([
      {
        id: 'ask-desktop-img',
        role: 'ask_user',
        createdAt: 1_000,
        content: {
          requestId: 'req-desktop-img',
          status: 'answered',
          questions: [{ id: 'q1', question: 'Upload screenshot' }],
          answers: { q1: '' },
          images: [{ url: 'https://example.com/screen.png', name: 'screen.png' }],
        },
      },
    ]);
    const desktopAsk = desktopItems[0];
    expect(desktopAsk?.kind).toBe('ask_user');
    if (desktopAsk?.kind === 'ask_user') {
      renderNode(
        <TranscriptAskUserCard
          classification={desktopAsk.classification}
          attachments={<div className="mock-image-attachment">screen.png</div>}
        />,
      );
      expect(container.querySelector('.nara-tcard-status')?.textContent).toBe('Answered');
      expect(container.textContent).not.toContain('Skipped');
      expect(container.textContent).not.toContain('Unanswered');
    }

    const mixedSkipItems = buildTranscriptItems([
      {
        id: 'ask-mixed-skip',
        role: 'ask_user',
        createdAt: 1_000,
        content: {
          requestId: 'req-mixed-skip',
          status: 'answered',
          questions: [
            { id: 'q1', question: 'Optional notes' },
            { id: 'q2', question: 'Attach screenshot' },
          ],
          answers: { q1: '', q2: '' },
          images: [{ url: 'https://example.com/screen.png', name: 'screen.png' }],
        },
      },
    ]);
    const mixedAsk = mixedSkipItems[0];
    expect(mixedAsk?.kind).toBe('ask_user');
    if (mixedAsk?.kind === 'ask_user') {
      renderNode(
        <TranscriptAskUserCard
          classification={mixedAsk.classification}
          attachments={<div className="mock-image-attachment">screen.png</div>}
        />,
      );
      expect(container.querySelector('.nara-tcard-status')?.textContent).toBe('Answered');
      expect(container.textContent?.match(/Skipped/g)).toHaveLength(1);
      expect(container.textContent).not.toContain('Unanswered');
    }
  });

  it('updates same-requestId plugin_setup revisions in ThreadLiveStateStore instead of keeping revision 1', () => {
    const store = new ThreadLiveStateStore();
    store.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 'sess-1',
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 },
    });
    const updated = store.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 'sess-1',
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 2 },
    });
    expect(updated?.pendingInteractions).toHaveLength(1);
    expect(updated?.pendingInteractions[0]?.request?.revision).toBe(2);
  });
});
