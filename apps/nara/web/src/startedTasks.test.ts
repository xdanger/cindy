import { describe, expect, it } from 'vitest';
import { projectHistoryView } from '@cindy/maker-shared/message-window';
import { HISTORY_VIEW_VERSION, flattenHistoryViewPage } from './historyView';
import { startedTaskFromTool } from './startedTaskReceipt';
import { linkedTaskStatus, placeStartedTasks, startedTaskLink, startedTasksEqual } from './startedTasks';
import { buildTranscriptItems, type TranscriptItem } from './transcriptModel';
import { buildTranscriptRows, type TranscriptRow, type WorkFoldChild } from './turnFold';
import type { RawMessage, UnifiedThread } from './types';

const receipt = (fields: Record<string, unknown>) =>
  JSON.stringify({ ok: true, target_session_id: 'sess-b', wake_kind: 'resumed', ...fields });

const sendCall = (id: string, args: Record<string, unknown>, at: number): RawMessage => ({
  id: `m-${id}`,
  toolUseId: id,
  role: 'tool_use',
  content: { toolName: 'mcp__cindy_helper__call_tool', input: { name: 'send_to_session', args } },
  createdAt: at,
});

const sendResult = (id: string, content: unknown, at: number): RawMessage => ({
  id: `m-${id}-result`,
  toolUseId: id,
  role: 'tool_result',
  content,
  createdAt: at,
});

const user = (id: string, text: string, at: number, agentMeta?: Record<string, unknown>): RawMessage => ({
  id,
  role: 'user',
  content: text,
  createdAt: at,
  ...(agentMeta ? { agentMeta } : {}),
});

const reply = (id: string, text: string, at: number, agentMeta?: Record<string, unknown>): RawMessage => ({
  id,
  role: 'assistant',
  content: text,
  createdAt: at,
  ...(agentMeta ? { agentMeta } : {}),
});

function placed(messages: RawMessage[], inTurn = false) {
  return placeStartedTasks(buildTranscriptRows(buildTranscriptItems(messages, null, inTurn), inTurn), 'dev-mac');
}

