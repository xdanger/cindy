// @vitest-environment jsdom
import React, { act, useRef, useState } from 'react';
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

import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n';
import type { FallbackDispatchRoute } from '../routeDivider';
import { buildTranscriptItems, type TranscriptItem } from '../transcriptModel';
import type { RawMessage, UnifiedThread } from '../types';
import { TranscriptItemRow } from './ThreadView';
import { useMessageDeepLink } from './thread/useMessageDeepLink';

type UserTranscriptItem = Extract<TranscriptItem, { kind: 'user' }>;

const noopPreviewImage = () => {};

const FALLBACK_ROUTE: FallbackDispatchRoute = {
  agentKind: 'claude-code',
  model: 'claude-sonnet-4-5',
  providerId: null,
  agentDeviceId: null,
  selected: {
    agentKind: 'codex',
    model: 'gpt-5',
    providerId: null,
    agentDeviceId: null,
  },
};

const DEMO_THREAD = {
  id: 'dev-1::sess-1',
  sessionId: 'sess-1',
  executorId: 'dev-1',
  executorOnline: true,
} as UnifiedThread;

function userItemFromRaw(row: RawMessage): UserTranscriptItem {
  const item = buildTranscriptItems([row])[0];
  if (item?.kind !== 'user') throw new Error('expected one user item');
  return item;
}

