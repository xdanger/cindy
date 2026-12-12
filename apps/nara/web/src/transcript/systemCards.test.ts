import { describe, expect, it } from 'vitest';
import { commandDirectiveSegments } from '@cindy/maker-shared/ghost-command';
import {
  PLUGIN_CONTEXT_CLOSE,
  PLUGIN_CONTEXT_OPEN,
} from '@cindy/maker-shared/message-source';
import { HISTORY_WORK_ROLE } from '../historyView';
import { computeTranscriptActionMeta } from '../components/thread/useThreadTranscriptHelpers';
import { isMessageDeepLink, parseSessionCardDeepLink } from '../messageLinks';
import { buildTranscriptItems } from '../transcriptModel';
import { buildTranscriptRows } from '../turnFold';
import type { RawMessage } from '../types';
import { placeUnsentRows, unsentTimelineRow } from '../unsentInputs';
import { parseSystemCardMessage } from './systemCards';
import { collectGeneratedFilesByTurn, placeTurnChangeSets } from './turnSummaries';
import {
  hostCapabilityDirectiveSegments,
  readHookSource,
  splitUserGhostDirective,
} from './userOrigins';

describe('parseSystemCardMessage', () => {
  it('parses all persisted Desktop system card types via agentMeta and content', () => {
    const cases: Array<{ expected: string; msg: RawMessage }> = [
      {
        expected: 'help',
        msg: { id: '1', role: 'assistant', content: '', agentMeta: { systemCardType: 'help', systemCardData: { commands: [{ name: 'status', description: 'Show status' }] } } },
      },
      {
        expected: 'cost',
        msg: { id: '2', role: 'assistant', content: '', agentMeta: { systemCardType: 'cost', systemCardData: { totalCostUsd: 0.1234, totalTokens: 12_000 } } },
      },
      {
        expected: 'context',
        msg: { id: '3', role: 'assistant', content: '', agentMeta: { systemCardType: 'context', systemCardData: { usage: { totalTokens: 50_000, rawMaxTokens: 200_000, categories: [] } } } },
      },
      {
        expected: 'pwd',
        msg: { id: '4', role: 'assistant', content: '', agentMeta: { systemCardType: 'pwd', systemCardData: { workingDir: '/workspace/cindy' } } },
      },
      {
        expected: 'status',
        msg: { id: '5', role: 'assistant', content: '', agentMeta: { systemCardType: 'status', systemCardData: { model: 'claude-opus-5-5', isRunning: false } } },
      },
      {
        expected: 'compact',
        msg: { id: '6', role: 'assistant', content: '', agentMeta: { compactBoundary: { trigger: 'auto', preTokens: 120_000, postTokens: 32_000, durationMs: 1200 } } },
      },
      {
        expected: 'cmd',
        msg: { id: '7', role: 'assistant', content: '', agentMeta: { systemCardType: 'cmd', systemCardData: { cmdLine: 'git status', exitCode: 0, stdout: 'clean' } } },
      },
      {
        expected: 'goal-complete',
        msg: { id: '8', role: 'assistant', content: '', agentMeta: { goalCompletion: { turnsUsed: 4, elapsedMs: 65_000, reason: 'completed' } } },
      },
      {
        expected: 'goal-resumed',
        msg: { id: '9', role: 'assistant', content: '', agentMeta: { goalNotice: 'network-resumed' } },
      },
      {
        expected: 'orca-team-enable',
        msg: { id: '10', role: 'assistant', content: '', agentMeta: { orcaTeamEnable: { title: 'Enable team' } } },
      },
      {
        expected: 'plugin-model-route',
        msg: { id: '11', role: 'assistant', content: '', agentMeta: { pluginModelRoute: { pluginName: 'Bench', modelName: 'opus', outcome: 'routed' } } },
      },
      {
        expected: 'session-import',
        msg: { id: '12', role: 'assistant', content: '', agentMeta: { sessionImport: { source: 'claude-code', phase: 'start' } } },
      },
      {
        expected: 'learn',
        msg: { id: '13', role: 'assistant', content: '', agentMeta: { learnRun: { runId: 'lr-1', status: 'completed', summary: 'Saved 2 tips' } } },
      },
      {
        expected: 'review',
        msg: { id: '14', role: 'assistant', content: 'Review body markdown', agentMeta: { reviewRun: { version: 1, runId: 'rv-1', status: 'completed', reviewerSessionId: 'sess-rev' } } },
      },
      {
        expected: 'voice-call',
        msg: {
          id: '15',
          role: 'assistant',
          content: '',
          agentMeta: {
            voiceCall: {
              version: 1,
              callId: 'vc-1',
              startedAt: 1_000,
              endedAt: 10_000,
              turns: [{ id: 't1', role: 'user', text: 'Hello', createdAt: 2_000, complete: true }],
              handoffs: [],
            },
          },
        },
      },
      {
        expected: 'voice-call-task',
        msg: { id: '16', role: 'user', content: 'Ship build', agentMeta: { voiceCallTask: { text: 'Ship build' } } },
      },
      {
        expected: 'bot-session-task',
        msg: {
          id: '17',
          role: 'assistant',
          content: '',
          agentMeta: {
            botCollaboration: {
              v: 1,
              role: 'delegation-request',
              delegationId: 'd1',
              fromBotId: 'b1',
              fromBotName: 'Cindy',
              toBotId: 'b2',
              toBotName: 'Dash',
              parentSessionId: 'p1',
              childSessionId: 'c1',
              objective: 'Run QA',
            },
          },
        },
      },
      {
        expected: 'bot-session-task-message',
        msg: {
          id: '18',
          role: 'assistant',
          content: '',
          agentMeta: {
            botCollaboration: {
              v: 1,
              role: 'interjection',
              delegationId: 'd1',
              fromBotId: 'b1',
              fromBotName: 'Cindy',
              toBotId: 'b2',
              toBotName: 'Dash',
              parentSessionId: 'p1',
              childSessionId: 'c1',
              objective: 'Run QA',
              interjectionPreview: 'Also test 380px viewport',
            },
          },
        },
      },
      {
        expected: 'bot-session-task-result',
        msg: {
          id: '19',
          role: 'assistant',
          content: '',
          agentMeta: {
            botCollaboration: {
              v: 1,
              role: 'delegation-result',
              delegationId: 'd1',
              fromBotId: 'b1',
              fromBotName: 'Cindy',
              toBotId: 'b2',
              toBotName: 'Dash',
              parentSessionId: 'p1',
              childSessionId: 'c1',
              objective: 'Run QA',
              result: {
                runSequence: 1,
                status: 'completed',
                text: 'Passed',
                artifacts: [{ absolutePath: '/workspace/report.md' }],
              },
            },
          },
        },
      },
      {
        expected: 'bot-direct-message',
        msg: {
          id: '20',
          role: 'assistant',
          content: '',
          agentMeta: {
            botDirectMessage: {
              v: 1,
              threadId: 'dm-1',
              viewerBotId: 'b1',
              peerBotId: 'b2',
              peerBotName: 'Clara',
              direction: 'sent',
              sequence: 1,
              preview: 'Invoice reconciled',
            },
          },
        },
      },
      {
        expected: 'bot-authorization',
        msg: {
          id: '21',
          role: 'assistant',
          content: '',
          agentMeta: {
            botAuthorization: { v: 1, sessionId: 's1', target: 'GitHub', snapshot: { pluginName: 'GitHub', status: 'approved' } },
          },
        },
      },
      {
        expected: 'cindy-make',
        msg: {
          id: '22',
          role: 'assistant',
          content: JSON.stringify({ __cindyMakeCard: { type: 'task', data: { status: 'running', task: { title: 'Prep', phase: 'workspace' } } } }),
        },
      },
      {
        expected: 'cindy-make-doctor',
        msg: {
          id: '23',
          role: 'assistant',
          content: JSON.stringify({ __cindyMakeCard: { type: 'doctor', data: { status: 'ok', checks: [{ name: 'git', status: 'ok' }] } } }),
        },
      },
      {
        expected: 'cindy-make-complete',
        msg: { id: '24', role: 'assistant', content: '', agentMeta: { cindyMakeCompletion: { changedFiles: 3, branch: 'feat/x', commit: 'abc123456789' } } },
      },
    ];

    for (const { expected, msg } of cases) {
      const items = buildTranscriptItems([msg]);
      expect(items).toHaveLength(1);
      expect(items[0]?.kind).toBe('system_card');
      if (items[0]?.kind === 'system_card') {
        expect(items[0].card.cardType).toBe(expected);
      }
    }
  });

  it('does not hijack existing Nara-handled card types', () => {
    const existingTypes = ['auto-resume', 'agent-switch', 'context-rebuild', 'task-move', 'mcp-app', 'input-handoff'];
    for (const systemCardType of existingTypes) {
      const parsed = parseSystemCardMessage(
        { id: `ex-${systemCardType}`, role: 'assistant', content: 'body', agentMeta: { systemCardType } },
        'body',
      );
      expect(parsed).toBeNull();
    }
  });

  it('falls back cleanly to generic without dropping text for unknown systemCardType', () => {
    const items = buildTranscriptItems([
      {
        id: 'unk-1',
        role: 'assistant',
        content: 'Important future notice payload',
        agentMeta: { systemCardType: 'future-card-v2', systemCardData: { level: 'info' } },
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('system_card');
    if (items[0]?.kind === 'system_card') {
      expect(items[0].card.cardType).toBe('generic');
      expect(items[0].card.rawType).toBe('future-card-v2');
      expect(items[0].card.fallbackText).toBe('Important future notice payload');
    }
  });
});

describe('user origin & turn summary parsers', () => {
  it('parses hookSource metadata on user messages', () => {
    const source = readHookSource({
      imSource: {
        im: 'feishu',
        channelName: 'Feishu',
        userText: 'Deploy status?',
        origin: { chat: { kind: 'group', name: 'Release' }, sender: { name: 'Lin' } },
        contextSnapshot: { groupContext: 'Earlier msg', groupMessageCount: 1 },
      },
    });
    expect(source).toMatchObject({
      im: 'feishu',
      channelName: 'Feishu',
      chatKind: 'group',
      chatName: 'Release',
      senderName: 'Lin',
      groupContext: 'Earlier msg',
      groupMessageCount: 1,
    });
  });

  it('splits ghost command and host capability directives without losing user prompt text', () => {
    const ghostSuffix = commandDirectiveSegments({
      command: 'bench',
      name: 'Benchmark',
      ghostId: 'plugin-bench',
    })
      .map((s) => s.text)
      .join('');
    const cmdSplit = splitUserGhostDirective(`Run latency check\n\n${ghostSuffix}`);
    expect(cmdSplit?.body).toBe('Run latency check');
    expect(cmdSplit?.directive.kind).toBe('command');

    const hostSuffix = hostCapabilityDirectiveSegments({
      capability: 'browser',
      name: 'Browser',
      ghostId: 'host-browser',
      route: 'browser.open',
    })
      .map((s) => s.text)
      .join('');
    const hostSplit = splitUserGhostDirective(`Open staging\n\n${hostSuffix}`);
    expect(hostSplit?.body).toBe('Open staging');
    expect(hostSplit?.directive.kind).toBe('host-capability');
  });

  it('collects generated files per turn and anchors turn change sets', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Write report' },
      {
        id: 't1',
        role: 'tool_use',
        toolUseId: 'tu1',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: '/workspace/report.md', content: '# Hi' } }),
      },
      { id: 'r1', role: 'tool_result', toolUseId: 'tu1', content: 'ok' },
      {
        id: 't2',
        role: 'tool_use',
        toolUseId: 'tu2',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: '/workspace/node_modules/x.js', content: '' } }),
      },
      { id: 'r2', role: 'tool_result', toolUseId: 'tu2', content: 'ok' },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Report written.' },
    ];
    const items = buildTranscriptItems(messages);
    const rows = buildTranscriptRows(items, false);
    const generated = collectGeneratedFilesByTurn(messages, rows);
    expect(generated.get('a1')?.map((f) => f.path)).toEqual(['/workspace/report.md']);

    const placedChanges = placeTurnChangeSets(rows, [
      {
        id: 'cs-1',
        sessionId: 's1',
        anchorClientId: 'u1',
        provider: 'claude-code',
        providerTurnId: null,
        cwd: '/workspace',
        state: 'complete',
        workspaceState: 'applied',
        isReversible: true,
        incompleteReasons: [],
        createdAt: 1,
        completedAt: 2,
        files: [{ id: 'report.md', path: 'report.md', oldPath: null, status: 'added', additions: 5, deletions: 0 }],
        fileCount: 1,
        additions: 5,
        deletions: 0,
      },
    ]);
    expect(placedChanges.get('a1')?.map((s) => s.id)).toEqual(['cs-1']);
  });

  it('parses session-card deep links for SessionHandoffCard', () => {
    const url = 'cindy://session-card/sess-42?wake=resumed&title=Build%20Fix&last_active=2026-12-11T00:00:00Z&device=dev-1';
    expect(isMessageDeepLink(url)).toBe(true);
    expect(parseSessionCardDeepLink(url)).toEqual({
      sessionId: 'sess-42',
      deviceId: 'dev-1',
      title: 'Build Fix',
      wake: 'resumed',
      lastActive: '2026-12-11T00:00:00Z',
    });
  });

  it('recognizes persisted Desktop voice-task receipts with session provenance checks', () => {
    const validMsg: RawMessage = {
      id: 'vt-1',
      clientId: 'voice-task:call-9:req-7',
      role: 'user',
      content: 'Summarize the rollout logs',
      agentMeta: {
        autoReviewUserText: {
          kind: 'agent-request',
          request: {
            clientId: 'req-7',
            sessionId: 'sess-voice',
            userText: 'Summarize the rollout logs',
          },
        },
      },
    };
    const matched = buildTranscriptItems([validMsg], null, false, { sessionId: 'sess-voice' });
    expect(matched).toHaveLength(1);
    expect(matched[0]?.kind).toBe('system_card');
    if (matched[0]?.kind === 'system_card') {
      expect(matched[0].card.cardType).toBe('voice-call-task');
      expect(matched[0].card.data.text).toBe('Summarize the rollout logs');
    }

    const wrongSession = buildTranscriptItems([validMsg], null, false, { sessionId: 'sess-other' });
    expect(wrongSession).toHaveLength(1);
    expect(wrongSession[0]?.kind).toBe('user');
  });

  it('normalizes nested __cindyMakeCard.data.report while preserving outer fields', () => {
    const msg: RawMessage = {
      id: 'make-nested',
      role: 'assistant',
      content: JSON.stringify({
        text: 'Installing dependencies',
        __cindyMakeCard: {
          type: 'cindy-make',
          data: {
            request: 'Build widget',
            codeSessionId: 'sess-code-1',
            report: {
              runId: 'run-1',
              status: 'running',
              task: { title: 'Build widget', phase: 'dependencies', sessionId: 'sess-code-1' },
              checks: [{ id: 'git', status: 'ok' }],
            },
          },
        },
      }),
    };
    const items = buildTranscriptItems([msg]);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('system_card');
    if (items[0]?.kind === 'system_card') {
      expect(items[0].card.cardType).toBe('cindy-make');
      expect(items[0].card.data.status).toBe('running');
      expect(items[0].card.data.codeSessionId).toBe('sess-code-1');
      expect((items[0].card.data.task as Record<string, unknown>)?.phase).toBe('dependencies');
      expect(Array.isArray(items[0].card.data.checks)).toBe(true);
    }
  });

  it('splits plugin relay messages using persisted pastedTextRanges and preserves relay origin', () => {
    const userText = 'Check the deploy log';
    const context = '<group_chat_context>\nLin: Build 42 failed\n</group_chat_context>';
    const fullText = `${userText}\n\n${PLUGIN_CONTEXT_OPEN}\n${context}\n${PLUGIN_CONTEXT_CLOSE}`;
    const pastedTextRanges = [{ start: userText.length + 2, end: fullText.length }];
    const msg: RawMessage = {
      id: 'relay-1',
      clientId: 'relay-1',
      role: 'user',
      content: JSON.stringify({ text: fullText, pastedTextRanges }),
      agentMeta: {
        sourcePlugin: {
          pluginId: 'feishu-bot',
          name: 'Feishu Bot',
          relay: {
            platform: 'feishu',
            chatType: 'group',
            chatName: 'Release Ops',
            sender: { id: 'u-1', name: 'Lin', isOwner: false },
          },
        },
      },
    };
    const items = buildTranscriptItems([msg]);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('user');
    if (items[0]?.kind === 'user') {
      expect(items[0].text).toBe(userText);
      expect(items[0].hookSource).toMatchObject({
        im: 'feishu',
        pluginId: 'feishu-bot',
        chatKind: 'group',
        chatName: 'Release Ops',
        senderName: 'Lin',
        userText,
        groupContext: 'Lin: Build 42 failed',
      });
    }
  });

  it('keeps relative generated files, excludes failed/unfinished/unready writes, and aligns turns after non-user boundaries', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Turn 1' },
      {
        id: 'ask-1',
        role: 'ask_user',
        content: JSON.stringify({
          requestId: 'req-q1',
          status: 'answered',
          questions: [{ id: 'q', question: 'Mode?', options: [{ label: 'Fast' }] }],
          answers: { q: 'Fast' },
        }),
      },
      { id: 'reply-q1', clientId: 'async-question-reply:req-q1', role: 'user', content: 'Fast' },
      {
        id: 't-rel',
        role: 'tool_use',
        toolUseId: 'tu-rel',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'README.md', content: '# OK' } }),
      },
      { id: 'r-rel', role: 'tool_result', toolUseId: 'tu-rel', content: 'Wrote README.md' },
      {
        id: 't-fail',
        role: 'tool_use',
        toolUseId: 'tu-fail',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'broken.md', content: 'x' } }),
      },
      { id: 'r-fail', role: 'tool_result', toolUseId: 'tu-fail', content: '<tool_use_error>EACCES</tool_use_error>' },
      {
        id: 't-pending',
        role: 'tool_use',
        toolUseId: 'tu-pending',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'pending.md', content: 'x' } }),
      },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Turn 1 done.' },
      {
        id: 'vt-mid',
        clientId: 'voice-task:call-2:req-v2',
        role: 'user',
        content: 'Voice follow-up',
        agentMeta: {
          autoReviewUserText: {
            kind: 'agent-request',
            request: { clientId: 'req-v2', sessionId: 'sess-align', userText: 'Voice follow-up' },
          },
        },
      },
      { id: 'u2', clientId: 'u2', role: 'user', content: 'Turn 2' },
      {
        id: 't-turn2',
        role: 'tool_use',
        toolUseId: 'tu-turn2',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'summary.md', content: '# Summary' } }),
      },
      { id: 'r-turn2', role: 'tool_result', toolUseId: 'tu-turn2', content: 'Wrote summary.md' },
      { id: 'a2', clientId: 'a2', role: 'assistant', content: 'Turn 2 done.' },
    ];
    const items = buildTranscriptItems(messages, null, false, { sessionId: 'sess-align' });
    const rows = buildTranscriptRows(items, false);
    const generated = collectGeneratedFilesByTurn(messages, rows);
    expect(generated.get('a1')?.map((f) => f.path)).toEqual(['README.md']);
    expect(generated.get('a2')?.map((f) => f.path)).toEqual(['summary.md']);
  });

  it('does not treat user-pasted JSON containing systemCardType as a system card', () => {
    const pasted = JSON.stringify({ systemCardType: 'status', model: 'example' });
    const items = buildTranscriptItems([{ id: 'u-json', clientId: 'u-json', role: 'user', content: pasted }]);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('user');
  });

  it('preserves voice-task turn boundaries and batched queued anchors for change sets', () => {
    const messages: RawMessage[] = [
      { id: 'u-batch-1', clientId: 'u-batch-1', role: 'user', content: 'First queued item' },
      {
        id: 'u-batch-2',
        clientId: 'u-batch-2',
        role: 'user',
        content: 'Second queued item',
        agentMeta: { queuedBatchHeadClientId: 'u-batch-1' },
      },
      { id: 'a-batch', clientId: 'a-batch', role: 'assistant', content: 'Handled both.' },
      {
        id: 'vt-turn',
        clientId: 'voice-task:call-3:req-v3',
        role: 'user',
        content: 'Voice edit task',
        agentMeta: {
          autoReviewUserText: {
            kind: 'agent-request',
            request: { clientId: 'req-v3', sessionId: 'sess-vt', userText: 'Voice edit task' },
          },
        },
      },
      {
        id: 't-vt',
        role: 'tool_use',
        toolUseId: 'tu-vt',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'voice-out.md', content: 'ok' } }),
      },
      { id: 'r-vt', role: 'tool_result', toolUseId: 'tu-vt', content: 'ok' },
      { id: 'a-vt', clientId: 'a-vt', role: 'assistant', content: 'Voice edit done.' },
    ];
    const items = buildTranscriptItems(messages, null, false, { sessionId: 'sess-vt' });
    const rows = buildTranscriptRows(items, false);
    const generated = collectGeneratedFilesByTurn(messages, rows);
    expect(generated.get('a-vt')?.map((f) => f.path)).toEqual(['voice-out.md']);

    const placed = placeTurnChangeSets(rows, [
      {
        id: 'cs-batch',
        sessionId: 'sess-vt',
        anchorClientId: 'u-batch-1',
        provider: 'claude-code',
        providerTurnId: null,
        cwd: '/workspace',
        state: 'complete',
        workspaceState: 'applied',
        isReversible: true,
        incompleteReasons: [],
        createdAt: 1,
        completedAt: 2,
        files: [{ id: 'a.ts', path: 'a.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
        fileCount: 1,
        additions: 1,
        deletions: 0,
      },
      {
        id: 'cs-voice',
        sessionId: 'sess-vt',
        anchorClientId: 'voice-task:call-3:req-v3',
        provider: 'claude-code',
        providerTurnId: null,
        cwd: '/workspace',
        state: 'complete',
        workspaceState: 'applied',
        isReversible: true,
        incompleteReasons: [],
        createdAt: 3,
        completedAt: 4,
        files: [{ id: 'voice-out.md', path: 'voice-out.md', oldPath: null, status: 'added', additions: 1, deletions: 0 }],
        fileCount: 1,
        additions: 1,
        deletions: 0,
      },
    ]);
    expect(placed.get('a-batch')?.map((s) => s.id)).toEqual(['cs-batch']);
    expect(placed.get('a-vt')?.map((s) => s.id)).toEqual(['cs-voice']);
  });

  it('removes files deleted later in the same turn from generated files', () => {
    const messages: RawMessage[] = [
      { id: 'u-del', clientId: 'u-del', role: 'user', content: 'Create temp then delete' },
      {
        id: 'w-1',
        role: 'tool_use',
        toolUseId: 'tu-w1',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'temp.txt', content: 'tmp' } }),
      },
      { id: 'wr-1', role: 'tool_result', toolUseId: 'tu-w1', content: 'ok' },
      {
        id: 'w-2',
        role: 'tool_use',
        toolUseId: 'tu-w2',
        content: JSON.stringify({
          toolName: 'file_change',
          input: { changes: [{ path: 'temp.txt', kind: { type: 'delete' }, diff: '-tmp' }] },
        }),
      },
      { id: 'wr-2', role: 'tool_result', toolUseId: 'tu-w2', content: 'ok' },
      { id: 'a-del', clientId: 'a-del', role: 'assistant', content: 'Cleaned up.' },
    ];
    const items = buildTranscriptItems(messages);
    const rows = buildTranscriptRows(items, false);
    const generated = collectGeneratedFilesByTurn(messages, rows);
    expect(generated.get('a-del')).toBeUndefined();

    const deferredMsgs: RawMessage[] = [
      { id: 'u-hw', clientId: 'u-hw', role: 'user', content: 'Deferred work' },
      {
        id: 'hw-1',
        role: HISTORY_WORK_ROLE,
        content: {
          kind: 'history_work',
          key: 'hw-1',
          summary: {
            key: 'hw-1',
            firstMessageId: 'm1',
            lastMessageId: 'm2',
            startedAtMs: 1,
            endedAtMs: 2,
            isStreaming: false,
            messageCount: 2,
            toolCount: 2,
            revision: 'r1',
            artifacts: [
              { path: 'kept.md', source: 'tool', createdAt: '1' },
              { path: 'removed.md', source: 'tool', createdAt: '2' },
              { path: 'removed.md', source: 'tool', createdAt: '3', exclude: 'all' },
              { path: 'pending.md', source: 'tool', createdAt: '4', ready: false },
            ],
          },
        },
      },
      { id: 'a-hw', clientId: 'a-hw', role: 'assistant', content: 'Done.' },
    ];
    const hwRows = buildTranscriptRows(buildTranscriptItems(deferredMsgs), false);
    expect(collectGeneratedFilesByTurn(deferredMsgs, hwRows).get('a-hw')?.map((f) => f.path)).toEqual([
      'kept.md',
    ]);
  });

  it('leaves non-display botCollaboration roles on the normal assistant content path', () => {
    for (const role of ['guest-request', 'guest-result', 'result-mirror'] as const) {
      const items = buildTranscriptItems([
        {
          id: `bc-${role}`,
          role: 'assistant',
          content: `Normal content for ${role}`,
          agentMeta: {
            botCollaboration: {
              v: 1,
              role,
              delegationId: 'del-x',
              fromBotId: 'b1',
              fromBotName: 'Cindy',
              toBotId: 'b2',
              toBotName: 'Dash',
              parentSessionId: 'p1',
              childSessionId: 'c1',
              objective: 'Ping',
            },
          },
        },
      ]);
      expect(items).toHaveLength(1);
      expect(items[0]?.kind).toBe('assistant');
      if (items[0]?.kind === 'assistant') {
        expect(items[0].text).toBe(`Normal content for ${role}`);
      }
    }
  });

  it('parses ImMessageSource.threadContext arrays and direct chat kinds', () => {
    const source = readHookSource({
      imSource: {
        im: 'slack',
        channelName: 'Slack',
        userText: 'Follow up',
        origin: { chat: { kind: 'direct' }, sender: { name: 'Alex', isOwner: false } },
        threadContext: [
          { author: 'Alex', text: 'Did the deploy finish?' },
          { author: 'Cindy', text: 'Yes, build 42 is live.', isBot: true },
        ],
      },
    });
    expect(source).toMatchObject({
      im: 'slack',
      chatKind: 'dm',
      senderName: 'Alex',
      threadContext: 'Alex: Did the deploy finish?\nCindy: Yes, build 42 is live.',
    });
  });

  it('treats voice-call-task system cards as turn boundaries in transcript action metadata', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Initial request' },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Completed answer.' },
      {
        id: 'vt1',
        clientId: 'voice-task:call-1:req-1',
        role: 'user',
        content: 'Run checks',
        agentMeta: {
          autoReviewUserText: {
            kind: 'agent-request',
            request: { clientId: 'req-1', sessionId: 'sess-meta', userText: 'Run checks' },
          },
        },
      },
      { id: 'th1', role: 'thinking', content: 'Checking workspace...' },
    ];
    const items = buildTranscriptItems(messages, null, true, { sessionId: 'sess-meta' });
    const meta = computeTranscriptActionMeta(items, {
      hasMoreOlder: false,
      inTurn: true,
      threadCanFork: true,
    });
    const assistantIdx = items.findIndex((item) => item.kind === 'assistant');
    expect(assistantIdx).toBeGreaterThan(0);
    expect(meta.showBar[assistantIdx]).toBe(true);
    expect(meta.canForkRow[assistantIdx]).toBe(true);
    expect(meta.lastCompletedAssistantIndex).toBe(assistantIdx);
    expect(meta.growingAssistantIndex).toBe(-1);
  });

  it('preserves multiple change sets per turn and anchors persisted auto_resume continuation change sets', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Refactor handler' },
      {
        id: 'f1',
        clientId: 'f1',
        role: 'assistant',
        content: 'Partial attempt',
        agentMeta: { failedSamplingAttempt: true },
      },
      {
        id: 'ar1',
        clientId: 'retry-u1-1',
        role: 'user',
        content: '[UI_ACTION_TRIGGER] continue',
        agentMeta: {
          autoResume: true,
          autoResumeInfo: { reason: 'network-recovery', attempt: 1, maxAttempts: 3 },
        },
      },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Finished refactoring.' },
    ];
    const rows = buildTranscriptRows(buildTranscriptItems(messages), false);
    const makeSummary = (id: string, anchorClientId: string, createdAt: number, completedAt: number) => ({
      id,
      sessionId: 'sess-retry',
      anchorClientId,
      provider: 'claude-code',
      providerTurnId: null,
      cwd: '/workspace',
      state: 'complete' as const,
      workspaceState: 'applied' as const,
      isReversible: true,
      incompleteReasons: [],
      createdAt,
      completedAt,
      files: [{ id: `${id}.ts`, path: `${id}.ts`, oldPath: null, status: 'modified' as const, additions: 1, deletions: 0 }],
      fileCount: 1,
      additions: 1,
      deletions: 0,
    });
    const placed = placeTurnChangeSets(rows, [
      makeSummary('cs-second', 'u1', 20, 25),
      makeSummary('cs-first', 'u1', 10, 15),
      makeSummary('cs-resume', 'retry-u1-1', 30, 35),
    ]);
    expect(placed.get('a1')?.map((s) => s.id)).toEqual(['cs-first', 'cs-second', 'cs-resume']);
  });

  it('scopes generated-file tool results to execution boundaries when toolUseIds are reused', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Turn 1' },
      {
        id: 'tu1',
        role: 'tool_use',
        toolUseId: 'reused-id',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'first.md', content: 'ok' } }),
      },
      { id: 'tr1', role: 'tool_result', toolUseId: 'reused-id', content: 'ok' },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'First done.' },
      { id: 'u2', clientId: 'u2', role: 'user', content: 'Turn 2' },
      {
        id: 'tu2',
        role: 'tool_use',
        toolUseId: 'reused-id',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'failed.md', content: 'bad' } }),
      },
      {
        id: 'tr2',
        role: 'tool_result',
        toolUseId: 'reused-id',
        content: JSON.stringify({ is_error: true, content: 'permission denied' }),
      },
      { id: 'a2', clientId: 'a2', role: 'assistant', content: 'Second failed.' },
      {
        id: 'ar1',
        clientId: 'retry-u2',
        role: 'user',
        content: '[UI_ACTION_TRIGGER] continue',
        agentMeta: {
          autoResume: true,
          autoResumeInfo: { reason: 'network-recovery', attempt: 1, maxAttempts: 3 },
        },
      },
      {
        id: 'tu3',
        role: 'tool_use',
        toolUseId: 'reused-id',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'unfinished.md', content: '...' } }),
      },
    ];
    const rows = buildTranscriptRows(buildTranscriptItems(messages), false);
    const generated = collectGeneratedFilesByTurn(messages, rows);
    expect(generated.get('a1')?.map((f) => f.path)).toEqual(['first.md']);
    expect(generated.get('a2')).toBeUndefined();
    for (const files of generated.values()) {
      expect(files.map((f) => f.path)).not.toContain('failed.md');
      expect(files.map((f) => f.path)).not.toContain('unfinished.md');
    }
  });

  it('orders unsent inputs chronologically before voice-call-task turn boundaries', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'First prompt', createdAt: 1_700_000_001_000 },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'First reply', createdAt: 1_700_000_001_500 },
      {
        id: 'vt1',
        clientId: 'voice-task:call-1:req-9',
        role: 'user',
        content: 'Voice follow-up',
        createdAt: 1_700_000_003_000,
        agentMeta: {
          autoReviewUserText: {
            kind: 'agent-request',
            request: { clientId: 'req-9', sessionId: 'sess-unsent', userText: 'Voice follow-up' },
          },
        },
      },
      { id: 'a2', clientId: 'a2', role: 'assistant', content: 'Voice reply', createdAt: 1_700_000_003_500 },
    ];
    const items = buildTranscriptItems(messages, null, false, { sessionId: 'sess-unsent' });
    const rows = buildTranscriptRows(items, false);
    const unsent = unsentTimelineRow({
      generation: 1,
      receivedAt: 1_700_000_002_000,
      reason: 'stopped',
      item: { clientId: 'u-unsent', text: 'Stopped draft' },
    });
    const placed = placeUnsentRows(rows, [unsent]);
    const keys = placed.map((row) => (row.kind === 'item' ? row.item.key : row.key));
    expect(keys.indexOf('unsent:u-unsent')).toBeGreaterThan(keys.indexOf('a1'));
    expect(keys.indexOf('unsent:u-unsent')).toBeLessThan(keys.indexOf('vt1'));
  });

  it('preserves unambiguous late tool results arriving after the next user message', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Write report' },
      {
        id: 'tu-late',
        role: 'tool_use',
        toolUseId: 'unique-late-id',
        content: JSON.stringify({ toolName: 'Write', input: { file_path: 'late-report.md', content: '# OK' } }),
      },
      { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Writing report now.' },
      { id: 'u2', clientId: 'u2', role: 'user', content: 'Follow-up question' },
      { id: 'tr-late', role: 'tool_result', toolUseId: 'unique-late-id', content: 'ok' },
      { id: 'a2', clientId: 'a2', role: 'assistant', content: 'Answered.' },
    ];
    const rows = buildTranscriptRows(buildTranscriptItems(messages), false);
    const generated = collectGeneratedFilesByTurn(messages, rows);
    expect(generated.get('a1')?.map((f) => f.path)).toEqual(['late-report.md']);
  });
});
