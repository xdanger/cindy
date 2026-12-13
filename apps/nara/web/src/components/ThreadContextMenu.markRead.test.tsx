// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  executeTaskTags: vi.fn(() => new Promise(() => undefined)),
  invokeSharedTaskHost: vi.fn(() => new Promise(() => undefined)),
  getRunnerProjects: vi.fn(() => new Promise(() => undefined)),
  getWorktreeRemovalPreview: vi.fn(() => new Promise(() => undefined)),
  regenerateThreadTitle: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));

import { I18nProvider } from '../i18n';
import type { UnifiedThread } from '../types';
import { ThreadContextMenu } from './ThreadContextMenu';

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'mac-1::s-1',
    sessionId: 's-1',
    title: 'Waiting thread',
    executorId: 'mac-1',
    executorName: 'siena',
    executorOnline: true,
    preview: null,
    workingDir: '/work',
    projectDir: '/work',
    projectName: 'work',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: true,
    waitingOn: 'user',
    pendingInteractionCount: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

function renderMenu(
  thread: UnifiedThread,
  onMarkRead?: (thread: UnifiedThread) => void,
  onMarkUnread?: (thread: UnifiedThread) => void,
) {
  const onClose = vi.fn();
  act(() => {
    root.render(
      <I18nProvider>
        <ThreadContextMenu
          thread={thread}
          authScopeKey=""
          position={{ x: 10, y: 10 }}
          onClose={onClose}
          onMarkRead={onMarkRead}
          onMarkUnread={onMarkUnread}
          onTogglePin={() => undefined}
          onSnooze={() => undefined}
          onOpenCustomSnooze={() => undefined}
          onStartRename={() => undefined}
          onTagsChanged={() => undefined}
          onOpenTagManager={() => undefined}
          onCopyLink={() => undefined}
          onOpenInNewTab={() => undefined}
          onOpenShareModal={() => undefined}
          onCopyShareInvite={() => undefined}
          onRequestStopSharing={() => undefined}
          onMoveToProject={() => undefined}
          onArchiveToggle={() => undefined}
          onRequestDelete={() => undefined}
        />
      </I18nProvider>,
    );
  });
  return { onClose };
}

function menuItem(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === label,
  );
}

describe('ThreadContextMenu mark as read', () => {
  it('leads the menu with Mark as read and closes the menu when chosen', () => {
    const thread = makeThread();
    const onMarkRead = vi.fn();
    const { onClose } = renderMenu(thread, onMarkRead);

    const item = menuItem('Mark as read');
    expect(item).toBeDefined();
    expect(document.querySelector('[role="menuitem"]')).toBe(item);
    act(() => item!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onMarkRead).toHaveBeenCalledWith(thread);
  });

  it('is absent when the host offers nothing to mark read', () => {
    renderMenu(makeThread());
    expect(menuItem('Mark as read')).toBeUndefined();
    expect(menuItem('Pin')).toBeDefined();
  });

  it('stays visible but disabled while the device is offline', () => {
    const onMarkRead = vi.fn();
    renderMenu(makeThread({ executorOnline: false }), onMarkRead);
    expect(menuItem('Mark as read')?.disabled).toBe(true);
  });

  it('shows Mark as unread for an eligible read active thread and closes on click', () => {
    const thread = makeThread({
      title: 'Finished task',
      needsYou: false,
      unreadAttention: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      messageCount: 3,
    });
    const onMarkUnread = vi.fn();
    const { onClose } = renderMenu(thread, undefined, onMarkUnread);

    const item = menuItem('Mark as unread');
    expect(item).toBeDefined();
    expect(document.querySelector('[role="menuitem"]')).toBe(item);
    act(() => item!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onMarkUnread).toHaveBeenCalledWith(thread);
  });

  it('hides Mark as unread when Mark as read is active or when thread is ineligible', () => {
    const readThread = makeThread({
      title: 'Finished task',
      needsYou: false,
      unreadAttention: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
    });
    renderMenu(readThread, vi.fn(), vi.fn());
    expect(menuItem('Mark as read')).toBeDefined();
    expect(menuItem('Mark as unread')).toBeUndefined();

    renderMenu(makeThread({ ...readThread, status: 'archived' }), undefined, vi.fn());
    expect(menuItem('Mark as unread')).toBeUndefined();

    renderMenu(makeThread({ ...readThread, executorOnline: false }), undefined, vi.fn());
    expect(menuItem('Mark as unread')).toBeUndefined();

    renderMenu(makeThread({ ...readThread, running: true }), undefined, vi.fn());
    expect(menuItem('Mark as unread')).toBeUndefined();

    renderMenu(makeThread({ ...readThread, source: 'plugin-page' }), undefined, vi.fn());
    expect(menuItem('Mark as unread')).toBeUndefined();
  });
});
