// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryWorkSummary } from '../historyView';
import { I18nProvider } from '../i18n';
import type { RawMessage } from '../types';
import { resetWorkDetailsWarningsForTest } from '../workDetailsDiagnostics';
import { ActivityGroup } from './ActivityGroup';

type Page = { messages: RawMessage[]; complete: boolean; nextCursor?: string | null };
type Ref = { key: string; revision?: string; contentRevision?: string };

interface Read {
  ref: Ref;
  after?: string;
  signal?: AbortSignal;
  resolve: (page: Page) => void;
  reject: (error: Error) => void;
}

let container: HTMLDivElement;
let root: Root;
let reads: Read[];

const load = (ref: Ref, opts?: { signal?: AbortSignal; after?: string }) =>
  new Promise<Page>((resolve, reject) => {
    reads.push({ ref, after: opts?.after, signal: opts?.signal, resolve, reject });
  });

beforeEach(() => {
  reads = [];
  resetWorkDetailsWarningsForTest();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const toolRead = (file: string): RawMessage[] => [
  {
    id: `${file}-use`,
    role: 'tool_use',
    toolUseId: file,
    content: { toolName: 'Read', input: { file_path: `/repo/${file}` } },
    createdAt: 1_000,
  },
  { id: `${file}-result`, role: 'tool_result', toolUseId: file, content: 'body', createdAt: 1_100 },
];

const whole = (...files: string[]): Page => ({
  messages: files.flatMap(toolRead),
  complete: true,
  nextCursor: null,
});

function render(
  revision: string,
  contentRevision?: string,
  opts?: {
    running?: boolean;
    online?: boolean;
    refreshVisible?: boolean;
    key?: string;
    detailsInvalidationRev?: number;
  },
) {
  const running = opts?.running ?? false;
  const workKey = opts?.key ?? 'work-1';
  const summary: HistoryWorkSummary = {
    key: workKey,
    firstMessageId: 'm-1',
    lastMessageId: 'm-9',
    startedAtMs: 1_000,
    endedAtMs: 2_000,
    isStreaming: running,
    messageCount: 4,
    toolCount: 2,
    revision,
    ...(contentRevision ? { contentRevision } : {}),
  };
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ActivityGroup
          steps={[]}
          running={running}
          online={opts?.online ?? true}
          refreshVisible={opts?.refreshVisible}
          detailsInvalidationRev={opts?.detailsInvalidationRev}
          deferredWork={{ key: workKey, summary }}
          onLoadWorkDetails={load}
        />
      </I18nProvider>,
    );
  });
}

