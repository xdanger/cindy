// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryWorkLine, HistoryWorkReference, HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { I18nProvider } from '../i18n';
import { historyWorkLinesToActivitySteps } from '../historyView';
import type { RawMessage } from '../types';
import { ActivityGroup, type ActivityFileLinks } from './ActivityGroup';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const T0 = Date.UTC(2026, 11, 12, 2, 0, 0);

function makeSummary(
  lines: HistoryWorkLine[],
  opts?: { revision?: string; previewRevision?: string | null },
): HistoryWorkSummary {
  const previewRevision = opts?.previewRevision === undefined ? 'prev-1' : opts.previewRevision;
  return {
    key: 'work-live',
    firstMessageId: 'm-1',
    lastMessageId: 'm-9',
    startedAtMs: T0,
    endedAtMs: T0 + 12_000,
    isStreaming: true,
    messageCount: 9,
    toolCount: 4,
    revision: opts?.revision ?? 'rev-1',
    lines,
    ...(previewRevision
      ? {
          preview: {
            key: 'work-live:preview',
            firstMessageId: 'm-5',
            lastMessageId: 'm-9',
            startedAtMs: T0 + 5_000,
            endedAtMs: T0 + 12_000,
            isStreaming: true,
            messageCount: 4,
            toolCount: 2,
            revision: previewRevision,
          },
        }
      : {}),
  };
}

