import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActivityGroup } from './components/ActivityGroup';
import { I18nProvider } from './i18n';
import { en } from './i18n/en';
import { derivePrSignal } from './prStatus';
import { buildActivityStepsFromWorkMessages, buildTranscriptItems, type ActivityStep } from './transcriptModel';
import { buildTranscriptRows, type TranscriptRow } from './turnFold';
import { HISTORY_WORK_ROLE, historyWorkLinesToActivitySteps } from './historyView';
import { prettifyPluginId, readPluginInfoName } from './pluginCalls';
import type { RawMessage } from './types';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (seconds: number) => T0 + seconds * 1000;

const user = (id: string, seconds: number): RawMessage => ({
  id,
  clientId: id,
  role: 'user',
  content: `ask ${id}`,
  createdAt: at(seconds),
});
const say = (id: string, seconds: number, extra?: Partial<RawMessage>): RawMessage => ({
  id,
  clientId: id,
  role: 'assistant',
  content: `reply ${id}`,
  createdAt: at(seconds),
  ...extra,
});
const call = (id: string, seconds: number, toolName: string, input: unknown, result?: unknown): RawMessage[] => [
  { id: `${id}-use`, toolUseId: id, role: 'tool_use', content: { toolName, input }, createdAt: at(seconds) },
  ...(result === undefined
    ? []
    : [{ id: `${id}-result`, toolUseId: id, role: 'tool_result', content: result, createdAt: at(seconds + 1) }]),
];
const failed = (attempt: number) => ({
  failedSamplingAttempt: { threadId: 'thread', turnId: 'turn', attempt, itemId: `item${attempt}` },
});

function stepsOf(messages: RawMessage[]): ActivityStep[] {
  return buildTranscriptItems(messages).flatMap((item) => (item.kind === 'activity' ? item.steps : []));
}

function shape(rows: readonly TranscriptRow[]): string[] {
  return rows.map((row) =>
    row.kind === 'work'
      ? `work[${row.children.map((child) => child.item.key).join(' ')}] tail=${row.openTail}${row.running ? ' *' : ''}`
      : `${row.item.kind}:${row.item.key}`,
  );
}

const rowsOf = (messages: RawMessage[], inTurn = false) =>
  buildTranscriptRows(buildTranscriptItems(messages, null, inTurn), inTurn);

