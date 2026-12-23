// @vitest-environment jsdom
// Basis: Desktop-aligned MessageActionBar and ForkSessionConfirmModal must expose copy, fork (with Desktop confirmation copy and error mapping), More menu (copy link & delete), relative timestamp, and cost/compact-token metadata.
// Coverage gap: MessageActionBar and ForkSessionConfirmModal are new Nara components with no prior component test coverage.
// Minimal failing input: assistant message with usage tokens, user message with More menu, and ForkSessionConfirmModal rejection with NO_PRIOR_ASSISTANT.
// Tier: unit
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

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
  MessageActionBar,
  buildUsageDisplay,
  buildVideoSettlementDisplay,
} from './MessageActionBar';
import { ForkSessionConfirmModal } from './ThreadActionModals';

describe('MessageActionBar and ForkSessionConfirmModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('renders copy, fork, more menu (copy link + delete), relative time, and compact tokens on assistant messages', async () => {
    const onFork = vi.fn();
    const onDelete = vi.fn();
    const onCopiedLink = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const oneMinAgo = Date.now() - 65_000;
    act(() => {
      root.render(
        <I18nProvider>
          <MessageActionBar
            align="left"
            copyText="Assistant answer"
            copyLinkText="https://runcindy.com/threads/dev-1/s-1#msg=m-1"
            createdAtMs={oneMinAgo}
            usage={{ totalTokens: 938_900, inputTokens: 900_000, outputTokens: 38_900 }}
            alwaysVisible={true}
            executorOnline={true}
            onFork={onFork}
            onDelete={onDelete}
            onCopiedLink={onCopiedLink}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('1 minute ago');
    expect(container.textContent).toContain('938.9k tokens');

    const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Copy message"]')!;
    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith('Assistant answer');

    const forkBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Continue from here in a new session"]')!;
    act(() => {
      forkBtn.click();
    });
    expect(onFork).toHaveBeenCalledTimes(1);

    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="More message actions"]')!;
    act(() => {
      moreBtn.click();
    });

    const menuItems = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(menuItems.map((el) => el.textContent)).toEqual([
      'Copy current message link',
      'Delete this message',
    ]);

    await act(async () => {
      menuItems[0]!.click();
    });
    expect(writeText).toHaveBeenCalledWith('https://runcindy.com/threads/dev-1/s-1#msg=m-1');
    expect(onCopiedLink).toHaveBeenCalledWith(true);

    // Re-open menu and trigger delete
    act(() => {
      moreBtn.click();
    });
    const deleteItem = document.body.querySelector<HTMLButtonElement>('[role="menuitem"].danger')!;
    act(() => {
      deleteItem.click();
    });
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('displays Desktop fork confirmation copy and maps host fork error codes cleanly', async () => {
    const onClose = vi.fn();
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Wait for reply'), { code: 'NO_PRIOR_ASSISTANT' }))
      .mockResolvedValueOnce(undefined);

    act(() => {
      root.render(
        <I18nProvider>
          <ForkSessionConfirmModal onClose={onClose} onConfirm={onConfirm} />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Start a new session from here?');
    expect(container.textContent).toContain(
      "A separate session will be created using the context at this point. The original session stays unchanged, and future messages in either session won't affect the other.",
    );

    const confirmBtn = container.querySelector<HTMLButtonElement>('.nara-confirm-pill-primary')!;
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Start a new session from a message that follows an AI reply',
    );

    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('adds the finished turn speed to the usage tooltip', () => {
    const t = (key: string, params?: Record<string, string | number>) =>
      key === 'thread.liveRate.rate' ? `${params?.rate} tok/s` : key.split('.').pop()!;
    const details = { totalTokens: 1_000, outputTokens: 600, durationMs: 15_000 };
    const display = buildUsageDisplay({ totalTokens: 1_000, outputTokens: 600, rawDetails: details }, t as never);
    expect(display?.tooltip.split('\n')).toContain('speed: 40 tok/s');
    const merged = buildUsageDisplay(
      { totalTokens: 2_000, outputTokens: 600, aggregated: true, rawDetails: details },
      t as never,
    );
    expect(merged?.tooltip).not.toContain('tok/s');
  });

  it('renders gateway video settlement pending, charged, and multi-item tooltips cleanly', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <MessageActionBar
            align="left"
            copyText="Video ready"
            usage={{
              rawDetails: {
                videoSettlements: [{ model: 'veo-3', currency: 'USD', state: 'pending' }],
              },
            }}
            alwaysVisible
            executorOnline
          />
        </I18nProvider>,
      );
    });
    const pendingEl = container.querySelector('[data-video-settlement]');
    expect(pendingEl?.getAttribute('data-video-settlement')).toBe('pending');
    expect(pendingEl?.querySelector('.nara-video-settlement-dot')).not.toBeNull();
    expect(pendingEl?.textContent).toBe('Video settlement pending');
    expect(pendingEl?.getAttribute('title')).toBe('veo-3: Video settlement pending');

    act(() => {
      root.render(
        <I18nProvider>
          <MessageActionBar
            align="left"
            copyText="Video ready"
            usage={{
              totalTokens: 1_200,
              rawDetails: {
                videoSettlements: [{ model: 'kling-2', currency: 'CNY', state: 'complete', chargedAmount: '0' }],
              },
            }}
            alwaysVisible
            executorOnline
          />
        </I18nProvider>,
      );
    });
    const chargedEl = container.querySelector('[data-video-settlement]');
    expect(chargedEl?.getAttribute('data-video-settlement')).toBe('complete');
    expect(chargedEl?.querySelector('.nara-video-settlement-dot')).toBeNull();
    expect(chargedEl?.textContent).toBe('Video charge ¥0');
    expect(chargedEl?.getAttribute('title')).toBe('kling-2: Video charge ¥0');

    const t = (key: string, params?: Record<string, string | number>) => {
      if (key === 'messageActionBar.videoSettlementPending') return 'Video settlement pending';
      if (key === 'messageActionBar.videoSettlementComplete') return 'Video settled';
      if (key === 'messageActionBar.videoSettlementCharged') return `Video charge ${params?.cost}`;
      return key;
    };
    const multiComplete = buildVideoSettlementDisplay(
      {
        rawDetails: {
          videoSettlements: [
            { model: 'veo-3', currency: 'USD', state: 'complete', chargedAmount: '1.25' },
            { model: 'kling-2', currency: 'CNY', state: 'complete', chargedAmount: '8.5' },
          ],
        },
      },
      t as never,
    );
    expect(multiComplete).toEqual({
      label: 'Video settled',
      tooltip: 'veo-3: Video charge $1.25\nkling-2: Video charge ¥8.5',
      isPending: false,
    });

    const multiPending = buildVideoSettlementDisplay(
      {
        rawDetails: {
          videoSettlements: [
            { model: 'veo-3', currency: 'USD', state: 'complete', chargedAmount: '1.25' },
            { model: 'sora-2', currency: 'USD', state: 'pending' },
          ],
        },
      },
      t as never,
    );
    expect(multiPending?.label).toBe('Video settlement pending');
    expect(multiPending?.tooltip).toBe('veo-3: Video charge $1.25\nsora-2: Video settlement pending');
    expect(multiPending?.isPending).toBe(true);

    const malformed = buildVideoSettlementDisplay(
      {
        rawDetails: {
          videoSettlements: [{ model: 'veo-3', currency: 'USD', state: 'complete', chargedAmount: '-1' }],
        },
      },
      t as never,
    );
    expect(malformed).toBeNull();
  });
});