function DeepLinkHarness({ items }: { items: readonly UserTranscriptItem[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(false);
  const locatingHashTargetRef = useRef(false);
  const hasScrolledThreadRef = useRef<string | null>(null);
  const transcriptRowsRef = useRef([]);
  const displayRowsRef = useRef([]);
  const [expandedWorkKeys, setExpandedWorkKeys] = useState<ReadonlySet<string>>(() => new Set());

  useMessageDeepLink({
    activeThread: DEMO_THREAD,
    embedded: false,
    isChatTabActive: true,
    covered: false,
    loadingMessages: false,
    transcriptItemsLength: items.length,
    expandedWorkKeys,
    setExpandedWorkKeys,
    transcriptRowsRef,
    displayRowsRef,
    scroll: {
      scrollRef,
      nearBottomRef,
      locatingHashTargetRef,
      hasScrolledThreadRef,
    } as ReturnType<typeof import('./thread/useThreadScrollPagination').useThreadScrollPagination>,
  });

  return (
    <I18nProvider>
      <div ref={scrollRef}>
        {items.map((item) => (
          <TranscriptItemRow
            key={item.key}
            item={item}
            executorId="dev-1"
            executorOnline
            workingDir="/work"
            visible
            showActionBar
            onPreviewImage={noopPreviewImage}
          />
        ))}
      </div>
    </I18nProvider>
  );
}

describe('Scheduled automation trigger row', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    window.history.replaceState(null, '', '/');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  function renderItem(
    item: UserTranscriptItem,
    opts?: {
      showActionBar?: boolean;
      canFork?: boolean;
      canDelete?: boolean;
      onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
    },
  ): void {
    act(() => {
      root.render(
        <I18nProvider>
          <TranscriptItemRow
            item={item}
            executorId="dev-1"
            executorOnline
            workingDir="/work"
            visible
            showActionBar={opts?.showActionBar}
            canFork={opts?.canFork}
            canDelete={opts?.canDelete}
            onPreviewImage={noopPreviewImage}
            onOpenAutomationById={opts?.onOpenAutomationById}
          />
        </I18nProvider>,
      );
    });
  }

  it('renders scheduled triggers collapsed and left-aligned by default with generic fallback when unnamed', () => {
    const named = userItemFromRaw({
      id: 'm-sched-1',
      clientId: 'c-sched-1',
      role: 'user',
      content: 'Audit open PRs and check **CI** status.',
      agentMeta: {
        origin: {
          kind: 'scheduler',
          scheduleId: 'sch-morning-pr',
          scheduleName: 'Morning PR audit',
        },
      },
    });
    renderItem(named, { showActionBar: true, onOpenAutomationById: () => {} });

    const row = container.querySelector('.nara-msg-automation');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-message-origin')).toBe('scheduler');
    expect(row?.getAttribute('data-message-client-id')).toBe('c-sched-1');
    expect(row?.hasAttribute('data-automation-summary')).toBe(true);
    expect(container.querySelector('.nara-msg-user-row')).toBeNull();
    expect(container.querySelector('.nara-msg-user-bubble')).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle');
    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.type).toBe('button');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toBe('Automation · Morning PR audit');
    expect(toggle?.querySelector('.nara-msg-automation-icon')).not.toBeNull();
    expect(toggle?.querySelector('.nara-msg-automation-chevron')).not.toBeNull();
    const rail = document.getElementById(toggle?.getAttribute('aria-controls') ?? '');
    expect(rail?.getAttribute('hidden')).toBe('until-found');
    expect(container.querySelector('.nara-msg-action-bar')).toBeNull();

    const unnamed: UserTranscriptItem = {
      kind: 'user',
      key: 'm-sched-unnamed',
      text: 'Run nightly checks.',
      automationOrigin: { kind: 'scheduler', scheduleName: '   ' },
    };
    renderItem(unnamed);

    expect(container.querySelector('.nara-msg-user-bubble')).toBeNull();
    const unnamedToggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle');
    expect(unnamedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(unnamedToggle?.textContent).toBe('Automation');
    expect(container.querySelector('.nara-msg-automation-open')).toBeNull();

    renderItem(named, { showActionBar: true, onOpenAutomationById: () => {} });
    const summaryRow = container.querySelector('.nara-msg-automation');
    expect(summaryRow?.hasAttribute('data-automation-summary')).toBe(true);
    const summaryToggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle')!;
    act(() => summaryToggle.click());
    expect(summaryRow?.hasAttribute('data-automation-summary')).toBe(false);
    act(() => summaryToggle.click());
    expect(summaryRow?.hasAttribute('data-automation-summary')).toBe(true);
  });

  it('re-renders when an unnamed scheduler origin appears with all other props identical', () => {
    const base: UserTranscriptItem = {
      kind: 'user',
      key: 'm-upgrade',
      text: 'Sync state.',
    };
    renderItem(base);
    expect(container.querySelector('.nara-msg-user-bubble')).not.toBeNull();

    renderItem({ ...base, automationOrigin: { kind: 'scheduler' } });
    expect(container.querySelector('.nara-msg-user-bubble')).toBeNull();
    expect(container.querySelector('.nara-msg-automation-label')?.textContent).toBe('Automation');
  });

  it('expands full markdown prompt and left-aligned action bar while keeping schedule link, fallbackNotice, and attachments intact', () => {
    const onOpenAutomationById = vi.fn();
    const item: UserTranscriptItem = {
      kind: 'user',
      key: 'm-sched-rich',
      clientId: 'c-sched-rich',
      text: 'Check **release** notes.',
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'sch-rel',
        scheduleName: 'Release check',
      },
      fallbackRoute: FALLBACK_ROUTE,
      files: [{ name: 'notes.md', path: '/work/notes.md', size: 128 }],
    };
    renderItem(item, { showActionBar: true, canFork: true, canDelete: true, onOpenAutomationById });

    expect(container.querySelector('.nara-msg-automation')?.hasAttribute('data-automation-summary')).toBe(false);
    const attachmentsBefore = container.querySelector('.nara-msg-attachments');
    const rail = container.querySelector<HTMLDivElement>('.nara-msg-automation-rail')!;
    expect(attachmentsBefore).not.toBeNull();
    expect(container.textContent).toContain('notes.md');
    expect(container.querySelector('[data-testid="dispatch-route-notice"]')).not.toBeNull();
    expect(container.querySelector('.nara-msg-automation-open')).not.toBeNull();
    expect(rail.getAttribute('hidden')).toBe('until-found');
    expect(container.querySelector('.nara-msg-action-bar')).toBeNull();

    renderItem(
      {
        ...item,
        automationOrigin: { kind: 'scheduler', scheduleId: 'sch-rel', scheduleName: 'Release audit' },
      },
      { showActionBar: true, canFork: true, canDelete: true, onOpenAutomationById },
    );
    expect(rail.getAttribute('hidden')).toBe('until-found');

    const toggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle')!;
    act(() => toggle.click());

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rail.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('.nara-msg-automation-body .nara-prose-user strong')?.textContent).toBe('release');
    expect(container.querySelector('.nara-msg-automation-open')).not.toBeNull();
    expect(container.querySelector('[data-testid="dispatch-route-notice"]')).not.toBeNull();
    expect(container.querySelector('.nara-msg-attachments')).toBe(attachmentsBefore);
    expect(container.querySelector('.nara-msg-action-bar.align-left')).not.toBeNull();

    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(rail.getAttribute('hidden')).toBe('until-found');
    expect(container.querySelector('.nara-msg-action-bar')).toBeNull();
    expect(container.querySelector('.nara-msg-attachments')).toBe(attachmentsBefore);
  });

  it('expands when browser find-in-page fires beforematch on the hidden prompt rail', () => {
    renderItem(
      {
        kind: 'user',
        key: 'm-sched-search',
        text: 'Locate needle phrase inside scheduled trigger.',
        automationOrigin: { kind: 'scheduler', scheduleName: 'Searchable job' },
      },
      { showActionBar: true },
    );
    const toggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle')!;
    const rail = container.querySelector<HTMLDivElement>('.nara-msg-automation-rail')!;
    expect(rail.getAttribute('hidden')).toBe('until-found');

    act(() => {
      rail.removeAttribute('hidden');
      rail.dispatchEvent(new Event('beforematch'));
    });

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rail.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('.nara-msg-action-bar.align-left')).not.toBeNull();
  });

  it('expands only the targeted scheduled trigger when following a #msg deep link', () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    window.history.replaceState(null, '', '/threads/dev-1/sess-1#msg=c-sched-2');

    const items: UserTranscriptItem[] = [
      {
        kind: 'user',
        key: 'k-1',
        clientId: 'c-sched-1',
        text: 'Earlier run prompt.',
        automationOrigin: { kind: 'scheduler', scheduleName: 'Job 1' },
      },
      {
        kind: 'user',
        key: 'k-2',
        clientId: 'c-sched-2',
        text: 'Targeted run prompt.',
        automationOrigin: { kind: 'scheduler', scheduleName: 'Job 2' },
      },
    ];
    act(() => {
      root.render(<DeepLinkHarness items={items} />);
    });

    const firstRow = container.querySelector<HTMLElement>('[data-message-client-id="c-sched-1"]')!;
    const secondRow = container.querySelector<HTMLElement>('[data-message-client-id="c-sched-2"]')!;
    expect(firstRow.querySelector('.nara-msg-automation-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expect(firstRow.querySelector('.nara-msg-automation-rail')?.getAttribute('hidden')).toBe('until-found');
    expect(secondRow.querySelector('.nara-msg-automation-toggle')?.getAttribute('aria-expanded')).toBe('true');
    expect(secondRow.querySelector('.nara-msg-automation-rail')?.hasAttribute('hidden')).toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();

    act(() => {
      for (const frame of frames) frame(16);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(secondRow.classList.contains('is-hash-target')).toBe(true);
    expect(firstRow.classList.contains('is-hash-target')).toBe(false);
  });

  it('opens only the targeted message from another task when following a #msg deep link', () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    window.history.replaceState(null, '', '/threads/dev-1/sess-1#msg=c-task-2');

    const items: UserTranscriptItem[] = [
      {
        kind: 'user',
        key: 'k-1',
        clientId: 'c-task-1',
        text: 'Earlier report.',
        sender: { kind: 'task', sessionId: 's-8', title: 'Docs' },
      },
      {
        kind: 'user',
        key: 'k-2',
        clientId: 'c-task-2',
        text: 'Targeted report.',
        sender: { kind: 'task', sessionId: 's-9', title: 'Release notes' },
      },
    ];
    act(() => {
      root.render(<DeepLinkHarness items={items} />);
    });

    const firstRow = container.querySelector<HTMLElement>('[data-message-client-id="c-task-1"]')!;
    const secondRow = container.querySelector<HTMLElement>('[data-message-client-id="c-task-2"]')!;
    expect(firstRow.querySelector('.nara-msg-agent-box')?.getAttribute('hidden')).toBe('until-found');
    expect(secondRow.querySelector('.nara-msg-agent-who')?.getAttribute('aria-expanded')).toBe('true');
    expect(secondRow.querySelector('.nara-msg-agent-box')?.hasAttribute('hidden')).toBe(false);

    act(() => {
      for (const frame of frames) frame(16);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(secondRow.classList.contains('is-hash-target')).toBe(true);
  });

  it('invokes onOpenAutomationById from the explicit link button without toggling expansion', () => {
    const onOpenAutomationById = vi.fn();
    const item: UserTranscriptItem = {
      kind: 'user',
      key: 'm-sched-link',
      text: 'Summarize alerts.',
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'sch-alerts',
        scheduleName: 'Alert digest',
      },
    };
    renderItem(item, { onOpenAutomationById });

    const toggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle')!;
    const openBtn = container.querySelector<HTMLButtonElement>('.nara-msg-automation-open')!;
    expect(toggle.contains(openBtn)).toBe(false);

    act(() => openBtn.click());
    expect(onOpenAutomationById).toHaveBeenCalledTimes(1);
    expect(onOpenAutomationById).toHaveBeenCalledWith('dev-1', 'sch-alerts');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    act(() => openBtn.click());
    expect(onOpenAutomationById).toHaveBeenCalledTimes(2);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('resets expansion state when item key changes and uses a static caption when there is nothing to expand', () => {
    renderItem({
      kind: 'user',
      key: 'm-sched-a',
      text: 'First prompt.',
      automationOrigin: { kind: 'scheduler', scheduleName: 'Job A' },
    });
    const toggle = container.querySelector<HTMLButtonElement>('.nara-msg-automation-toggle')!;
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    renderItem({
      kind: 'user',
      key: 'm-sched-b',
      text: 'Second prompt.',
      automationOrigin: { kind: 'scheduler', scheduleName: 'Job B' },
    });
    expect(container.querySelector('.nara-msg-automation-toggle')?.getAttribute('aria-expanded')).toBe('false');

    renderItem({
      kind: 'user',
      key: 'm-sched-empty',
      text: '   ',
      automationOrigin: { kind: 'scheduler', scheduleName: 'Attachment only' },
      files: [{ name: 'report.pdf', path: '/work/report.pdf', size: 64 }],
    });
    const staticCaption = container.querySelector('.nara-msg-automation-toggle');
    expect(staticCaption?.tagName).toBe('SPAN');
    expect(staticCaption?.getAttribute('aria-expanded')).toBeNull();
    expect(container.textContent).toContain('report.pdf');
  });

  it('keeps regular user messages and hook origins as right-aligned user bubbles', () => {
    const regular = userItemFromRaw({
      id: 'm-user-1',
      clientId: 'c-user-1',
      role: 'user',
      content: 'Ship this update.',
    });
    renderItem(regular, { showActionBar: true });
    expect(container.querySelector('.nara-msg-automation')).toBeNull();
    expect(container.querySelector('.nara-msg-user-row .nara-msg-user-bubble')?.textContent).toContain(
      'Ship this update.',
    );
    expect(container.querySelector('.nara-msg-action-bar.align-right')).not.toBeNull();

    const hookMsg = userItemFromRaw({
      id: 'm-hook-1',
      clientId: 'c-hook-1',
      role: 'user',
      content: 'Webhook payload.',
      agentMeta: {
        origin: {
          kind: 'scheduler',
          scheduleId: 'hook:github',
          scheduleName: 'GitHub Hook',
        },
      },
    });
    renderItem(hookMsg, { showActionBar: true });
    expect(container.querySelector('.nara-msg-automation')).toBeNull();
    expect(container.querySelector('.nara-msg-user-row .nara-msg-user-bubble')).not.toBeNull();
  });
});
