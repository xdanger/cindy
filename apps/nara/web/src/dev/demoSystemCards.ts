import {
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteCollectionDescriptor,
  type RemoteCollectionListRequest,
  type RemoteCollectionListResponse,
  type RemoteResource,
  type RemoteResourceGetRequest,
  type RemoteResourceRef,
} from '@cindy/device-link';
import { commandDirectiveSegments } from '@cindy/maker-shared/ghost-command';
import type { TurnChangeSetDetail, TurnChangeSetSummary } from '../net/gitReview';
import type { RawMessage } from '../types';

export const DEMO_SYSTEM_CARDS_SESSION_ID = 'sess-cards-showcase';
export const DEMO_MAKE_COLLECTION_ID = 'cindy-make-session';
export const DEMO_MAKE_RESOURCE_KIND = 'make-session';

const DEMO_GHOST_DIRECTIVE = commandDirectiveSegments({
  command: 'bench',
  name: 'Benchmark Runner',
  ghostId: 'plugin-bench',
})
  .map((seg) => seg.text)
  .join('');

export function buildDemoSystemCardsMessages(now: number): RawMessage[] {
  const at = (minutesAgo: number) => now - minutesAgo * 60 * 1000;
  return [
    {
      id: 'm-sc-import',
      clientId: 'm-sc-import',
      role: 'assistant',
      content: '',
      agentMeta: {
        sessionImport: {
          source: 'claude-code',
          phase: 'start',
          harnessLabel: 'Claude Code',
          originalCwd: '/workspace/cindy',
        },
      },
      createdAt: at(30),
    },
    {
      id: 'm-sc-hook-user',
      clientId: 'm-sc-hook-user',
      role: 'user',
      content: 'Can we check the preview build status and verify the E2EE handshake doc?',
      agentMeta: {
        imSource: {
          im: 'slack',
          channelName: 'Slack',
          userText: 'Can we check the preview build status and verify the E2EE handshake doc?',
          origin: {
            chat: { kind: 'group', name: '#release-ops' },
            sender: { id: 'u-maya', name: 'Maya Lin' },
          },
          contextSnapshot: {
            replyContext: 'Alex: Deploying build 0.19.4-rc2 to preview after unit tests pass.',
            replyMessageCount: 1,
            groupContext:
              'Maya: Seen any frame padding warnings in us-west?\nSam: Zero warnings since 09:00 UTC.',
            groupMessageCount: 2,
          },
        },
      },
      createdAt: at(28),
    },
    {
      id: 'm-sc-route',
      clientId: 'm-sc-route',
      role: 'assistant',
      content: '',
      agentMeta: {
        pluginModelRoute: {
          pluginName: 'Benchmark Runner',
          modelName: 'claude-opus-5-5',
          effort: 'high',
          outcome: 'routed',
          source: 'model-group',
          reason: 'Latency diagnostics rule',
        },
      },
      createdAt: at(27),
    },
    {
      id: 'm-sc-tool-create-1',
      clientId: 'm-sc-tool-create-1',
      role: 'tool_use',
      toolUseId: 'tu-sc-1',
      content: JSON.stringify({
        toolName: 'Write',
        input: {
          file_path: '/workspace/cindy/e2ee-architecture.md',
          content: '# Zero-knowledge E2EE architecture',
        },
      }),
      createdAt: at(26),
    },
    {
      id: 'm-sc-tool-res-1',
      role: 'tool_result',
      toolUseId: 'tu-sc-1',
      content: 'Wrote /workspace/cindy/e2ee-architecture.md',
      createdAt: at(26) + 1_000,
    },
    {
      id: 'm-sc-tool-create-2',
      clientId: 'm-sc-tool-create-2',
      role: 'tool_use',
      toolUseId: 'tu-sc-2',
      content: JSON.stringify({
        toolName: 'Write',
        input: {
          file_path: '/workspace/cindy/verify-handshake.ts',
          content: 'export function verify() { return true; }',
        },
      }),
      createdAt: at(26) + 2_000,
    },
    {
      id: 'm-sc-tool-res-2',
      role: 'tool_result',
      toolUseId: 'tu-sc-2',
      content: 'Wrote /workspace/cindy/verify-handshake.ts',
      createdAt: at(26) + 3_000,
    },
    {
      id: 'm-sc-reply-1',
      clientId: 'm-sc-reply-1',
      role: 'assistant',
      content: [
        'Verified the handshake architecture notes and helper script. Related collaboration thread:',
        '',
        `[曹操传 · 协同开发](cindy://session-card/sess-orca-lead?wake=resumed&title=${encodeURIComponent('曹操传 · 协同开发')}&last_active=${encodeURIComponent(new Date(at(5)).toISOString())})`,
      ].join('\n'),
      createdAt: at(25),
    },
    {
      id: 'm-sc-ghost-user',
      clientId: 'm-sc-ghost-user',
      role: 'user',
      content: `Summarize today's latency regressions and run the unit test suite.\n\n${DEMO_GHOST_DIRECTIVE}`,
      createdAt: at(22),
    },
    {
      id: 'm-sc-cmd',
      clientId: 'm-sc-cmd',
      role: 'assistant',
      content: '',
      agentMeta: {
        systemCardType: 'cmd',
        systemCardData: {
          cmdLine: 'pnpm --filter @cindy/nara test --run',
          cwd: '/workspace/cindy',
          exitCode: 0,
          elapsedMs: 2_420,
          stdout: 'Test Files  42 passed (42)\n     Tests  318 passed (318)',
        },
      },
      createdAt: at(21),
    },
    {
      id: 'm-sc-context',
      clientId: 'm-sc-context',
      role: 'assistant',
      content: '',
      agentMeta: {
        systemCardType: 'context',
        systemCardData: {
          usage: {
            model: 'claude-opus-5-5',
            totalTokens: 74_200,
            maxTokens: 200_000,
            rawMaxTokens: 200_000,
            percentage: 37.1,
            categories: [
              { name: 'System prompt', tokens: 8_400 },
              { name: 'System tools', tokens: 14_200 },
              { name: 'MCP tools', tokens: 9_600 },
              { name: 'Memory files', tokens: 4_800 },
              { name: 'Messages', tokens: 37_200 },
              { name: 'Free space', tokens: 125_800 },
            ],
          },
        },
      },
      createdAt: at(20),
    },
    {
      id: 'm-sc-compact',
      clientId: 'm-sc-compact',
      role: 'assistant',
      content: '',
      agentMeta: {
        compactBoundary: {
          trigger: 'auto',
          preTokens: 148_400,
          postTokens: 42_100,
          durationMs: 1_840,
          summary: 'Compacted 34 earlier tool outputs while preserving E2EE verification notes.',
        },
      },
      createdAt: at(18),
    },
    {
      id: 'm-sc-diff-user',
      clientId: 'm-cards-turn-diff',
      role: 'user',
      content: 'Update the session resource card and system card styling for compact mobile density.',
      createdAt: at(16),
    },
    {
      id: 'm-sc-diff-reply',
      clientId: 'm-sc-diff-reply',
      role: 'assistant',
      content:
        'Updated `SessionResourceCards.tsx` and `system-cards.css` with calm breathing indicators and responsive 380px padding.',
      createdAt: at(15),
    },
    {
      id: 'm-sc-learn',
      clientId: 'm-sc-learn',
      role: 'assistant',
      content: '',
      agentMeta: {
        learnRun: {
          runId: 'learn-demo-1',
          status: 'completed',
          summary: 'Captured 2 reusable workspace preferences for Nara UI verification.',
          items: [
            'Check light and dark themes at 1280px and 380px viewports',
            'Keep session controls free of manual refresh buttons',
          ],
        },
      },
      createdAt: at(13),
    },
    {
      id: 'm-sc-review',
      clientId: 'm-sc-review',
      role: 'assistant',
      content:
        '- **Clean**: Remote resource push filter verifies `collectionId` and `resourceRefs`.\n- **Note**: Inline confirmation cancels automatically when revision changes.',
      agentMeta: {
        reviewRun: {
          version: 1,
          runId: 'rev-demo-1',
          sourceSessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
          reviewerSessionId: 'sess-orca-lead',
          status: 'completed',
          targetKind: 'workspace',
          workspace: { cwd: '/workspace/cindy', baseRef: 'origin/nara' },
        },
      },
      createdAt: at(11),
    },
    {
      id: 'm-sc-voice',
      clientId: 'm-sc-voice',
      role: 'assistant',
      content: '',
      agentMeta: {
        voiceCall: {
          version: 1,
          callId: 'call-demo-1',
          startedAt: at(10),
          endedAt: at(10) + 84_000,
          turns: [
            {
              id: 'vt-1',
              role: 'user',
              text: 'Give me the status on the preview branch before dinner.',
              createdAt: at(10) + 4_000,
              complete: true,
            },
            {
              id: 'vt-2',
              role: 'assistant',
              text: 'All 42 test suites passed and the session preview is ready on Studio.',
              createdAt: at(10) + 18_000,
              complete: true,
            },
          ],
          handoffs: [],
        },
      },
      createdAt: at(9),
    },
    {
      id: 'm-sc-voice-task',
      clientId: 'voice-task:call-demo-1:req-voice-demo-1',
      role: 'user',
      content: 'Check the preview bundle size and report any regressions.',
      agentMeta: {
        autoReviewUserText: {
          kind: 'agent-request',
          request: {
            clientId: 'req-voice-demo-1',
            sessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
            userText: 'Check the preview bundle size and report any regressions.',
          },
        },
      },
      createdAt: at(8),
    },
    {
      id: 'm-sc-bot-result',
      clientId: 'm-sc-bot-result',
      role: 'assistant',
      content: '',
      agentMeta: {
        botCollaboration: {
          v: 1,
          role: 'delegation-result',
          delegationId: 'del-demo-1',
          fromBotId: 'bot-cindy',
          fromBotName: 'Cindy',
          toBotId: 'bot-dash',
          toBotName: 'Dash',
          parentSessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
          childSessionId: 'sess-buddy-dash-main',
          objective: 'Run narrow-screen QA sweep',
          result: {
            title: 'Narrow-screen QA sweep',
            workingDir: '/workspace/cindy',
            runSequence: 1,
            status: 'completed',
            text: 'Checked 380px viewport in light and dark mode: zero horizontal overflow and clear focus rings.',
            artifacts: [{ absolutePath: '/workspace/cindy/e2ee-architecture.md' }],
          },
        },
      },
      createdAt: at(7),
    },
    {
      id: 'm-sc-orca-enable',
      clientId: 'm-sc-orca-enable',
      role: 'assistant',
      content: '',
      agentMeta: {
        orcaTeamEnable: {
          title: 'Enable team collaboration',
          description: 'Delegate frontend checks and i18n validation to parallel workers.',
        },
      },
      createdAt: at(5),
    },
    {
      id: 'm-sc-make-prep',
      clientId: 'm-sc-make-prep',
      role: 'assistant',
      content: JSON.stringify({
        text: 'Workspace ready',
        __cindyMakeCard: {
          type: 'cindy-make',
          data: {
            request: 'Preview cards polish',
            codeSessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
            decision: 'personal',
            mainOwned: true,
            report: {
              runId: 'make-demo-1',
              status: 'completed',
              task: {
                title: 'Preview cards polish',
                phase: 'completed',
                sessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
                originSessionId: 'sess-orca-lead',
              },
              checks: [],
            },
          },
        },
      }),
      createdAt: at(4),
    },
    {
      id: 'm-sc-make-complete',
      clientId: 'm-sc-make-complete',
      role: 'assistant',
      content: '',
      agentMeta: {
        cindyMakeCompletion: {
          changedFiles: 4,
          branch: 'feat/cards-preview',
          commit: '9ac44d6d70a1',
          reportedAt: at(3),
        },
      },
      createdAt: at(3),
    },
    {
      id: 'm-sc-goal-complete',
      clientId: 'm-sc-goal-complete',
      role: 'assistant',
      content: '',
      agentMeta: {
        goalCompletion: {
          turnsUsed: 6,
          elapsedMs: 252_000,
          reason: 'completed',
        },
      },
      createdAt: at(2),
    },
  ];
}

