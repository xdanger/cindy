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
import type { PrDetails, PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import type { ThreadPrEntry } from './prStatus';

const { getThreadPrStatus, getPrDetails, runtimeListeners } = vi.hoisted(() => {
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
  return {
    getThreadPrStatus:
      vi.fn<(threadId: string, skip?: readonly string[], signal?: AbortSignal) => Promise<ThreadPrEntry[]>>(),
    getPrDetails:
      vi.fn<(threadId: string, ref: unknown, kinds: readonly string[], refresh?: boolean) => Promise<PrDetails>>(),
    runtimeListeners: new Set<(event: { type: string; data: unknown }) => void>(),
  };
});
vi.mock('./api', () => ({
  api: {
    getThreadPrStatus,
    getPrDetails,
    subscribeEvents: (listener: (event: { type: string; data: unknown }) => void) => {
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    },
  },
}));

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

  it('stops asking a computer that does not serve request status, until its link is opened again', async () => {
    getThreadPrStatus.mockRejectedValue(
      Object.assign(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely"), {
        code: 'CHANNEL_NOT_ALLOWED',
      }),
    );
    await mount();
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    await act(async () => setProps({ signal: 'b' }));
    window.dispatchEvent(new Event('focus'));
    setHidden(true);
    setHidden(false);
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);

    const relink = (type: string, data: unknown) => act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    relink('presence', { deviceId: 'other', online: false, remoteControlEnabled: true });
    relink('presence', { deviceId: 'dev', online: true, remoteControlEnabled: true, becameConnectable: false });
    window.dispatchEvent(new Event('focus'));
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);

    getThreadPrStatus.mockResolvedValue([entry('open')]);
    relink('link-closed', { deviceId: 'dev' });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((item) => item.ref.prNumber)).toEqual([7]);
  });

  it('reads again once a refusing computer whose offline read failed is back', async () => {
    const offline = Object.assign(new Error('[DEVICE_OFFLINE] peer is offline'), { code: 'DEVICE_OFFLINE' });
    getThreadPrStatus
      .mockRejectedValueOnce(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely"))
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(offline)
      .mockResolvedValue([entry('open')]);
    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    const emit = (type: string, data: unknown) => act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    emit('link-closed', { deviceId: 'dev' });
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(5);
    emit('presence', { deviceId: 'dev', online: false, remoteControlEnabled: true });
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(5);
    expect(seen).toEqual([]);
    emit('presence', { deviceId: 'dev', online: true, remoteControlEnabled: true, becameConnectable: true });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(6);
    expect(seen.map((item) => item.ref.prNumber)).toEqual([7]);
  });

  it('does not read while a refusing computer goes offline, and reads once it is back', async () => {
    getThreadPrStatus
      .mockRejectedValueOnce(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely"))
      .mockResolvedValue([entry('open')]);
    await mount();
    await advance(0);
    const emit = (type: string, data: unknown) => act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    emit('presence', { deviceId: 'dev', online: false, remoteControlEnabled: true });
    emit('link-closed', { deviceId: 'dev' });
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    emit('presence', { deviceId: 'dev', online: true, remoteControlEnabled: true, becameConnectable: true });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((item) => item.ref.prNumber)).toEqual([7]);
  });

  it('holds a refusal while another computer’s link changes', async () => {
    let refuse: (error: Error) => void = () => {};
    getThreadPrStatus.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    await mount();
    await advance(0);
    act(() => runtimeListeners.forEach((listener) => listener({ type: 'link-closed', data: { deviceId: 'other' } })));
    await act(async () => refuse(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely")));
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
  });

  it('does not hold a refusal that came back over a link closed while it was on its way', async () => {
    let refuse: (error: Error) => void = () => {};
    getThreadPrStatus.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    getThreadPrStatus.mockRejectedValue(new Error('[INVOKE_TIMEOUT] timed out'));
    await mount();
    await advance(0);
    act(() => runtimeListeners.forEach((listener) => listener({ type: 'link-closed', data: { deviceId: 'dev' } })));
    await act(async () => refuse(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely")));
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);
  });

  it.each([
    '[INVOKE_TIMEOUT] timed out',
    "[NOT_FOUND] no local IPC handler for channel 'git-context:pr-refs:list'",
    '[UNSUPPORTED_CAPABILITY] Capability is not supported in host client mode',
    '[CHANNEL_NOT_ALLOWED] Transport disabled by current host policy',
    "[CHANNEL_NOT_ALLOWED] channel 'local-db:sessions:get-many' not allowed remotely",
  ])('keeps retrying after %s', async (message) => {
    getThreadPrStatus.mockRejectedValue(new Error(message));
    await mount();
    await advance(60 * 60_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);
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

  it('re-reads a mounted thread whose status resolved as unsupported when link-accept advertises a new offer', async () => {
    const unsupportedEntry: ThreadPrEntry = {
      ref: entry('open').ref,
      status: { ok: false, owner: 'acme', repo: 'app', prNumber: 7, reason: 'unsupported' },
    };
    const siblingEntry = entry('open');
    let siblingSeen: ThreadPrEntry[] = [];
    function Pair() {
      seen = useThreadPrStatus({ threadId: 'dev::s1', enabled: true, signal: 'a' });
      siblingSeen = useThreadPrStatus({ threadId: 'dev::s2', enabled: true, signal: 'a' });
      return null;
    }
    getThreadPrStatus.mockImplementation(async (threadId) =>
      threadId === 'dev::s1' ? [unsupportedEntry] : [siblingEntry],
    );
    await act(async () => {
      root.render(<Pair />);
    });
    await advance(0);
    expect(seen[0]?.status).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(siblingSeen[0]?.status?.ok).toBe(true);
    await advance(15_000);

    getThreadPrStatus.mockResolvedValue([entry('open')]);
    const callsBefore = getThreadPrStatus.mock.calls.filter((call) => call[0] === 'dev::s1').length;
    act(() =>
      runtimeListeners.forEach((listener) =>
        listener({
          type: 'link-accept',
          data: { deviceId: 'dev', appVersion: '0.2.0', allowlistHash: 'upgraded', capabilities: [] },
        }),
      ),
    );
    await advance(1_200);
    expect(getThreadPrStatus.mock.calls.filter((call) => call[0] === 'dev::s1').length).toBe(callsBefore + 1);
    expect(seen[0]?.status?.ok).toBe(true);
  });

  it('retries once and preserves recovery tracking when link-accept shifts epoch during an unsupported read', async () => {
    const unsupportedEntry: ThreadPrEntry = {
      ref: entry('open').ref,
      status: { ok: false, owner: 'acme', repo: 'app', prNumber: 7, reason: 'unsupported' },
    };
    const emit = (type: string, data: unknown) =>
      act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    let resolveFirst!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce([unsupportedEntry])
      .mockResolvedValue([entry('open')]);

    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);
    emit('link-accept', { deviceId: 'dev', appVersion: '0.1.0', allowlistHash: 'old', capabilities: [] });
    await act(async () => resolveFirst([unsupportedEntry]));
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen[0]?.status).toMatchObject({ ok: false, reason: 'unsupported' });

    await advance(15_000);
    emit('link-closed', { deviceId: 'dev' });
    emit('link-accept', { deviceId: 'dev', appVersion: '0.2.0', allowlistHash: 'new', capabilities: [] });
    await advance(1_200);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
    expect(seen[0]?.status?.ok).toBe(true);
  });

  it('recovers immediately on the one-shot retry when the peer upgrades mid-flight and clears tracking', async () => {
    const unsupportedEntry: ThreadPrEntry = {
      ref: entry('open').ref,
      status: { ok: false, owner: 'acme', repo: 'app', prNumber: 7, reason: 'unsupported' },
    };
    const emit = (type: string, data: unknown) =>
      act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    let resolveFirst!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce([entry('open')]);

    await mount();
    await advance(0);
    emit('link-accept', { deviceId: 'dev', appVersion: '0.2.0', allowlistHash: 'new', capabilities: [] });
    await act(async () => resolveFirst([unsupportedEntry]));
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen[0]?.status?.ok).toBe(true);

    emit('link-closed', { deviceId: 'dev' });
    await advance(15_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
  });

  it('bounds retries when the epoch shifts repeatedly while unsupported resolves, without dropping recovery watch', async () => {
    const unsupportedEntry: ThreadPrEntry = {
      ref: entry('open').ref,
      status: { ok: false, owner: 'acme', repo: 'app', prNumber: 7, reason: 'unsupported' },
    };
    const emit = (type: string, data: unknown) =>
      act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    let seq = 0;
    let flapping = true;
    getThreadPrStatus.mockImplementation(async () => {
      if (!flapping) return [entry('open')];
      seq += 1;
      runtimeListeners.forEach((listener) =>
        listener({
          type: 'link-accept',
          data: { deviceId: 'dev', appVersion: `0.1.${seq}`, allowlistHash: `h-${seq}`, capabilities: [] },
        }),
      );
      return [unsupportedEntry];
    });

    await mount();
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([]);

    flapping = false;
    emit('link-accept', { deviceId: 'dev', appVersion: '0.2.0', allowlistHash: 'stable', capabilities: [] });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
    expect(seen[0]?.status?.ok).toBe(true);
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

// Basis: server-channel-review and engineering-conventions §8.3. A request's details are read over
//   the link to the user's computer, and only for somebody looking: passing over a card reads
//   nothing, looking again within the computer's own minute of cache reads nothing, and a touch,
//   which cannot hover, must still reach the panel without being sent off to GitHub first.
// Coverage gap: new panel; nothing covered when it opens or when it reads.
// Minimal failing input: a pointer crossing a card for 100 ms opening its panel and reading; a
//   second look ten seconds later reading again; a tap on a phone following the card's link; a
//   sweep along the row from an open panel reading every card it crosses, or the one it left the
//   row from; a push listing the previous commit's checks while or after the new read; Tab from a
//   focused card skipping its panel; the pointer leaving a panel the keyboard is in closing it.
// Tier: unit (fake timers, the device read replaced by a fake)
describe('PrStatusPanel details', () => {
  let container: HTMLDivElement;
  let root: Root;
  type Ok = Extract<PrStatusResult, { ok: true }>;

  const open = (patch: Partial<Ok> = {}): ThreadPrEntry => {
    const base = entry('open');
    return {
      ref: base.ref,
      status: {
        ...(base.status as Ok),
        title: 'feat(app): add the thing and everything that goes with it',
        htmlUrl: 'https://evil.example/phish',
        baseBranch: 'main',
        headSha: 'abc123',
        checks: { total: 3, failed: 0, passed: 2, pending: 1, skipped: 0 },
        ...patch,
      },
    };
  };
  // The clock every test here starts from, so a running check's elapsed time is exact.
  const T0 = Date.UTC(2026, 11, 4, 10);
  const details: PrDetails = {
    checks: [
      { id: 'c1', name: 'Review bot', state: 'running', startedAt: T0 - 125_000 },
      { id: 'c2', name: 'CI / check', state: 'passed', startedAt: 0, completedAt: 76_000, url: 'https://github.com/acme/app/actions/runs/1' },
      { id: 'c3', name: 'CI / lint', state: 'passed', startedAt: 0, completedAt: 44_000 },
    ],
    reviewers: [{ login: 'mia', verdict: 'approved' }],
  };

  const render = (entries: ThreadPrEntry[]) =>
    act(() => {
      root.render(
        <I18nProvider>
          <PrStatusPanel threadId="dev::s1" entries={entries} />
        </I18nProvider>,
      );
    });
  const card = () => container.querySelector<HTMLElement>('.nara-pr-card')!;
  const panel = () => document.querySelector<HTMLElement>('.nara-pr-pop');
  const pointer = (el: Element, type: string, pointerType = 'mouse') => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget: document.body });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    act(() => {
      el.dispatchEvent(event);
    });
    return event;
  };
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    vi.useFakeTimers({ now: T0 });
    clearThreadPrStatusCache();
    getPrDetails.mockReset();
    getPrDetails.mockResolvedValue(details);
    // jsdom lays nothing out; a card with no box counts as gone.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 600, bottom: 654, left: 100, right: 336, width: 236, height: 54, x: 100, y: 600, toJSON: () => ({}),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('opens when the pointer rests on a card, and reads the details once for as long as they are fresh', async () => {
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(300);
    // Still on its way across the row: no panel, nothing asked of the computer.
    expect(panel()).toBeNull();
    expect(getPrDetails).not.toHaveBeenCalled();
    await advance(30);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(getPrDetails.mock.calls[0]).toEqual(['dev::s1', open().ref, ['checks', 'reviews'], false, 'abc123']);
    expect(card().getAttribute('aria-expanded')).toBe('true');

    // The whole title, and the way to the request's page: built from its identity.
    const title = panel()!.querySelector<HTMLAnchorElement>('a.nara-pr-pop-title')!;
    expect(title.textContent).toBe('feat(app): add the thing and everything that goes with it');
    expect(title.getAttribute('href')).toBe('https://github.com/acme/app/pull/7');
    expect(panel()!.querySelector('.nara-pr-pop-sub')!.textContent).toBe('acme/app#7feat/thing→ main');
    expect(panel()!.querySelector('.nara-pr-pop-headline')!.textContent).toBe('1 check running');
    expect(
      [...panel()!.querySelectorAll<HTMLElement>('.nara-pr-pop-check')].map((row) => [
        row.dataset.state,
        row.querySelector('.nara-pr-pop-check-name')!.textContent,
        row.querySelector('.nara-pr-pop-check-time')?.textContent,
        row.getAttribute('href'),
      ]),
    ).toEqual([
      ['running', 'Review bot', '2m 5s', null],
      ['passed', 'CI / check', '1m 16s', 'https://github.com/acme/app/actions/runs/1'],
      ['passed', 'CI / lint', '44s', null],
    ]);
    expect([...panel()!.querySelectorAll('.nara-pr-pop-value')].map((value) => value.textContent)).toEqual([
      '2/3',
      'None open',
      'Approved',
    ]);
    expect(panel()!.querySelector('.nara-pr-pop-reviewers')!.textContent).toBe('mia');
    // A check in flight keeps counting.
    await advance(3_000);
    expect(panel()!.querySelector('.nara-pr-pop-check-time')!.textContent).toBe('2m 8s');

    // Moving onto the panel keeps it; leaving both puts it away.
    pointer(card(), 'pointerout');
    pointer(panel()!, 'pointerover');
    await advance(1_000);
    expect(panel()).not.toBeNull();
    pointer(panel()!, 'pointerout');
    await advance(200);
    expect(panel()).toBeNull();

    // Looking again inside the computer's minute of cache asks nothing; after it, once more.
    pointer(card(), 'pointerover');
    await advance(400);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    pointer(card(), 'pointerout');
    await advance(61_000);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(getPrDetails.mock.calls[1]![3]).toBe(false);
  });

  it('shows only the counts when the checks are more than the panel lists or than the card counts', async () => {
    render([open({ checks: { total: 301, failed: 0, passed: 300, pending: 1, skipped: 0 } })]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails.mock.calls[0]![2]).toEqual(['reviews']);

    clearThreadPrStatusCache();
    getPrDetails.mockResolvedValue({
      ...details,
      checks: [...details.checks!, { id: 'c4', name: 'CI / again', state: 'passed' }],
    });
    render([open({ headSha: 'def456' })]);
    pointer(card(), 'pointerout');
    await advance(200);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails.mock.calls.at(-1)![2]).toEqual(['checks', 'reviews']);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(0);
    expect(panel()!.querySelector('.nara-pr-pop-reviewers')!.textContent).toBe('mia');
  });

  it('drops the checks it held once a same-commit refresh lists more than the card counts', async () => {
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);

    getPrDetails.mockResolvedValue({
      ...details,
      checks: [...details.checks!, { id: 'c4', name: 'CI / again', state: 'failed' }],
    });
    render([open({ checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(0);
    expect(panel()!.querySelector('.nara-pr-pop-reviewers')!.textContent).toBe('mia');
  });

  it('does not fall back to held checks that outnumber a lower count on the same commit', async () => {
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);

    let answer: (value: PrDetails) => void = () => undefined;
    getPrDetails.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render([open({ checks: { total: 2, failed: 0, passed: 2, pending: 0, skipped: 0 } })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(0);
    await act(async () => answer({ ...details, checks: null }));
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(0);
  });

  it('asks the computer to look afresh when the status changes under the open panel', async () => {
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    // The same status drawn again is not a change.
    render([open()]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    render([open({ checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    // The computer's cached answer would predate the change.
    expect(getPrDetails.mock.calls[1]![3]).toBe(true);
    expect(panel()!.querySelector('.nara-pr-pop-value')!.textContent).toBe('3/3');
    // The commit is the same, so its checks stayed on show while they were read again.
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);

    // A status read that looks the same (a queued check started) is still the cue to look again
    // once the details are over a minute old, without asking the computer to bypass its cache.
    const same = { checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } };
    await advance(30_000);
    render([open(same)]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    await advance(31_000);
    render([open(same)]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(3);
    expect(getPrDetails.mock.calls[2]![3]).toBe(false);

    // A push: the rows held are the previous commit's, and go at once, before the new read answers.
    let fail!: (error: Error) => void;
    getPrDetails.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    render([open({ ...same, headSha: 'f00d' })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(4);
    expect(getPrDetails.mock.calls[3]![4]).toBe('f00d');
    expect(panel()!.querySelector('.nara-pr-pop-check')).toBeNull();
    expect(panel()!.querySelector('.nara-pr-pop-skeleton')).not.toBeNull();
    // And they do not come back when that read fails.
    fail(new Error('offline'));
    await advance(0);
    expect(panel()!.querySelector('.nara-pr-pop-check')).toBeNull();
    expect(panel()!.querySelector('.nara-pr-pop-note')!.textContent).toBe('Passed 3');
  });

  it('reads nothing for cards the pointer only crosses on its way from an open panel', async () => {
    const first = open();
    const second: ThreadPrEntry = { ref: { ...first.ref, id: 'r2', prNumber: 8 } as SessionPrRef, status: first.status };
    const third: ThreadPrEntry = { ref: { ...first.ref, id: 'r3', prNumber: 9 } as SessionPrRef, status: first.status };
    render([first, second, third]);
    const cards = () => [...container.querySelectorAll<HTMLElement>('.nara-pr-card')];
    pointer(cards()[0]!, 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);

    // Onto the second card and off the row: its panel shows at once and outlives the pointer by
    // a moment, and in neither does it read.
    pointer(cards()[0]!, 'pointerout');
    pointer(cards()[1]!, 'pointerover');
    await advance(100);
    expect(panel()!.getAttribute('aria-label')).toContain('#8');
    pointer(cards()[1]!, 'pointerout');
    await advance(150);
    expect(panel()).not.toBeNull();
    await advance(150);
    expect(panel()).toBeNull();
    expect(getPrDetails).toHaveBeenCalledTimes(1);

    // Back across the second card to the third: only the one rested on reads.
    pointer(cards()[1]!, 'pointerover');
    await advance(80);
    pointer(cards()[1]!, 'pointerout');
    pointer(cards()[2]!, 'pointerover');
    await advance(150);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    await advance(100);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(getPrDetails.mock.calls[1]![1]).toEqual(third.ref);
  });

  it('carries Tab from a focused card into its panel and back out, and Escape back to the card', async () => {
    render([open()]);
    const after = document.createElement('button');
    container.appendChild(after);
    const key = (el: Element, init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      act(() => {
        el.dispatchEvent(event);
      });
      return event;
    };
    act(() => card().focus());
    expect(panel()).not.toBeNull();
    await advance(250);
    expect(getPrDetails).toHaveBeenCalledTimes(1);

    const links = [...panel()!.querySelectorAll<HTMLAnchorElement>('a[href]')];
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://github.com/acme/app/pull/7',
      'https://github.com/acme/app/actions/runs/1',
    ]);
    expect(key(card(), { key: 'Tab' }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(links[0]);
    await advance(500);
    expect(panel()).not.toBeNull();
    // The pointer wandering off does not take the panel from under the keyboard.
    pointer(panel()!, 'pointerover');
    pointer(panel()!, 'pointerout');
    await advance(500);
    expect(document.activeElement).toBe(links[0]);
    // Back from the first link stops on the card; on from the last one leaves from the card, so
    // the key itself moves to what follows it.
    expect(key(links[0]!, { key: 'Tab', shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(card());
    expect(panel()).not.toBeNull();
    act(() => links[1]!.focus());
    expect(key(links[1]!, { key: 'Tab' }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(card());
    act(() => after.focus());
    await advance(200);
    expect(panel()).toBeNull();

    act(() => card().focus());
    key(card(), { key: 'Tab' });
    expect(panel()!.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, { key: 'Escape' });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(card());
  });

  it('opens on a tap instead of leaving, since a touch cannot hover; a mouse click still leaves', async () => {
    render([open()]);
    pointer(card(), 'pointerdown', 'touch');
    const tap = pointer(card(), 'click', 'touch');
    expect(tap.defaultPrevented).toBe(true);
    expect(panel()).not.toBeNull();
    await advance(0);
    // A press elsewhere puts it away.
    pointer(document.body, 'pointerdown', 'touch');
    expect(panel()).toBeNull();

    await advance(2_000);
    pointer(card(), 'pointerdown');
    expect(pointer(card(), 'click').defaultPrevented).toBe(false);
  });

  it('stops reading details from a computer without GitHub reads, until its link is opened again', async () => {
    getPrDetails.mockRejectedValue(
      new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:github-read' not allowed remotely"),
    );
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(panel()!.querySelector('.nara-pr-pop-note')!.textContent).toBe('Running 1 · Passed 2');
    pointer(card(), 'pointerout');
    await advance(21_000);
    render([open({ headSha: 'def456', checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } })]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(panel()!.querySelector('.nara-pr-pop-check')).toBeNull();
    pointer(card(), 'pointerout');
    await advance(300);

    getPrDetails.mockResolvedValue(details);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    await advance(1_000);
    act(() => runtimeListeners.forEach((listener) => listener({ type: 'link-closed', data: { deviceId: 'dev' } })));
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);
  });

  it('reads the details of an open card again as soon as its computer is linked again', async () => {
    getPrDetails.mockRejectedValueOnce(
      new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:github-read' not allowed remotely"),
    );
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    await advance(1_000);
    act(() => runtimeListeners.forEach((listener) => listener({ type: 'link-closed', data: { deviceId: 'dev' } })));
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);
  });

  it('reads the details of an open card again once its refusing computer is back from offline', async () => {
    getPrDetails
      .mockRejectedValueOnce(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:github-read' not allowed remotely"))
      .mockRejectedValueOnce(Object.assign(new Error('[DEVICE_OFFLINE] peer is offline'), { code: 'DEVICE_OFFLINE' }));
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    const emit = (type: string, data: unknown) => act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    emit('link-closed', { deviceId: 'dev' });
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    emit('presence', { deviceId: 'dev', online: false, remoteControlEnabled: true });
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    emit('presence', { deviceId: 'dev', online: true, remoteControlEnabled: true, becameConnectable: true });
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(3);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);
  });

  it('shows the counts in words when the details cannot be read, and asks GitLab for none', async () => {
    getPrDetails.mockRejectedValue(new Error('[INVOKE_TIMEOUT] timed out'));
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(panel()!.querySelector('.nara-pr-pop-check')).toBeNull();
    expect(panel()!.querySelector('.nara-pr-pop-note')!.textContent).toBe('Running 1 · Passed 2');
    // A computer that cannot answer is not asked again on every pass over the card.
    pointer(card(), 'pointerout');
    await advance(300);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    pointer(card(), 'pointerout');
    await advance(300);
    // It is asked again after twenty seconds, for a merged request as for an open one.
    render([open({ status: 'merged' })]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    pointer(card(), 'pointerout');
    await advance(21_000);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(3);
    pointer(card(), 'pointerout');
    await advance(300);

    const mr = open();
    render([{ ref: { ...mr.ref, provider: 'gitlab', host: 'gitlab.com' } as SessionPrRef, status: { ...(mr.status as Ok), provider: 'gitlab', host: 'gitlab.com' } }]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(panel()!.querySelector('.nara-pr-pop-title')!.getAttribute('href')).toBe(
      'https://gitlab.com/acme/app/-/merge_requests/7',
    );
    expect(getPrDetails).toHaveBeenCalledTimes(3);
  });

  it('does not cache local GITHUB_READ_UNSUPPORTED for details and resets channel refusal on link-accept', async () => {
    getPrDetails.mockRejectedValueOnce(
      new Error('[IPC_ERROR] GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries'),
    );
    render([open()]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    pointer(card(), 'pointerout');
    await advance(21_000);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);

    clearThreadPrStatusCache();
    pointer(card(), 'pointerout');
    await advance(300);
    getPrDetails.mockRejectedValueOnce({
      code: 'CHANNEL_NOT_ALLOWED',
      message: "channel 'git-context:github-read' not allowed remotely",
    });
    render([open({ headSha: 'cafe01' })]);
    pointer(card(), 'pointerover');
    await advance(400);
    expect(getPrDetails).toHaveBeenCalledTimes(3);
    act(() =>
      runtimeListeners.forEach((listener) =>
        listener({
          type: 'link-accept',
          data: { deviceId: 'dev', appVersion: '0.2.0', allowlistHash: 'next', capabilities: [] },
        }),
      ),
    );
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(4);
    expect(panel()!.querySelectorAll('.nara-pr-pop-check')).toHaveLength(3);
  });
});
