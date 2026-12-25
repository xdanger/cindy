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

const { getThreadPrStatus, getPrDetails, runtimeListeners } = vi.hoisted(() => ({
  getThreadPrStatus:
    vi.fn<(threadId: string, skip?: readonly string[], signal?: AbortSignal) => Promise<ThreadPrEntry[]>>(),
  getPrDetails:
    vi.fn<(threadId: string, ref: unknown, kinds: readonly string[], refresh?: boolean) => Promise<PrDetails>>(),
  runtimeListeners: new Set<(event: { type: string; data: unknown }) => void>(),
}));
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

import { ThreadPrSection } from './components/ThreadPrSection';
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

describe('ThreadPrSection', () => {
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
          <ThreadPrSection threadId="dev::s1" entries={entries} />
        </I18nProvider>,
      );
    });

  const cards = () => [...container.querySelectorAll<HTMLElement>('.nara-pr-card')];

  it('separates disclosure button from the external PR number link and builds URL from identity', () => {
    const open = entry('open');
    render([
      {
        ref: open.ref,
        status: {
          ...(open.status as Extract<PrStatusResult, { ok: true }>),
          title: 'feat(app): add the thing',
          htmlUrl: 'https://evil.example/phish',
          checks: { total: 6, failed: 2, passed: 3, pending: 1, skipped: 0 },
          unresolvedCount: 3,
        },
      },
    ]);
    const card = cards()[0]!;
    const toggle = card.querySelector<HTMLButtonElement>('button.nara-pr-card-toggle')!;
    const link = card.querySelector<HTMLAnchorElement>('a.nara-pr-card-link')!;
    expect(toggle.contains(link)).toBe(false);
    expect(link.getAttribute('href')).toBe('https://github.com/acme/app/pull/7');
    expect(card.dataset.state).toBe('open');
    expect(card.querySelector('.nara-pr-card-title')!.textContent).toBe('add the thing');
    expect(card.querySelector('.nara-pr-card-id')!.textContent).toBe('#7');
    expect([...card.querySelectorAll('.nara-pr-card-mark')].map((mark) => mark.textContent)).toEqual([
      '3',
    ]);
    expect(card.querySelector('.nara-pr-signal')!.textContent).toBe('2 checks failed');
    expect(
      [...card.querySelectorAll<HTMLElement>('.nara-pr-meter-part')].map((part) => [
        part.dataset.kind,
        part.style.flexGrow,
      ]),
    ).toEqual([
      ['failed', '2'],
      ['passed', '3'],
      ['pending', '1'],
    ]);
    expect(toggle.getAttribute('aria-label')).toBe(
      'acme/app#7 · feat(app): add the thing · 2 checks failed · Failed 2 · Running 1 · Passed 3 · Unresolved review comments 3',
    );
  });

  it('keeps the order it is given, renders more than 10 cards, and qualifies repo names across repos', () => {
    const first = entry('merged');
    const second: ThreadPrEntry = {
      ref: { ...first.ref, id: 'r2', repo: 'site', prNumber: 12 } as SessionPrRef,
      status: null,
    };
    render([second, first]);
    expect(cards().map((card) => card.querySelector('.nara-pr-card-id')!.textContent)).toEqual([
      'site#12',
      'app#7',
    ]);
    const fork: ThreadPrEntry = {
      ref: { ...first.ref, id: 'r3', owner: 'me' } as SessionPrRef,
      status: null,
    };
    render([second, first, fork]);
    expect(cards().map((card) => card.querySelector('.nara-pr-card-id')!.textContent)).toEqual([
      'site#12',
      'acme/app#7',
      'me/app#7',
    ]);
    render([second, first]);
    expect(cards().map((card) => card.dataset.state)).toEqual(['unknown', 'merged']);
    expect(cards()[1]!.querySelector('.nara-pr-meter')).toBeNull();
    expect(cards()[1]!.querySelector('.nara-pr-card-mark')).toBeNull();

    const fifteen = Array.from({ length: 15 }, (_, idx) => ({
      ref: { ...first.ref, id: `r-${idx + 1}`, prNumber: idx + 1 } as SessionPrRef,
      status: first.status,
    }));
    render(fifteen);
    expect(cards()).toHaveLength(2);
    expect(container.querySelector('.nara-rside-section-count')!.textContent).toBe('15');
    const fold = container.querySelector<HTMLButtonElement>('.nara-pr-fold')!;
    expect(fold.textContent).toContain('13');
    act(() => fold.click());
    expect(cards()).toHaveLength(15);

    render(fifteen.map((item) => ({ ...item, status: entry('open').status })));
    expect(cards()).toHaveLength(15);
    expect(container.querySelector('.nara-pr-fold')).toBeNull();

    render([]);
    expect(container.querySelector('.nara-pr-panel')).toBeNull();
  });

  it('holds the order while a pointer is over the cards and applies the latest one after it leaves', () => {
    vi.useFakeTimers();
    getPrDetails.mockResolvedValue({ checks: null, reviewers: null });
    try {
      const at = (prNumber: number, state: 'open' | 'draft' = 'open'): ThreadPrEntry => {
        const base = entry(state);
        return { ...base, ref: { ...base.ref, id: `r${prNumber}`, prNumber } as SessionPrRef };
      };
      const shown = () => cards().map((card) => card.querySelector('.nara-pr-card-id')!.textContent);
      const point = (type: string, target: Element) =>
        act(() => {
          const event = new MouseEvent(type, { bubbles: true, relatedTarget: null });
          Object.defineProperty(event, 'pointerType', { value: 'mouse' });
          target.dispatchEvent(event);
        });
      render([at(1), at(2)]);
      point('pointerover', cards()[0]!);
      render([at(2, 'draft'), at(1)]);
      expect(shown()).toEqual(['#1', '#2']);
      expect(cards()[1]!.dataset.state).toBe('draft');
      point('pointerout', cards()[0]!);
      expect(shown()).toEqual(['#1', '#2']);
      act(() => vi.advanceTimersByTime(500));
      expect(shown()).toEqual(['#2', '#1']);

      act(() => cards()[0]!.querySelector<HTMLButtonElement>('.nara-pr-card-toggle')!.click());
      render([at(1), at(2, 'draft')]);
      expect(shown()).toEqual(['#2', '#1']);
      act(() => cards()[0]!.querySelector<HTMLButtonElement>('.nara-pr-card-toggle')!.click());
      expect(shown()).toEqual(['#1', '#2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a request whose address cannot be built without a link', () => {
    const base = entry('open');
    render([
      {
        ref: { ...base.ref, provider: 'gitlab', host: 'not a host' } as SessionPrRef,
        status: null,
      },
    ]);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('.nara-pr-card-id')!.textContent).toBe('!7');
  });
});

describe('ThreadPrSection inline details', () => {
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
  const T0 = Date.UTC(2026, 11, 4, 10);
  const details: PrDetails = {
    checks: [
      { id: 'c1', name: 'Review bot', state: 'running', startedAt: T0 - 125_000 },
      {
        id: 'c2',
        name: 'CI / check',
        state: 'passed',
        startedAt: 0,
        completedAt: 76_000,
        url: 'https://github.com/acme/app/actions/runs/1',
      },
      { id: 'c3', name: 'CI / lint', state: 'passed', startedAt: 0, completedAt: 44_000 },
    ],
    reviewers: [{ login: 'mia', verdict: 'approved' }],
  };

  const render = (entries: ThreadPrEntry[]) =>
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadPrSection threadId="dev::s1" entries={entries} />
        </I18nProvider>,
      );
    });
  const toggleBtn = () => container.querySelector<HTMLButtonElement>('button.nara-pr-card-toggle')!;
  const detailBody = () => container.querySelector<HTMLElement>('.nara-pr-detail');
  const clickToggle = () =>
    act(() => {
      toggleBtn().click();
    });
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

  it('expands inline on click, fetches details lazily once per cache window, and ticks running checks', async () => {
    render([open()]);
    expect(detailBody()).toBeNull();
    expect(getPrDetails).not.toHaveBeenCalled();

    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(getPrDetails.mock.calls[0]).toEqual([
      'dev::s1',
      open().ref,
      ['checks', 'reviews'],
      false,
      'abc123',
    ]);
    expect(toggleBtn().getAttribute('aria-expanded')).toBe('true');

    expect(container.querySelector('.nara-pr-card-title')!.textContent).toBe(
      'add the thing and everything that goes with it',
    );
    expect(detailBody()!.querySelector('.nara-pr-detail-sub')!.textContent).toBe(
      'acme/appfeat/thing→ main',
    );
    expect(container.querySelector('.nara-pr-signal')!.textContent).toBe('1 check running');
    expect(
      [...detailBody()!.querySelectorAll<HTMLElement>('.nara-pr-detail-check')].map((row) => [
        row.dataset.state,
        row.querySelector('.nara-pr-detail-check-name')!.textContent,
        row.querySelector('.nara-pr-detail-check-time')?.textContent,
        row.getAttribute('href'),
      ]),
    ).toEqual([
      ['running', 'Review bot', '2m 5s', null],
      ['passed', 'CI / check', '1m 16s', 'https://github.com/acme/app/actions/runs/1'],
      ['passed', 'CI / lint', '44s', null],
    ]);
    expect(
      [...detailBody()!.querySelectorAll('.nara-pr-detail-value')].map((value) => value.textContent),
    ).toEqual(['Running 1 · Passed 2', 'None open', 'Approved']);
    expect(detailBody()!.querySelector('.nara-pr-detail-reviewers')!.textContent).toBe('mia');

    await advance(3_000);
    expect(detailBody()!.querySelector('.nara-pr-detail-check-time')!.textContent).toBe('2m 8s');

    clickToggle();
    expect(toggleBtn().getAttribute('aria-expanded')).toBe('false');
    await advance(500);
    expect(detailBody()).toBeNull();
    clickToggle();
    await advance(0);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);
    expect(getPrDetails).toHaveBeenCalledTimes(1);

    clickToggle();
    await advance(61_000);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(getPrDetails.mock.calls[1]![3]).toBe(false);
  });

  it('keeps cancelled and timed-out checks in view with their own labels when a long list folds', async () => {
    const passed = Array.from({ length: 8 }, (_, index) => ({
      id: `p${index}`,
      name: `passed ${index}`,
      state: 'passed' as const,
    }));
    getPrDetails.mockResolvedValue({
      checks: [
        { id: 'c', name: 'deploy', state: 'cancelled' },
        { id: 't', name: 'e2e', state: 'timedOut' },
        ...passed,
      ],
      reviewers: null,
    });
    render([open({ checks: { total: 10, failed: 2, passed: 8, pending: 0, skipped: 0 } })]);
    clickToggle();
    await advance(0);
    const shown = detailBody()!.querySelector('.nara-pr-detail-checks')!;
    expect(
      [...shown.querySelectorAll<HTMLElement>('.nara-pr-detail-check')].map((row) => [
        row.dataset.state,
        row.querySelector('.nara-pr-detail-check-name')!.textContent,
        row.querySelector('.nara-pr-detail-check-icon')!.getAttribute('aria-label'),
      ]),
    ).toEqual([
      ['cancelled', 'deploy', 'Cancelled'],
      ['timedOut', 'e2e', 'Timed out'],
    ]);
    expect(detailBody()!.querySelector('.nara-pr-fold')!.textContent).not.toContain('Skipped');
  });

  it('shows only the counts when the checks are more than the panel lists or than the card counts', async () => {
    render([open({ checks: { total: 301, failed: 0, passed: 300, pending: 1, skipped: 0 } })]);
    clickToggle();
    await advance(0);
    expect(getPrDetails.mock.calls[0]![2]).toEqual(['reviews']);

    clearThreadPrStatusCache();
    getPrDetails.mockResolvedValue({
      ...details,
      checks: [...details.checks!, { id: 'c4', name: 'CI / again', state: 'passed' }],
    });
    render([open({ headSha: 'def456' })]);
    clickToggle();
    clickToggle();
    await advance(0);
    expect(getPrDetails.mock.calls.at(-1)![2]).toEqual(['checks', 'reviews']);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(0);
    expect(detailBody()!.querySelector('.nara-pr-detail-reviewers')!.textContent).toBe('mia');
  });

  it('drops the checks it held once a same-commit refresh lists more than the card counts', async () => {
    render([open()]);
    clickToggle();
    await advance(0);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);

    getPrDetails.mockResolvedValue({
      ...details,
      checks: [...details.checks!, { id: 'c4', name: 'CI / again', state: 'failed' }],
    });
    render([open({ checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(0);
    expect(detailBody()!.querySelector('.nara-pr-detail-reviewers')!.textContent).toBe('mia');
  });

  it('does not fall back to held checks that outnumber a lower count on the same commit', async () => {
    render([open()]);
    clickToggle();
    await advance(0);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);

    let answer: (value: PrDetails) => void = () => undefined;
    getPrDetails.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render([open({ checks: { total: 2, failed: 0, passed: 2, pending: 0, skipped: 0 } })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(0);
    await act(async () => answer({ ...details, checks: null }));
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(0);
  });

  it('refreshes open details on status changes and clears checks when headSha changes', async () => {
    render([open()]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);

    render([open()]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);

    render([open({ checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 } })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(getPrDetails.mock.calls[1]![3]).toBe(true);
    expect(detailBody()!.querySelector('.nara-pr-detail-value')!.textContent).toBe('3/3');
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);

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

    let fail!: (error: Error) => void;
    getPrDetails.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    render([open({ ...same, headSha: 'f00d' })]);
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(4);
    expect(getPrDetails.mock.calls[3]![4]).toBe('f00d');
    expect(detailBody()!.querySelector('.nara-pr-detail-check')).toBeNull();
    expect(detailBody()!.querySelector('.nara-pr-detail-skeleton')).not.toBeNull();
    fail(new Error('offline'));
    await advance(0);
    expect(detailBody()!.querySelector('.nara-pr-detail-check')).toBeNull();
    expect(detailBody()!.querySelector('.nara-pr-detail-value')!.textContent).toBe('3/3');
  });

  it('stops reading details from a computer without GitHub reads until its link is reset', async () => {
    getPrDetails.mockRejectedValue(
      new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:github-read' not allowed remotely"),
    );
    render([open()]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(detailBody()!.querySelector('.nara-pr-detail-value')!.textContent).toBe(
      'Running 1 · Passed 2',
    );
    clickToggle();
    await advance(21_000);
    render([
      open({
        headSha: 'def456',
        checks: { total: 3, failed: 0, passed: 3, pending: 0, skipped: 0 },
      }),
    ]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(detailBody()!.querySelector('.nara-pr-detail-check')).toBeNull();

    getPrDetails.mockResolvedValue(details);
    act(() =>
      runtimeListeners.forEach((listener) =>
        listener({ type: 'link-closed', data: { deviceId: 'dev' } }),
      ),
    );
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);
  });

  it('reads details of an open card again once its refusing computer is back from offline', async () => {
    getPrDetails
      .mockRejectedValueOnce(
        new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:github-read' not allowed remotely"),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('[DEVICE_OFFLINE] peer is offline'), { code: 'DEVICE_OFFLINE' }),
      );
    render([open()]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    const emit = (type: string, data: unknown) =>
      act(() => runtimeListeners.forEach((listener) => listener({ type, data })));
    emit('link-closed', { deviceId: 'dev' });
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    emit('presence', { deviceId: 'dev', online: false, remoteControlEnabled: true });
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    emit('presence', {
      deviceId: 'dev',
      online: true,
      remoteControlEnabled: true,
      becameConnectable: true,
    });
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(3);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);
  });

  it('backs off failed detail reads for 20 seconds and asks GitLab for none', async () => {
    getPrDetails.mockRejectedValue(new Error('[INVOKE_TIMEOUT] timed out'));
    render([open()]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    expect(detailBody()!.querySelector('.nara-pr-detail-check')).toBeNull();
    expect(detailBody()!.querySelector('.nara-pr-detail-value')!.textContent).toBe(
      'Running 1 · Passed 2',
    );
    clickToggle();
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    clickToggle();

    render([open({ status: 'merged' })]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    clickToggle();
    await advance(21_000);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(3);
    clickToggle();

    const mr = open();
    render([
      {
        ref: { ...mr.ref, provider: 'gitlab', host: 'gitlab.com' } as SessionPrRef,
        status: { ...(mr.status as Ok), provider: 'gitlab', host: 'gitlab.com' },
      },
    ]);
    clickToggle();
    await advance(0);
    expect(container.querySelector<HTMLAnchorElement>('a.nara-pr-card-link')!.getAttribute('href')).toBe(
      'https://gitlab.com/acme/app/-/merge_requests/7',
    );
    expect(getPrDetails).toHaveBeenCalledTimes(3);
  });

  it('does not cache local GITHUB_READ_UNSUPPORTED for details and resets channel refusal on link-accept', async () => {
    getPrDetails.mockRejectedValueOnce(
      new Error(
        '[IPC_ERROR] GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries',
      ),
    );
    render([open()]);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(1);
    clickToggle();
    await advance(21_000);
    clickToggle();
    await advance(0);
    expect(getPrDetails).toHaveBeenCalledTimes(2);
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);

    clearThreadPrStatusCache();
    clickToggle();
    getPrDetails.mockRejectedValueOnce({
      code: 'CHANNEL_NOT_ALLOWED',
      message: "channel 'git-context:github-read' not allowed remotely",
    });
    render([open({ headSha: 'cafe01' })]);
    clickToggle();
    await advance(0);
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
    expect(detailBody()!.querySelectorAll('.nara-pr-detail-check')).toHaveLength(3);
  });

  it('pauses running PR check elapsed timer while hidden and catches up immediately on return', async () => {
    render([open()]);
    clickToggle();
    await advance(0);
    expect(detailBody()!.querySelector('.nara-pr-detail-check-time')!.textContent).toBe('2m 5s');

    act(() => setHidden(true));
    await advance(10_000);
    expect(detailBody()!.querySelector('.nara-pr-detail-check-time')!.textContent).toBe('2m 5s');

    act(() => setHidden(false));
    expect(detailBody()!.querySelector('.nara-pr-detail-check-time')!.textContent).toBe('2m 15s');
  });
});