export function buildDemoTurnChangeSet(now: number): {
  summary: TurnChangeSetSummary;
  detail: TurnChangeSetDetail;
} {
  const files: TurnChangeSetSummary['files'] = [
    {
      id: 'apps/nara/web/src/components/SessionResourceCards.tsx',
      path: 'apps/nara/web/src/components/SessionResourceCards.tsx',
      oldPath: null,
      status: 'modified',
      additions: 14,
      deletions: 3,
    },
    {
      id: 'apps/nara/web/src/styles/system-cards.css',
      path: 'apps/nara/web/src/styles/system-cards.css',
      oldPath: null,
      status: 'added',
      additions: 22,
      deletions: 0,
    },
  ];
  const summary: TurnChangeSetSummary = {
    id: 'tcs-demo-cards-1',
    sessionId: DEMO_SYSTEM_CARDS_SESSION_ID,
    anchorClientId: 'm-cards-turn-diff',
    provider: 'claude-code',
    providerTurnId: 'turn-demo-1',
    cwd: '/workspace/cindy',
    state: 'complete',
    workspaceState: 'applied',
    isReversible: true,
    incompleteReasons: [],
    createdAt: now - 16 * 60 * 1000,
    completedAt: now - 15 * 60 * 1000,
    files,
    fileCount: files.length,
    additions: 36,
    deletions: 3,
  };
  const detail: TurnChangeSetDetail = {
    ...summary,
    diffs: [
      {
        id: files[0]!.id,
        path: files[0]!.path,
        oldPath: null,
        status: 'modified',
        kind: 'text',
        additions: 14,
        deletions: 3,
        isBinary: false,
        isTooLarge: false,
        rawPatch: '',
        error: null,
        hunks: [
          {
            index: 0,
            header: '@@ -24,7 +24,11 @@ export function SessionResourceCards',
            oldStart: 24,
            oldLines: 7,
            newStart: 24,
            newLines: 11,
            section: 'export function SessionResourceCards',
            lines: [
              {
                index: 0,
                type: 'context',
                content: '  const { locale, t } = useI18n();',
                raw: '  const { locale, t } = useI18n();',
                oldLineNumber: 24,
                newLineNumber: 24,
              },
              {
                index: 1,
                type: 'delete',
                content: '  return <Spinner size={14} />;',
                raw: '-  return <Spinner size={14} />;',
                oldLineNumber: 25,
                newLineNumber: null,
              },
              {
                index: 2,
                type: 'add',
                content: '  return <span className="nara-breathe-dot is-active" aria-hidden="true" />;',
                raw: '+  return <span className="nara-breathe-dot is-active" aria-hidden="true" />;',
                oldLineNumber: null,
                newLineNumber: 25,
              },
              {
                index: 3,
                type: 'context',
                content: '}',
                raw: '}',
                oldLineNumber: 26,
                newLineNumber: 26,
              },
            ],
          },
        ],
      },
      {
        id: files[1]!.id,
        path: files[1]!.path,
        oldPath: null,
        status: 'added',
        kind: 'text',
        additions: 22,
        deletions: 0,
        isBinary: false,
        isTooLarge: false,
        rawPatch: '',
        error: null,
        hunks: [
          {
            index: 0,
            header: '@@ -0,0 +1,5 @@',
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 5,
            section: '',
            lines: [
              {
                index: 0,
                type: 'add',
                content: '@media (max-width: 520px) {',
                raw: '+@media (max-width: 520px) {',
                oldLineNumber: null,
                newLineNumber: 1,
              },
              {
                index: 1,
                type: 'add',
                content: '  .nara-sres-stack { padding: 0 12px 8px; }',
                raw: '+  .nara-sres-stack { padding: 0 12px 8px; }',
                oldLineNumber: null,
                newLineNumber: 2,
              },
              {
                index: 2,
                type: 'add',
                content: '}',
                raw: '+}',
                oldLineNumber: null,
                newLineNumber: 3,
              },
            ],
          },
        ],
      },
    ],
  };
  return { summary, detail };
}