describe('startedTaskFromTool', () => {
  it('reads the receipt of a send_to_session call through the helper gateway', () => {
    expect(
      startedTaskFromTool('mcp__cindy_helper__call_tool', { name: 'send_to_session', args: {} }, [
        receipt({ target_title: ' Fix CSS ', wake_kind: 'created' }),
      ]),
    ).toEqual({ sessionId: 'sess-b', deviceId: null, taskLink: null, title: 'Fix CSS', created: true });
  });

  it('keeps where the target runs, from the task link, the session URL, or the device field', () => {
    const read = (fields: Record<string, unknown>) =>
      startedTaskLink(startedTaskFromTool('mcp__cindy_helper__send_to_session', {}, [receipt(fields)])!);
    expect(read({ target_device_id: 'dev-linux' })).toEqual({
      sessionId: 'sess-b',
      deviceId: 'dev-linux',
      messageClientId: null,
    });
    expect(read({ target_device_id: 'local' })?.deviceId).toBeNull();
    expect(read({ sessionUrl: 'cindy://session/sess-b?device=dev-mini' })?.deviceId).toBe('dev-mini');
    expect(read({ target_session_id: 'cindy://session/sess-shared?device=dev-peer' })).toEqual({
      sessionId: 'sess-shared',
      deviceId: 'dev-peer',
      messageClientId: null,
    });
  });

  it('ignores what Orca Workers were sent, even when the call lost its input', () => {
    expect(
      startedTaskFromTool('mcp__cindy_orca__call_tool', { name: 'send_to_worker', args: {} }, [receipt({})]),
    ).toBeNull();
    expect(startedTaskFromTool('mcp__cindy_orca__send_to_worker', {}, [receipt({})])).toBeNull();
    expect(startedTaskFromTool('cindy_mcp_call_tool', null, [receipt({ worker_id: 'w-1' })])).toBeNull();
  });

  it('reads a call an ACP agent titled for display by its tool identity', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      {
        id: 'm-acp',
        toolUseId: 'acp-1',
        role: 'tool_use',
        content: {
          toolName: 'Send message',
          mcpToolName: 'mcp:cindy_helper:call_tool',
          input: { name: 'send_to_session', args: {} },
        },
        createdAt: 2_000,
      },
      sendResult('acp-1', receipt({}), 3_000),
      reply('a1', 'sent', 4_000),
    ]);
    expect(rows.get('a1')?.map((task) => task.sessionId)).toEqual(['sess-b']);
  });

  it('shows nothing for a send whose result failed', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', { is_error: true, content: receipt({}) }, 3_000),
      reply('a1', 'it failed', 4_000),
    ]);
    expect(rows.size).toBe(0);
  });

  it('reads direct calls, string inputs, and the Pi gateway shape', () => {
    expect(startedTaskFromTool('mcp__cindy_helper__send_to_session', {}, [receipt({})])?.sessionId).toBe('sess-b');
    expect(
      startedTaskFromTool('call_tool', JSON.stringify({ name: 'send_to_session' }), [receipt({})])?.sessionId,
    ).toBe('sess-b');
    expect(
      startedTaskFromTool(
        'cindy_mcp_call_tool',
        { server: 'cindy_helper', tool: 'call_tool', args: { name: 'send_to_session', args: {} } },
        [receipt({ wake_kind: 'provisioning' })],
      )?.created,
    ).toBe(true);
  });

  it('ignores other tools, failed sends, and results without a receipt', () => {
    expect(startedTaskFromTool('mcp__cindy_helper__call_tool', { name: 'list_sessions' }, [receipt({})])).toBeNull();
    expect(startedTaskFromTool('Bash', { command: 'ls' }, [receipt({})])).toBeNull();
    expect(
      startedTaskFromTool('mcp__cindy_helper__send_to_session', {}, [
        JSON.stringify({ ok: false, target_session_id: 'sess-b' }),
      ]),
    ).toBeNull();
    expect(startedTaskFromTool('mcp__cindy_helper__send_to_session', {}, ['delivered'])).toBeNull();
    expect(startedTaskFromTool(undefined, {}, [receipt({})])).toBeNull();
  });

  it('accepts a projected call without input only when the receipt names how the target woke', () => {
    expect(startedTaskFromTool('mcp__cindy_helper__call_tool', null, [receipt({})])?.sessionId).toBe('sess-b');
    expect(
      startedTaskFromTool('mcp__cindy_helper__call_tool', null, [
        JSON.stringify({ ok: true, target_session_id: 'sess-b' }),
      ]),
    ).toBeNull();
  });

  it('finds the receipt in content blocks and among other output lines', () => {
    expect(
      startedTaskFromTool('mcp__cindy_helper__send_to_session', {}, [[{ type: 'text', text: receipt({}) }]])
        ?.sessionId,
    ).toBe('sess-b');
    expect(
      startedTaskFromTool('mcp__cindy_helper__send_to_session', {}, [`queued\n${receipt({ target_title: 'X' })}`])
        ?.title,
    ).toBe('X');
  });
});

describe('startedTaskLink', () => {
  it('prefers the task link, which names the device', () => {
    expect(
      startedTaskLink({
        sessionId: 'sess-b',
        deviceId: null,
        taskLink: 'cindy://session/sess-b?device=dev-linux',
        title: null,
        created: false,
      }),
    ).toEqual({ sessionId: 'sess-b', deviceId: 'dev-linux', messageClientId: null });
  });

  it('falls back to the session id, with or without a device prefix', () => {
    expect(startedTaskLink({ sessionId: 'dev-mini::sess-c', deviceId: null, taskLink: 'nope', title: null, created: false })).toEqual(
      { sessionId: 'sess-c', deviceId: 'dev-mini', messageClientId: null },
    );
    expect(startedTaskLink({ sessionId: 'sess-c', deviceId: null, taskLink: null, title: null, created: false })).toEqual({
      sessionId: 'sess-c',
      deviceId: null,
      messageClientId: null,
    });
  });
});

