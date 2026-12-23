// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadPrEntry } from './prStatus';

const { getThreadPrStatus } = vi.hoisted(() => ({ getThreadPrStatus: vi.fn() }));
vi.mock('./api', () => ({ api: { getThreadPrStatus, subscribeEvents: () => () => {} } }));

import { isPrRowUnanswered, MAX_PR_ROWS_READ, showPrRow } from './prRowReads';
import { clearThreadPrStatusCache, notifyPrRefsChanged, threadPrCache } from './threadPrStatusCache';

const live = [
  {
    ref: { owner: 'acme', repo: 'app', prNumber: 7, id: 'r7', sessionId: 's1', url: '' },
    status: { ok: true, owner: 'acme', repo: 'app', prNumber: 7, status: 'open' },
  },
] as unknown as ThreadPrEntry[];

const asked = () => getThreadPrStatus.mock.calls.map((call) => call[0] as string);
let leaves: Array<() => void> = [];
const show = (threadId: string) => {
  const leave = showPrRow(threadId);
  leaves.push(leave);
  return leave;
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  clearThreadPrStatusCache();
  getThreadPrStatus.mockReset();
  getThreadPrStatus.mockResolvedValue([]);
});

afterEach(async () => {
  for (const leave of leaves) leave();
  leaves = [];
  await vi.advanceTimersByTimeAsync(1_000);
  vi.useRealTimers();
});

describe('reading pull request marks for rows on screen', () => {
  it('skips rows that only passed by and reads the ones that stayed once', async () => {
    const passing = show('dev::gone');
    show('dev::kept');
    await vi.advanceTimersByTimeAsync(300);
    passing();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked()).toEqual(['dev::kept']);
    expect(threadPrCache.entries.get('dev::kept')?.entries).toEqual([]);
  });

  it('asks each computer two at a time and never for more than the row limit', async () => {
    const answers: Array<(value: ThreadPrEntry[]) => void> = [];
    getThreadPrStatus.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    for (let index = 0; index < MAX_PR_ROWS_READ + 10; index += 1) show(`dev::s${index}`);
    await vi.advanceTimersByTimeAsync(700);
    expect(asked()).toHaveLength(2);
    while (answers.length > 0) {
      answers.shift()!([]);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(asked()).toHaveLength(MAX_PR_ROWS_READ);
  });

  it('reads an open request again after five minutes and a task without any after thirty', async () => {
    getThreadPrStatus.mockImplementation(async (threadId: string) =>
      threadId === 'dev::live' ? live : [],
    );
    show('dev::live');
    show('dev::none');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked()).toEqual(['dev::live', 'dev::none']);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(asked()).toEqual(['dev::live', 'dev::none', 'dev::live']);
    notifyPrRefsChanged('dev', 'none');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked().at(-1)).toBe('dev::none');
  });

  it('says a row is unread when no answer came, until one does', async () => {
    getThreadPrStatus.mockRejectedValueOnce(new Error('timed out'));
    show('dev::s1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(isPrRowUnanswered('dev::s1')).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(asked()).toHaveLength(2);
    expect(isPrRowUnanswered('dev::s1')).toBe(false);
  });

  it('sends nothing while the page is hidden', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    show('dev::s1');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(asked()).toEqual([]);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked()).toEqual(['dev::s1']);
    hidden.mockRestore();
  });
});