export function createDemoSessionResources(
  onChanged: (deviceId: string, collectionId: string, ref: RemoteResourceRef) => void,
) {
  let revision = 1;
  let statusTone: 'positive' | 'warning' = 'positive';
  let statusLabel = 'Ready';
  let bodyNote = 'Preview server running on branch feat/cards-preview (2 modified files).';

  const collectionDescriptor: RemoteCollectionDescriptor = {
    id: DEMO_MAKE_COLLECTION_ID,
    resourceKind: DEMO_MAKE_RESOURCE_KIND,
    title: 'Cindy Make',
    placement: 'session:cindy-make',
  };

  const buildResource = (): RemoteResource => ({
    ref: {
      collectionId: DEMO_MAKE_COLLECTION_ID,
      kind: DEMO_MAKE_RESOURCE_KIND,
      id: DEMO_SYSTEM_CARDS_SESSION_ID,
    },
    revision: `rev-${revision}`,
    display: {
      title: 'Cindy Make · Preview workspace',
      subtitle: bodyNote,
      status: { label: statusLabel, tone: statusTone },
    },
    blocks: [
      {
        id: 'session-controls',
        primitive: 'session-controls',
        fallbackMarkdown: bodyNote,
        data: { input: 'available', busy: false },
      },
    ],
    links: [
      {
        rel: 'related-session',
        label: 'Open collab thread',
        target: { kind: 'session', sessionId: 'sess-orca-lead' },
      },
    ],
    actions: [
      {
        id: 'restart-preview',
        label: 'Restart preview',
        tone: 'primary',
      },
      {
        id: 'reset-branch',
        label: 'Reset branch',
        tone: 'destructive',
        confirmation: {
          title: 'Reset preview branch?',
          body: 'Discards uncommitted preview tweaks on this runner.',
          confirmLabel: 'Reset',
        },
      },
    ],
  });

  return {
    collectionDescriptor,
    list(req: RemoteCollectionListRequest): RemoteCollectionListResponse | null {
      if (req.collectionId !== DEMO_MAKE_COLLECTION_ID) return null;
      const resource = buildResource();
      return {
        collectionId: DEMO_MAKE_COLLECTION_ID,
        revision: resource.revision,
        items: [resource],
      };
    },
    get(req: RemoteResourceGetRequest): RemoteResource | null {
      if (
        req.ref.collectionId !== DEMO_MAKE_COLLECTION_ID ||
        req.ref.kind !== DEMO_MAKE_RESOURCE_KIND ||
        req.ref.id !== DEMO_SYSTEM_CARDS_SESSION_ID
      ) {
        return null;
      }
      return buildResource();
    },
    invoke(deviceId: string, req: RemoteActionInvokeRequest): RemoteActionInvokeResponse | null {
      if (req.collectionId !== DEMO_MAKE_COLLECTION_ID) return null;
      revision += 1;
      if (req.actionId === 'restart-preview') {
        statusTone = 'positive';
        statusLabel = `Reloaded #${revision}`;
        bodyNote = 'Preview server restarted cleanly on branch feat/cards-preview.';
      } else if (req.actionId === 'reset-branch') {
        statusTone = 'warning';
        statusLabel = 'Reset';
        bodyNote = 'Preview branch reset to origin/nara.';
      }
      const ref: RemoteResourceRef = req.resourceRef ?? {
        collectionId: DEMO_MAKE_COLLECTION_ID,
        kind: DEMO_MAKE_RESOURCE_KIND,
        id: DEMO_SYSTEM_CARDS_SESSION_ID,
      };
      onChanged(deviceId, DEMO_MAKE_COLLECTION_ID, ref);
      return {
        result: { ok: true, revision: `rev-${revision}` },
        effects: [
          { kind: 'refresh-resource', ref },
          {
            kind: 'toast',
            message:
              req.actionId === 'reset-branch'
                ? 'Preview branch reset'
                : 'Preview server restarted',
          },
        ],
      };
    },
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
  };
}
