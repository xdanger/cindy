// @vitest-environment jsdom
// Basis: Nara showed an assistant reply's `cindy-ui` block as a raw code block of JSON operations, because the whole reply went to Markdown. Replies now draw those blocks as answer components.
// Coverage gap: No Nara test rendered an assistant reply holding a component block; MarkdownProse.test only covers Markdown and user messages.
// Minimal failing input: An assistant row whose text holds a ```cindy-ui fence with one `create` line printed that line verbatim; a block still streaming its last line reported "could not be displayed"; a `send` button had no path to the thread.
// Tier: unit (jsdom; ThreadView's browser runtime imports need it)
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../api';
import { threadDraftSync } from '../draftSync';
import { I18nProvider } from '../i18n';
import { clearRichAnswerViewState, mergeRichAnswerViewState } from '../richAnswerHost';
import { buildTranscriptItems, type TranscriptItem } from '../transcriptModel';
import type { RawMessage, StreamingState, UnifiedThread } from '../types';
import { assistantPlainText, preloadRichAnswer } from './AssistantBody';
import { NaraLinkNavigationProvider } from './NaraLink';
import { ThreadView, TranscriptItemRow } from './ThreadView';

type Op = { id: string; kind: string; parent?: string; props?: Record<string, unknown> };

const lines = (ops: readonly Op[]): string[] =>
  ops.map((op, index) => JSON.stringify({ ...(index === 0 ? { version: 1 } : {}), seq: index + 1, op: 'create', ...op }));
const fence = (ops: readonly Op[]): string => `\`\`\`cindy-ui\n${lines(ops).join('\n')}\n\`\`\``;

const SEND_FORM: Op[] = [
  { id: 'where', kind: 'input', props: { label: 'Destination', default: 'the park' } },
  { id: 'go', kind: 'button', props: { label: 'Plan it', send: { op: 'concat', args: ['/plan a trip to ', { ref: 'where' }] } } },
];

const IDLE_STREAMING: StreamingState = { text: '', thinking: '', tools: [], segments: [], active: false };

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-1',
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Answer components',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

