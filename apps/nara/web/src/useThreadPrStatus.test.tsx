// @vitest-environment jsdom
// Basis: engineering-conventions §8.3 and server-channel-review. Request status is read over the
//   link to the user's computer, which every other feature shares: nothing may be read while the
//   view is hidden, a settled request must stop being read, and a failed read must not loop.
// Coverage gap: new hook; no test covered when it reads.
// Minimal failing input: a hidden page mounting the hook must make zero reads; a merged request
//   must not be read again after 90 seconds; a computer that never answers is asked four times.
// Tier: unit (fake timers, the device read replaced by a fake)
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import type { ThreadPrEntry } from './prStatus';

const { getThreadPrStatus } = vi.hoisted(() => {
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
  return { getThreadPrStatus:
      vi.fn<(threadId: string, skip?: readonly string[], signal?: AbortSignal) => Promise<ThreadPrEntry[]>>() };
});
vi.mock('./api', () => ({ api: { getThreadPrStatus } }));

import { PrStatusPanel } from './components/PrStatusPanel';
import { I18nProvider } from './i18n';
import { clearThreadPrStatusCache } from './threadPrStatusCache';
import { useThreadPrStatus } from './useThreadPrStatus';

const entry = (status: 'open' | 'merged'): ThreadPrEntry => ({
  ref: { id: 'r1', sessionId: 's1', owner: 'acme', repo: 'app', prNumber: 7 } as SessionPrRef,
  status: {
    ok: true,
    owner: 'acme',
    repo: 'app',
    prNumber: 7,
    status,
    title: 'Add the thing',
    htmlUrl: 'https://github.com/acme/app/pull/7',
    branch: 'feat/thing',
    unresolvedCount: 0,
  } satisfies PrStatusResult,
});

let seen: ThreadPrEntry[] = [];
let setProps: (next: { enabled?: boolean; signal?: string }) => void = () => {};

