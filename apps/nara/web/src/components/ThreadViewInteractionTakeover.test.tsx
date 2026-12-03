// @vitest-environment jsdom
// Basis: Actionable interaction cards (ask_user_question, permission, plan_review) must replace the bottom composer box to free viewport height, allow collapsing into a single-line bar that restores the composer while keeping wizard progress, and leave the composer visible for desktop-only cards.
// Coverage gap: InteractionCard tests mount cards standalone without ThreadView, so composer takeover, collapse/expand transitions, and desktop-only coexistence were never verified end to end.
// Minimal failing input: Rendering ThreadView with a pending ask_user_question card previously kept .nara-composer-box mounted below the card, squeezing the transcript and card viewport.
// Tier: unit
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
    id: 'dev-1::s-inter',
    sessionId: 's-inter',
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

describe('ThreadView interaction composer takeover', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    askUserDraftStore.clear();
    threadDraftSync.updateDraft(
      'user-1',
      'dev-1::s-inter',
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
    interactionSubmissionStore.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function renderView(
    pendingInteractions: PendingInteractionEntry[],
    inputProjection?: ThreadInputProjection,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={makeThread({ pendingInteractionCount: pendingInteractions.length })}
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
            onResolveInteraction={async () => undefined}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
  }

  it('hides the composer box (keeping editor mounted for undo history) while an ask_user_question card is expanded, restores it when collapsed, and keeps wizard progress on re-expand', async () => {
    vi.useFakeTimers();
    const pending: PendingInteractionEntry[] = [
      {
        request: {
          kind: 'ask_user_question',
          requestId: 'ask-takeover-1',
          questions: [
            {
              id: 'q1',
              question: 'First step?',
              options: [{ label: '(Recommended) Option A' }, { label: 'Option B' }],
            },
            {
              id: 'q2',
              question: 'Second step?',
              options: [{ label: 'Option C' }],
            },
          ],
        },
      },
    ];

    await renderView(pending);

    // Composer is hidden (non-interactive, display:none class) while remaining mounted to preserve undo history.
    const composerBox = container.querySelector('.nara-composer-box') as HTMLElement | null;
    expect(composerBox).not.toBeNull();
    expect(composerBox!.hidden).toBe(true);
    expect(composerBox!.classList.contains('is-hidden-by-interaction')).toBe(true);
    expect(container.querySelector('.nara-interactions-wrap.is-replacing-composer')).not.toBeNull();
    expect(container.textContent).toContain('First step?');

    // Answer Q1 -> advances to Q2.
    const radios = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    act(() => {
      radios[0]!.click();
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(container.textContent).toContain('Second step?');

    // Collapse the card: single-line mini bar appears and the SAME composer node becomes visible again.
    const collapseBtn = container.querySelector('button[aria-label="Collapse"]') as HTMLButtonElement;
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn.click();
      await Promise.resolve();
    });
    expect(container.querySelector('.nara-icard-mini')).not.toBeNull();
    expect(container.querySelector('.nara-icard-mini')?.textContent).toContain('2/2');
    expect(container.querySelector('.nara-icard-mini')?.getAttribute('data-composer-busy')).toBe('true');
    const composerAfterCollapse = container.querySelector('.nara-composer-box') as HTMLElement | null;
    expect(composerAfterCollapse).toBe(composerBox);
    expect(composerAfterCollapse!.hidden).toBe(false);

    // Expand the card again: composer hides and step 2 is preserved.
    act(() => {
      (container.querySelector('.nara-icard-mini') as HTMLButtonElement).click();
    });
    expect(composerBox!.hidden).toBe(true);
    expect(container.textContent).toContain('Second step?');
  });

  it('keeps composer blocking tied to all pending requests, prioritizes synchronous approvals ahead of async questions, and keeps composer visible for non-blocking queues', async () => {
    const mixedQueue: PendingInteractionEntry[] = [
      {
        request: {
          kind: 'ask_user_question',
          requestId: 'async-ask-1',
          delivery: 'async',
          questions: [{ id: 'q1', question: 'Async question?', options: [{ label: 'Yes' }] }],
        },
      },
      {
        request: {
          kind: 'permission',
          requestId: 'sync-perm-1',
          toolName: 'Bash',
          input: { command: 'ls' },
        },
      },
      {
        request: {
          kind: 'rename_sessions_confirm',
          requestId: 'desktop-only-1',
        },
      },
    ];

    await renderView(mixedQueue);
    const composerBox = container.querySelector('.nara-composer-box') as HTMLElement;
    // Defaults to synchronous blocking permission ahead of earlier async question.
    expect(container.textContent).toContain('Allow Bash');
    expect(composerBox.hidden).toBe(true);

    // Switching to desktop-only card keeps queue navigation AND keeps composer hidden while blocking requests remain uncollapsed.
    act(() => {
      (container.querySelector('button[aria-label="Next request"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('Session rename confirmation');
    expect(container.querySelector('button[aria-label="Previous request"]')).not.toBeNull();
    expect(composerBox.hidden).toBe(true);

    // Switching back to permission works cleanly, and collapsing the deck with 2 blocking requests
    // immediately reveals the composer and Stop button.
    act(() => {
      (container.querySelector('button[aria-label="Previous request"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('Allow Bash');
    act(() => {
      (container.querySelector('button[aria-label="Collapse"]') as HTMLButtonElement).click();
    });
    expect(composerBox.hidden).toBe(false);
    expect(container.querySelector('.nara-stop-circle')).not.toBeNull();

    // When ONLY non-blocking cards (desktop-only + file grant) are pending, composer stays visible.
    const nonBlockingOnly: PendingInteractionEntry[] = [
      {
        request: {
          kind: 'rename_sessions_confirm',
          requestId: 'desktop-only-2',
        },
      },
      {
        request: {
          kind: 'ghost_grant_confirm',
          requestId: 'grant-1',
          remoteConfirmSupported: true,
          ghostName: 'GitHub',
          lane: 'attachments',
          items: [{ name: 'a.txt', absPath: '/tmp/a.txt', size: 12 }],
        },
      },
    ];
    await renderView(nonBlockingOnly);
    expect(composerBox.hidden).toBe(false);
    expect(container.textContent).toContain('Session rename confirmation');
    act(() => {
      (container.querySelector('button[aria-label="Next request"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('GitHub requests file access');
    expect(composerBox.hidden).toBe(false);
  });
});