describe('placeStartedTasks', () => {
  it('shows nothing while the send has no result, then the task under the reply once it does', () => {
    const call = sendCall('t1', { target_session_id: 'sess-b' }, 2_000);
    expect(placed([user('u1', 'go', 1_000), call], true).size).toBe(0);
    const rows = placed([
      user('u1', 'go', 1_000),
      call,
      sendResult('t1', receipt({ target_title: 'B' }), 3_000),
      reply('a1', 'Handed off.', 4_000),
    ]);
    expect([...rows.keys()]).toEqual(['a1']);
    expect(rows.get('a1')).toEqual([
      { sessionId: 'sess-b', deviceId: null, taskLink: null, title: 'B', created: false },
    ]);
  });

  it('puts the tasks after the last row of a turn that has no reply yet', () => {
    const rows = placed(
      [user('u1', 'go', 1_000), sendCall('t1', {}, 2_000), sendResult('t1', receipt({}), 3_000)],
      true,
    );
    expect(rows.size).toBe(1);
    const [key] = [...rows.keys()];
    expect(key).not.toBe('u1');
  });

  it('keeps each turn to its own reply, and a steer does not split a turn', () => {
    const rows = placed([
      user('u1', 'first', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({ target_session_id: 'sess-1' }), 3_000),
      reply('a1', 'one', 4_000),
      user('u2', 'second', 5_000),
      sendCall('t2', {}, 6_000),
      sendResult('t2', receipt({ target_session_id: 'sess-2' }), 7_000),
      user('u3', 'also this', 7_500, { delivery: 'steer' }),
      sendCall('t3', {}, 8_000),
      sendResult('t3', receipt({ target_session_id: 'sess-3' }), 9_000),
      reply('a2', 'two', 10_000),
    ]);
    expect(rows.get('a1')?.map((task) => task.sessionId)).toEqual(['sess-1']);
    expect(rows.get('a2')?.map((task) => task.sessionId)).toEqual(['sess-2', 'sess-3']);
  });

  it('never puts a task above the send that produced it', () => {
    const rows = placed(
      [
        user('u1', 'go', 1_000),
        reply('a1', 'Let me hand this off.', 1_500),
        sendCall('t1', {}, 2_000),
        sendResult('t1', receipt({}), 3_000),
      ],
      false,
    );
    expect(rows.has('a1')).toBe(false);
    expect(rows.size).toBe(1);
  });

  it('leaves a finished turn’s tasks on its reply when the agent speaks again unprompted', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({}), 3_000),
      reply('a1', 'Handed off.', 4_000, { turnCostUsd: 0.01 }),
      reply('a2', 'Reminder: the review is due.', 60_000),
    ]);
    expect([...rows.keys()]).toEqual(['a1']);
  });

  it('keeps a send waiting through a failed attempt for the reply that follows', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({}), 3_000),
      reply('a-failed', 'Partial', 4_000, { failedSamplingAttempt: true, turnCompleted: true }),
      reply('a1', 'Handed off.', 5_000, { turnCompleted: true }),
    ]);
    expect([...rows.keys()]).toEqual(['a1']);
  });

  it('splits a fold at a completed reply inside it, in order', () => {
    const sent = (key: string, sessionId: string): TranscriptItem => ({
      kind: 'activity',
      key,
      running: false,
      steps: [
        {
          id: key,
          category: 'other',
          verb: 'Tool',
          target: '',
          monoTarget: false,
          startedTask: { sessionId, deviceId: null, taskLink: null, title: null, created: false },
        },
      ],
    });
    const rows: TranscriptRow[] = [
      { kind: 'item', index: 0, item: { kind: 'user', key: 'u1', text: 'go' } },
      {
        kind: 'work',
        key: 'fold',
        openTail: 0,
        running: false,
        children: [
          { index: 1, item: sent('act-a', 'sess-a') as WorkFoldChild['item'] },
          { index: 2, item: { kind: 'assistant', key: 'a-mid', text: 'A done', turnCompleted: true } },
          { index: 3, item: sent('act-b', 'sess-b') as WorkFoldChild['item'] },
        ],
      },
      { kind: 'item', index: 4, item: { kind: 'assistant', key: 'a-end', text: 'B done' } },
    ];
    const result = placeStartedTasks(rows, 'dev-mac');
    expect(result.get('fold')?.map((task) => task.sessionId)).toEqual(['sess-a']);
    expect(result.get('a-end')?.map((task) => task.sessionId)).toEqual(['sess-b']);
  });

  it('keeps every turn’s tasks when completed replies share one fold', () => {
    const messages = [
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({ target_session_id: 'sess-a' }), 3_000),
      reply('a1', 'A handed off.', 4_000, { turnCompleted: true }),
      sendCall('t2', {}, 5_000),
      sendResult('t2', receipt({ target_session_id: 'sess-b' }), 6_000),
      reply('a2', 'B handed off.', 7_000, { turnCompleted: true }),
      sendCall('t3', {}, 8_000),
      sendResult('t3', receipt({ target_session_id: 'sess-c' }), 9_000),
      reply('a3', 'All done.', 10_000, { turnCompleted: true }),
    ];
    const rows = buildTranscriptRows(buildTranscriptItems(messages, null, false), false);
    const fold = rows.find((row) => row.kind === 'work');
    expect(fold?.kind === 'work' && fold.children.map((child) => child.item.key)).toContain('a2');
    const result = placeStartedTasks(rows, 'dev-mac');
    expect(result.get(fold!.kind === 'work' ? fold!.key : '')?.map((task) => task.sessionId)).toEqual([
      'sess-a',
      'sess-b',
    ]);
    expect(result.get('a3')?.map((task) => task.sessionId)).toEqual(['sess-c']);
  });

  it('merges one target sent in two turns of the same fold', () => {
    const result = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({ target_title: 'A' }), 3_000),
      reply('a1', 'Sent.', 4_000, { turnCompleted: true }),
      sendCall('t2', {}, 5_000),
      sendResult('t2', receipt({ wake_kind: 'created', target_title: null }), 6_000),
      reply('a2', 'Sent again.', 7_000, { turnCompleted: true }),
      sendCall('t3', {}, 8_000),
      sendResult('t3', receipt({ target_session_id: 'sess-c' }), 9_000),
      reply('a3', 'All done.', 10_000, { turnCompleted: true }),
    ]);
    const inFold = [...result.entries()].filter(([key]) => key !== 'a3').flatMap(([, tasks]) => tasks);
    expect(inFold).toHaveLength(1);
    expect(inFold[0]).toMatchObject({ sessionId: 'sess-b', created: true, title: 'A' });
    expect(result.get('a3')?.map((task) => task.sessionId)).toEqual(['sess-c']);
  });

  it('ends a turn at a reply marked complete even without usage', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({}), 3_000),
      reply('a1', 'Handed off.', 4_000, { turnCompleted: true }),
      reply('a2', 'Later note.', 5_000),
    ]);
    expect([...rows.keys()]).toEqual(['a1']);
  });

  it('does not credit a result to a different pending send', () => {
    const rows = placed(
      [
        user('u1', 'go', 1_000),
        sendCall('t-new', {}, 2_000),
        sendResult('t-old', receipt({ target_session_id: 'sess-old' }), 3_000),
      ],
      true,
    );
    expect(rows.size).toBe(0);
  });

  it('keeps the send visible when reopened history folds the other tools', () => {
    const at = (seconds: number) => new Date(1_800_000_000_000 + seconds * 1000).toISOString();
    const source = (id: string, role: string, content: unknown, seconds: number, toolUseId?: string) => ({
      id,
      clientId: id,
      role,
      content,
      createdAt: at(seconds),
      ...(toolUseId ? { toolUseId } : {}),
    });
    const bash = (id: string, seconds: number) => [
      source(id, 'tool_use', { toolName: 'Bash', input: { command: `ls ${id}` }, toolUseId: id }, seconds, id),
      source(`${id}-r`, 'tool_result', 'out', seconds + 1, id),
    ];
    const items = projectHistoryView(
      [
        source('u1', 'user', 'go', 0),
        ...bash('b1', 1),
        ...bash('b2', 3),
        source('n1', 'assistant', 'Handing off.', 5),
        source(
          's1',
          'tool_use',
          {
            toolName: 'mcp__cindy_helper__call_tool',
            input: { name: 'send_to_session', args: { target_session_id: 'sess-b' } },
            toolUseId: 's1',
          },
          6,
          's1',
        ),
        source('s1-r', 'tool_result', receipt({}), 7, 's1'),
        source('a1', 'assistant', 'Handed off.', 8),
      ],
      false,
      true,
    );
    expect(items.some((item) => item.type === 'work')).toBe(true);
    const { messages } = flattenHistoryViewPage({ version: HISTORY_VIEW_VERSION, items, nextCursor: null, hasMore: false });
    expect(placed(messages).get('a1')?.map((task) => task.sessionId)).toEqual(['sess-b']);
  });

  it('merges a bare id and the same id qualified by this computer into one task', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({ wake_kind: 'created' }), 3_000),
      sendCall('t2', {}, 4_000),
      sendResult('t2', receipt({ target_session_id: 'dev-mac::sess-b' }), 5_000),
      reply('a1', 'done', 6_000),
    ]);
    expect(rows.get('a1')).toHaveLength(1);
    expect(rows.get('a1')?.[0]?.created).toBe(true);
  });

  it('merges repeated sends to one task, keeping that it was started and its title', () => {
    const rows = placed([
      user('u1', 'go', 1_000),
      sendCall('t1', {}, 2_000),
      sendResult('t1', receipt({ wake_kind: 'created', target_title: 'New' }), 3_000),
      sendCall('t2', {}, 4_000),
      sendResult('t2', receipt({ task_link: 'cindy://session/sess-b' }), 5_000),
      reply('a1', 'done', 6_000),
    ]);
    expect(rows.get('a1')).toHaveLength(1);
    expect(rows.get('a1')?.[0]).toMatchObject({ created: true, title: 'New' });
  });
});