function Probe() {
  const [props, set] = useState({ enabled: true, signal: 'a' });
  setProps = (next) => set((prev) => ({ ...prev, ...next }));
  seen = useThreadPrStatus({ threadId: 'dev::s1', enabled: props.enabled, signal: props.signal });
  return null;
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useThreadPrStatus', () => {
  let container: HTMLDivElement;
  let root: Root;

  const mount = async () => {
    await act(async () => {
      root.render(<Probe />);
    });
  };
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    clearThreadPrStatusCache();
    getThreadPrStatus.mockReset();
    setHidden(false);
    seen = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('reads once on opening and again every 90 seconds while the request can still change', async () => {
    getThreadPrStatus.mockResolvedValue([entry('open')]);
    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    expect(seen.map((item) => item.ref.prNumber)).toEqual([7]);
    await advance(89_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
  });

  it('confirms a settled answer once, then stops reading', async () => {
    getThreadPrStatus.mockResolvedValue([entry('merged')]);
    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    expect(getThreadPrStatus.mock.calls[0]![1]).toEqual([]);
    // One more read after the computer's status cache has turned over, in case the first was stale.
    await advance(65_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    // A merged request cannot change state: a timer's read fetches the links but not its status.
    expect(getThreadPrStatus.mock.calls[1]![1]).toEqual(['github:github.com/acme/app#7']);
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    // Coming back asks about everything again, so a retitled or vanished request is noticed.
    window.dispatchEvent(new Event('focus'));
    await advance(0);
    expect(getThreadPrStatus.mock.calls[2]![1]).toEqual([]);
  });

  it('reads nothing while hidden or disabled, and catches up on return', async () => {
    getThreadPrStatus.mockResolvedValue([entry('open')]);
    setHidden(true);
    await mount();
    await advance(5 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(0);
    setHidden(false);
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);

    // Hidden again: the 90-second read does not fire.
    setHidden(true);
    await advance(5 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    setHidden(false);
    await act(async () => setProps({ enabled: false }));
    await advance(5 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
  });

  it('keeps a cue that arrived while hidden and reads for it on return', async () => {
    getThreadPrStatus.mockResolvedValueOnce([]).mockResolvedValue([entry('merged')]);
    await mount();
    await advance(0);
    setHidden(true);
    // A request is linked while the page is in the background, seconds after the empty read.
    await act(async () => setProps({ signal: 'b' }));
    await advance(20_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    setHidden(false);
    await advance(1_200);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((item) => item.ref.prNumber)).toEqual([7]);
  });

  it('reads again shortly after the transcript gives a cue, but not within ten seconds of the last read', async () => {
    getThreadPrStatus.mockResolvedValue([entry('merged')]);
    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    await act(async () => setProps({ signal: 'b' }));
    await advance(9_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
  });

  it('reads for a cue whose read was still pending when the page was hidden', async () => {
    getThreadPrStatus.mockResolvedValueOnce([]).mockResolvedValue([entry('merged')]);
    await mount();
    await advance(0);
    // The cue schedules a read ten seconds after the last one; the viewer switches tabs before it runs.
    await act(async () => setProps({ signal: 'b' }));
    await advance(2_000);
    setHidden(true);
    await advance(20_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    setHidden(false);
    await advance(1_200);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
  });

  it('stops the 90-second read too when the computer stops answering', async () => {
    getThreadPrStatus.mockResolvedValueOnce([entry('open')]).mockRejectedValue(new Error('timeout'));
    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    await advance(60 * 60_000);
    // The timed read, then three retries; the open request stays shown as last known.
    expect(getThreadPrStatus).toHaveBeenCalledTimes(5);
    expect(seen.map((item) => item.status?.ok && item.status.status)).toEqual(['open']);
  });

  it('gives up on a computer that does not answer after a few tries, keeping what it showed', async () => {
    getThreadPrStatus.mockRejectedValue(new Error('offline'));
    await mount();
    await advance(60 * 60_000);
    // The first ask and three retries; then nothing until the next cue.
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);
    expect(seen).toEqual([]);
  });

  it('asks again when a cue arrives while an earlier read is still on its way', async () => {
    // The read in flight was asked before the request was linked, so its empty answer is stale.
    let answerFirst: (entries: ThreadPrEntry[]) => void = () => {};
    getThreadPrStatus
      .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValue([entry('merged')]);
    await mount();
    await advance(0);
    await act(async () => setProps({ signal: 'b' }));
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    await act(async () => answerFirst([]));
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((item) => item.ref.prNumber)).toEqual([7]);
  });

  it('reads again on returning to the page once the last answer is a minute old', async () => {
    getThreadPrStatus.mockResolvedValue([]);
    await mount();
    await advance(0);
    // Nothing linked: after the one confirming read no timer runs, however long the page stays open.
    await advance(30 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('focus'));
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
    // Clicking in and out of the window does not read each time.
    window.dispatchEvent(new Event('focus'));
    await advance(30_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
  });

  it('stops a read in flight when the page is hidden or the view goes away, and reads again on return', async () => {
    const signals: AbortSignal[] = [];
    getThreadPrStatus.mockImplementation(
      (_threadId: string, _skip?: readonly string[], signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          if (signal) signals.push(signal);
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    await mount();
    await advance(0);
    expect(signals).toHaveLength(1);
    setHidden(true);
    await advance(0);
    // The runtime sends no further call for an aborted read.
    expect(signals[0]!.aborted).toBe(true);
    setHidden(false);
    await advance(0);
    expect(signals).toHaveLength(2);
    await act(async () => setProps({ enabled: false }));
    expect(signals[1]!.aborted).toBe(true);
  });

  it('drops an answer that arrives after the account changed', async () => {
    let answer: (entries: ThreadPrEntry[]) => void = () => {};
    getThreadPrStatus.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mount();
    await advance(0);
    clearThreadPrStatusCache();
    await act(async () => answer([entry('open')]));
    await advance(0);
    expect(seen).toEqual([]);
  });
});

describe('PrStatusPanel', () => {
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
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  const render = (entries: ThreadPrEntry[]) =>
    act(() => {
      root.render(
        <I18nProvider>
          <PrStatusPanel threadId="dev::s1" entries={entries} />
        </I18nProvider>,
      );
    });

  const cards = () => [...container.querySelectorAll<HTMLElement>('.nara-pr-card')];

  it('draws a request as one link to its page, built from its identity and not from what was sent back', () => {
    const open = entry('open');
    render([
      {
        ref: open.ref,
        status: {
          ...(open.status as Extract<PrStatusResult, { ok: true }>),
          title: 'feat(app): add the thing',
          // A computer must not be able to point the link anywhere it likes.
          htmlUrl: 'https://evil.example/phish',
          checks: { total: 6, failed: 2, passed: 3, pending: 1, skipped: 0 },
          unresolvedCount: 3,
        },
      },
    ]);
    const card = container.querySelector<HTMLAnchorElement>('a.nara-pr-card')!;
    expect(card.getAttribute('href')).toBe('https://github.com/acme/app/pull/7');
    expect(card.dataset.state).toBe('open');
    // The card shows the short of it; its name and hover text carry the words.
    expect(card.querySelector('.nara-pr-card-title')!.textContent).toBe('add the thing');
    expect(card.querySelector('.nara-pr-card-id')!.textContent).toBe('#7');
    expect([...card.querySelectorAll('.nara-pr-card-mark')].map((mark) => mark.textContent)).toEqual(['2', '3']);
    // The checks bar has a segment, in its own colour, for each kind that has any.
    expect(
      [...card.querySelectorAll<HTMLElement>('.nara-pr-meter-part')].map((part) => [part.dataset.kind, part.style.flexGrow]),
    ).toEqual([
      ['passed', '3'],
      ['failed', '2'],
      ['pending', '1'],
    ]);
    expect(card.getAttribute('aria-label')).toBe(
      'acme/app#7 · feat(app): add the thing · 2 checks failed · Failed 2 · Running 1 · Passed 3 · Unresolved review comments 3',
    );
  });

  it('keeps the order it is given and says which repository when the task spans several', () => {
    const first = entry('merged');
    const second: ThreadPrEntry = {
      ref: { ...first.ref, id: 'r2', repo: 'site', prNumber: 12 } as SessionPrRef,
      status: null,
    };
    render([second, first]);
    expect(cards().map((card) => card.querySelector('.nara-pr-card-id')!.textContent)).toEqual(['site#12', 'app#7']);
    // A fork shares its upstream's name: there the owner is what tells two requests apart.
    const fork: ThreadPrEntry = { ref: { ...first.ref, id: 'r3', owner: 'me' } as SessionPrRef, status: null };
    render([second, first, fork]);
    expect(cards().map((card) => card.querySelector('.nara-pr-card-id')!.textContent)).toEqual([
      'site#12',
      'acme/app#7',
      'me/app#7',
    ]);
    render([second, first]);
    expect(cards().map((card) => card.dataset.state)).toEqual(['unknown', 'merged']);
    // A merged request has no checks line and no mark: its border and glyph say it.
    expect(cards()[1]!.querySelector('.nara-pr-meter')).toBeNull();
    expect(cards()[1]!.querySelector('.nara-pr-card-mark')).toBeNull();
    render([]);
    expect(container.querySelector('.nara-pr-panel')).toBeNull();
  });

  it('shows a request whose address cannot be built as a card that is not a link', () => {
    const base = entry('open');
    render([{ ref: { ...base.ref, provider: 'gitlab', host: 'not a host' } as SessionPrRef, status: null }]);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('.nara-pr-card-id')!.textContent).toBe('!7');
  });
});