describe('ActivityGroup live preview direct step expansion', () => {
  it('renders chevrons on collapsed workLines preview rows and hydrates command, file, and thinking details inline via summary.preview', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-cmd',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'git log -n 5' },
        status: 'done',
      },
      {
        kind: 'tool',
        key: 'c-read',
        toolName: 'Read',
        descriptor: { kind: 'file', action: 'read', filePath: '/repo/wrangler.jsonc', fileName: 'wrangler.jsonc' },
        status: 'done',
      },
      {
        kind: 'thinking',
        key: 'c-think',
        text: 'Suspecting a persistent storage mismatch...',
        truncated: true,
      },
    ];
    const summary = makeSummary(lines);
    const steps = historyWorkLinesToActivitySteps(lines, 'work-live');
    let resolvePreview!: (result: { messages: RawMessage[]; complete: boolean; nextCursor: null }) => void;
    const onLoadWorkDetails = vi.fn(
      (_ref: HistoryWorkReference & { revision?: string }) =>
        new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>((resolve) => {
          resolvePreview = resolve;
        }),
    );
    const openFile = vi.fn();
    const fileLinks: ActivityFileLinks = {
      online: true,
      resolve: (filePath) => ({
        kind: 'text',
        fileName: filePath.split('/').pop() ?? filePath,
        filePath,
        executorId: 'dev-1',
      }),
      open: openFile,
    };

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={steps}
            running
            startedAtMs={T0}
            deferredWork={{ key: 'work-live', summary }}
            onLoadWorkDetails={onLoadWorkDetails}
            fileLinks={fileLinks}
          />
        </I18nProvider>,
      );
    });

    expect(onLoadWorkDetails).not.toHaveBeenCalled();
    const header = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('.nara-activity-row.is-static')).toHaveLength(0);
    expect(container.querySelectorAll('.nara-activity-item .nara-activity-chevron')).toHaveLength(3);

    const cmdBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-cmd"] button.nara-activity-row')!;
    await act(async () => {
      cmdBtn.click();
      await Promise.resolve();
    });

    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);
    expect(onLoadWorkDetails.mock.calls[0]![0]).toMatchObject({ key: 'work-live:preview', revision: 'prev-1' });
    expect(container.querySelector('[data-step-id="work-live:line:c-cmd"] .nara-activity-detail')?.textContent).toContain(
      'Loading details',
    );

    await act(async () => {
      resolvePreview({
        messages: [
          {
            id: 'db-cmd-use',
            clientId: 'c-cmd',
            role: 'tool_use',
            toolUseId: 'tu-cmd',
            content: { toolName: 'Bash', input: { command: 'git log -n 5' } },
            createdAt: T0 + 6_000,
          },
          {
            id: 'db-cmd-res',
            clientId: 'c-cmd-res',
            role: 'tool_result',
            toolUseId: 'tu-cmd',
            content: { output: 'a40dd2b fix(nara): harden refusal ux' },
            createdAt: T0 + 6_500,
          },
          {
            id: 'db-read-use',
            clientId: 'c-read',
            role: 'tool_use',
            toolUseId: 'tu-read',
            content: { toolName: 'Read', input: { file_path: '/repo/wrangler.jsonc' } },
            createdAt: T0 + 7_000,
          },
          {
            id: 'db-read-res',
            clientId: 'c-read-res',
            role: 'tool_result',
            toolUseId: 'tu-read',
            content: { output: '{"name":"nara-worker"}' },
            createdAt: T0 + 7_500,
          },
          {
            id: 'db-think',
            clientId: 'c-think',
            role: 'thinking',
            content: 'Suspecting a persistent storage mismatch across deploys in KV namespace binding.',
            createdAt: T0 + 8_000,
          },
        ],
        complete: true,
        nextCursor: null,
      });
      await Promise.resolve();
    });

    expect(header.getAttribute('aria-expanded')).toBe('false');
    const cmdDetail = container.querySelector('[data-step-id="work-live:line:c-cmd"] .nara-activity-detail');
    expect(cmdDetail?.textContent).toContain('git log -n 5');
    expect(cmdDetail?.textContent).toContain('a40dd2b fix(nara): harden refusal ux');

    const fileBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-read"] button.nara-activity-file')!;
    act(() => fileBtn.click());
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-step-id="work-live:line:c-read"] .nara-activity-detail')).toBeNull();

    const readHit = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-read"] .nara-activity-row-hit')!;
    act(() => readHit.click());
    expect(container.querySelector('[data-step-id="work-live:line:c-read"] .nara-activity-detail')?.textContent).toContain(
      '{"name":"nara-worker"}',
    );

    const thinkBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-think"] button.nara-activity-row')!;
    act(() => thinkBtn.click());
    const thinkDetail = container.querySelector('[data-step-id="work-live:line:c-think"] .nara-activity-detail.prose');
    expect(thinkDetail?.textContent).toBe(
      'Suspecting a persistent storage mismatch across deploys in KV namespace binding.',
    );
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);
  });

  it('falls back to full work details when the clicked pinned step is not in summary.preview', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-old-running',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'pnpm test:e2e' },
        status: 'running',
      },
      {
        kind: 'tool',
        key: 'c-new',
        toolName: 'Read',
        descriptor: { kind: 'file', action: 'read', filePath: '/repo/a.ts', fileName: 'a.ts' },
        status: 'done',
      },
    ];
    const summary = makeSummary(lines);
    const steps = historyWorkLinesToActivitySteps(lines, 'work-live');
    const onLoadWorkDetails = vi.fn(async (ref: HistoryWorkReference & { revision?: string }) => {
      if (ref.key === 'work-live:preview') {
        return {
          messages: [
            {
              id: 'db-new-use',
              clientId: 'c-new',
              role: 'tool_use',
              toolUseId: 'tu-new',
              content: { toolName: 'Read', input: { file_path: '/repo/a.ts' } },
              createdAt: T0 + 9_000,
            },
          ],
          complete: true,
          nextCursor: null,
        };
      }
      return {
        messages: [
          {
            id: 'db-old-use',
            clientId: 'c-old-running',
            role: 'tool_use',
            toolUseId: 'tu-old',
            content: { toolName: 'Bash', input: { command: 'pnpm test:e2e --project=chromium' } },
            createdAt: T0 + 1_000,
          },
        ],
        complete: true,
        nextCursor: null,
      };
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={steps}
            running
            startedAtMs={T0}
            deferredWork={{ key: 'work-live', summary }}
            onLoadWorkDetails={onLoadWorkDetails}
          />
        </I18nProvider>,
      );
    });

    const oldBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-old-running"] button.nara-activity-row')!;
    await act(async () => {
      oldBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onLoadWorkDetails.mock.calls.map(([ref]) => ref.key)).toEqual(['work-live:preview', 'work-live']);
    expect(
      container.querySelector('[data-step-id="work-live:line:c-old-running"] .nara-activity-detail')?.textContent,
    ).toContain('pnpm test:e2e --project=chromium');
  });

  it('supports inline error retry, empty details updating on revision bump, and headless TurnFold live tail', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-tool',
        toolName: 'CustomPing',
        descriptor: { kind: 'generic', toolName: 'CustomPing' },
        status: 'running',
      },
    ];
    let attempt = 0;
    const onLoadWorkDetails = vi.fn(async (ref: HistoryWorkReference & { revision?: string }) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('offline');
      }
      if (ref.revision === 'prev-1') {
        return {
          messages: [
            {
              id: 'db-ping-use',
              clientId: 'c-tool',
              role: 'tool_use',
              toolUseId: 'tu-ping',
              content: { toolName: 'CustomPing', input: null },
              createdAt: T0 + 2_000,
            },
          ],
          complete: true,
          nextCursor: null,
        };
      }
      return {
        messages: [
          {
            id: 'db-ping-use',
            clientId: 'c-tool',
            role: 'tool_use',
            toolUseId: 'tu-ping',
            content: { toolName: 'CustomPing', input: null },
            createdAt: T0 + 2_000,
          },
          {
            id: 'db-ping-res',
            clientId: 'c-tool-res',
            role: 'tool_result',
            toolUseId: 'tu-ping',
            content: { output: 'pong' },
            createdAt: T0 + 3_000,
          },
        ],
        complete: true,
        nextCursor: null,
      };
    });

    const renderHeadless = (rev: string, prevRev: string, status: 'running' | 'done') => {
      const nextLines: HistoryWorkLine[] = [{ ...lines[0]!, status }];
      const nextSummary = makeSummary(nextLines, { revision: rev, previewRevision: prevRev });
      const nextSteps = historyWorkLinesToActivitySteps(nextLines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={nextSteps}
              running
              headless
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary: nextSummary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderHeadless('rev-1', 'prev-1', 'running');
    expect(container.querySelector('.nara-activity-header')).toBeNull();
    expect(container.querySelectorAll('.nara-activity-item .nara-activity-chevron')).toHaveLength(1);

    const rowBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-tool"] button.nara-activity-row')!;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);
    const retryBtn = container.querySelector<HTMLButtonElement>('.nara-activity-detail .nara-activity-retry-btn');
    expect(retryBtn).not.toBeNull();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onLoadWorkDetails).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.nara-activity-detail')?.textContent).toContain('No details');

    await act(async () => {
      renderHeadless('rev-2', 'prev-2', 'done');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onLoadWorkDetails).toHaveBeenCalledTimes(3);
    expect(container.querySelector('.nara-activity-detail')?.textContent).toContain('pong');
  });

  it('resumes incomplete preview pages via Retry and preserves row expansion when outer group hydrates', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-paged',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'git status' },
        status: 'done',
      },
    ];
    const summary = makeSummary(lines);
    const steps = historyWorkLinesToActivitySteps(lines, 'work-live');
    const seenAfter: Array<string | undefined> = [];
    const onLoadWorkDetails = vi.fn(
      async (ref: HistoryWorkReference & { revision?: string }, opts?: { after?: string }) => {
        seenAfter.push(opts?.after);
        if (ref.key === 'work-live:preview' && !opts?.after) {
          return {
            messages: [
              {
                id: 'db-paged-use',
                clientId: 'c-paged',
                role: 'tool_use',
                toolUseId: 'tu-paged',
                content: { toolName: 'Bash', input: { command: 'git status' } },
                createdAt: T0 + 2_000,
              },
            ],
            complete: false,
            nextCursor: 'cur-1',
          };
        }
        return {
          messages: [
            {
              id: 'db-paged-use',
              clientId: 'c-paged',
              role: 'tool_use',
              toolUseId: 'tu-paged',
              content: { toolName: 'Bash', input: { command: 'git status' } },
              createdAt: T0 + 2_000,
            },
            {
              id: 'db-paged-res',
              clientId: 'c-paged-res',
              role: 'tool_result',
              toolUseId: 'tu-paged',
              content: { output: 'nothing to commit' },
              createdAt: T0 + 2_500,
            },
          ],
          complete: true,
          nextCursor: null,
        };
      },
    );

    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup
            steps={steps}
            running
            startedAtMs={T0}
            deferredWork={{ key: 'work-live', summary }}
            onLoadWorkDetails={onLoadWorkDetails}
          />
        </I18nProvider>,
      );
    });

    const rowBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-paged"] button.nara-activity-row')!;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const detail = container.querySelector('[data-step-id="work-live:line:c-paged"] .nara-activity-detail');
    expect(detail?.textContent).toContain('git status');
    const retryBtn = detail?.querySelector<HTMLButtonElement>('.nara-activity-retry-btn');
    expect(retryBtn).not.toBeNull();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(seenAfter).toEqual([undefined, 'cur-1']);
    expect(
      container.querySelector('[data-step-id="work-live:line:c-paged"] .nara-activity-detail')?.textContent,
    ).toContain('nothing to commit');
    expect(container.querySelector('.nara-activity-retry-btn')).toBeNull();

    const header = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    await act(async () => {
      header.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-step-id="db-paged-use"] .nara-activity-detail')?.textContent).toContain(
      'nothing to commit',
    );
  });

  it('preserves in-flight fallback reads across preview revisions and refreshes stale fallback matches', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-pinned',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'pnpm build' },
        status: 'running',
      },
    ];
    let fullSignal1: AbortSignal | undefined;
    let resolveFull1!: (result: { messages: RawMessage[]; complete: boolean; nextCursor: null }) => void;
    let fullCalls = 0;
    const onLoadWorkDetails = vi.fn(
      (ref: HistoryWorkReference & { revision?: string }, opts?: { signal?: AbortSignal }) => {
        if (ref.key === 'work-live:preview') {
          return Promise.resolve({ messages: [], complete: true, nextCursor: null });
        }
        fullCalls += 1;
        if (fullCalls === 1) {
          fullSignal1 = opts?.signal;
          return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>((resolve) => {
            resolveFull1 = resolve;
          });
        }
        return Promise.resolve({
          messages: [
            {
              id: 'db-pinned-use',
              clientId: 'c-pinned',
              role: 'tool_use',
              toolUseId: 'tu-pinned',
              content: { toolName: 'Bash', input: { command: 'pnpm build' } },
              createdAt: T0 + 1_000,
            },
            {
              id: 'db-pinned-res',
              clientId: 'c-pinned-res',
              role: 'tool_result',
              toolUseId: 'tu-pinned',
              content: { output: 'build succeeded' },
              createdAt: T0 + 5_000,
            },
          ],
          complete: true,
          nextCursor: null,
        });
      },
    );

    const renderRev = (rev: string, prevRev: string, status: 'running' | 'done') => {
      const nextLines: HistoryWorkLine[] = [{ ...lines[0]!, status }];
      const nextSummary = makeSummary(nextLines, { revision: rev, previewRevision: prevRev });
      const nextSteps = historyWorkLinesToActivitySteps(nextLines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={nextSteps}
              running
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary: nextSummary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderRev('rev-1', 'prev-1', 'running');
    const rowBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-pinned"] button.nara-activity-row')!;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fullCalls).toBe(1);
    expect(fullSignal1?.aborted).toBe(false);

    renderRev('rev-2', 'prev-2', 'done');
    await act(async () => {
      await Promise.resolve();
    });
    expect(fullSignal1?.aborted).toBe(false);

    await act(async () => {
      resolveFull1({
        messages: [
          {
            id: 'db-pinned-use',
            clientId: 'c-pinned',
            role: 'tool_use',
            toolUseId: 'tu-pinned',
            content: { toolName: 'Bash', input: { command: 'pnpm build' } },
            createdAt: T0 + 1_000,
          },
        ],
        complete: true,
        nextCursor: null,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fullCalls).toBe(2);
    expect(
      container.querySelector('[data-step-id="work-live:line:c-pinned"] .nara-activity-detail')?.textContent,
    ).toContain('build succeeded');
  });

  it('recovers failed legacy preview reads automatically when chat visibility returns', async () => {
    const legacySummary: HistoryWorkSummary = {
      key: 'work-legacy',
      firstMessageId: 'm-1',
      lastMessageId: 'm-4',
      startedAtMs: T0,
      endedAtMs: T0 + 4_000,
      isStreaming: true,
      messageCount: 4,
      toolCount: 2,
      revision: 'rev-1',
      preview: {
        key: 'work-legacy:preview',
        firstMessageId: 'm-3',
        lastMessageId: 'm-4',
        startedAtMs: T0 + 3_000,
        endedAtMs: T0 + 4_000,
        isStreaming: true,
        messageCount: 2,
        toolCount: 1,
        revision: 'prev-1',
      },
    };
    let attempt = 0;
    const onLoadWorkDetails = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient');
      return {
        messages: [
          {
            id: 'legacy-use',
            clientId: 'c-legacy',
            role: 'tool_use',
            toolUseId: 'tu-legacy',
            content: { toolName: 'Read', input: { file_path: '/repo/recovered.ts' } },
            createdAt: T0 + 3_500,
          },
        ],
        complete: true,
        nextCursor: null,
      };
    });

    const renderVisible = (visible: boolean) =>
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={[]}
              running
              visible={visible}
              startedAtMs={T0}
              deferredWork={{ key: 'work-legacy', summary: legacySummary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });

    renderVisible(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);

    renderVisible(false);
    renderVisible(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('recovered.ts');
  });

  it('ignores orphan preview tool_results, shows loading during partial retry, supports thinking retry, and preserves split-command expansion', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-call-f',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'echo F' },
        status: 'running',
      },
      {
        kind: 'tool',
        key: 'c-split:action:0',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'git fetch' },
        status: 'done',
      },
      {
        kind: 'thinking',
        key: 'c-think-retry',
        text: 'Initial thought...',
        truncated: true,
      },
    ];
    let resolveSecondPage!: (result: { messages: RawMessage[]; complete: boolean; nextCursor: null }) => void;
    let callIdx = 0;
    const onLoadWorkDetails = vi.fn(
      (ref: HistoryWorkReference & { revision?: string }, opts?: { after?: string }) => {
        callIdx += 1;
        if (ref.key === 'work-live:preview' && ref.revision === 'prev-1' && !opts?.after) {
          return Promise.resolve({
            messages: [
              {
                id: 'db-call-f',
                clientId: 'c-call-f',
                role: 'tool_use',
                toolUseId: 'tu-F',
                content: { toolName: 'Bash', input: { command: 'echo F' } },
                createdAt: T0 + 1_000,
              },
              {
                id: 'db-orphan-a-res',
                clientId: 'c-orphan-a-res',
                role: 'tool_result',
                toolUseId: 'tu-A',
                content: { output: 'OUTPUT FROM CALL A' },
                createdAt: T0 + 1_500,
              },
              {
                id: 'db-split',
                clientId: 'c-split',
                role: 'tool_use',
                toolUseId: 'tu-split',
                content: { toolName: 'Bash', input: { command: 'git fetch && git status' } },
                createdAt: T0 + 2_000,
              },
              {
                id: 'db-think',
                clientId: 'c-think-retry',
                role: 'thinking',
                content: 'Initial full thought prose.',
                createdAt: T0 + 2_500,
              },
            ],
            complete: false,
            nextCursor: 'cur-next',
          });
        }
        if (ref.key === 'work-live:preview' && opts?.after === 'cur-next') {
          return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>((resolve) => {
            resolveSecondPage = resolve;
          });
        }
        if (ref.key === 'work-live:preview' && ref.revision === 'prev-2') {
          return Promise.reject(new Error('network blip'));
        }
        return Promise.resolve({
          messages: [
            {
              id: 'db-split',
              clientId: 'c-split',
              role: 'tool_use',
              toolUseId: 'tu-split',
              content: { toolName: 'Bash', input: { command: 'git fetch && git status' } },
              createdAt: T0 + 2_000,
            },
            {
              id: 'db-split-res',
              clientId: 'c-split-res',
              role: 'tool_result',
              toolUseId: 'tu-split',
              content: { output: 'fetched ok' },
              createdAt: T0 + 2_200,
            },
          ],
          complete: true,
          nextCursor: null,
        });
      },
    );

    const renderState = (rev: string, prevRev: string) => {
      const nextSummary = makeSummary(lines, { revision: rev, previewRevision: prevRev });
      const nextSteps = historyWorkLinesToActivitySteps(lines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={nextSteps}
              running
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary: nextSummary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderState('rev-1', 'prev-1');
    const callFBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-call-f"] button.nara-activity-row')!;
    await act(async () => {
      callFBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const callFDetail = container.querySelector('[data-step-id="work-live:line:c-call-f"] .nara-activity-detail')!;
    expect(callFDetail.textContent).toContain('echo F');
    expect(callFDetail.textContent).not.toContain('OUTPUT FROM CALL A');

    const retryPartial = callFDetail.querySelector<HTMLButtonElement>('.nara-activity-retry-btn')!;
    await act(async () => {
      retryPartial.click();
      await Promise.resolve();
    });
    expect(callFDetail.textContent).toContain('echo F');
    expect(callFDetail.textContent).toContain('Loading details');

    await act(async () => {
      resolveSecondPage({ messages: [], complete: true, nextCursor: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    const thinkBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-think-retry"] button.nara-activity-row')!;
    act(() => thinkBtn.click());
    expect(container.querySelector('[data-step-id="work-live:line:c-think-retry"] .nara-activity-detail')?.textContent).toContain(
      'Initial full thought prose.',
    );

    renderState('rev-2', 'prev-2');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const thinkDetail = container.querySelector('[data-step-id="work-live:line:c-think-retry"] .nara-activity-detail')!;
    expect(thinkDetail.textContent).toContain('Initial full thought prose.');
    expect(thinkDetail.querySelector('.nara-activity-retry-btn')).not.toBeNull();

    const splitBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-split:action:0"] button.nara-activity-row')!;
    act(() => splitBtn.click());
    const header = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    await act(async () => {
      header.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callIdx).toBeGreaterThanOrEqual(4);
    expect(container.querySelector('[data-step-id="db-split"] .nara-activity-detail')?.textContent).toContain('fetched ok');
  });

  it('initiates fallback for a pinned missing step even when preview revisions keep churning', async () => {
    const lines: HistoryWorkLine[] = [
      {
        kind: 'tool',
        key: 'c-pinned-churn',
        toolName: 'Bash',
        descriptor: { kind: 'command', command: 'long-task' },
        status: 'running',
      },
    ];
    let resolvePreview1!: (result: { messages: RawMessage[]; complete: boolean; nextCursor: null }) => void;
    const seenKeys: string[] = [];
    const onLoadWorkDetails = vi.fn((ref: HistoryWorkReference & { revision?: string }) => {
      seenKeys.push(`${ref.key}@${ref.revision}`);
      if (ref.key === 'work-live:preview' && ref.revision === 'prev-1') {
        return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>((resolve) => {
          resolvePreview1 = resolve;
        });
      }
      if (ref.key === 'work-live:preview') {
        return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>(() => undefined);
      }
      return Promise.resolve({
        messages: [
          {
            id: 'db-pinned-churn',
            clientId: 'c-pinned-churn',
            role: 'tool_use',
            toolUseId: 'tu-churn',
            content: { toolName: 'Bash', input: { command: 'long-task --verbose' } },
            createdAt: T0 + 1_000,
          },
        ],
        complete: true,
        nextCursor: null,
      });
    });

    const renderRev = (rev: string, prevRev: string) => {
      const nextSummary = makeSummary(lines, { revision: rev, previewRevision: prevRev });
      const nextSteps = historyWorkLinesToActivitySteps(lines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={nextSteps}
              running
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary: nextSummary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderRev('rev-1', 'prev-1');
    const rowBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-pinned-churn"] button.nara-activity-row')!;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
    });

    renderRev('rev-2', 'prev-2');
    await act(async () => {
      resolvePreview1({ messages: [], complete: true, nextCursor: null });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(seenKeys).toContain('work-live@rev-2');
    expect(
      container.querySelector('[data-step-id="work-live:line:c-pinned-churn"] .nara-activity-detail')?.textContent,
    ).toContain('long-task --verbose');
  });

  it('skips full fallback for newly arrived steps, keeps preview details while opening the group, and reuses complete full details', async () => {
    const line1: HistoryWorkLine = {
      kind: 'tool',
      key: 'c-step-1',
      toolName: 'Bash',
      descriptor: { kind: 'command', command: 'echo 1' },
      status: 'done',
    };
    const line2: HistoryWorkLine = {
      kind: 'tool',
      key: 'c-step-2',
      toolName: 'Bash',
      descriptor: { kind: 'command', command: 'echo 2' },
      status: 'done',
    };
    let resolveFull!: (result: { messages: RawMessage[]; complete: boolean; nextCursor: null }) => void;
    const seenKeys: string[] = [];
    const onLoadWorkDetails = vi.fn((ref: HistoryWorkReference & { revision?: string }) => {
      seenKeys.push(`${ref.key}@${ref.revision}`);
      if (ref.key === 'work-live:preview' && ref.revision === 'prev-1') {
        return Promise.resolve({
          messages: [
            {
              id: 'db-step-1',
              clientId: 'c-step-1',
              role: 'tool_use',
              toolUseId: 'tu-1',
              content: { toolName: 'Bash', input: { command: 'echo 1' } },
              createdAt: T0 + 1_000,
            },
            {
              id: 'db-step-1-res',
              clientId: 'c-step-1-res',
              role: 'tool_result',
              toolUseId: 'tu-1',
              content: { output: 'one' },
              createdAt: T0 + 1_200,
            },
          ],
          complete: true,
          nextCursor: null,
        });
      }
      if (ref.key === 'work-live:preview' && ref.revision === 'prev-2') {
        return Promise.resolve({
          messages: [
            {
              id: 'db-step-2',
              clientId: 'c-step-2',
              role: 'tool_use',
              toolUseId: 'tu-2',
              content: { toolName: 'Bash', input: { command: 'echo 2' } },
              createdAt: T0 + 2_000,
            },
            {
              id: 'db-step-2-res',
              clientId: 'c-step-2-res',
              role: 'tool_result',
              toolUseId: 'tu-2',
              content: { output: 'two' },
              createdAt: T0 + 2_200,
            },
          ],
          complete: true,
          nextCursor: null,
        });
      }
      return new Promise<{ messages: RawMessage[]; complete: boolean; nextCursor: null }>((resolve) => {
        resolveFull = resolve;
      });
    });

    const renderLines = (lines: HistoryWorkLine[], rev: string, prevRev: string) => {
      const summary = makeSummary(lines, { revision: rev, previewRevision: prevRev });
      const steps = historyWorkLinesToActivitySteps(lines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={steps}
              running
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderLines([line1], 'rev-1', 'prev-1');
    const step1Btn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-step-1"] button.nara-activity-row')!;
    await act(async () => {
      step1Btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-step-id="work-live:line:c-step-1"] .nara-activity-detail')?.textContent).toContain('one');
    act(() => step1Btn.click());

    renderLines([line1, line2], 'rev-2', 'prev-2');
    const step2Btn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-step-2"] button.nara-activity-row')!;
    await act(async () => {
      step2Btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seenKeys).toEqual(['work-live:preview@prev-1', 'work-live:preview@prev-2']);
    expect(container.querySelector('[data-step-id="work-live:line:c-step-2"] .nara-activity-detail')?.textContent).toContain('two');

    const header = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    await act(async () => {
      header.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-step-id="work-live:line:c-step-2"] .nara-activity-detail')?.textContent).toContain('two');

    await act(async () => {
      resolveFull({
        messages: [
          {
            id: 'db-step-1',
            clientId: 'c-step-1',
            role: 'tool_use',
            toolUseId: 'tu-1',
            content: { toolName: 'Bash', input: { command: 'echo 1' } },
            createdAt: T0 + 1_000,
          },
          {
            id: 'db-step-1-res',
            clientId: 'c-step-1-res',
            role: 'tool_result',
            toolUseId: 'tu-1',
            content: { output: 'one' },
            createdAt: T0 + 1_200,
          },
          {
            id: 'db-step-2',
            clientId: 'c-step-2',
            role: 'tool_use',
            toolUseId: 'tu-2',
            content: { toolName: 'Bash', input: { command: 'echo 2' } },
            createdAt: T0 + 2_000,
          },
          {
            id: 'db-step-2-res',
            clientId: 'c-step-2-res',
            role: 'tool_result',
            toolUseId: 'tu-2',
            content: { output: 'two' },
            createdAt: T0 + 2_200,
          },
        ],
        complete: true,
        nextCursor: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => header.click());
    const step1CollapsedBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-step-1"] button.nara-activity-row')!;
    await act(async () => {
      step1CollapsedBtn.click();
      await Promise.resolve();
    });
    expect(seenKeys).toEqual(['work-live:preview@prev-1', 'work-live:preview@prev-2', 'work-live@rev-2']);
    expect(container.querySelector('[data-step-id="work-live:line:c-step-1"] .nara-activity-detail')?.textContent).toContain('one');
  });

  it('recovers from independent AbortError on preview reads and falls back for new rows missing from a current cached preview', async () => {
    const line1: HistoryWorkLine = {
      kind: 'tool',
      key: 'c-in-preview',
      toolName: 'Bash',
      descriptor: { kind: 'command', command: 'echo preview' },
      status: 'done',
    };
    const line2: HistoryWorkLine = {
      kind: 'tool',
      key: 'c-outside-preview',
      toolName: 'Bash',
      descriptor: { kind: 'command', command: 'echo outside' },
      status: 'running',
    };
    let previewAttempt = 0;
    const onLoadWorkDetails = vi.fn(async (ref: HistoryWorkReference & { revision?: string }) => {
      if (ref.key === 'work-live:preview') {
        previewAttempt += 1;
        if (previewAttempt === 1) {
          throw Object.assign(new Error('upstream aborted'), { name: 'AbortError' });
        }
        return {
          messages: [
            {
              id: 'db-in',
              clientId: 'c-in-preview',
              role: 'tool_use',
              toolUseId: 'tu-in',
              content: { toolName: 'Bash', input: { command: 'echo preview' } },
              createdAt: T0 + 2_000,
            },
          ],
          complete: true,
          nextCursor: null,
        };
      }
      return {
        messages: [
          {
            id: 'db-out',
            clientId: 'c-outside-preview',
            role: 'tool_use',
            toolUseId: 'tu-out',
            content: { toolName: 'Bash', input: { command: 'echo outside full' } },
            createdAt: T0 + 500,
          },
        ],
        complete: true,
        nextCursor: null,
      };
    });

    const renderLines = (lines: HistoryWorkLine[]) => {
      const summary = makeSummary(lines, { revision: 'rev-1', previewRevision: 'prev-1' });
      const steps = historyWorkLinesToActivitySteps(lines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={steps}
              running
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderLines([line1]);
    const inBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-in-preview"] button.nara-activity-row')!;
    await act(async () => {
      inBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const retryBtn = container.querySelector<HTMLButtonElement>('.nara-activity-detail .nara-activity-retry-btn');
    expect(retryBtn).not.toBeNull();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-step-id="work-live:line:c-in-preview"] .nara-activity-detail')?.textContent).toContain(
      'echo preview',
    );

    renderLines([line2, line1]);
    const outBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-outside-preview"] button.nara-activity-row')!;
    await act(async () => {
      outBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-step-id="work-live:line:c-outside-preview"] .nara-activity-detail')?.textContent,
    ).toContain('echo outside full');
  });

  it('retains open pinned details when bounded preview rolls past them and keeps split rows open on group collapse', async () => {
    const pinnedLine: HistoryWorkLine = {
      kind: 'tool',
      key: 'c-pinned-open',
      toolName: 'Bash',
      descriptor: { kind: 'command', command: 'long-runner' },
      status: 'running',
    };
    const splitLine: HistoryWorkLine = {
      kind: 'tool',
      key: 'c-split-collapse:action:0',
      toolName: 'Bash',
      descriptor: { kind: 'command', command: 'git fetch' },
      status: 'done',
    };
    const onLoadWorkDetails = vi.fn(async (ref: HistoryWorkReference & { revision?: string }) => {
      if (ref.key === 'work-live:preview' && ref.revision === 'prev-1') {
        return {
          messages: [
            {
              id: 'db-pinned-open',
              clientId: 'c-pinned-open',
              role: 'tool_use',
              toolUseId: 'tu-po',
              content: { toolName: 'Bash', input: { command: 'long-runner --watch' } },
              createdAt: T0 + 1_000,
            },
          ],
          complete: true,
          nextCursor: null,
        };
      }
      if (ref.key === 'work-live:preview' && ref.revision === 'prev-2') {
        return { messages: [], complete: true, nextCursor: null };
      }
      if (ref.revision === 'rev-2') {
        throw new Error('fallback offline');
      }
      return {
        messages: [
          {
            id: 'db-split-collapse',
            clientId: 'c-split-collapse',
            role: 'tool_use',
            toolUseId: 'tu-sc',
            content: { toolName: 'Bash', input: { command: 'git fetch && git pull' } },
            createdAt: T0 + 2_000,
          },
          {
            id: 'db-split-collapse-res',
            clientId: 'c-split-collapse-res',
            role: 'tool_result',
            toolUseId: 'tu-sc',
            content: { output: 'pulled ok' },
            createdAt: T0 + 2_500,
          },
        ],
        complete: true,
        nextCursor: null,
      };
    });

    const renderLines = (lines: HistoryWorkLine[], rev: string, prevRev: string) => {
      const summary = makeSummary(lines, { revision: rev, previewRevision: prevRev });
      const steps = historyWorkLinesToActivitySteps(lines, 'work-live');
      act(() => {
        root.render(
          <I18nProvider>
            <ActivityGroup
              steps={steps}
              running
              startedAtMs={T0}
              deferredWork={{ key: 'work-live', summary }}
              onLoadWorkDetails={onLoadWorkDetails}
            />
          </I18nProvider>,
        );
      });
    };

    renderLines([pinnedLine], 'rev-1', 'prev-1');
    const pinnedBtn = container.querySelector<HTMLButtonElement>('[data-step-id="work-live:line:c-pinned-open"] button.nara-activity-row')!;
    await act(async () => {
      pinnedBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-step-id="work-live:line:c-pinned-open"] .nara-activity-detail')?.textContent).toContain(
      'long-runner --watch',
    );

    renderLines([pinnedLine], 'rev-2', 'prev-2');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const pinnedDetailAfterRoll = container.querySelector('[data-step-id="work-live:line:c-pinned-open"] .nara-activity-detail')!;
    expect(pinnedDetailAfterRoll.textContent).toContain('long-runner --watch');
    expect(pinnedDetailAfterRoll.querySelector('.nara-activity-retry-btn')).not.toBeNull();

    renderLines([splitLine], 'rev-3', 'prev-3');
    const header = container.querySelector<HTMLButtonElement>('.nara-activity-header')!;
    await act(async () => {
      header.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const fullSplitBtn = container.querySelector<HTMLButtonElement>('[data-step-id="db-split-collapse"] button.nara-activity-row')!;
    act(() => fullSplitBtn.click());
    expect(container.querySelector('[data-step-id="db-split-collapse"] .nara-activity-detail')?.textContent).toContain('pulled ok');

    act(() => header.click());
    expect(
      container.querySelector('[data-step-id="work-live:line:c-split-collapse:action:0"] .nara-activity-detail')?.textContent,
    ).toContain('pulled ok');

    const callsBeforeBump = onLoadWorkDetails.mock.calls.length;
    renderLines([splitLine], 'rev-4', 'prev-4');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadWorkDetails.mock.calls.length).toBeGreaterThan(callsBeforeBump);
  });
});