describe('plugin calls', () => {
  const ghostCall = { ghost_id: 'seedance', tool: 'generate_video', args: { prompt: 'a cat' } };

  it('names the plugin from a ghost_info result and shows only the call arguments', () => {
    const [info, step] = stepsOf([
      user('u', 0),
      ...call('info', 1, 'mcp__cindy__ghost_info', { ghost_id: 'seedance' }, {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }) }],
      }),
      ...call('c1', 3, 'mcp__cindy__ghost_call', ghostCall, '{"ok":true}'),
    ]);
    expect(info).toBeDefined();
    expect(step).toMatchObject({ verb: 'Seedance Video', target: 'generate_video · a cat' });
    expect(step!.verbKey).toBeUndefined();
    expect(step!.inputText).toBe(JSON.stringify({ prompt: 'a cat' }, null, 2));
    expect(`${step!.verb} ${step!.target} ${step!.inputText}`).not.toContain('seedance');
  });

  it('falls back to a readable plugin id when no name is known', () => {
    const [step] = stepsOf([user('u', 0), ...call('c1', 1, 'mcp__cindy__ghost_call', ghostCall, '{"ok":true}')]);
    expect(step).toMatchObject({ verb: 'Seedance', target: 'generate_video · a cat' });
    expect(prettifyPluginId('cindy-github')).toBe('Cindy Github');
    expect(prettifyPluginId('_ns__local__image_tools')).toBe('Image Tools');
  });

  it('keeps names apart by plugin and namespace, and ignores an info result about another plugin', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('info', 1, 'mcp__cindy__ghost_info', { ghost_id: 'seedance', namespace: 'acme' }, {
        ok: true,
        ghost: { id: 'seedance', name: 'Acme Seedance' },
      }),
      ...call('other', 2, 'mcp__cindy__ghost_info', { ghost_id: 'github' }, { ok: true, ghost: { id: 'gitlab', name: 'GitLab' } }),
      ...call('c1', 3, 'mcp__cindy__ghost_call', { ...ghostCall, namespace: 'acme' }, '{"ok":true}'),
      ...call('c2', 5, 'mcp__cindy__ghost_call', ghostCall, '{"ok":true}'),
      ...call('c3', 7, 'mcp__cindy__ghost_call', { ghost_id: 'github', tool: 'pr_card' }, '{"ok":true}'),
    ]);
    expect(steps.slice(2).map((step) => step.verb)).toEqual(['Acme Seedance', 'Seedance', 'Github']);
  });

  it('reads a name from a truncated info result', () => {
    const raw = '{"ok":true,"ghost":{"id":"seedance","name":"Seedance Video","tools":[{"name":"gen';
    expect(readPluginInfoName(raw, 'seedance')).toBe('Seedance Video');
    expect(readPluginInfoName(raw, 'other')).toBeUndefined();
  });

  it('names a running folded history line by its plugin, never by the internal tool', () => {
    const line = (key: string, id: string, tool: string) => ({
      kind: 'tool' as const,
      key,
      toolName: 'mcp__cindy__ghost_call',
      descriptor: { kind: 'generic' as const, toolName: 'mcp__cindy__ghost_call' },
      status: 'done' as const,
      ghost: { id, tool },
    });
    const names = new Map([
      [JSON.stringify(['seedance', false]), 'Seedance Video'],
      [JSON.stringify(['helper', 'acme']), 'Acme Helper'],
    ]);
    const calls = [
      { clientId: 'c1', toolName: 'mcp__cindy__ghost_call', ghostId: 'seedance' },
      { clientId: 'c3', toolName: 'mcp__cindy__ghost_call', ghostId: 'helper', namespace: 'local' },
      { clientId: 'c4', toolName: 'mcp__cindy__ghost_call', ghostId: 'helper', namespace: 'acme' },
    ];
    expect(
      historyWorkLinesToActivitySteps(
        [line('c1', 'seedance', 'generate_video'), line('c2', 'seedance', 'generate_video'), line('c3', 'helper', 'run'), line('c4', 'helper', 'run'), line('c5', 'seedance', '')],
        'work',
        names,
        calls,
      ).map((step) => `${step.verb} ${step.target}`),
    ).toEqual(['Seedance Video generate_video', 'Seedance generate_video', 'Helper run', 'Acme Helper run', 'mcp__cindy__ghost_call ']);
  });

  it('labels folded history lines without a known name by their readable id', () => {
    const [named, plain] = historyWorkLinesToActivitySteps(
      [
        {
          kind: 'tool',
          key: 'c1',
          toolName: 'mcp__cindy__ghost_call',
          descriptor: { kind: 'generic', toolName: 'mcp__cindy__ghost_call' },
          status: 'running',
          ghost: { id: 'seedance', tool: 'generate_video' },
        },
        {
          kind: 'tool',
          key: 'c2',
          toolName: 'mcp__cindy__ghost_call',
          descriptor: { kind: 'generic', toolName: 'mcp__cindy__ghost_call' },
          status: 'done',
          ghost: { id: 'cindy-github', tool: 'pr_card' },
        },
      ],
      'work',
      new Map([[JSON.stringify(['seedance', false]), 'Seedance Video']]),
      [{ clientId: 'c1', toolName: 'mcp__cindy__ghost_call', ghostId: 'seedance' }],
    );
    expect(named).toMatchObject({ verb: 'Seedance Video', target: 'generate_video', running: true });
    expect(plain).toMatchObject({ verb: 'Cindy Github', target: 'pr_card' });
  });

  it('carries a name learned from loaded messages into a running folded history group', () => {
    const items = buildTranscriptItems(
      [
        user('u', 0),
        ...call('info', 1, 'mcp__cindy__ghost_info', { ghost_id: 'seedance' }, {
          ok: true,
          ghost: { id: 'seedance', name: 'Seedance Video' },
        }),
        say('a', 2),
        {
          id: 'history-work',
          role: HISTORY_WORK_ROLE,
          content: {
            kind: 'history_work',
            key: 'work-a',
            summary: {
              key: 'work-a',
              anchorClientId: 'a',
              firstMessageId: 'x',
              lastMessageId: 'y',
              startedAtMs: at(3),
              endedAtMs: at(4),
              toolCount: 1,
              revision: 'r1',
              isStreaming: true,
              pluginCalls: [{ clientId: 'c1', toolName: 'mcp__cindy__ghost_call', ghostId: 'seedance' }],
              lines: [
                {
                  kind: 'tool',
                  key: 'c1',
                  toolName: 'mcp__cindy__ghost_call',
                  descriptor: { kind: 'generic', toolName: 'mcp__cindy__ghost_call' },
                  status: 'running',
                  ghost: { id: 'seedance', tool: 'generate_video' },
                },
              ],
            },
          },
          createdAt: at(3),
        },
      ],
      null,
      true,
    );
    const steps = items.flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    expect(steps.at(-1)).toMatchObject({ verb: 'Seedance Video', target: 'generate_video' });
  });
});