describe('linkedTaskStatus', () => {
  const thread = (patch: Partial<UnifiedThread>) =>
    ({ status: 'active', running: false, needsYou: false, executorOnline: true, ...patch }) as UnifiedThread;

  it('reads the live state of a loaded thread', () => {
    expect(linkedTaskStatus(thread({ running: true }))).toBe('running');
    expect(linkedTaskStatus(thread({ running: true, needsYou: true }))).toBe('needs-you');
    expect(linkedTaskStatus(thread({}))).toBe('idle');
  });

  it('claims nothing for a thread that is not loaded, archived, or on an offline device', () => {
    expect(linkedTaskStatus(undefined)).toBeNull();
    expect(linkedTaskStatus(thread({ status: 'archived', running: true }))).toBeNull();
    expect(linkedTaskStatus(thread({ executorOnline: false, running: true }))).toBeNull();
  });
});

describe('startedTasksEqual', () => {
  it('compares by value', () => {
    const task = { sessionId: 's', deviceId: null, taskLink: null, title: 'A', created: false };
    expect(startedTasksEqual([task], [{ ...task }])).toBe(true);
    expect(startedTasksEqual([task], [{ ...task, title: 'B' }])).toBe(false);
    expect(startedTasksEqual(undefined, [])).toBe(false);
  });
});
