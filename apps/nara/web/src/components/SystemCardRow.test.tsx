// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandDirectiveSegments } from '@cindy/maker-shared/ghost-command';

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

import { I18nProvider, LOCALE_STORAGE_KEY, loadLocaleCatalog } from '../i18n';
import { BuddyLookupContext } from '../messageLinks';
import type { TurnChangeSetDetail, TurnChangeSetSummary } from '../net/gitReview';
import { splitUserGhostDirective } from '../transcript/userOrigins';
import { GeneratedFilesCard } from './GeneratedFilesCard';
import { GhostSummonCard } from './GhostSummonCard';
import { HookTaskCard } from './HookTaskCard';
import { MarkdownProse } from './MarkdownProse';
import { NaraLinkNavigationProvider } from './NaraLink';
import { SystemCardRow } from './SystemCardRow';
import { TurnChangesCard } from './TurnChangesCard';

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

afterEach(() => {
  act(() => activeRoot?.unmount());
  activeRoot = null;
  activeContainer?.remove();
  activeContainer = null;
});

function render(node: ReactNode, onNavigate?: (target: unknown) => void) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  activeContainer = container;
  activeRoot = createRoot(container);
  act(() =>
    activeRoot!.render(
      <I18nProvider>
        <NaraLinkNavigationProvider onNavigate={onNavigate ?? (() => undefined)}>
          {node}
        </NaraLinkNavigationProvider>
      </I18nProvider>,
    ),
  );
  return container;
}

describe('SystemCardRow', () => {
  it('renders expandable context card, cmd card, compact divider, learn, review, goal-complete, orca-team-enable, voice-call, and bot-session-task-result', () => {
    const onEnableOrcaTeam = vi.fn();
    const onOpenFile = vi.fn();
    const container = render(
      <>
        <SystemCardRow
          itemKey="ctx"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'context',
            data: {
              usage: {
                model: 'claude-opus-5-5',
                totalTokens: 50_000,
                rawMaxTokens: 200_000,
                percentage: 25,
                categories: [
                  { name: 'System prompt', tokens: 10_000 },
                  { name: 'Messages', tokens: 40_000 },
                ],
              },
            },
          }}
        />
        <SystemCardRow
          itemKey="cmd"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'cmd',
            data: { cmdLine: 'echo hello', exitCode: 0, elapsedMs: 320, stdout: 'hello' },
          }}
        />
        <SystemCardRow
          itemKey="cmp"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'compact',
            data: { trigger: 'auto', preTokens: 150_000, postTokens: 40_000, durationMs: 1_500 },
          }}
        />
        <SystemCardRow
          itemKey="lrn"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'learn',
            data: { status: 'completed', summary: 'Saved preference', items: ['Use terse copy'] },
          }}
        />
        <SystemCardRow
          itemKey="rev"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'review',
            data: { status: 'completed', reviewerSessionId: 'sess-rev', result: 'Looks solid.' },
          }}
        />
        <SystemCardRow
          itemKey="goal"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'goal-complete',
            data: { turnsUsed: 5, elapsedMs: 90_000, reason: 'completed' },
          }}
        />
        <SystemCardRow
          itemKey="orca"
          executorId="dev-1"
          executorOnline
          canEnableOrcaTeam
          onEnableOrcaTeam={onEnableOrcaTeam}
          card={{
            cardType: 'orca-team-enable',
            data: { title: 'Enable team collaboration' },
          }}
        />
        <SystemCardRow
          itemKey="vc"
          executorId="dev-1"
          executorOnline
          card={{
            cardType: 'voice-call',
            data: {
              record: {
                version: 1,
                callId: 'c1',
                startedAt: 1_000,
                endedAt: 61_000,
                turns: [{ id: 't1', role: 'user', text: 'Ship tonight?', createdAt: 2_000, complete: true }],
                handoffs: [],
              },
            },
          }}
        />
        <SystemCardRow
          itemKey="botres"
          executorId="dev-1"
          executorOnline
          workingDir="/workspace/cindy"
          onOpenFile={onOpenFile}
          card={{
            cardType: 'bot-session-task-result',
            data: {
              v: 1,
              role: 'delegation-result',
              delegationId: 'd1',
              fromBotId: 'b1',
              fromBotName: 'Cindy',
              toBotId: 'b2',
              toBotName: 'Dash',
              parentSessionId: 'p1',
              childSessionId: 'c1',
              objective: 'Verify mobile',
              result: {
                title: 'Mobile QA',
                runSequence: 1,
                status: 'completed',
                text: 'Zero regressions.',
                artifacts: [{ absolutePath: '/workspace/cindy/report.md' }],
              },
            },
          }}
        />
      </>,
    );

    expect(container.textContent).toContain('50K / 200K · 25%');
    expect(container.textContent).toContain('echo hello');
    expect(container.textContent).toContain('Context compacted');
    expect(container.textContent).toContain('Looks solid.');
    expect(container.textContent).toContain('Goal finished · 5 turns · 1m 30s');

    const ctxToggle = container.querySelector('[data-system-card="context"] .nara-syscard-toggle') as HTMLButtonElement;
    act(() => ctxToggle.click());
    expect(container.textContent).toContain('System prompt');
    expect(container.textContent).toContain('claude-opus-5-5');

    const orcaBtn = container.querySelector('[data-system-card="orca-team-enable"] .nara-syscard-cta') as HTMLButtonElement;
    act(() => orcaBtn.click());
    expect(onEnableOrcaTeam).toHaveBeenCalledTimes(1);

    const vcToggle = container.querySelector('[data-system-card="voice-call"] .nara-syscard-toggle') as HTMLButtonElement;
    act(() => vcToggle.click());
    expect(container.textContent).toContain('Ship tonight?');

    const artifactBtn = container.querySelector('[data-system-card="bot-session-task-result"] .nara-syscard-chip') as HTMLButtonElement;
    act(() => artifactBtn.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile.mock.calls[0]?.[0]).toMatchObject({ fileName: 'report.md' });
  });
});