describe('MCP App replies', () => {
  const record = {
    version: 1,
    serverId: 's',
    serverRevision: 'r',
    resourceUri: 'ui://weather/card',
    tool: {
      name: 'show_weather',
      inputSchema: { type: 'object' },
      _meta: { 'cindy/plugin': { name: 'Weather', source: { kind: 'third-party' } } },
    },
    arguments: { city: 'Paris' },
    result: { content: [{ type: 'text', text: 'Weather: sunny' }, { type: 'image', data: 'xx' }] },
  };

  it('reads as a card with the plugin identity and its text, not as JSON', () => {
    const items = buildTranscriptItems([
      user('u', 0),
      say('app', 1, { content: JSON.stringify({ mcpApp: record }), agentMeta: { mcpApp: true } }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user', 'mcp_app']);
    expect(items[1]).toMatchObject({
      kind: 'mcp_app',
      clientId: 'app',
      app: { title: 'Weather', text: 'Weather: sunny', plugin: { name: 'Weather', source: { kind: 'third-party' } } },
    });
  });

  it('reads a custom MCP app and a history summary the computer already shortened', () => {
    const custom = { ...record, tool: { name: 'show_weather', title: 'Show weather', inputSchema: { type: 'object' } } };
    const items = buildTranscriptItems([
      say('custom', 1, { content: { mcpApp: custom }, agentMeta: { mcpApp: true } }),
      say('summary', 2, {
        content: { mcpAppHistory: { version: 1, title: 'Board', text: '3 cards', customMcp: { name: 'Kanban' } } },
        agentMeta: { mcpApp: true },
      }),
    ]);
    expect(items).toMatchObject([
      { kind: 'mcp_app', app: { title: 'Show weather', customMcp: true, text: 'Weather: sunny' } },
      { kind: 'mcp_app', app: { title: 'Board', customMcp: { name: 'Kanban' }, text: '3 cards' } },
    ]);
  });

  it('keeps an unmarked or unreadable record as the reply it always was', () => {
    const items = buildTranscriptItems([
      say('unmarked', 1, { content: JSON.stringify({ mcpApp: record }) }),
      say('broken', 2, { content: JSON.stringify({ mcpApp: { version: 2 } }), agentMeta: { mcpApp: true } }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['assistant', 'assistant']);
  });

  it('stays out of the fold and does not unseat the answer', () => {
    expect(
      shape(
        rowsOf([
          user('u', 0),
          say('a', 1),
          ...call('t1', 2, 'Bash', { command: 'ls' }, 'ok'),
          say('b', 4),
          ...call('t2', 5, 'Bash', { command: 'pwd' }, 'ok'),
          say('answer', 7),
          say('app', 8, { content: { mcpApp: record }, agentMeta: { mcpApp: true } }),
        ]),
      ),
    ).toEqual(['user:u', 'work[a act-t1-use b act-t2-use] tail=0', 'assistant:answer', 'mcp_app:app']);
  });
});

describe('failed sampling attempts', () => {
  it('folds failed attempts before the accepted answer and keeps their text', () => {
    const messages = [
      user('u', 0),
      say('f1', 1, { content: '# Opening', agentMeta: { ...failed(1), turnCompleted: true, turnCostUsd: 0.1 } }),
      say('f2', 2, { content: '# Opening', agentMeta: failed(2) }),
      say('answer', 4, { agentMeta: { turnCompleted: true } }),
    ];
    const items = buildTranscriptItems(messages);
    expect(items.filter((item) => item.kind === 'assistant' && item.failedAttempt).map((item) => item.key)).toEqual([
      'f1',
      'f2',
    ]);
    expect(shape(buildTranscriptRows(items, false))).toEqual(['user:u', 'work[f1 f2] tail=0', 'assistant:answer']);
  });

  it('folds a lone failed attempt instead of showing it as a reply', () => {
    expect(shape(rowsOf([user('u', 0), say('f1', 1, { agentMeta: failed(1) }), say('answer', 3)]))).toEqual([
      'user:u',
      'work[f1] tail=0',
      'assistant:answer',
    ]);
  });

  it('never makes a failed attempt the answer, running or settled', () => {
    const messages = [
      user('u', 0),
      say('a', 1),
      ...call('t1', 2, 'Bash', { command: 'ls' }, 'ok'),
      say('f1', 4, { agentMeta: failed(1) }),
    ];
    expect(shape(rowsOf(messages, true))).toEqual(['user:u', 'work[a act-t1-use f1] tail=0 *']);
    expect(shape(rowsOf(messages))).toEqual(['user:u', 'work[a act-t1-use f1] tail=0']);
    expect(shape(rowsOf([...messages, { id: 'e', role: 'error', content: 'stream closed', createdAt: at(6) }]))).toEqual([
      'user:u',
      'work[a act-t1-use f1] tail=0',
      'error:e',
    ]);
  });

  it('keeps a live retry after a failed attempt as the answer', () => {
    const items = buildTranscriptItems(
      [user('u', 0), say('f1', 1, { agentMeta: failed(1) })],
      { text: 'Retrying answer', thinking: '', tools: [] },
      true,
    );
    expect(shape(buildTranscriptRows(items, true))).toEqual(['user:u', 'work[f1] tail=0 *', 'assistant:live-text']);
  });

  it('marks a failed attempt inside opened work details', () => {
    const { steps } = buildActivityStepsFromWorkMessages([
      say('f1', 1, { content: 'Half an answer', agentMeta: failed(1) }),
      say('n1', 2, { content: 'Checking files' }),
    ]);
    expect(steps.map((step) => step.verbKey)).toEqual(['failedAttempt', 'thought']);
  });

  it('keeps tool media on the steps when only a failed attempt draws it', () => {
    const items = buildTranscriptItems([
      user('u', 0),
      ...call('img', 1, 'cindy-art', { prompt: 'cover' }, JSON.stringify({ xdt_image_urls: ['cindy-media://blobs/a.png'] })),
      say('f1', 3, { content: '![a](cindy-media://blobs/a.png)', agentMeta: failed(1) }),
    ]);
    const activity = items.find((item) => item.kind === 'activity');
    const attempt = items.find((item) => item.kind === 'assistant');
    expect(activity?.kind === 'activity' ? activity.media?.length : 0).toBe(1);
    expect(attempt).toMatchObject({ failedAttempt: true });
    expect(attempt?.kind === 'assistant' ? attempt.carriesToolMedia : undefined).toBeUndefined();
  });
});

describe('plugin call edge cases', () => {
  it('keeps an attachment grant as the generic row it always was', () => {
    const [step] = stepsOf([
      user('u', 0),
      ...call('g', 1, 'mcp__cindy__ghost_call', { ghost_id: 'seedance', tool: 'generate_video', grant_only: true, attachments: ['a.png'] }, '{"ok":true}'),
    ]);
    expect(step!.verb).toBe('cindy');
    expect(step!.inputText).toContain('grant_only');
    expect(step!.inputText).toContain('a.png');
  });

  it('reads a plugin call made through the Pi gateway', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('info', 1, 'cindy_mcp_call_tool', { server: 'cindy', tool: 'ghost_info', args: { ghost_id: 'seedance' } }, {
        ok: true,
        ghost: { id: 'seedance', name: 'Seedance Video' },
      }),
      ...call('c1', 3, 'cindy_mcp_call_tool', {
        server: 'cindy',
        tool: 'ghost_call',
        args: { ghost_id: 'seedance', tool: 'generate_video', args: { prompt: 'a cat' } },
      }, '{"ok":true}'),
    ]);
    expect(steps[1]).toMatchObject({ verb: 'Seedance Video', target: 'generate_video · a cat' });
  });

  it('pairs a legacy info result that has no call id with the call right before it', () => {
    const steps = stepsOf([
      user('u', 0),
      { id: 'i-use', role: 'tool_use', content: { toolName: 'mcp__cindy__ghost_info', input: { ghost_id: 'seedance' } }, createdAt: at(1) },
      { id: 'i-result', role: 'tool_result', content: { ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }, createdAt: at(2) },
      ...call('c1', 3, 'mcp__cindy__ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}'),
    ]);
    expect(steps.at(-1)!.verb).toBe('Seedance Video');
  });

  it('still counts a finished pull request card and a PR link in an app card as PR cues', () => {
    const base = [user('u', 0)];
    const card = derivePrSignal(
      buildTranscriptItems([
        ...base,
        ...call('pr', 1, 'mcp__cindy__ghost_call', {
          ghost_id: 'cindy-github',
          tool: 'pr_card',
          args: { repo: 'xdanger/cindy', pr: '129' },
        }, '{"ok":true}'),
      ]),
    );
    expect(card.endsWith('#1')).toBe(true);
    const app = derivePrSignal(
      buildTranscriptItems([
        ...base,
        say('app', 1, {
          content: { mcpAppHistory: { version: 1, title: 'PRs', text: 'Opened https://github.com/xdanger/cindy/pull/7' } },
          agentMeta: { mcpApp: true },
        }),
      ]),
    );
    expect(app).toContain('7');
    expect(app.startsWith('#')).toBe(false);
  });

  it('labels a failed attempt row inside opened work details', () => {
    const { steps } = buildActivityStepsFromWorkMessages([
      say('f1', 1, { content: 'Half an answer', agentMeta: failed(1) }),
    ]);
    const markup = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ActivityGroup, { steps, running: true, startedAtMs: at(0) })),
    );
    expect(markup).toContain(en['thread.activity.verb.failedAttempt']);
    expect(markup).toContain('Half an answer');
  });

  it('reads an ACP plugin call by its canonical MCP name', () => {
    const steps = stepsOf([
      user('u', 0),
      { id: 'i', toolUseId: 'i', role: 'tool_use', content: { toolName: 'Plugin info', mcpToolName: 'mcp:cindy:ghost_info', input: { ghost_id: 'seedance' } }, createdAt: at(1) },
      { id: 'ir', toolUseId: 'i', role: 'tool_result', content: { ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }, createdAt: at(2) },
      { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Make video', mcpToolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'seedance', tool: 'generate_video' } }, createdAt: at(3) },
    ]);
    expect(steps.at(-1)).toMatchObject({ verb: 'Seedance Video', target: 'generate_video' });
  });

  it('leaves another MCP server with the same tool names generic', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('c', 1, 'mcp__other__ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}'),
      ...call('g', 3, 'cindy_mcp_call_tool', { server: 'other', tool: 'ghost_call', args: { ghost_id: 'seedance', tool: 'x' } }, '{"ok":true}'),
    ]);
    expect(steps.map((step) => step.verb)).not.toContain('Seedance');
  });

  it('keeps file handoff inputs in the call details', () => {
    const [step] = stepsOf([
      user('u', 0),
      ...call('c', 1, 'mcp__cindy__ghost_call', { ghost_id: 'drive', tool: 'upload', dir: '/work/out' }, '{"ok":true}'),
    ]);
    expect(step).toMatchObject({ verb: 'Drive', target: 'upload' });
    expect(step!.inputText).toContain('/work/out');
    expect(step!.inputText).not.toContain('ghost_id');
  });

  it('reads a truncated info result in the order the computer writes it', () => {
    const raw = '{"ok":true,"ghost":{"id":"seedance","namespace":null,"name":"Seedance Video","tools":[{"na';
    expect(readPluginInfoName(raw, 'seedance')).toBe('Seedance Video');
  });

  it('reads the legacy plugin gateway alias and an installation id answered by its manifest id', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('info', 1, 'mcp__cindy_ghosts__ghost_info', { ghost_id: '_ns__local__image-tools' }, {
        ok: true,
        ghost: { id: 'image-tools', namespace: 'local', name: 'Image Tools Pro' },
      }),
      ...call('c', 3, 'mcp:cindy_ghosts:ghost_call', { ghost_id: '_ns__local__image-tools', tool: 'resize' }, '{"ok":true}'),
    ]);
    expect(steps.at(-1)).toMatchObject({ verb: 'Image Tools Pro', target: 'resize' });
    expect(readPluginInfoName('{"ok":true,"ghost":{"id":"image-tools","namespace":"local","name":"Image Tools Pro","to', '_ns__local__image-tools')).toBe('Image Tools Pro');
    expect(readPluginInfoName({ ok: true, ghost: { id: 'image-tools', namespace: 'acme', name: 'Other' } }, '_ns__local__image-tools')).toBeUndefined();
  });

  it('reads an ACP plugin call as a plugin even when it is marked as a command', () => {
    const steps = stepsOf([
      user('u', 0),
      { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Run plugin', acpKind: 'execute', mcpToolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'seedance', tool: 'generate_video' } }, createdAt: at(1) },
    ]);
    expect(steps[0]).toMatchObject({ category: 'other', verb: 'Seedance', target: 'generate_video' });
  });

  it('leaves a folded line from another MCP server generic', () => {
    const [step] = historyWorkLinesToActivitySteps(
      [
        {
          kind: 'tool',
          key: 'c1',
          toolName: 'mcp__other__ghost_call',
          descriptor: { kind: 'generic', toolName: 'mcp__other__ghost_call' },
          status: 'done',
          ghost: { id: 'seedance', tool: 'generate_video' },
        },
      ],
      'work',
      new Map([[JSON.stringify(['seedance', false]), 'Seedance Video']]),
      [{ clientId: 'c1', toolName: 'mcp__other__ghost_call', ghostId: 'seedance' }],
    );
    expect(step!.verb).not.toBe('Seedance Video');
    expect(step!.target).not.toBe('generate_video');
  });

  it('keeps a name learned outside a work group when its details are opened', () => {
    const names = new Map([[JSON.stringify(['seedance', false]), 'Seedance Video']]);
    const detail = call('c1', 1, 'mcp__cindy__ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}');
    expect(buildActivityStepsFromWorkMessages(detail, names).steps[0]!.verb).toBe('Seedance Video');
    expect(buildActivityStepsFromWorkMessages(detail).steps[0]!.verb).toBe('Seedance');
  });

  it('reads a live ACP plugin call by its canonical MCP name and keeps it after the row is saved', () => {
    const tool = {
      name: 'Make video',
      acpKind: 'execute',
      mcpToolName: 'mcp:cindy:ghost_call',
      toolUseId: 'c',
      input: { ghost_id: 'seedance', tool: 'generate_video' },
    };
    const live = { text: '', thinking: '', tools: [tool], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-c', tool, updatedLive: true }] };
    const running = buildTranscriptItems([user('u', 0)], live, true);
    const runningStep = running.flatMap((item) => (item.kind === 'activity' ? item.steps : []))[0];
    expect(runningStep).toMatchObject({ category: 'other', verb: 'Seedance', target: 'generate_video' });
    const saved = buildTranscriptItems(
      [
        user('u', 0),
        { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Make video', acpKind: 'execute', mcpToolName: 'mcp:cindy:ghost_call', input: tool.input }, createdAt: at(1) },
      ],
      live,
      true,
    );
    const savedSteps = saved.flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    expect(savedSteps).toHaveLength(1);
    expect(savedSteps[0]).toMatchObject({ category: 'other', verb: 'Seedance', target: 'generate_video' });
  });

  it('never treats a bare tool name as the Cindy plugin gateway', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('c', 1, 'ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}'),
    ]);
    expect(steps[0]!.verb).not.toBe('Seedance');
  });

  it('names calls that use the installation the info result resolved', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('info', 1, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, {
        ok: true,
        ghost: { id: 'helper', namespace: null, name: 'Root Helper' },
      }),
      ...call('c1', 3, 'mcp__cindy__ghost_call', { ghost_id: 'helper', namespace: null, tool: 'run' }, '{"ok":true}'),
      ...call('c2', 5, 'mcp__cindy__ghost_call', { ghost_id: 'helper', namespace: 'acme', tool: 'run' }, '{"ok":true}'),
    ]);
    expect(steps.slice(1).map((step) => step.verb)).toEqual(['Root Helper', 'Helper']);
  });

  it('pairs an info result without a call id with the identified call right before it', () => {
    const steps = stepsOf([
      user('u', 0),
      { id: 'i-use', toolUseId: 'i', role: 'tool_use', content: { toolName: 'mcp__cindy__ghost_info', input: { ghost_id: 'seedance' } }, createdAt: at(1) },
      { id: 'i-result', role: 'tool_result', content: { ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }, createdAt: at(2) },
      ...call('c1', 3, 'mcp__cindy__ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}'),
    ]);
    expect(steps.at(-1)!.verb).toBe('Seedance Video');
  });

  it('takes the plugin identity from a live input patch on a call saved before its input', () => {
    const tool = {
      name: 'Run plugin',
      mcpToolName: 'mcp:cindy:ghost_call',
      toolUseId: 'c',
      input: { ghost_id: 'seedance', tool: 'generate_video' },
    };
    const items = buildTranscriptItems(
      [
        user('u', 0),
        ...call('info', 1, 'mcp__cindy__ghost_info', { ghost_id: 'seedance' }, { ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }),
        { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Run plugin', mcpToolName: 'mcp:cindy:ghost_call', input: {} }, createdAt: at(3) },
      ],
      { text: '', thinking: '', tools: [tool], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-c', tool, updatedLive: true }] },
      true,
    );
    const steps = items.flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    expect(steps).toHaveLength(2);
    expect(steps[1]).toMatchObject({ verb: 'Seedance Video', target: 'generate_video' });
  });

  it('matches root and path-form installation ids to their manifest id', () => {
    expect(readPluginInfoName({ ok: true, ghost: { id: 'helper', namespace: null, name: 'Root Helper' } }, '_root__helper')).toBe('Root Helper');
    expect(readPluginInfoName({ ok: true, ghost: { id: 'helper', namespace: 'acme', name: 'Acme Helper' } }, '_ns/acme/helper')).toBe('Acme Helper');
    expect(readPluginInfoName({ ok: true, ghost: { id: 'helper', namespace: 'acme', name: 'Acme Helper' } }, '_root__helper')).toBeUndefined();
    expect(prettifyPluginId('_root__helper')).toBe('Helper');
    expect(prettifyPluginId('_ns/acme/image-tools')).toBe('Image Tools');
  });

  it('names each call by the lookup made before it, so a later lookup cannot rename it', () => {
    const steps = stepsOf([
      user('u1', 0),
      ...call('i1', 1, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Market Helper' } }),
      ...call('c1', 3, 'mcp__cindy__ghost_call', { ghost_id: 'helper', tool: 'run' }, '{"ok":true}'),
      user('u2', 10),
      ...call('i2', 11, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Local Helper' } }),
      ...call('c2', 13, 'mcp__cindy__ghost_call', { ghost_id: 'helper', tool: 'run' }, '{"ok":true}'),
    ]);
    expect(steps.filter((step) => step.target === 'run').map((step) => step.verb)).toEqual(['Market Helper', 'Local Helper']);
    const early = stepsOf([
      user('u', 0),
      ...call('c0', 1, 'mcp__cindy__ghost_call', { ghost_id: 'helper', tool: 'run' }, '{"ok":true}'),
      ...call('i', 3, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Market Helper' } }),
    ]);
    expect(early[0]!.verb).toBe('Market Helper');
  });

  it('fills in the operation when a live input patch adds it to a saved plugin call', () => {
    const tool = { name: 'Run plugin', mcpToolName: 'mcp:cindy:ghost_call', toolUseId: 'c', input: { ghost_id: 'seedance', tool: 'generate_video' } };
    const items = buildTranscriptItems(
      [
        user('u', 0),
        { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Run plugin', mcpToolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'seedance' } }, createdAt: at(1) },
      ],
      { text: '', thinking: '', tools: [tool], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-c', tool, updatedLive: true }] },
      true,
    );
    const steps = items.flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ verb: 'Seedance', target: 'generate_video' });
  });

  it('gives a folded group the names known where it sits', () => {
    const work = (key: string, seconds: number): RawMessage => ({
      id: key,
      role: HISTORY_WORK_ROLE,
      content: {
        kind: 'history_work',
        key,
        summary: { key, anchorClientId: key, firstMessageId: key, lastMessageId: key, startedAtMs: at(seconds), endedAtMs: at(seconds + 1), toolCount: 1, revision: 'r' },
      },
      createdAt: at(seconds),
    });
    const items = buildTranscriptItems([
      user('u1', 0),
      ...call('i1', 1, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Market Helper' } }),
      say('a1', 2),
      work('w1', 3),
      user('u2', 10),
      ...call('i2', 11, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Local Helper' } }),
      say('a2', 12),
      work('w2', 13),
    ]);
    const names = items.flatMap((item) =>
      item.kind === 'activity' && item.deferredWork?.pluginNames
        ? [item.deferredWork.pluginNames.get(JSON.stringify(['helper', false]))]
        : [],
    );
    expect(names).toEqual(['Market Helper', 'Local Helper']);
  });

  it('follows a live correction of a saved plugin call', () => {
    const tool = { name: 'Run plugin', mcpToolName: 'mcp:cindy:ghost_call', toolUseId: 'c', input: { ghost_id: 'helper', tool: 'search' } };
    const saved: RawMessage[] = [
      user('u', 0),
      { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Run plugin', mcpToolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'helper', tool: 'run' } }, createdAt: at(1) },
    ];
    const live = (updatedLive: boolean) => ({ text: '', thinking: '', tools: [tool], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-c', tool, updatedLive }] });
    const targetOf = (items: ReturnType<typeof buildTranscriptItems>) =>
      items.flatMap((item) => (item.kind === 'activity' ? item.steps : []))[0]!.target;
    expect(targetOf(buildTranscriptItems(saved, live(true), true))).toBe('search');
    expect(targetOf(buildTranscriptItems(saved, live(false), true))).toBe('run');
  });

  it('keeps a saved plugin call when an early live snapshot has no plugin input yet', () => {
    const tool = { name: 'Run plugin', acpKind: 'execute', mcpToolName: 'mcp:cindy:ghost_call', toolUseId: 'c', input: {} };
    const items = buildTranscriptItems(
      [
        user('u', 0),
        { id: 'c', toolUseId: 'c', role: 'tool_use', content: { toolName: 'Run plugin', acpKind: 'execute', mcpToolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'seedance', tool: 'generate_video' } }, createdAt: at(1) },
      ],
      { text: '', thinking: '', tools: [tool], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-c', tool }] },
      true,
    );
    const steps = items.flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ category: 'other', verb: 'Seedance', target: 'generate_video' });
  });

  it('learns a name from an info lookup whose input arrived as a live patch', () => {
    const info = { name: 'Look up plugin', mcpToolName: 'mcp:cindy:ghost_info', toolUseId: 'i', input: { ghost_id: 'seedance' } };
    const items = buildTranscriptItems(
      [
        user('u', 0),
        { id: 'i', toolUseId: 'i', role: 'tool_use', content: { toolName: 'Look up plugin', mcpToolName: 'mcp:cindy:ghost_info', input: {} }, createdAt: at(1) },
        { id: 'ir', toolUseId: 'i', role: 'tool_result', content: { ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }, createdAt: at(2) },
        ...call('c', 3, 'mcp__cindy__ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}'),
      ],
      { text: '', thinking: '', tools: [info], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-i', tool: info, updatedLive: true }] },
      true,
    );
    const steps = items.flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    expect(steps.at(-1)!.verb).toBe('Seedance Video');
  });

  it('backfills a call made before any lookup from the first lookup, not a later one', () => {
    const steps = stepsOf([
      user('u1', 0),
      ...call('c0', 1, 'mcp__cindy__ghost_call', { ghost_id: 'helper', tool: 'run' }, '{"ok":true}'),
      ...call('i1', 3, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Market Helper' } }),
      user('u2', 10),
      ...call('i2', 11, 'mcp__cindy__ghost_info', { ghost_id: 'helper' }, { ok: true, ghost: { id: 'helper', name: 'Local Helper' } }),
    ]);
    expect(steps[0]!.verb).toBe('Market Helper');
  });

  it('follows a live correction of a saved info lookup', () => {
    const info = { name: 'Look up plugin', mcpToolName: 'mcp:cindy:ghost_info', toolUseId: 'i', input: { ghost_id: 'seedance' } };
    const messages: RawMessage[] = [
      user('u', 0),
      { id: 'i', toolUseId: 'i', role: 'tool_use', content: { toolName: 'Look up plugin', mcpToolName: 'mcp:cindy:ghost_info', input: { ghost_id: 'other' } }, createdAt: at(1) },
      { id: 'ir', toolUseId: 'i', role: 'tool_result', content: { ok: true, ghost: { id: 'seedance', name: 'Seedance Video' } }, createdAt: at(2) },
      ...call('c', 3, 'mcp__cindy__ghost_call', { ghost_id: 'seedance', tool: 'generate_video' }, '{"ok":true}'),
    ];
    const live = (updatedLive: boolean) => ({ text: '', thinking: '', tools: [info], timeline: [{ kind: 'tool_use' as const, key: 'live-tool-i', tool: info, updatedLive }] });
    const lastVerb = (items: ReturnType<typeof buildTranscriptItems>) =>
      items.flatMap((item) => (item.kind === 'activity' ? item.steps : [])).at(-1)!.verb;
    expect(lastVerb(buildTranscriptItems(messages, live(true), true))).toBe('Seedance Video');
    expect(lastVerb(buildTranscriptItems(messages, live(false), true))).toBe('Seedance');
  });

  it('names a call by its installation id after a lookup by manifest id and namespace', () => {
    const steps = stepsOf([
      user('u', 0),
      ...call('i', 1, 'mcp__cindy__ghost_info', { ghost_id: 'helper', namespace: 'acme' }, { ok: true, ghost: { id: 'helper', namespace: 'acme', name: 'Acme Helper' } }),
      ...call('c1', 3, 'mcp__cindy__ghost_call', { ghost_id: '_ns__acme__helper', tool: 'run' }, '{"ok":true}'),
      ...call('c2', 5, 'mcp__cindy__ghost_call', { ghost_id: '_ns/acme/helper', tool: 'run' }, '{"ok":true}'),
      ...call('c3', 7, 'mcp__cindy__ghost_call', { ghost_id: 'helper', tool: 'run' }, '{"ok":true}'),
    ]);
    expect(steps.slice(1).map((step) => step.verb)).toEqual(['Acme Helper', 'Acme Helper', 'Helper']);
  });
});

