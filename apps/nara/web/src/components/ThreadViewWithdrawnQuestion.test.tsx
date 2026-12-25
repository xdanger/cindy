// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../api';
import { threadDraftSync } from '../draftSync';
import { I18nProvider } from '../i18n';
import { askUserDraftStore, interactionSubmissionStore } from '../interactionQuestionModel';
import type {
  PendingInteractionEntry,
  StreamingState,
  ThreadInputProjection,
  UnifiedThread,
} from '../types';
import { withdrawnQuestionStore } from '../withdrawnQuestionStore';
import { ThreadView } from './ThreadView';

function installJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON() {},
      }) as DOMRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  HTMLElement.prototype.scrollIntoView = () => {};
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

const EMPTY_STREAMING: StreamingState = {
  text: '',
  thinking: '',
  tools: [],
  segments: [],
  active: true,
};

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-withdrawn',
    sessionId: 's-withdrawn',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Interaction takeover test',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: true,
    needsYou: true,
    waitingOn: 'user',
    pendingInteractionCount: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('ThreadView withdrawn questions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    askUserDraftStore.clear();
    withdrawnQuestionStore.clear();
    threadDraftSync.updateDraft(
      'user-1',
      'dev-1::s-withdrawn',
      { text: '', attachments: [], stashedDrafts: [] },
      { immediatePersist: true },
    );
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    askUserDraftStore.clear();
    withdrawnQuestionStore.clear();
    interactionSubmissionStore.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function renderView(
    pendingInteractions: PendingInteractionEntry[],
    inputProjection?: ThreadInputProjection,
    onResolveInteraction: () => Promise<void> = async () => undefined,
    threadId = 'dev-1::s-withdrawn',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={makeThread({ id: threadId, pendingInteractionCount: pendingInteractions.length })}
            messages={[]}
            streaming={EMPTY_STREAMING}
            pendingInteractions={pendingInteractions}
            inputProjection={
              inputProjection ?? {
                pendingQueue: [],
                queuePaused: false,
                turnInProgress: true,
                error: null,
                errorRetryText: null,
              }
            }
            inTurn={true}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={onResolveInteraction}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
  }

  const THREAD = 'dev-1::s-withdrawn';

  function question(requestId: string, text: string): PendingInteractionEntry {
    return {
      persistId: `row-${requestId}`,
      request: {
        kind: 'ask_user_question',
        requestId,
        delivery: 'async',
        questions: [{ id: requestId, question: text }],
      },
    };
  }

  const composer = () => container.querySelector('.nara-composer-box') as HTMLElement;
  const textarea = () => container.querySelector('.nara-icard-textarea') as HTMLTextAreaElement;
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (el) => el.textContent === label || el.getAttribute('aria-label') === label,
    ) as HTMLButtonElement;

  function type(value: string) {
    act(() => {
      const el = textarea();
      el.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function withdraw(requestId: string, remaining: PendingInteractionEntry[] = []) {
    act(() => {
      withdrawnQuestionStore.retainDismissed('dev-1', THREAD, requestId, 'Found in the logs');
    });
    await renderView(remaining);
  }

  it('keeps the started answer, the focus and the composer when the question is withdrawn', async () => {
    await renderView([question('q-1', 'Which format?')]);
    expect(composer().hidden).toBe(true);
    type('CSV please');
    await withdraw('q-1');

    expect(container.textContent).toContain('No longer needs an answer');
    expect(container.textContent).toContain('Found in the logs');
    expect(textarea().value).toBe('CSV please');
    expect(document.activeElement).toBe(textarea());
    expect(composer().hidden).toBe(false);

    act(() => button('Collapse').click());
    await renderView([]);
    expect(container.querySelector('.nara-icard-mini')?.textContent).toContain('No longer needs an answer');
  });

  it('removes the card when nothing was written', async () => {
    await renderView([question('q-1', 'Which format?')]);
    await withdraw('q-1');
    expect(container.querySelector('.nara-icard')).toBeNull();
  });

  it('survives a stale list and reopening the task with the latest edits', async () => {
    await renderView([question('q-1', 'Which format?')]);
    type('CSV');
    await withdraw('q-1', [question('q-1', 'Which format?')]);
    expect(container.textContent).toContain('No longer needs an answer');
    expect(composer().hidden).toBe(false);
    type('CSV and PDF');
    act(() => root.unmount());
    root = createRoot(container);
    await renderView([]);
    expect(textarea().value).toBe('CSV and PDF');
    act(() => button('Discard draft').click());
    await renderView([question('q-1', 'Which format?')]);
    expect(container.querySelector('.nara-icard')).toBeNull();
    expect(composer().hidden).toBe(false);
  });

  it('reads the row id a host nests in the request and finds an old withdrawal', async () => {
    const entry = question('q-1', 'Which format?');
    const lookup = vi.spyOn(api, 'getMessagesAroundClientId').mockResolvedValue([
      {
        role: 'ask_user',
        clientId: 'row-q-1',
        content: { requestId: 'q-1', status: 'cancelled', withdrawalReason: 'Found in the logs' },
      },
    ]);
    await renderView([{ request: { ...entry.request!, persistId: 'row-q-1' } }]);
    type('CSV');
    await renderView([]);
    expect(lookup).toHaveBeenCalledWith(THREAD, 'row-q-1', 0);
    expect(container.textContent).toContain('Found in the logs');
    expect(textarea().value).toBe('CSV');
  });

  it('looks a vanished question up once, not on every new message', async () => {
    const entry = question('q-1', 'Which format?');
    const lookup = vi.spyOn(api, 'getMessagesAroundClientId').mockResolvedValue([
      { role: 'ask_user', clientId: 'row-q-1', content: { requestId: 'q-1', status: 'expired' } },
    ]);
    await renderView([{ request: { ...entry.request!, persistId: 'row-q-1' } }]);
    type('CSV');
    for (let i = 0; i < 4; i += 1) await renderView([]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not carry text between tasks that share a question id', async () => {
    const other = 'dev-1::s-other';
    for (const [threadId, text] of [[THREAD, 'one'], [other, 'two']] as const) {
      askUserDraftStore.set(
        threadId,
        'q-1',
        { currentIndex: 0, selectedOptions: {}, customTexts: { 'q-1': text }, skippedKeys: [] },
        question('q-1', 'Which format?'),
      );
      withdrawnQuestionStore.retain(threadId, 'q-1', 'x');
    }
    await renderView([]);
    expect(textarea().value).toBe('one');
    await renderView([], undefined, undefined, other);
    expect(textarea().value).toBe('two');
  });

  it('sends answers to questions with prototype-like ids', async () => {
    const send = vi.spyOn(api, 'sendQuestionSupplement').mockResolvedValue(undefined);
    await renderView([question('__proto__', 'Which format?')]);
    type('CSV');
    await withdraw('__proto__');
    expect(textarea().value).toBe('CSV');
    await act(async () => button('Send additional information').click());
    expect(Object.entries(send.mock.calls[0]![1].answers)).toEqual([['__proto__', 'CSV']]);
  });

  it('stays on the kept answer while other questions wait, and lets the user switch', async () => {
    await renderView([question('q-1', 'Which format?'), question('q-2', 'Who receives it?')]);
    type('CSV');
    await withdraw('q-1', [question('q-2', 'Who receives it?')]);
    expect(textarea().value).toBe('CSV');
    expect(container.querySelector('.nara-icard-queue-count')?.textContent).toBe('2/2');
    expect(composer().hidden).toBe(false);
    act(() => button('Previous request').click());
    expect(composer().hidden).toBe(true);
    expect(container.textContent).toContain('Who receives it?');
    expect(container.textContent).toContain('Submit answer');
  });

  it('keeps the text after a failed send, then clears it once sent', async () => {
    const send = vi.spyOn(api, 'sendQuestionSupplement').mockRejectedValueOnce(new Error('offline'));
    await renderView([question('q-1', 'Which format?')]);
    type('CSV');
    await withdraw('q-1');
    await act(async () => button('Send additional information').click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not send response');
    expect(textarea().value).toBe('CSV');

    send.mockResolvedValueOnce(undefined);
    await act(async () => button('Send additional information').click());
    expect(send).toHaveBeenLastCalledWith(THREAD, {
      requestId: 'q-1',
      persistId: 'row-q-1',
      questions: [{ id: 'q-1', question: 'Which format?' }],
      answers: { 'q-1': 'CSV' },
    });
    expect(container.querySelector('.nara-icard')).toBeNull();
  });

  it('discards without contacting the computer and does not send an empty answer', async () => {
    const send = vi.spyOn(api, 'sendQuestionSupplement');
    await renderView([question('q-1', 'Which format?')]);
    type('CSV');
    await withdraw('q-1');
    type(' ');
    expect(button('Send additional information').disabled).toBe(true);
    act(() => button('Discard draft').click());
    expect(container.querySelector('.nara-icard')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the text when the withdrawal overtakes a normal submit', async () => {
    let refuse: (error: Error) => void = () => undefined;
    const resolve = () => new Promise<void>((_, reject) => { refuse = reject; });
    await renderView([question('q-1', 'Which format?')], undefined, resolve);
    type('CSV');
    await act(async () => button('Submit answer').click());
    await withdraw('q-1');
    await act(async () => refuse(new Error('not accepted')));
    expect(textarea().value).toBe('CSV');
    expect(textarea().disabled).toBe(false);
  });
});