describe('Answer components in assistant replies', () => {
  // The component renderer is its own chunk; the app fetches it ahead of the first reply that
  // needs it, after which a block draws in the same render pass as its reply.
  beforeAll(() => preloadRichAnswer());

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    HTMLElement.prototype.scrollIntoView = () => {};
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    localStorage.clear();
    clearRichAnswerViewState();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderRow(item: TranscriptItem, opts: { streaming?: boolean } = {}): void {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <TranscriptItemRow
            item={item}
            executorId="dev-1"
            executorOnline
            workingDir="/work/cindy"
            sessionId="s-1"
            visible
            streaming={opts.streaming}
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
  }

  function renderThread(opts: {
    messages: RawMessage[];
    thread?: UnifiedThread;
    onSend: (...args: unknown[]) => Promise<void>;
  }): void {
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: { agents: [{ id: 'codex', name: 'Codex' }], providers: [], workdirs: ['/work/cindy'] },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={opts.thread ?? makeThread()}
            messages={opts.messages}
            streaming={IDLE_STREAMING}
            pendingInteractions={[]}
            inputProjection={{ pendingQueue: [], queuePaused: false, turnInProgress: false, error: null, errorRetryText: null }}
            inTurn={false}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={opts.onSend}
            onAbort={async () => undefined}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  const sendButton = (): HTMLButtonElement => {
    const button = container.querySelector<HTMLButtonElement>('.rich-answer-send > button');
    if (!button) throw new Error('send button not rendered');
    return button;
  };

  it('frames a draft with its title, folds it, and copies only the draft itself', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const draft = 'Hello **team**,\n\nSee you Friday.';
    const row = (text: string): TranscriptItem => ({ kind: 'assistant', key: 'm-draft', text });
    renderRow(row(`Here it is:\n\n\`\`\`cindy-draft title="Invite" width=narrow align=center\n${draft}\n\`\`\`\n\nShorter?`));

    const card = container.querySelector<HTMLElement>('.nara-draft')!;
    const [toggle, copy] = card.querySelectorAll('button');
    const body = card.querySelector<HTMLElement>('.nara-draft-body')!;
    expect(toggle!.textContent).toBe('Invite');
    expect(body.querySelector('strong')?.textContent).toBe('team');
    expect(card.querySelector<HTMLElement>('.nara-draft-text')!.style.textAlign).toBe('center');
    expect(container.textContent).not.toContain('cindy-draft');
    expect(container.textContent).toContain('Shorter?');

    act(() => toggle!.click());
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
    expect(body.hidden).toBe(true);
    await act(async () => {
      copy!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(draft);
    expect(copy!.title).toBe('Copied');
    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {
      copy!.click();
      await Promise.resolve();
    });
    expect(copy!.title).toBe('Couldn’t copy');
    expect(assistantPlainText(`\`\`\`cindy-draft title=Invite\n${draft}\n\`\`\``)).toBe(draft);
    expect(assistantPlainText('```cindy-draft Hello team, see you…')).toBe('Hello team, see you…');
    expect(assistantPlainText('```cindy-ui\n{"version":1,"seq":1,"op":"cre')).toBe('');

    renderRow(row(`\`\`\`cindy-draft\nStill writing\n\`\`\`\n\n${fence([{ id: 'n', kind: 'stat', props: { label: 'Words', value: 2 } }])}`));
    expect(container.querySelector('.nara-draft-toggle')?.textContent).toBe('Draft');
    expect(container.querySelector('.rich-answer-stat output')?.textContent).toBe('2');

    const growing = '```cindy-draft title=Note\nStill wri';
    renderRow(row(growing), { streaming: true });
    expect(container.querySelector('.nara-draft-body')?.textContent).toContain('Still wri');
    act(() => container.querySelector<HTMLButtonElement>('.nara-draft-toggle')!.click());
    renderRow(row(`${growing}ting\n\`\`\`\n\n${fence([{ id: 'n', kind: 'stat', props: { label: 'Words', value: 2 } }])}`), { streaming: true });
    expect(container.querySelector('.rich-answer-stat')).not.toBeNull();
    expect(container.querySelector('.nara-draft-toggle')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('draws a finished block as components between its Markdown, and copies it as readable text', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const text = [
      'Here is **the summary**.',
      fence([
        { id: 'title', kind: 'heading', props: { text: 'Frame time' } },
        { id: 'fps', kind: 'stat', props: { label: 'Per frame', value: 3.99, suffix: ' ms', style: { width: 800, maxWidth: 800 } } },
        { id: 'shot', kind: 'image', props: { src: '/work/cindy/out/shot 1.png', alt: 'Night scene' } },
      ]),
      'Anything else?',
    ].join('\n\n');
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <TranscriptItemRow
            item={{ kind: 'assistant', key: 'm-done', text }}
            executorId="dev-1"
            executorOnline
            workingDir="/work/cindy"
            sessionId="s-1"
            visible
            showActionBar
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.rich-answer-heading')?.textContent).toBe('Frame time');
    expect(container.querySelector('.rich-answer-stat output')?.textContent).toBe('3.99 ms');
    // A width the answer fixes in pixels never exceeds the column it is read in.
    expect(container.querySelector('.rich-answer-stat')?.getAttribute('style')).toContain('max-width: min(800px, 100%)');
    expect(container.querySelector('strong')?.textContent).toBe('the summary');
    expect(container.textContent).toContain('Anything else?');
    expect(container.textContent).not.toContain('"op"');
    expect(container.querySelector('.nara-code-block')).toBeNull();
    // A file on the device goes through Nara's device image loader, never straight into <img src>.
    expect(container.querySelector('.rich-answer-media .nara-md-image-slot')).not.toBeNull();
    expect(container.querySelector('img[src^="/work"]')).toBeNull();

    const copy = container.querySelector<HTMLButtonElement>('.nara-msg-action-bar button, .nara-msg-actions button');
    await act(async () => {
      copy?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0];
    expect(copied).toContain('Frame time');
    expect(copied).toContain('Per frame: 3.99 ms');
    expect(copied).not.toContain('"op"');
  });

  it('keeps a block that is still streaming its last line quiet until the reply completes', () => {
    const [first, second] = lines(SEND_FORM);
    const partial = `Pick a place:\n\n\`\`\`cindy-ui\n${first}\n${second!.slice(0, 40)}`;
    renderRow({ kind: 'assistant', key: 'm-live', text: partial }, { streaming: true });

    expect(container.querySelector('input.rich-answer-input')).not.toBeNull();
    expect(container.textContent).not.toContain('could not be displayed');
    expect(container.textContent).not.toContain('"op"');
    expect(container.querySelector('.rich-answer-send')).toBeNull();

    const whole = `Pick a place:\n\n\`\`\`cindy-ui\n${first}\n${second}\n\`\`\``;
    renderRow({ kind: 'assistant', key: 'm-live', text: whole }, { streaming: true });
    expect(sendButton().textContent).toBe('Plan it');
    // Outside a thread there is nowhere to send to, so the button cannot be pressed.
    expect(sendButton().disabled).toBe(true);
  });

  it('settles a table once a block follows it, while the reply is still being written', () => {
    const table = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n';
    const growing = () => container.querySelector('.nara-table-frame')?.classList.contains('is-growing');
    renderRow({ kind: 'assistant', key: 'm-live', text: table }, { streaming: true });
    expect(growing()).toBe(true);
    renderRow({ kind: 'assistant', key: 'm-live', text: `${table}${fence(SEND_FORM)}` }, { streaming: true });
    expect(growing()).toBe(false);
  });

  it('sends the button text literally through the thread, once, without touching the draft', async () => {
    threadDraftSync.updateDraft('user-1', 'dev-1::s-1', { text: 'half-written', attachments: [], stashedDrafts: [] }, { immediatePersist: true });
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    onSend.mockRejectedValueOnce(new Error('link dropped'));
    renderThread({ messages: [{ id: 'm-send', role: 'assistant', content: fence(SEND_FORM), createdAt: 1_500 }], onSend });
    await settle();

    const field = container.querySelector<HTMLInputElement>('input.rich-answer-input')!;
    expect(field.value).toBe('the park');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'the museum');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('.rich-answer-send-preview')?.textContent).toBe('/plan a trip to the museum');

    await act(async () => sendButton().click());
    await settle();
    expect(container.querySelector('.rich-answer-send [role="alert"]')?.textContent).toContain('was not submitted');
    expect(sendButton().disabled).toBe(false);

    // Leaving the thread and coming back must not forget the attempt: the device may have
    // taken the message even though its reply was lost.
    act(() => root.unmount());
    root = createRoot(container);
    renderThread({ messages: [{ id: 'm-send', role: 'assistant', content: fence(SEND_FORM), createdAt: 1_500 }], onSend });
    await settle();
    expect(container.querySelector<HTMLInputElement>('input.rich-answer-input')!.value).toBe('the museum');

    await act(async () => sendButton().click());
    await settle();
    expect(sendButton().textContent).toBe('Submitted');
    expect(sendButton().disabled).toBe(true);
    await act(async () => sendButton().click());
    await settle();

    expect(onSend).toHaveBeenCalledTimes(2);
    const [failed, accepted] = onSend.mock.calls as [unknown[], unknown[]];
    // Literal text with no attachments. The empty range list tells the device that the leading
    // slash is not a command; left out, the device would treat the text as one.
    expect(accepted.slice(0, 3)).toEqual(['/plan a trip to the museum', 'send', undefined]);
    expect(accepted[3]).toEqual({ clientId: expect.any(String), slashCommandRanges: [] });
    // The retry reuses the failed attempt's id so the device accepts the text at most once.
    expect((accepted[3] as { clientId: string }).clientId).toBe((failed[3] as { clientId: string }).clientId);
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('half-written');
  });

  it('saves nothing for a send that finishes after sign-out', async () => {
    let finish: () => void = () => undefined;
    const onSend = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderThread({ messages: [{ id: 'm-signout', role: 'assistant', content: fence(SEND_FORM), createdAt: 1_500 }], onSend });
    await settle();
    await act(async () => sendButton().click());
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);

    clearRichAnswerViewState();
    await act(async () => finish());
    await settle();
    // The receipt would hold the previous account's message text.
    expect(localStorage.getItem('nara_rich_answer_view_state_v1') ?? '').not.toContain('the park');
    expect(sendButton().textContent).not.toBe('Submitted');
  });

  it('does not send again what another tab of this browser already sent from the same button', async () => {
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    const messages: RawMessage[] = [{ id: 'm-tabs', role: 'assistant', content: fence(SEND_FORM), createdAt: 1_500 }];
    renderThread({ messages, onSend });
    await settle();
    await act(async () => sendButton().click());
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    const savedByOtherTab = localStorage.getItem('nara_rich_answer_view_state_v1')!;

    // This tab had the reply open before the other tab sent: its own state knows nothing of it.
    act(() => root.unmount());
    clearRichAnswerViewState();
    root = createRoot(container);
    renderThread({ messages, onSend });
    await settle();
    localStorage.setItem('nara_rich_answer_view_state_v1', savedByOtherTab);
    expect(sendButton().disabled).toBe(false);

    await act(async () => sendButton().click());
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(sendButton().textContent).toBe('Submitted');
  });

  it('gives two buttons that send the same text their own delivery ids', async () => {
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    const twins: Op[] = [
      { id: 'a', kind: 'button', props: { label: 'Yes', send: 'Go ahead' } },
      { id: 'b', kind: 'button', props: { label: 'Yes, really', send: 'Go ahead' } },
    ];
    renderThread({ messages: [{ id: 'm-twins', role: 'assistant', content: fence(twins), createdAt: 1_500 }], onSend });
    await settle();
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('.rich-answer-send > button')];
    await act(async () => buttons[0]!.click());
    await act(async () => buttons[1]!.click());
    await settle();
    expect(onSend).toHaveBeenCalledTimes(2);
    const ids = onSend.mock.calls.map((call) => (call[3] as { clientId: string }).clientId);
    // The device drops a repeated id, so a shared one would lose the second message.
    expect(new Set(ids).size).toBe(2);
  });

  it.each([
    { name: 'saved as plain text', content: (text: string): unknown => text },
    { name: 'saved as a list of content blocks', content: (text: string): unknown => [{ type: 'text', text }] },
  ])('carries entries from a live reply to its saved row ($name), and not into the next live reply', async ({ content }) => {
    const text = fence(SEND_FORM);
    const typeInto = async (value: string) => {
      const field = container.querySelector<HTMLInputElement>('input.rich-answer-input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const shown = () => container.querySelector<HTMLInputElement>('input.rich-answer-input')!.value;
    const live = (persistId: string | null, startedAt: number) =>
      buildTranscriptItems(
        [],
        { text: '', thinking: '', tools: [], timeline: [{ kind: 'text', key: 'live-text-1', text, persistId, atMs: startedAt }] },
        true,
      ).find((item) => item.kind === 'assistant')!;

    renderRow(live('persist-9', 10));
    await typeInto('the harbour');
    // The device saved the reply. It announced the live reply by the client id; the saved row
    // is keyed by the database id, which is a different string.
    const saved = buildTranscriptItems([{ id: 'db-7', clientId: 'persist-9', role: 'assistant', content: content(text) }], null).find(
      (item) => item.kind === 'assistant',
    )!;
    expect(saved.key).not.toBe('persist-9');
    renderRow(saved);
    expect(shown()).toBe('the harbour');

    // A reply whose id the device has not announced yet is told apart by when it started.
    renderRow(live(null, 20));
    await typeInto('the hills');
    renderRow(live(null, 30));
    expect(shown()).toBe('the park');
  });

  it('draws a deep chain of single-child tabs once per level', () => {
    // Drawing each child both before and inside the tabs branch doubled the work per level:
    // 30 levels meant about a billion draws and a frozen thread.
    const depth = 30;
    const chain: Op[] = Array.from({ length: depth }, (_, level) => ({
      id: `t${level}`,
      kind: 'tabs',
      ...(level > 0 ? { parent: `t${level - 1}` } : {}),
      props: { label: `L${level}` },
    }));
    chain.push({ id: 'leaf', kind: 'text', parent: `t${depth - 1}`, props: { text: 'bottom of the chain' } });
    renderRow({ kind: 'assistant', key: 'm-deep', text: fence(chain) });
    expect(container.querySelectorAll('.rich-answer-text')).toHaveLength(1);
    expect(container.querySelector('.rich-answer-text')?.textContent).toBe('bottom of the chain');
  });

  it.each([
    {
      name: 'a tab that changed nothing leaves another tab\'s newer entry alone',
      stored: [['a', { v: 'newer' }], ['b', { v: 2 }]],
      seen: [['a', { v: 'old' }]],
      next: [['a', { v: 'old' }]],
      expected: null,
    },
    {
      name: 'only the entry this tab changed is written over the stored snapshot',
      stored: [['a', { v: 'newer' }], ['b', { v: 2 }]],
      seen: [['a', { v: 'old' }], ['c', { v: 1 }]],
      next: [['a', { v: 'old' }], ['c', { v: 5 }]],
      expected: [['a', { v: 'newer' }], ['b', { v: 2 }], ['c', { v: 5 }]],
    },
    {
      name: 'two tabs filling in different fields of one form both keep theirs',
      stored: [['a', { where: 'the museum', note: 'old' }]],
      seen: [['a', { where: 'the park', note: 'old' }]],
      next: [['a', { where: 'the park', note: 'slowly' }]],
      expected: [['a', { where: 'the museum', note: 'slowly' }]],
    },
  ])('saves view state across browser tabs: $name', ({ stored, seen, next, expected }) => {
    const snapshot = (entries: unknown) => JSON.stringify({ version: 1, entries });
    const merged = mergeRichAnswerViewState(snapshot(stored), snapshot(seen), snapshot(next));
    expect(merged === null ? null : JSON.parse(merged).entries).toEqual(expected);
  });

  const CALL_FORM: Op[] = [
    { id: 'run', kind: 'button', props: { label: 'Sample frames', call: { plugin: 'profiler', tool: 'capture', args: { scene: 'camp' } }, result: 'sample', once: true } },
    { id: 'rows', kind: 'table', props: { columns: [{ key: 'name', label: 'Frame' }, { key: 'ms', label: 'ms' }], rows: { ref: 'sample.frames' } } },
  ];
  const callButton = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>('.rich-answer-send > button')!;

  it('runs a plugin button on the device that owns the thread and shows what comes back', async () => {
    const call = vi.spyOn(api, 'callAnswerPlugin').mockResolvedValue({ ok: true, result: { frames: [{ name: 'camp 01', ms: 4.31 }] } });
    renderThread({ messages: [{ id: 'm-call', role: 'assistant', content: fence(CALL_FORM), createdAt: 1_500 }], onSend: async () => undefined });
    await settle();
    // Nothing is called, and the part that shows the result stays out, until the viewer clicks.
    expect(call).not.toHaveBeenCalled();
    expect(container.querySelector('.rich-answer-table')).toBeNull();

    await act(async () => callButton().click());
    await settle();
    expect(call).toHaveBeenCalledTimes(1);
    // The button's identity rides along, so the same press from two tabs is one call.
    expect(call).toHaveBeenCalledWith('dev-1::s-1', { plugin: 'profiler', tool: 'capture', args: { scene: 'camp' } }, expect.stringContaining(':call:run'));
    expect(container.querySelector('.rich-answer-table td')?.textContent).toBe('camp 01');
    // `once`: an accepted call cannot be clicked a second time.
    expect(callButton().textContent).toBe('Submitted');
    expect(callButton().disabled).toBe(true);
  });

  it('shows the latest outcome of a button that may run again, not an earlier success', async () => {
    const again: Op[] = [{ id: 'run', kind: 'button', props: { label: 'Refresh', call: { plugin: 'profiler', tool: 'capture', args: {} }, result: 'sample' } }];
    const call = vi.spyOn(api, 'callAnswerPlugin').mockResolvedValueOnce({ ok: true, result: { frames: [] } });
    call.mockResolvedValueOnce({ ok: false, message: '', unconfirmed: true });
    renderThread({ messages: [{ id: 'm-call-again', role: 'assistant', content: fence(again), createdAt: 1_500 }], onSend: async () => undefined });
    await settle();
    await act(async () => callButton().click());
    await settle();
    expect(container.querySelector('.rich-answer-send [role="alert"]')).toBeNull();
    await act(async () => callButton().click());
    await settle();
    expect(call).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.rich-answer-send [role="alert"]')?.textContent).toContain('Check whether it went through');
  });

  it('treats a once button as spent when another tab completed it, even after failing here', async () => {
    const call = vi.spyOn(api, 'callAnswerPlugin').mockResolvedValue({ ok: true, result: { frames: [] } });
    const messages: RawMessage[] = [{ id: 'm-call-tabs', role: 'assistant', content: fence(CALL_FORM), createdAt: 1_500 }];
    renderThread({ messages, onSend: async () => undefined });
    await settle();
    await act(async () => callButton().click());
    await settle();
    const savedByOtherTab = localStorage.getItem('nara_rich_answer_view_state_v1')!;

    // This tab opened the reply earlier, and its own attempt failed.
    act(() => root.unmount());
    clearRichAnswerViewState();
    root = createRoot(container);
    call.mockReset();
    call.mockRejectedValueOnce(new Error('[LINK_NOT_OPEN] link closed'));
    renderThread({ messages, onSend: async () => undefined });
    await settle();
    await act(async () => callButton().click());
    await settle();
    expect(container.querySelector('.rich-answer-send [role="alert"]')).not.toBeNull();

    // Meanwhile the other tab's call went through.
    localStorage.setItem('nara_rich_answer_view_state_v1', savedByOtherTab);
    await act(async () => callButton().click());
    await settle();
    expect(call).toHaveBeenCalledTimes(1);
    expect(callButton().textContent).toBe('Submitted');
    expect(container.querySelector('.rich-answer-send [role="alert"]')).toBeNull();
  });

  it.each([
    {
      name: 'an older device that does not know the call asks for an update',
      thread: {},
      failure: Object.assign(new Error('[CHANNEL_NOT_ALLOWED] channel not allowed'), { code: 'CHANNEL_NOT_ALLOWED' }),
      clickable: true,
      notice: 'Update Cindy on the computer',
    },
    {
      name: 'a call that never left leaves the entries and invites a retry',
      thread: {},
      failure: new Error('[LINK_NOT_OPEN] link closed'),
      clickable: true,
      notice: "Didn't go through",
    },
    {
      name: 'a call whose answer was lost asks to check before retrying',
      thread: {},
      failure: null,
      unconfirmed: true,
      clickable: true,
      notice: 'Check whether it went through',
    },
    {
      name: 'a thread the device runs over SSH does not offer the call',
      thread: { remoteHostId: 'host-1' },
      failure: null,
      clickable: false,
      notice: null,
    },
  ])('plugin button: $name', async ({ thread, failure, unconfirmed, clickable, notice }) => {
    const call = vi.spyOn(api, 'callAnswerPlugin');
    if (failure) call.mockRejectedValue(failure);
    if (unconfirmed) call.mockResolvedValue({ ok: false, message: '', unconfirmed: true });
    renderThread({
      thread: makeThread(thread),
      messages: [{ id: `m-call-${clickable}-${notice}`, role: 'assistant', content: fence(CALL_FORM), createdAt: 1_500 }],
      onSend: async () => undefined,
    });
    await settle();
    expect(callButton().disabled).toBe(!clickable);
    await act(async () => callButton().click());
    await settle();
    // One click is at most one call: a failure is shown, never retried on its own.
    expect(call).toHaveBeenCalledTimes(clickable ? 1 : 0);
    const alert = container.querySelector('.rich-answer-send [role="alert"]');
    if (notice) expect(alert?.textContent).toContain(notice);
    else expect(alert).toBeNull();
  });

  it.each([
    { name: 'a formula is typeset once its library has loaded', text: 'a^2 + b^2 = c^2', typeset: true },
    { name: 'a formula that cannot be typeset keeps its source', text: '\\frac{1}{', typeset: false },
  ])('formulas: $name', async ({ text, typeset }) => {
    renderRow({ kind: 'assistant', key: `m-math-${typeset}`, text: fence([{ id: 'f', kind: 'math', props: { text } }]) });
    // Until the library arrives the source is what shows, never an empty block.
    expect(container.querySelector('.rich-answer-part-source')?.textContent).toBe(text);
    // The library is a separate chunk: once it has loaded, the component's own load settles
    // within a few microtasks.
    await act(async () => {
      await Promise.all([import('katex'), import('katex/dist/katex.min.css')]);
    });
    await settle();
    expect(container.querySelector('.rich-answer-math .katex') !== null).toBe(typeset);
    expect(container.querySelector('.rich-answer-part-source') === null).toBe(typeset);
  });

  it('fetches a video on the device only when play is pressed, then plays it in place', async () => {
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({ url: 'blob:clip', mimeType: 'video/mp4', size: 10 });
    renderRow({ kind: 'assistant', key: 'm-video', text: fence([{ id: 'v', kind: 'video', props: { src: '/work/cindy/out/clip.mp4', alt: 'Night run' } }]) });
    const play = container.querySelector<HTMLButtonElement>('.rich-answer-device-media')!;
    expect(play.textContent).toBe('Night run');
    expect(fetchMedia).not.toHaveBeenCalled();
    await act(async () => play.click());
    await settle();
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(fetchMedia.mock.calls[0]![0]).toBe('dev-1');
    expect(fetchMedia.mock.calls[0]![2]).toMatchObject({ thumbnail: false });
    expect(container.querySelector('video')?.getAttribute('src')).toBe('blob:clip');
    // Bytes the browser cannot decode still leave the viewer a download.
    await act(async () => container.querySelector('video')!.dispatchEvent(new Event('error')));
    expect(container.querySelector('video')).toBeNull();
    expect(container.querySelector('.nara-msg-attach-chip')).not.toBeNull();
  });

  it('opens a part marked expand over the window and closes it with Escape', async () => {
    const ops: Op[] = [
      { id: 'box', kind: 'stack', props: { label: 'Report', expand: true, style: { maxWidth: 400, flexGrow: 3, padding: 12 } } },
      { id: 't', kind: 'table', parent: 'box', props: { label: 'Scenes', expand: true, style: { flexGrow: 2 }, columns: [{ key: 'scene', label: 'Scene' }], rows: [{ scene: 'Bridge' }] } },
    ];
    renderRow({ kind: 'assistant', key: 'm-expand', text: fence(ops) });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // The wrapper that carries the button is what the parent layout sees, so how the part sits
    // in its parent moves there; how it looks inside stays on the part.
    const wrapper = container.querySelector('.rich-answer-expandable')!;
    expect(wrapper.getAttribute('style')).toContain('max-width: min(400px, 100%)');
    expect(wrapper.getAttribute('style')).toContain('flex-grow: 3');
    expect(wrapper.querySelector('.rich-answer-stack')?.getAttribute('style')).toContain('padding: 12px');

    // The container's own button comes after its content, the nested table's button included.
    const buttons = container.querySelectorAll<HTMLButtonElement>('.rich-answer-expand');
    expect(buttons).toHaveLength(2);
    await act(async () => buttons[1]!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('.rich-answer-table td')?.textContent).toBe('Bridge');
    // One full view at a time: the table inside does not offer another one, yet keeps its
    // place in the layout.
    expect(dialog.querySelector('.rich-answer-expand')).toBeNull();
    expect(dialog.querySelector('.rich-answer-expandable')?.getAttribute('style')).toContain('flex-grow: 2');
    // A click outside the panel does not dismiss it; only Close or Escape do.
    await act(async () => dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('fetches a device image for annotation once, shared with its full view', async () => {
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({ url: 'blob:shot', mimeType: 'image/png', size: 10 });
    const marks: Op = { id: 'marks', kind: 'annotate', props: { label: 'Shot', src: '/work/cindy/out/shot.png', expand: true, style: { maxWidth: 320, padding: 8 } } };
    renderRow({ kind: 'assistant', key: 'm-annotate-device', text: fence([marks]) });
    await settle();
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    // The full image, for placing marks while zoomed in.
    expect(fetchMedia.mock.calls[0]![2]).toMatchObject({ thumbnail: false });
    expect(container.querySelector('.rich-annotate-image img')?.getAttribute('src')).toBe('blob:shot');
    // The canvas takes no style itself; its shell carries the node's.
    expect(container.querySelector('.rich-answer-content')?.getAttribute('style')).toContain('padding: 8px');

    await act(async () => container.querySelector<HTMLButtonElement>('.rich-answer-expand')!.click());
    await settle();
    expect(document.querySelector('[role="dialog"] .rich-annotate-image img')?.getAttribute('src')).toBe('blob:shot');
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  });

  it('starts a fresh canvas when an annotation image that failed is replaced', async () => {
    const withSrc = (src: string) => fence([{ id: 'marks', kind: 'annotate', props: { src, alt: 'Shot' } }]);
    renderRow({ kind: 'assistant', key: 'm-annotate-src', text: withSrc('https://example.com/missing.png') });
    await act(async () => container.querySelector('.rich-annotate-image img')!.dispatchEvent(new Event('error')));
    expect(container.querySelector('.rich-annotate')).toBeNull();
    expect(container.textContent).toContain("This image isn't available");
    renderRow({ kind: 'assistant', key: 'm-annotate-src', text: withSrc('https://example.com/shot.png') });
    expect(container.querySelector('.rich-annotate-image img')?.getAttribute('src')).toBe('https://example.com/shot.png');
  });

  it('turns a click on an annotated image into a numbered mark the answer can send', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON() {} } as DOMRect);
    renderRow({
      kind: 'assistant',
      key: 'm-annotate',
      text: fence([
        { id: 'marks', kind: 'annotate', props: { src: 'https://example.com/shot.png', alt: 'Shot', tools: ['point'] } },
        { id: 'go', kind: 'button', props: { label: 'Apply', send: { op: 'json', args: [{ ref: 'marks' }] } } },
      ]),
    });
    await act(async () => container.querySelector('.rich-annotate-image img')!.dispatchEvent(new Event('load')));
    // A press beside the picture is not a mark on its edge.
    await act(async () => {
      container.querySelector('.rich-annotate-stage')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 260, clientY: 25 }));
    });
    expect(container.querySelector('.rich-annotate-label')).toBeNull();
    await act(async () => {
      container.querySelector('.rich-annotate-stage')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 25 }));
    });
    expect(container.querySelector('.rich-annotate-label')?.textContent).toBe('A1');
    // Positions are fractions of the image, so they mean the same at any zoom or screen size.
    expect(container.querySelector('.rich-answer-send-preview')?.textContent).toBe('[{"id":"A1","type":"point","x":0.25,"y":0.25}]');
  });

  it('disables the send button while the device that owns the thread is offline', async () => {
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    renderThread({
      thread: makeThread({ executorOnline: false }),
      messages: [{ id: 'm-offline', role: 'assistant', content: fence(SEND_FORM), createdAt: 1_500 }],
      onSend,
    });
    await settle();
    expect(sendButton().disabled).toBe(true);
    await act(async () => sendButton().click());
    expect(onSend).not.toHaveBeenCalled();
  });

  // Test value:
  // - Production entry & observable result: `RichAnswer` table links and `open` action buttons navigate same-origin Nara URLs in-app via `NaraLinkNavigationProvider` instead of calling `window.open(..., '_blank')` or rendering `target="_blank"`.
  // - Bug basis: Clicking a same-origin Nara link inside a rich answer popped open a new window/tab.
  // - Coverage gap: No existing `AssistantBody.test.tsx` test exercised internal vs external URLs in rich answer tables or `open` buttons.
  // - Minimal failing input: A `cindy-ui` button with `open: "${window.location.origin}/threads/dev-1/s-2"` and a table link pointing to the same URL.
  // - Tier: unit
  it('routes same-origin Nara links in rich answer tables and open buttons in-app without window.open', async () => {
    const origin = window.location.origin;
    const internalUrl = `${origin}/threads/dev-1/s-2`;
    const externalUrl = 'https://example.com/report';
    const onNavigate = vi.fn();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const ops: Op[] = [
      { id: 'btn-in', kind: 'button', props: { label: 'Open thread', open: internalUrl } },
      { id: 'btn-rel', kind: 'button', props: { label: 'Open settings', open: '/settings/general' } },
      { id: 'btn-unsafe', kind: 'button', props: { label: 'Blocked file', open: '/etc/hosts' } },
      { id: 'btn-out', kind: 'button', props: { label: 'Open docs', open: externalUrl } },
      {
        id: 'tbl',
        kind: 'table',
        props: {
          columns: [{ key: 'title', label: 'Title', link: 'url' }],
          rows: [
            { title: 'Internal', url: internalUrl },
            { title: 'Relative', url: '/settings/shortcuts' },
            { title: 'External', url: externalUrl },
          ],
        },
      },
    ];

    act(() => {
      root.render(
        <I18nProvider>
          <NaraLinkNavigationProvider onNavigate={onNavigate}>
            <TranscriptItemRow
              item={{ kind: 'assistant', key: 'm-rich-links', text: fence(ops) }}
              executorId="dev-1"
              executorOnline
              visible
              onPreviewImage={() => {}}
            />
          </NaraLinkNavigationProvider>
        </I18nProvider>,
      );
    });
    await settle();

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a.rich-answer-link'));
    expect(links).toHaveLength(3);
    expect(links[0]!.getAttribute('target')).toBeNull();
    expect(links[1]!.getAttribute('target')).toBeNull();
    expect(links[2]!.getAttribute('target')).toBe('_blank');

    await act(async () => {
      links[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const internalBtn = buttons.find((b) => b.textContent?.includes('Open thread'))!;
    const relBtn = buttons.find((b) => b.textContent?.includes('Open settings'))!;
    const unsafeBtn = buttons.find((b) => b.textContent?.includes('Blocked file'))!;
    const externalBtn = buttons.find((b) => b.textContent?.includes('Open docs'))!;
    expect(internalBtn).toBeDefined();
    expect(relBtn.disabled).toBe(false);
    expect(unsafeBtn.disabled).toBe(true);
    expect(externalBtn).toBeDefined();

    await act(async () => internalBtn.click());
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onNavigate).toHaveBeenLastCalledWith({
      route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::s-2' },
      hash: '',
      href: '/threads/dev-1/s-2',
    });
    await act(async () => relBtn.click());
    expect(onNavigate).toHaveBeenCalledTimes(3);
    expect(onNavigate).toHaveBeenLastCalledWith({
      route: { kind: 'settings', section: 'general' },
      hash: '',
      href: '/settings/general',
    });
    expect(openSpy).not.toHaveBeenCalled();

    await act(async () => externalBtn.click());
    expect(openSpy).toHaveBeenCalledWith(externalUrl, '_blank', 'noopener,noreferrer');
  });

  it('lets model-authored buttons wrap long labels while host icon buttons stay as they are', () => {
    const ops: Op[] = [
      { id: 'grid', kind: 'grid', props: { columns: 3, expand: true } },
      { id: 'opt-send', kind: 'button', parent: 'grid', props: { label: 'A long option label that must wrap inside its column', send: 'Pick plan one' } },
      { id: 'opt-call', kind: 'button', parent: 'grid', props: { label: 'Fetch long test data from a plugin', call: { plugin: 'demo', tool: 'run', args: {} } } },
      { id: 'opt-open', kind: 'button', parent: 'grid', props: { label: 'Open the external reference document', open: 'https://example.com/doc' } },
      { id: 'opt-set', kind: 'button', props: { label: 'Switch a local option', set: { mode: 'a' } } },
      { id: 'opt-form', kind: 'form', props: { label: 'Submit the local form' } },
      { id: 'tabs', kind: 'tabs' },
      { id: 'tab-a', kind: 'stack', parent: 'tabs', props: { label: 'A fairly long tab title' } },
      { id: 'tbl', kind: 'table', props: { bind: 'rows', addLabel: 'Add another row', columns: [{ key: 'name', label: 'Name', input: 'text' }], default: [{ name: 'A' }] } },
    ];
    renderRow({ kind: 'assistant', key: 'm-wrap', text: fence(ops) });
    const byText = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes(text));
    for (const label of [
      'A long option label that must wrap inside its column',
      'Fetch long test data from a plugin',
      'Open the external reference document',
      'Switch a local option',
      'Submit the local form',
      'A fairly long tab title',
      'Add another row',
    ]) {
      expect(byText(label)?.classList.contains('rich-answer-button'), label).toBe(true);
    }
    expect(byText('Open the external reference document')?.querySelector('.rich-answer-button-label')?.textContent).toBe('Open the external reference document');
    expect(byText('Add another row')?.querySelector('.rich-answer-button-label')?.textContent).toBe('Add another row');
    expect(container.querySelector('.rich-answer-expand')?.classList.contains('rich-answer-button')).toBe(false);
    expect(container.querySelector('.rich-answer-table-action button')?.classList.contains('rich-answer-button')).toBe(false);
    expect(container.querySelector('[data-rich-node="grid"]')?.hasAttribute('data-choice-layout')).toBe(false);
  });

  it.each([
    { name: 'a row of replies flows by width', kind: 'row', layout: {}, expected: 'flow' },
    { name: 'a column grid of replies flows by width', kind: 'grid', layout: { columns: 2 }, expected: 'flow' },
    { name: 'a weighted grid keeps fixed columns', kind: 'grid', layout: { weights: [1, 2] }, expected: 'fixed' },
    { name: 'an aside grid keeps fixed columns', kind: 'grid', layout: { layout: 'aside' }, expected: 'fixed' },
  ])('lays out grouped replies as choices: $name', ({ kind, layout, expected }) => {
    const ops: Op[] = [
      { id: 'pick', kind, props: layout },
      { id: 'a', kind: 'button', parent: 'pick', props: { label: 'useLocalCache', send: 'Use the local cache for builds' } },
      { id: 'b', kind: 'button', parent: 'pick', props: { label: 'Rebuild', send: 'Rebuild everything' } },
    ];
    renderRow({ kind: 'assistant', key: `m-choice-${kind}-${expected}`, text: fence(ops) });
    expect(container.querySelector('[data-rich-node="pick"]')?.getAttribute('data-choice-layout')).toBe(expected);
    const choices = [...container.querySelectorAll<HTMLElement>('.rich-answer-send[data-choice]')];
    expect(choices).toHaveLength(2);
    const [first] = choices;
    const button = first!.querySelector<HTMLButtonElement>(':scope > button')!;
    expect(button.textContent).toBe('useLocalCache');
    expect(button.querySelectorAll('.rich-answer-choice-label wbr')).toHaveLength(2);
    expect(button.querySelector('svg')).not.toBeNull();
    const preview = first!.querySelector('.rich-answer-choice-details .rich-answer-send-preview p')!;
    expect(preview.textContent).toBe('Use the local cache for builds');
    expect(button.getAttribute('aria-describedby')?.split(' ')[0]).toBe(preview.id);
    expect(first!.firstElementChild).toBe(button);
  });

  it('leaves a choice label with too many word breaks as one plain run of text', () => {
    const label = Array.from({ length: 40 }, (_, index) => `part${index}`).join('X');
    const ops: Op[] = [
      { id: 'pick', kind: 'row' },
      { id: 'a', kind: 'button', parent: 'pick', props: { label, send: 'A' } },
      { id: 'b', kind: 'button', parent: 'pick', props: { label: 'B', send: 'B' } },
    ];
    renderRow({ kind: 'assistant', key: 'm-choice-long', text: fence(ops) });
    const choice = container.querySelector('.rich-answer-send[data-choice] .rich-answer-choice-label')!;
    expect(choice.textContent).toBe(label);
    expect(choice.querySelector('wbr')).toBeNull();
  });

  it.each([
    { name: 'a lone reply', ops: [{ id: 'only', kind: 'button', parent: 'pick', props: { label: 'Go', send: 'Go' } }] },
    {
      name: 'replies mixed with a link',
      ops: [
        { id: 'go', kind: 'button', parent: 'pick', props: { label: 'Go', send: 'Go' } },
        { id: 'doc', kind: 'button', parent: 'pick', props: { label: 'Docs', open: 'https://example.com' } },
      ],
    },
    {
      name: 'replies mixed with a plugin call',
      ops: [
        { id: 'go', kind: 'button', parent: 'pick', props: { label: 'Go', send: 'Go' } },
        { id: 'run', kind: 'button', parent: 'pick', props: { label: 'Run', call: { plugin: 'demo', tool: 'run', args: {} } } },
      ],
    },
    {
      name: 'a reply beside one that waits for a plugin result',
      ops: [
        { id: 'run', kind: 'button', props: { label: 'Run', call: { plugin: 'demo', tool: 'run', args: {} }, result: 'sample' } },
        { id: 'go', kind: 'button', parent: 'pick', props: { label: 'Go', send: 'Go' } },
        { id: 'later', kind: 'button', parent: 'pick', props: { label: { ref: 'sample.name' }, send: 'Later' } },
      ],
    },
  ])('keeps the plain send layout for $name', ({ name, ops }) => {
    renderRow({ kind: 'assistant', key: `m-plain-${name}`, text: fence([{ id: 'pick', kind: 'row' }, ...(ops as Op[])]) });
    expect(container.querySelector('[data-rich-node="pick"]')?.hasAttribute('data-choice-layout')).toBe(false);
    expect(container.querySelector('.rich-answer-send[data-choice]')).toBeNull();
    const send = container.querySelector('[data-rich-node="pick"] .rich-answer-send')!;
    expect(send.firstElementChild?.classList.contains('rich-answer-send-preview')).toBe(true);
  });

  it('keeps a sent choice labelled as itself and announces the outcome', async () => {
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    const ops: Op[] = [
      { id: 'pick', kind: 'row' },
      { id: 'a', kind: 'button', parent: 'pick', props: { label: 'Keep it', send: 'Keep the current plan' } },
      { id: 'b', kind: 'button', parent: 'pick', props: { label: 'Change it', send: 'Change the plan' } },
    ];
    renderThread({ messages: [{ id: 'm-choice-send', role: 'assistant', content: fence(ops), createdAt: 1_500 }], onSend });
    await settle();
    const first = () => container.querySelector<HTMLButtonElement>('.rich-answer-send[data-choice] > button')!;
    const status = () => container.querySelector('.rich-answer-send[data-choice] > [role="status"]');
    const icon = () => first().querySelector('svg')!.getAttribute('class');
    const waiting = icon();
    expect(status()?.textContent).toBe('');
    await act(async () => first().click());
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toBe('Keep the current plan');
    expect(first().disabled).toBe(true);
    expect(first().textContent).toBe('Keep it');
    expect(status()?.textContent).toBe('Submitted');
    expect(first().getAttribute('aria-describedby')?.split(' ')).toContain(status()!.id);
    expect(icon()).not.toBe(waiting);
  });

  it('follows a resized answer at most once per frame, at its latest size, and drops the pending frame when it goes away', () => {
    const observed: { target: Element; notify: (width: number) => void }[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observed.push({ target, notify: (width) => this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver) });
      }
      unobserve() {}
      disconnect() {}
    });
    let answerWidth = 320;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('rich-answer') ? answerWidth : 0;
    });
    const frames: FrameRequestCallback[] = [];
    vi.mocked(window.requestAnimationFrame).mockImplementation((cb) => frames.push(cb));
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const narrow = { op: 'lt', args: [{ ref: '$width' }, 480] };
    renderRow({
      kind: 'assistant',
      key: 'm-resize',
      text: fence([
        { id: 'small', kind: 'text', props: { text: 'narrow view', hidden: { op: 'gt', args: [{ ref: '$width' }, 479] } } },
        { id: 'large', kind: 'text', props: { text: 'wide view', hidden: narrow } },
        { id: 'trend', kind: 'chart', props: { label: 'Trend', variant: 'line', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] } },
      ]),
    });
    const shown = () => [...container.querySelectorAll('.rich-answer-text')].map((node) => node.textContent);
    const chartWidth = () => Number(container.querySelector('.rich-answer-chart svg, svg[role="img"]')!.getAttribute('viewBox')!.split(' ')[2]);
    const answer = observed.find(({ target }) => target.classList.contains('rich-answer'))!;
    const chart = observed.find(({ target }) => target.firstElementChild?.matches('svg[role="img"]'))!;
    expect(shown()).toEqual(['narrow view']);
    act(() => frames.splice(0).forEach((frame) => frame(0)));

    answerWidth = 900;
    answer.notify(700);
    answer.notify(800);
    answer.notify(900);
    chart.notify(300);
    chart.notify(640);
    expect(frames).toHaveLength(2);
    expect(shown()).toEqual(['narrow view']);
    act(() => frames.splice(0).forEach((frame) => frame(0)));
    expect(shown()).toEqual(['wide view']);
    expect(chartWidth()).toBe(640);

    answer.notify(900);
    expect(frames).toHaveLength(1);
    act(() => root.unmount());
    expect(cancel).toHaveBeenCalled();
    root = createRoot(container);
  });

  it.each(['$width', '\\u0024width'])('skips root width measurement until %s appears in the block', (ref) => {
    const callbacks = new Map<Element, (width: number) => void>();
    vi.stubGlobal('ResizeObserver', class {
      private readonly targets = new Set<Element>();
      constructor(private readonly notify: ResizeObserverCallback) {}
      observe(target: Element) {
        this.targets.add(target);
        callbacks.set(target, (width) => {
          this.notify([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
        });
      }
      unobserve(target: Element) {
        this.targets.delete(target);
        callbacks.delete(target);
      }
      disconnect() {
        for (const target of this.targets) callbacks.delete(target);
        this.targets.clear();
      }
    });
    const baseLine = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'size', kind: 'text', props: { text: 'Size' } });
    const baseText = `\`\`\`cindy-ui\n${baseLine}\n\`\`\``;
    renderRow({ kind: 'assistant', key: 'm-width-opt', text: baseText }, { streaming: true });
    const answerRoot = container.querySelector('[data-rich-answer]')!;
    expect(callbacks.has(answerRoot)).toBe(false);

    let width = 320;
    Object.defineProperty(answerRoot, 'clientWidth', { get: () => width, configurable: true });
    const patchLine = JSON.stringify({ seq: 2, op: 'patch', id: 'size', props: { value: { ref: '$width' } } }).replace('$width', ref);
    renderRow({ kind: 'assistant', key: 'm-width-opt', text: `\`\`\`cindy-ui\n${baseLine}\n${patchLine}\n\`\`\`` });
    expect(callbacks.has(answerRoot)).toBe(true);
    expect(container.textContent).toContain('320');

    width = 720;
    act(() => callbacks.get(answerRoot)!(720));
    expect(container.textContent).toContain('720');

    renderRow({ kind: 'assistant', key: 'm-width-opt', text: baseText });
    expect(callbacks.has(answerRoot)).toBe(false);
    expect(container.textContent).toContain('Size');
  });
});