async function settle(action: () => void) {
  await act(async () => {
    action();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

const header = () => container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
const open = () => act(() => header().click());
const rows = () => [...container.querySelectorAll('.nara-activity-list > .nara-activity-item')];
const statusRows = () => container.querySelectorAll('.nara-activity-status-row').length;

describe('ActivityGroup refresh of an open group', () => {
  it('shows the loading row on the first load only and ignores writes elsewhere in the task', async () => {
    render('r:s1', 'c1');
    open();
    expect(statusRows()).toBe(1);
    await settle(() => reads[0]!.resolve(whole('a.ts', 'b.ts')));
    expect(rows()).toHaveLength(2);
    expect(statusRows()).toBe(0);

    const before = rows();
    render('r:s2', 'c1');
    render('r:s3', 'c1');
    expect(reads).toHaveLength(1);
    expect(rows()).toEqual(before);
    expect(statusRows()).toBe(0);
  });

  it('refreshes in place when the content really changed, paging to the end before swapping', async () => {
    render('r:s1', 'c1');
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts', 'b.ts')));
    const kept = rows();

    render('r:s2', 'c2');
    expect(reads).toHaveLength(2);
    expect(rows()).toEqual(kept);
    expect(statusRows()).toBe(0);

    await settle(() =>
      reads[1]!.resolve({ messages: toolRead('a.ts'), complete: false, nextCursor: 'cur-1' }),
    );
    expect(reads[2]?.after).toBe('cur-1');
    expect(rows()).toEqual(kept);
    expect(statusRows()).toBe(0);

    await settle(() => reads[2]!.resolve(whole('b.ts', 'c.ts')));
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toBe(kept[0]);
    expect(container.textContent).toContain('c.ts');
    expect(reads).toHaveLength(3);
  });

  it('keeps the steps when a refresh fails and tries again quietly, later or on the next write', async () => {
    vi.useFakeTimers();
    render('r:s1', 'c1');
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));
    const kept = rows();
    const expectUntouched = () => {
      expect(rows()).toEqual(kept);
      expect(statusRows()).toBe(0);
      expect(container.querySelector('.nara-activity-retry-btn')).toBeNull();
    };

    render('r:s2', 'c2');
    await settle(() => reads[1]!.reject(new Error('timeout')));
    expectUntouched();
    await settle(() => vi.advanceTimersByTime(2_900));
    expect(reads).toHaveLength(2);
    await settle(() => vi.advanceTimersByTime(200));
    expect(reads).toHaveLength(3);

    await settle(() =>
      reads[2]!.resolve({ messages: toolRead('a.ts'), complete: false, nextCursor: null }),
    );
    expectUntouched();
    await settle(() => vi.advanceTimersByTime(3_100));
    expect(reads).toHaveLength(3);
    await settle(() => vi.advanceTimersByTime(3_000));
    expect(reads).toHaveLength(4);
    await settle(() => reads[3]!.reject(new Error('timeout')));

    render('r:s3', 'c2');
    expect(reads).toHaveLength(5);
    await settle(() => reads[4]!.resolve(whole('a.ts', 'b.ts')));
    expect(rows()).toHaveLength(2);
    await settle(() => vi.advanceTimersByTime(120_000));
    expect(reads).toHaveLength(5);
  });

  it.each(['page', 'chat'])('waits to refresh while the %s is hidden and catches up when shown', async (hidden) => {
    vi.useFakeTimers();
    let state = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state as DocumentVisibilityState);
    const show = (revision: string, content: string, shown: boolean) => {
      if (hidden === 'page') {
        state = shown ? 'visible' : 'hidden';
        act(() => void document.dispatchEvent(new Event('visibilitychange')));
      }
      render(revision, content, { refreshVisible: hidden === 'page' || shown });
    };
    show('r:s1', 'c1', true);
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));
    show('r:s2', 'c2', true);
    await settle(() => reads[1]!.reject(new Error('timeout')));

    show('r:s2', 'c2', false);
    await settle(() => vi.advanceTimersByTime(120_000));
    show('r:s3', 'c3', false);
    await settle(() => vi.advanceTimersByTime(120_000));
    expect(reads).toHaveLength(2);
    expect(rows()).toHaveLength(1);

    show('r:s3', 'c3', true);
    expect(reads).toHaveLength(3);
    await settle(() => reads[2]!.resolve(whole('a.ts', 'b.ts')));
    expect(rows()).toHaveLength(2);
  });

  it('records why a quiet refresh failed once, without the error text', async () => {
    vi.useFakeTimers();
    render('r:s1', 'c1');
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));
    render('r:s2', 'c2');
    await settle(() => reads[1]!.resolve({ messages: toolRead('a.ts'), complete: false, nextCursor: null }));
    await settle(() => vi.advanceTimersByTime(3_100));
    await settle(() => reads[2]!.resolve({ messages: toolRead('a.ts'), complete: false, nextCursor: null }));
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ['[nara-work-details] refresh failed', { op: 'work_details_refresh', stage: 'paging', code: 'CURSOR_STUCK' }],
    ]);

    render('r:s3', 'c3');
    await settle(() => reads[3]!.reject(new Error('timed out reading /repo/secret.ts')));
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('secret');
  });

  it('drops a long refresh for the newer content that replaced it', async () => {
    render('r:s1', 'c1');
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));
    const kept = rows();
    render('r:s2', 'c2');
    render('r:s3', 'c3');
    expect(reads).toHaveLength(2);
    await settle(() =>
      reads[1]!.resolve({ messages: toolRead('old.ts'), complete: false, nextCursor: 'cur-1' }),
    );
    expect(rows()).toEqual(kept);
    expect(reads).toHaveLength(3);
    expect(reads[2]!.after).toBeUndefined();
    expect(reads[2]!.ref.contentRevision).toBe('c3');
    render('r:s4', 'c4');
    await settle(() => reads[2]!.resolve(whole('a.ts', 'old.ts')));
    expect(rows()).toEqual(kept);
    expect(reads).toHaveLength(4);
    await settle(() => reads[3]!.resolve(whole('a.ts', 'c.ts')));
    expect(container.textContent).toContain('c.ts');
  });

  it('reads new content after a failed first load even when the raw revision stayed the same', async () => {
    render('r:s1', 'c1');
    open();
    await settle(() => reads[0]!.reject(new Error('timeout')));
    expect(reads).toHaveLength(1);
    render('r:s1', 'c2');
    expect(reads).toHaveLength(2);
  });

  it('continues a partial first load that ends after the computer came back', async () => {
    render('r:s1', 'c1');
    open();
    render('r:s1', 'c1', { online: false });
    render('r:s1', 'c1');
    await settle(() =>
      reads[0]!.resolve({ messages: toolRead('a.ts'), complete: false, nextCursor: 'cur-1' }),
    );
    expect(reads).toHaveLength(2);
    expect(reads[1]!.after).toBe('cur-1');
    await settle(() => reads[1]!.resolve(whole('b.ts')));
    expect(rows()).toHaveLength(2);
    expect(statusRows()).toBe(0);
  });

  it('refreshes silently on a computer that sends no contentRevision', async () => {
    render('r:s1');
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));
    const kept = rows();

    render('r:s2');
    expect(reads).toHaveLength(2);
    expect(rows()).toEqual(kept);
    expect(statusRows()).toBe(0);
    await settle(() => reads[1]!.resolve(whole('a.ts')));
    expect(rows()).toEqual(kept);
    expect(reads).toHaveLength(2);
  });

  it('keeps what a running group read when it finishes and catches up without a loading row', async () => {
    render('r1', undefined, { running: true });
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));
    render('r2', undefined, { running: true });
    expect(statusRows()).toBe(0);
    expect(rows()).toHaveLength(1);

    render('r3:s1', 'c1');
    expect(reads[1]!.signal?.aborted).toBe(true);
    open();
    expect(rows()).toHaveLength(1);
    expect(statusRows()).toBe(0);
    expect(reads.at(-1)!.ref).toMatchObject({ revision: 'r3:s1', contentRevision: 'c1' });
    const count = reads.length;
    await settle(() => reads.at(-1)!.resolve(whole('a.ts', 'b.ts')));
    expect(rows()).toHaveLength(2);
    render('r3:s2', 'c1');
    expect(reads).toHaveLength(count);
  });

  it('reads again once the computer is back, for a failed first load and a failed refresh', async () => {
    render('r:s1', 'c1', { online: false });
    open();
    await settle(() => reads[0]!.reject(new Error('offline')));
    expect(container.querySelector('.nara-activity-retry-btn')).not.toBeNull();
    expect(reads).toHaveLength(1);

    render('r:s1', 'c1');
    expect(reads).toHaveLength(2);
    await settle(() => reads[1]!.resolve(whole('a.ts')));
    expect(rows()).toHaveLength(1);

    render('r:s2', 'c2');
    render('r:s2', 'c2', { online: false });
    render('r:s2', 'c2');
    await settle(() => reads[2]!.reject(new Error('link dropped')));
    expect(statusRows()).toBe(0);
    expect(reads).toHaveLength(4);
    await settle(() => reads[3]!.resolve(whole('a.ts', 'b.ts')));
    expect(rows()).toHaveLength(2);
  });

  it('resets silent refresh backoff after reconnecting, invalidation, or switching work groups', async () => {
    vi.useFakeTimers();
    render('r:s1', 'c1');
    open();
    await settle(() => reads[0]!.resolve(whole('a.ts')));

    render('r:s2', 'c2');
    await settle(() => reads[1]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(3_000));
    expect(reads).toHaveLength(3);
    await settle(() => reads[2]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(6_000));
    expect(reads).toHaveLength(4);
    await settle(() => reads[3]!.reject(new Error('timeout')));

    render('r:s2', 'c2', { online: false });
    render('r:s2', 'c2', { online: true });
    expect(reads).toHaveLength(5);
    await settle(() => reads[4]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(3_000));
    expect(reads).toHaveLength(6);
    await settle(() => reads[5]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(6_000));
    expect(reads).toHaveLength(7);
    await settle(() => reads[6]!.reject(new Error('timeout')));

    render('r:s2', 'c2', { detailsInvalidationRev: 1 });
    expect(reads).toHaveLength(8);
    await settle(() => reads[7]!.resolve(whole('a.ts')));
    render('r:s3', 'c3', { detailsInvalidationRev: 1 });
    expect(reads).toHaveLength(9);
    await settle(() => reads[8]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(3_000));
    expect(reads).toHaveLength(10);
    await settle(() => reads[9]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(6_000));
    expect(reads).toHaveLength(11);
    await settle(() => reads[10]!.reject(new Error('timeout')));

    render('r:k2:1', 'c1', { key: 'work-2', detailsInvalidationRev: 1 });
    expect(reads).toHaveLength(12);
    await settle(() => reads[11]!.resolve(whole('a.ts')));
    render('r:k2:2', 'c2', { key: 'work-2', detailsInvalidationRev: 1 });
    expect(reads).toHaveLength(13);
    await settle(() => reads[12]!.reject(new Error('timeout')));
    await settle(() => vi.advanceTimersByTime(3_000));
    expect(reads).toHaveLength(14);
  });
});