describe('Chat origin & summary cards', () => {
  it('renders HookTaskCard with expandable context and GhostSummonCard pill', () => {
    const suffix = commandDirectiveSegments({
      command: 'bench',
      name: 'Benchmark Runner',
      ghostId: 'plugin-bench',
    })
      .map((s) => s.text)
      .join('');
    const split = splitUserGhostDirective(`Compare p95 latency\n\n${suffix}`)!;

    const container = render(
      <>
        <HookTaskCard
          itemKey="hook-1"
          source={{
            im: 'slack',
            channelName: 'Slack',
            chatKind: 'group',
            chatName: '#ops',
            senderName: 'Maya',
            userText: 'Check canary',
            replyContext: 'Prior canary passed',
          }}
          text="Check canary"
        />
        <GhostSummonCard directive={split.directive} />
      </>,
    );

    expect(container.textContent).toContain('Slack · #ops · Maya');
    expect(container.textContent).toContain('Check canary');
    const hookToggle = container.querySelector('.nara-hook-toggle') as HTMLButtonElement;
    act(() => hookToggle.click());
    expect(container.textContent).toContain('Prior canary passed');

    expect(container.textContent).toContain('$bench');
    const ghostBtn = container.querySelector('.nara-ghost-pill') as HTMLButtonElement;
    act(() => ghostBtn.click());
    expect(container.textContent).toContain('plugin-bench');
  });

  it('opens FilePreviewPane from GeneratedFilesCard and expands unified diffs in TurnChangesCard', async () => {
    const onOpenFile = vi.fn();
    const summary: TurnChangeSetSummary = {
      id: 'cs-1',
      sessionId: 'sess-1',
      anchorClientId: 'u1',
      provider: 'claude-code',
      providerTurnId: null,
      cwd: '/workspace/cindy',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [{ id: 'f1', path: 'src/app.ts', oldPath: null, status: 'modified', additions: 2, deletions: 1 }],
      fileCount: 1,
      additions: 2,
      deletions: 1,
    };
    const detail: TurnChangeSetDetail = {
      ...summary,
      diffs: [
        {
          id: 'f1',
          path: 'src/app.ts',
          oldPath: null,
          status: 'modified',
          kind: 'text',
          additions: 2,
          deletions: 1,
          isBinary: false,
          isTooLarge: false,
          rawPatch: '',
          error: null,
          hunks: [
            {
              index: 0,
              header: '@@ -1,2 +1,3 @@',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 3,
              section: '',
              lines: [
                { index: 0, type: 'delete', content: 'oldLine()', raw: '-oldLine()', oldLineNumber: 1, newLineNumber: null },
                { index: 1, type: 'add', content: 'newLine()', raw: '+newLine()', oldLineNumber: null, newLineNumber: 1 },
              ],
            },
          ],
        },
      ],
    };
    const onLoadDetail = vi.fn().mockResolvedValue(detail);
    const mediaContext = {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      sessionId: 'sess-1',
      remoteHostId: null,
    };

    const container = render(
      <>
        <GeneratedFilesCard
          files={[{ path: '/workspace/cindy/report.md', name: 'report.md', ext: 'md', category: 'document' }]}
          mediaContext={mediaContext}
          onOpenFile={onOpenFile}
        />
        <TurnChangesCard
          summary={summary}
          detail={detail}
          mediaContext={mediaContext}
          onLoadDetail={onLoadDetail}
          onOpenFile={onOpenFile}
        />
      </>,
    );

    const fileChip = container.querySelector('.nara-genfiles-chip') as HTMLButtonElement;
    act(() => fileChip.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);

    const diffToggle = container.querySelector('.nara-turnchanges-toggle') as HTMLButtonElement;
    act(() => diffToggle.click());
    expect(
      container.querySelector('.nara-turnchanges-file-toggle')?.getAttribute('title'),
    ).toBe('src/app.ts');
    expect(container.textContent).toContain('newLine()');
  });

  it('renders clickable SessionHandoffCard in MarkdownProse for both session-card URLs and cindy-handoff fences', () => {
    const onNavigate = vi.fn();
    const md = [
      '[Target Thread](cindy://session-card/sess-target?wake=created&title=Target%20Thread)',
      '',
      '```cindy-handoff',
      '{"sessionId":"sess-fence","title":"Fence Target","wake":"resumed"}',
      '```',
    ].join('\n');

    const container = render(
      <MarkdownProse
        text={md}
        mediaContext={{ executorId: 'dev-1', executorOnline: true }}
      />,
      onNavigate,
    );

    const cards = [...container.querySelectorAll('[data-testid="session-handoff-card"]')] as HTMLAnchorElement[];
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain('Target Thread');
    expect(cards[0]?.textContent).toContain('Created');
    expect(cards[1]?.textContent).toContain('Fence Target');
    expect(cards[1]?.textContent).toContain('Resumed');

    act(() => cards[0]!.click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate.mock.calls[0]?.[0]).toMatchObject({
      route: { kind: 'threads', threadId: 'dev-1::sess-target' },
    });
  });

  it('interprets usage.percentage as percentage points and localizes Pi context estimates once', async () => {
    await loadLocaleCatalog('zh-CN');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    try {
      const container = render(
        <SystemCardRow
          itemKey="ctx-pi"
          executorId="dev-1"
          executorOnline={true}
          card={{
            cardType: 'context',
            data: {
              usage: {
                model: 'pi-model-1',
                totalTokens: 1_000,
                maxTokens: 200_000,
                percentage: 0.5,
                categories: [],
                textEstimate: {
                  method: 'text-heuristic',
                  items: [{ source: 'host', tokens: 400 }],
                },
              },
            },
          }}
        />,
      );

      expect(container.textContent).toContain('1K / 200K · 1%');
      expect(container.textContent).not.toContain('50%');

      const toggle = container.querySelector('.nara-syscard-toggle') as HTMLButtonElement;
      act(() => toggle.click());

      expect(container.textContent).toContain('文本估算');
      expect(container.textContent).toContain('Cindy 指令');
      expect(container.textContent).not.toContain('Text estimates');
      expect(container.textContent).not.toContain('Estimated from current text');

      const kvRows = container.querySelectorAll('.nara-syscard-kv');
      expect(kvRows).toHaveLength(2);
      const hostMatches = container.textContent?.match(/Cindy 指令/g) ?? [];
      expect(hostMatches).toHaveLength(1);
      const modelMatches = container.textContent?.match(/pi-model-1/g) ?? [];
      expect(modelMatches).toHaveLength(1);
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it('allows collapsing single-file diffs and renders files beyond truncated summary cap', () => {
    const mediaContext = {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      sessionId: 'sess-1',
      remoteHostId: null,
    };
    const singleSummary: TurnChangeSetSummary = {
      id: 'cs-single',
      sessionId: 'sess-1',
      anchorClientId: 'u1',
      provider: 'claude-code',
      providerTurnId: null,
      cwd: '/workspace/cindy',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [{ id: 'f1', path: 'src/only.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
      fileCount: 1,
      additions: 1,
      deletions: 0,
    };
    const singleDetail: TurnChangeSetDetail = {
      ...singleSummary,
      diffs: [
        {
          id: 'f1',
          path: 'src/only.ts',
          oldPath: null,
          status: 'modified',
          kind: 'text',
          additions: 1,
          deletions: 0,
          isBinary: false,
          isTooLarge: false,
          rawPatch: '',
          error: null,
          hunks: [
            {
              index: 0,
              header: '@@ -1,1 +1,2 @@',
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 2,
              section: '',
              lines: [{ index: 0, type: 'add', content: 'export const x = 1;', raw: '+export const x = 1;', oldLineNumber: null, newLineNumber: 1 }],
            },
          ],
        },
      ],
    };

    const singleContainer = render(
      <TurnChangesCard
        summary={singleSummary}
        detail={singleDetail}
        mediaContext={mediaContext}
        onLoadDetail={vi.fn().mockResolvedValue(singleDetail)}
      />,
    );
    const headToggle = singleContainer.querySelector('.nara-turnchanges-toggle') as HTMLButtonElement;
    act(() => headToggle.click());
    expect(singleContainer.textContent).toContain('export const x = 1;');

    const fileToggle = singleContainer.querySelector('.nara-turnchanges-file-toggle') as HTMLButtonElement;
    vi.useFakeTimers();
    act(() => fileToggle.click());
    expect(fileToggle.getAttribute('aria-expanded')).toBe('false');
    act(() => vi.advanceTimersByTime(1_000));
    vi.useRealTimers();
    expect(singleContainer.textContent).not.toContain('export const x = 1;');

    const truncatedSummary: TurnChangeSetSummary = {
      ...singleSummary,
      id: 'cs-trunc',
      fileCount: 3,
      files: [{ id: 'f1', path: 'src/a.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
    };
    const truncatedDetail: TurnChangeSetDetail = {
      ...truncatedSummary,
      diffs: [
        {
          id: 'f1',
          path: 'src/a.ts',
          oldPath: null,
          status: 'modified',
          kind: 'text',
          additions: 1,
          deletions: 0,
          isBinary: false,
          isTooLarge: false,
          rawPatch: '',
          error: null,
          hunks: [],
        },
        {
          id: 'f2',
          path: 'src/b.ts',
          oldPath: null,
          status: 'added',
          kind: 'text',
          additions: 4,
          deletions: 0,
          isBinary: false,
          isTooLarge: false,
          rawPatch: '',
          error: null,
          hunks: [],
        },
        {
          id: 'f3',
          path: 'src/c.ts',
          oldPath: null,
          status: 'added',
          kind: 'text',
          additions: 2,
          deletions: 0,
          isBinary: false,
          isTooLarge: false,
          rawPatch: '',
          error: null,
          hunks: [],
        },
      ],
    };
    act(() => activeRoot?.unmount());
    const truncContainer = render(
      <TurnChangesCard
        summary={truncatedSummary}
        detail={truncatedDetail}
        mediaContext={mediaContext}
        onLoadDetail={vi.fn().mockResolvedValue(truncatedDetail)}
      />,
    );
    const truncHead = truncContainer.querySelector('.nara-turnchanges-toggle') as HTMLButtonElement;
    act(() => truncHead.click());
    expect(
      [...truncContainer.querySelectorAll('.nara-turnchanges-file-toggle')].map((row) =>
        row.getAttribute('title'),
      ),
    ).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('reloads invalidated detail while TurnChangesCard stays expanded', () => {
    const mediaContext = {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      sessionId: 'sess-1',
      remoteHostId: null,
    };
    const summary: TurnChangeSetSummary = {
      id: 'cs-reload',
      sessionId: 'sess-1',
      anchorClientId: 'u1',
      provider: 'claude-code',
      providerTurnId: null,
      cwd: '/workspace/cindy',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [{ id: 'f1', path: 'src/app.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
      fileCount: 1,
      additions: 1,
      deletions: 0,
    };
    const detail: TurnChangeSetDetail = { ...summary, diffs: [] };
    const onLoadDetail = vi.fn().mockResolvedValue(detail);

    const container = render(
      <TurnChangesCard
        summary={summary}
        detail={detail}
        mediaContext={mediaContext}
        onLoadDetail={onLoadDetail}
      />,
    );
    const head = container.querySelector('.nara-turnchanges-toggle') as HTMLButtonElement;
    act(() => head.click());
    expect(onLoadDetail).not.toHaveBeenCalled();

    act(() =>
      activeRoot!.render(
        <I18nProvider>
          <NaraLinkNavigationProvider onNavigate={() => undefined}>
            <TurnChangesCard
              summary={{ ...summary, workspaceState: 'undone', completedAt: 3 }}
              detail={undefined}
              mediaContext={mediaContext}
              onLoadDetail={onLoadDetail}
            />
          </NaraLinkNavigationProvider>
        </I18nProvider>,
      ),
    );
    expect(onLoadDetail).toHaveBeenCalledWith('cs-reload');
  });

  it('normalizes stale review failure codes, Cindy Make build failures, localized enums, and implicit handoff device', async () => {
    await loadLocaleCatalog('zh-CN');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    const onNavigate = vi.fn();
    try {
      const buddies = [
        {
          id: 'buddy-remote',
          botId: 'bot-remote',
          name: 'Remote Buddy',
          executorId: 'dev-remote',
          canonicalSessionId: 'sess-buddy-remote',
        },
      ] as unknown as Parameters<typeof BuddyLookupContext.Provider>[0]['value'];

      const container = render(
        <BuddyLookupContext.Provider value={buddies}>
          <SystemCardRow
            itemKey="rev-stale"
            executorId="dev-1"
            executorOnline={true}
            card={{
              cardType: 'review',
              data: {
                status: 'failed',
                failureCode: 'source-files-changed',
                reviewerSessionId: 'sess-rev-1',
                workspace: { workingDir: '/workspace/app' },
              },
            }}
          />
          <SystemCardRow
            itemKey="make-fail"
            executorId="dev-1"
            executorOnline={true}
            card={{
              cardType: 'cindy-make-complete',
              data: {
                lastAction: 'build',
                personal: { status: 'failed', error: 'buildFailed' },
                changedFiles: 2,
              },
            }}
          />
          <SystemCardRow
            itemKey="vc-enum"
            executorId="dev-1"
            executorOnline={true}
            card={{
              cardType: 'voice-call',
              data: {
                record: {
                  version: 1,
                  callId: 'c1',
                  startedAt: 1000,
                  endedAt: 5000,
                  turns: [{ id: 't1', role: 'user', text: 'Hi', createdAt: 2000, complete: true }],
                  handoffs: [{ id: 'h1', inputId: 'in-1', text: 'Run checks', state: 'accepted' }],
                },
              },
            }}
          />
          <MarkdownProse
            text="[Remote Buddy](cindy://session-card/sess-buddy-remote?wake=resumed&title=Remote%20Buddy)"
            mediaContext={{ executorId: 'dev-local', executorOnline: true }}
          />
        </BuddyLookupContext.Provider>,
        onNavigate,
      );

      expect(container.textContent).toContain('审阅已过期');
      expect(container.textContent).toContain('/workspace/app');
      expect(container.textContent).toContain('构建失败');
      expect(container.textContent).not.toContain('更改已就绪');

      const vcToggle = container.querySelector('[data-system-card="voice-call"] .nara-syscard-toggle') as HTMLButtonElement;
      act(() => vcToggle.click());
      expect(container.textContent).toContain('已接收');
      expect(container.textContent).not.toContain('accepted');

      const handoffCard = container.querySelector('[data-testid="session-handoff-card"]') as HTMLAnchorElement;
      act(() => handoffCard.click());
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(onNavigate.mock.calls[0]?.[0]).toMatchObject({
        route: { kind: 'threads', threadId: 'dev-remote::sess-buddy-remote' },
      });
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it('localizes all Cindy Make doctor check statuses in non-English locales', async () => {
    await loadLocaleCatalog('zh-CN');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    try {
      const container = render(
        <SystemCardRow
          itemKey="doc-all"
          executorId="dev-1"
          executorOnline={true}
          card={{
            cardType: 'cindy-make-doctor',
            data: {
              status: 'running',
              checks: [
                { id: 'git', status: 'checking' },
                { id: 'node', status: 'downloading' },
                { id: 'pnpm', status: 'installing' },
                { id: 'python', status: 'missing' },
                { id: 'native', status: 'incompatible' },
              ],
            },
          }}
        />,
      );
      const toggle = container.querySelector('.nara-syscard-toggle') as HTMLButtonElement;
      act(() => toggle.click());
      expect(container.textContent).toContain('检测中');
      expect(container.textContent).toContain('下载中');
      expect(container.textContent).toContain('安装中');
      expect(container.textContent).toContain('缺失');
      expect(container.textContent).toContain('不兼容');
      expect(container.textContent).not.toContain('checking');
      expect(container.textContent).not.toContain('downloading');
      expect(container.textContent).not.toContain('installing');
      expect(container.textContent).not.toContain('missing');
      expect(container.textContent).not.toContain('incompatible');
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it('preserves nested object and array fields in GenericFallbackCard', () => {
    const container = render(
      <SystemCardRow
        itemKey="gen-nested"
        executorId="dev-1"
        executorOnline={true}
        card={{
          cardType: 'generic',
          rawType: 'future-diagnostics',
          data: {
            summary: 'Check complete',
            steps: [{ name: 'dns', ok: true }],
            metrics: { latencyMs: 42 },
          },
          fallbackText: 'Diagnostic summary',
        }}
      />,
    );
    expect(container.textContent).toContain('Diagnostic summary');
    expect(container.textContent).toContain('Check complete');
    const toggle = container.querySelector('.nara-syscard-toggle') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    act(() => toggle.click());
    expect(container.textContent).toContain('"dns"');
    expect(container.textContent).toContain('"latencyMs": 42');
  });

  it('retries failed TurnChangesCard detail fetch on collapse and re-expand without looping', () => {
    const mediaContext = {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      sessionId: 'sess-1',
      remoteHostId: null,
    };
    const summary: TurnChangeSetSummary = {
      id: 'cs-err',
      sessionId: 'sess-1',
      anchorClientId: 'u1',
      provider: 'claude-code',
      providerTurnId: null,
      cwd: '/workspace/cindy',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [{ id: 'f1', path: 'src/a.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
      fileCount: 1,
      additions: 1,
      deletions: 0,
    };
    const onLoadDetail = vi.fn().mockResolvedValue(null);
    const container = render(
      <TurnChangesCard
        summary={summary}
        detail={undefined}
        detailError={true}
        mediaContext={mediaContext}
        onLoadDetail={onLoadDetail}
      />,
    );
    const toggle = container.querySelector('.nara-turnchanges-toggle') as HTMLButtonElement;
    act(() => toggle.click());
    expect(onLoadDetail).toHaveBeenCalledTimes(1);
    act(() => toggle.click());
    expect(onLoadDetail).toHaveBeenCalledTimes(1);
    act(() => toggle.click());
    expect(onLoadDetail).toHaveBeenCalledTimes(2);
  });

  it('renders TurnChangesCard hunk headers once without duplicating section names', () => {
    const mediaContext = {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      sessionId: 'sess-1',
      remoteHostId: null,
    };
    const summary: TurnChangeSetSummary = {
      id: 'cs-hunk',
      sessionId: 'sess-1',
      anchorClientId: 'u1',
      provider: 'claude-code',
      providerTurnId: null,
      cwd: '/workspace/cindy',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [{ id: 'f1', path: 'src/run.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
      fileCount: 1,
      additions: 1,
      deletions: 0,
    };
    const container = render(
      <TurnChangesCard
        summary={summary}
        detail={{
          ...summary,
          diffs: [
            {
              id: 'f1',
              path: 'src/run.ts',
              oldPath: null,
              status: 'modified',
              additions: 1,
              deletions: 0,
              isBinary: false,
              isTooLarge: false,
              rawPatch: '',
              error: null,
              hunks: [
                {
                  index: 0,
                  header: '@@ -1,2 +1,3 @@ function run()',
                  oldStart: 1,
                  oldLines: 2,
                  newStart: 1,
                  newLines: 3,
                  section: 'function run()',
                  lines: [
                    {
                      index: 0,
                      type: 'add',
                      content: 'return true;',
                      oldLineNumber: null,
                      newLineNumber: 2,
                    },
                  ],
                },
              ],
            },
          ],
        }}
        mediaContext={mediaContext}
        onLoadDetail={vi.fn().mockResolvedValue(null)}
      />,
    );
    const toggle = container.querySelector('.nara-turnchanges-toggle') as HTMLButtonElement;
    act(() => toggle.click());
    const hunkHeader = container.querySelector('.nara-diff-hunk-head');
    expect(hunkHeader?.textContent).toBe('@@ -1,2 +1,3 @@ function run()');
  });

  it('counts one changed file, turn, generated file and hidden file in the singular', () => {
    const mediaContext = { executorId: 'dev-1', executorOnline: true, workingDir: '/workspace/cindy' };
    const renderCounts = (count: number) =>
      render(
        <>
          <SystemCardRow
            itemKey="make"
            executorId="dev-1"
            executorOnline
            card={{ cardType: 'cindy-make-complete', data: { changedFiles: count } }}
          />
          <SystemCardRow
            itemKey="call"
            executorId="dev-1"
            executorOnline
            card={{
              cardType: 'voice-call',
              data: {
                record: {
                  version: 1,
                  callId: 'c1',
                  startedAt: 1_000,
                  endedAt: 61_000,
                  turns: Array.from({ length: count }, (_, index) => ({
                    id: `t${index}`,
                    role: 'user',
                    text: 'Ship tonight?',
                    createdAt: 2_000,
                    complete: true,
                  })),
                  handoffs: [],
                },
              },
            }}
          />
          <GeneratedFilesCard
            files={Array.from({ length: count }, (_, index) => ({
              path: `report-${index}.md`,
              name: `report-${index}.md`,
              ext: 'md',
            }))}
            mediaContext={mediaContext}
          />
          <TurnChangesCard
            summary={{
              id: 'cs-counts',
              sessionId: 'sess-1',
              anchorClientId: 'u1',
              provider: 'claude-code',
              providerTurnId: null,
              cwd: '/workspace/cindy',
              state: 'complete',
              workspaceState: 'applied',
              isReversible: true,
              incompleteReasons: [],
              createdAt: 1,
              completedAt: 2,
              files: [{ id: 'f1', path: 'src/a.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
              fileCount: count + 1,
              additions: 1,
              deletions: 0,
            }}
            mediaContext={mediaContext}
            onLoadDetail={vi.fn().mockResolvedValue(null)}
          />
        </>,
      );
    const readCounts = (container: HTMLElement) => {
      act(() => container.querySelector<HTMLButtonElement>('.nara-turnchanges-toggle')!.click());
      return {
        make: container.querySelector('[data-system-card="cindy-make-complete"]')!.textContent,
        call: container.querySelector('[data-system-card="voice-call"]')!.textContent,
        generated: container.querySelector('.nara-genfiles')!.getAttribute('aria-label'),
        hidden: container.querySelector('.nara-turnchanges-note')!.textContent,
      };
    };

    const one = readCounts(renderCounts(1));
    expect(one.make).toMatch(/1 file changed$/);
    expect(one.call).toMatch(/1 turn$/);
    expect(one.generated).toBe('1 generated file');
    expect(one.hidden).toBe('+1 more file');

    act(() => activeRoot?.unmount());
    activeContainer?.remove();
    const two = readCounts(renderCounts(2));
    expect(two.make).toMatch(/2 files changed$/);
    expect(two.call).toMatch(/2 turns$/);
    expect(two.generated).toBe('2 generated files');
    expect(two.hidden).toBe('+2 more files');
  });

  it('localizes known context-usage category names and tooltips while preserving unknown categories', async () => {
    await loadLocaleCatalog('zh-CN');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    try {
      const container = render(
        <SystemCardRow
          itemKey="ctx-zh"
          executorId="dev-1"
          executorOnline={true}
          card={{
            cardType: 'context',
            data: {
              usage: {
                totalTokens: 20_000,
                rawMaxTokens: 100_000,
                categories: [
                  { name: 'System prompt', tokens: 8_000 },
                  { name: 'Memory files', tokens: 4_000 },
                  { name: 'Custom vendor bucket', tokens: 8_000 },
                  { name: 'Free space', tokens: 80_000 },
                ],
              },
            },
          }}
        />,
      );
      const segments = [...container.querySelectorAll('.nara-syscard-bar-seg')];
      expect(segments.map((seg) => seg.getAttribute('title'))).toEqual([
        '系统提示词: 8K',
        '记忆文件: 4K',
        'Custom vendor bucket: 8K',
        '剩余可用: 80K',
      ]);
      const toggle = container.querySelector('.nara-syscard-toggle') as HTMLButtonElement;
      act(() => toggle.click());
      expect(container.textContent).toContain('系统提示词');
      expect(container.textContent).toContain('记忆文件');
      expect(container.textContent).toContain('剩余可用');
      expect(container.textContent).toContain('Custom vendor bucket');
      expect(container.textContent).not.toContain('System prompt');
      expect(container.textContent).not.toContain('Memory files');
      expect(container.textContent).not.toContain('Free space');
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });
});
