import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUDDY_READ_MIN_INTERVAL_MS, BuddyReadReports } from './buddyReadReports';
import { diagnosticsReporter } from './diagnosticsReporter';
import type { BuddyReadMark } from './types';

const ONLINE = new Set(['dev-1']);
const OFFLINE = new Set<string>();
const mark = (lastReadAt: number): BuddyReadMark => ({
  executorId: 'dev-1',
  botId: 'bot-1',
  threadId: 'dev-1::sess-1',
  lastReadAt,
});
const flushed = () => vi.advanceTimersByTimeAsync(0);

describe('BuddyReadReports', () => {
  let record: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    record = vi.spyOn(diagnosticsReporter, 'record').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('sends each newer position once and never moves backwards', async () => {
    const send = vi.fn(async () => undefined);
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 100);
    reports.report(mark(100), 200);
    reports.report(mark(100), 200);
    reports.report(mark(100), 150);
    await vi.advanceTimersByTimeAsync(BUDDY_READ_MIN_INTERVAL_MS * 3);
    expect(send.mock.calls).toEqual([['dev-1', 'bot-1', 200]]);
    expect(reports.position(mark(100))).toBe(200);
  });

  it('throttles a burst into the first and the latest position', async () => {
    let release = () => {};
    const send = vi
      .fn<(deviceId: string, botId: string, at: number) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockResolvedValue(undefined);
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    reports.report(mark(100), 300);
    reports.report(mark(100), 400);
    release();
    await flushed();
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BUDDY_READ_MIN_INTERVAL_MS);
    expect(send.mock.calls.map((call) => call[2])).toEqual([200, 400]);
  });

  it('holds a position while the device is away and sends it once it is back', async () => {
    const send = vi.fn(async () => undefined);
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], OFFLINE);
    reports.report(mark(100), 200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
    reports.sync([], ONLINE);
    await flushed();
    expect(send).not.toHaveBeenCalled();
    reports.sync([mark(100)], ONLINE);
    await flushed();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('drops a held position another device has already passed', async () => {
    const send = vi.fn(async () => undefined);
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], OFFLINE);
    reports.report(mark(100), 200);
    reports.sync([mark(250)], ONLINE);
    await flushed();
    expect(send).not.toHaveBeenCalled();
    expect(reports.position(mark(100))).toBe(250);
  });

  it('retries failures a few times, then waits for a newer reply or a reconnect', async () => {
    const send = vi.fn(async () => {
      throw new Error('timed out');
    });
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(send).toHaveBeenCalledTimes(4);
    reports.report(mark(100), 300);
    await flushed();
    expect(send).toHaveBeenCalledTimes(5);
    expect(record).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const settled = send.mock.calls.length;
    reports.sync([mark(100)], OFFLINE);
    reports.sync([mark(100)], ONLINE);
    await flushed();
    expect(send).toHaveBeenCalledTimes(settled + 1);
  });

  it('keeps a position the Host confirmed only in part and asks again', async () => {
    const send = vi
      .fn<(deviceId: string, botId: string, at: number) => Promise<unknown>>()
      .mockResolvedValueOnce({ effects: [], lastReadAt: 150 })
      .mockResolvedValue({ effects: [], lastReadAt: 200 });
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(send.mock.calls.map((call) => call[2])).toEqual([200, 200]);
  });

  it('sends a newer reply seen while an older report was failing', async () => {
    let fail = (_error: Error) => {};
    const send = vi
      .fn<(deviceId: string, botId: string, at: number) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue(undefined);
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    reports.report(mark(100), 300);
    fail(new Error('timed out'));
    await vi.advanceTimersByTimeAsync(BUDDY_READ_MIN_INTERVAL_MS);
    expect(send.mock.calls.map((call) => call[2])).toEqual([200, 300]);
  });

  it('stops asking a Host without the action until that Host reconnects', async () => {
    const send = vi.fn(async () => {
      throw Object.assign(new Error('Unknown buddy action'), { code: 'UNSUPPORTED_CAPABILITY' });
    });
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    reports.report(mark(100), 300);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
    reports.sync([mark(100)], OFFLINE);
    reports.sync([mark(100)], ONLINE);
    await flushed();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps the minimum interval when a newer reply or a reconnect resets the back-off', async () => {
    const send = vi.fn(async (_deviceId: string, _botId: string, _at: number) => {
      throw new Error('timed out');
    });
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    await flushed();
    reports.report(mark(100), 300);
    reports.sync([mark(100)], OFFLINE);
    reports.sync([mark(100)], ONLINE);
    await vi.advanceTimersByTimeAsync(BUDDY_READ_MIN_INTERVAL_MS - 1);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.map((call) => call[2])).toEqual([200, 300]);
  });

  it('ignores a failure from before the reconnect', async () => {
    let fail = (_error: Error) => {};
    const send = vi
      .fn<(deviceId: string, botId: string, at: number) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue(undefined);
    const reports = new BuddyReadReports(send);
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    reports.sync([mark(100)], OFFLINE);
    reports.sync([mark(100)], ONLINE);
    fail(Object.assign(new Error('Unknown buddy action'), { code: 'UNSUPPORTED_CAPABILITY' }));
    await vi.advanceTimersByTimeAsync(BUDDY_READ_MIN_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('records one controlled diagnostic per device outage', async () => {
    let failing = true;
    const send = vi.fn(async () => {
      if (failing) throw new Error('timeout reading "Secret plans"');
    });
    const reports = new BuddyReadReports(send);
    const other = { ...mark(100), botId: 'bot-2', threadId: 'dev-1::sess-2' };
    const settle = () => vi.advanceTimersByTimeAsync(10 * 60_000);
    reports.sync([mark(100), other], ONLINE);
    reports.report(mark(100), 200);
    reports.report(other, 200);
    await settle();
    reports.report(mark(100), 300);
    await settle();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      level: 'warn',
      category: 'sync-error',
      code: 'BUDDY_READ_RETRY_EXHAUSTED',
      message: 'Buddy read retries exhausted',
      runnerId: 'dev-1',
      meta: { attempts: 3, errorCode: 'SYNC_TIMEOUT' },
    });
    failing = false;
    reports.report(mark(100), 400);
    await settle();
    failing = true;
    reports.report(mark(100), 500);
    await settle();
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('drops an unfinished report and its diagnostic when the account changes', async () => {
    let fail = (_error: Error) => {};
    const send = vi.fn(() => new Promise((_resolve, reject) => (fail = reject)));
    const reports = new BuddyReadReports(send);
    reports.setScope('a');
    reports.sync([mark(100)], ONLINE);
    reports.report(mark(100), 200);
    reports.setScope('b');
    fail(new Error('timed out'));
    reports.report(mark(100), 300);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('forgets positions when the account changes', async () => {
    const send = vi.fn(async () => undefined);
    const reports = new BuddyReadReports(send);
    reports.setScope('a');
    reports.sync([mark(100)], OFFLINE);
    reports.report(mark(100), 200);
    reports.setScope('b');
    reports.sync([mark(100)], ONLINE);
    await flushed();
    expect(send).not.toHaveBeenCalled();
    expect(reports.position(mark(100))).toBe(0);
  });
});
