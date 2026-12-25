// Basis: a turn's process folds into one line so a long run stays one screen, without ever hiding
//   the viewer's own messages, a card, a delivery, or the reply the turn ended on.
// Coverage gap: transcriptModel.test.ts covers how steps group into activity items; nothing covered
//   which of those items a turn shows and which it folds.
// Minimal failing input: user → narration → tool → reply. Before the fold this rendered three rows
//   after the user message; it must render one fold and the reply.
// Rhythm strip (2026-12-05): a group of steps read as history arrives as a count with no steps,
//   and a running one only carries its latest three. The strip must still draw every step, as a
//   dot until its details are known, and must not forget details it has already drawn. Minimal
//   failing input: a folded history group with `toolCount: 3` drew no ticks at all.
//   What is remembered belongs to one task on one computer and to the saved steps it was read
//   from; minimal failing inputs: the same group key under another scope drew the first one's
//   bars, and a group opened mid-run drew each of its steps twice. A call is one step however it
//   is learned of (a saved message read on opening, a line seen going by); minimal failing input:
//   a call read while pending and reported failed on a later line stayed drawn as fine.
// Tier: unit (pure functions over saved messages, through the real transcript builder)
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAccountCaches } from './accountCacheReset';
import { buildTranscriptItems } from './transcriptModel';
import { HISTORY_WORK_ROLE, historyWorkLinesToActivitySteps } from './historyView';
import {
  buildTranscriptRows,
  buildWorkBeats,
  collectWorkMedia,
  findWorkFoldKeyForClientId,
  forgetWorkMemory,
  observeWorkSteps,
  rememberWorkDetails,
  workMemoryKey,
  resetWorkMemory,
  subscribeWorkMemory,
  summarizeWorkPhases,
  type TranscriptRow,
  type WorkBeat,
  type WorkFoldRow,
} from './turnFold';
import type { RawMessage } from './types';

const T0 = Date.parse('2026-12-03T10:00:00Z');
const at = (seconds: number) => T0 + seconds * 1000;

const user = (id: string, seconds: number, extra?: Partial<RawMessage>): RawMessage => ({
  id,
  clientId: id,
  role: 'user',
  content: `ask ${id}`,
  createdAt: at(seconds),
  ...extra,
});
const say = (id: string, seconds: number, text = `note ${id}`): RawMessage => ({
  id,
  clientId: id,
  role: 'assistant',
  content: text,
  createdAt: at(seconds),
});
const tool = (id: string, seconds: number, opts?: { open?: boolean; result?: unknown }): RawMessage[] => [
  {
    id: `${id}-use`,
    toolUseId: id,
    role: 'tool_use',
    content: { toolName: 'Bash', input: { command: `run ${id}` } },
    createdAt: at(seconds),
  },
  ...(opts?.open
    ? []
    : [
        {
          id: `${id}-result`,
          toolUseId: id,
          role: 'tool_result',
          content: opts?.result ?? 'ok',
          createdAt: at(seconds + 1),
        },
      ]),
];

/** Rows as one readable line each: `kind:key`, or `work[children] tail=n` with `*` while running. */
function shape(rows: readonly TranscriptRow[]): string[] {
  return rows.map((row) =>
    row.kind === 'work'
      ? `work[${row.children.map((child) => child.item.key).join(' ')}] tail=${row.openTail}${row.running ? ' *' : ''}`
      : `${row.item.kind}:${row.item.key}`,
  );
}

function rowsOf(messages: RawMessage[], inTurn = false): TranscriptRow[] {
  return buildTranscriptRows(buildTranscriptItems(messages, null, inTurn), inTurn);
}

const folds = (rows: readonly TranscriptRow[]) => rows.filter((row): row is WorkFoldRow => row.kind === 'work');

describe('buildTranscriptRows', () => {
  it('folds a finished turn into one line and keeps the reply it ended on', () => {
    const rows = rowsOf([
      user('u1', 0),
      say('a', 5),
      ...tool('t1', 10),
      say('b', 60),
      ...tool('t2', 70),
      say('answer', 120),
    ]);
    expect(shape(rows)).toEqual([
      'user:u1',
      'work[a act-t1-use b act-t2-use] tail=0',
      'assistant:answer',
    ]);
    // Measured from the request to the reply, not from the first step to the last.
    expect(folds(rows)[0]).toMatchObject({ key: 'work-u1-0', durationMs: 120_000, running: false });
  });

  it('leaves a turn alone when its whole process is one group of steps', () => {
    expect(shape(rowsOf([user('u1', 0), ...tool('t1', 5), say('answer', 20)]))).toEqual([
      'user:u1',
      'activity:act-t1-use',
      'assistant:answer',
    ]);
  });

  it('while the turn runs, folds finished phases and keeps the current one in view', () => {
    const phases = [user('u1', 0), say('a', 5), ...tool('t1', 10), say('b', 60)];
    // One phase so far: nothing to fold yet.
    expect(shape(rowsOf([user('u1', 0), say('a', 5), ...tool('t1', 10, { open: true })], true))).toEqual([
      'user:u1',
      'assistant:a',
      'activity:act-t1-use',
    ]);
    // The second phase's steps are running: its narration and steps stay open under the fold.
    const running = rowsOf([...phases, ...tool('t2', 70, { open: true })], true);
    expect(shape(running)).toEqual(['user:u1', 'work[a act-t1-use b act-t2-use] tail=2 *']);
    // Progress so far, between two of the computer's own timestamps: request at 0s, last note at 60s.
    expect(folds(running)[0]).toMatchObject({ progressMs: 60_000 });
    // Text after the last steps may be the reply: it stays outside, and the fold closes above it.
    expect(shape(rowsOf([...phases, ...tool('t2', 70), say('c', 90)], true))).toEqual([
      'user:u1',
      'work[a act-t1-use b act-t2-use] tail=0 *',
      'assistant:c',
    ]);
  });

  it('keeps the last narration and steps in view when a turn ends without a reply', () => {
    const rows = rowsOf([user('u1', 0), say('a', 5), ...tool('t1', 10), say('b', 60), ...tool('t2', 70)]);
    expect(shape(rows)).toEqual(['user:u1', 'work[a act-t1-use b act-t2-use] tail=2']);
  });

  it('never folds a delivery, a steer, or the viewer-facing rows between phases', () => {
    const delivery = '# Report\n\n- one\n- two\n- three';
    const rows = rowsOf([
      user('u1', 0),
      say('a', 5),
      ...tool('t1', 10),
      say('report', 30, delivery),
      ...tool('t2', 40),
      say('b', 50),
      ...tool('t3', 60),
      user('steer', 70, { agentMeta: { delivery: 'steer' } }),
      say('c', 80),
      ...tool('t4', 90),
      say('answer', 120),
    ]);
    expect(shape(rows)).toEqual([
      'user:u1',
      'work[a act-t1-use] tail=0',
      'assistant:report',
      'work[act-t2-use b act-t3-use] tail=0',
      'user:steer',
      'work[c act-t4-use] tail=0',
      'assistant:answer',
    ]);
    // Keys stay put as the turn grows, so an opened fold stays open.
    expect(folds(rows).map((fold) => fold.key)).toEqual(['work-u1-0', 'work-u1-1', 'work-u1-2']);
  });

  it('treats a thinking block saved after the reply as part of the work before it', () => {
    const rows = rowsOf([
      user('u1', 0),
      say('a', 5),
      ...tool('t1', 10),
      say('answer', 60),
      { id: 'late', role: 'thinking', content: 'closing thought', createdAt: at(61) },
    ]);
    expect(shape(rows)).toEqual(['user:u1', 'work[a act-t1-use act-late] tail=0', 'assistant:answer']);
  });

  it('starts a new turn at each request, so one turn never swallows the next', () => {
    const rows = rowsOf([
      user('u1', 0),
      say('a', 5),
      ...tool('t1', 10),
      say('answer1', 20),
      user('u2', 100),
      say('b', 105),
      ...tool('t2', 110),
      say('answer2', 130),
    ]);
    expect(shape(rows)).toEqual([
      'user:u1',
      'work[a act-t1-use] tail=0',
      'assistant:answer1',
      'user:u2',
      'work[b act-t2-use] tail=0',
      'assistant:answer2',
    ]);
    expect(folds(rows)[1]).toMatchObject({ key: 'work-u2-0', durationMs: 30_000 });
  });
});

describe('work fold helpers', () => {
  it('finds the fold hiding a linked message, and no fold for one already in view', () => {
    const rows = rowsOf([
      user('u1', 0),
      say('a', 5),
      ...tool('t1', 10),
      say('b', 60),
      ...tool('t2', 70),
    ]);
    expect(findWorkFoldKeyForClientId(rows, 'a')).toBe('work-u1-0');
    // `b` is in the open tail: it is on screen, there is nothing to open.
    expect(findWorkFoldKeyForClientId(rows, 'b')).toBeNull();
  });

  it('caps the rhythm strip and keeps a failure visible among the shared ticks', () => {
    const messages = [user('u1', 0), say('a', 1)];
    for (let i = 0; i < 100; i += 1) {
      messages.push(
        ...tool(`t${i}`, 2 + i, i === 57 ? { result: { content: 'boom', is_error: true } } : undefined),
      );
    }
    messages.push(say('answer', 200));
    const fold = folds(rowsOf(messages))[0]!;
    const beats = buildWorkBeats(fold.children, 40).flat();
    expect(beats.length).toBeLessThanOrEqual(40);
    expect(beats.filter((beat) => beat.error)).toHaveLength(1);
    // Many small groups beside one large one still fit the budget.
    const uneven = [user('u1', 0), say('a', 1)];
    for (let i = 0; i < 39; i += 1) uneven.push(...tool(`big${i}`, 2 + i));
    for (let i = 0; i < 10; i += 1) uneven.push(say(`n${i}`, 100 + i * 2), ...tool(`small${i}`, 101 + i * 2));
    uneven.push(say('answer', 200));
    const clusters = buildWorkBeats(folds(rowsOf(uneven))[0]!.children, 40);
    expect(clusters).toHaveLength(11);
    expect(clusters.flat()).toHaveLength(40);
    // Under the cap every step has its own tick.
    expect(buildWorkBeats(fold.children, 200).flat()).toHaveLength(100);
  });

  it('keeps what each group of steps produced apart, and never folds the reply that shows it', () => {
    const image = (name: string) => ({ ok: true, result: { xdt_image_url: `cindy-media://blobs/${name}.png` } });
    const draw = (id: string, seconds: number, result: unknown): RawMessage[] => [
      {
        id: `${id}-use`,
        toolUseId: id,
        role: 'tool_use',
        content: { toolName: 'ghost_call', input: { tool: 'draw' } },
        createdAt: at(seconds),
      },
      { id: `${id}-result`, toolUseId: id, role: 'tool_result', content: result, createdAt: at(seconds + 1) },
    ];
    const rows = rowsOf([
      user('u1', 0),
      say('a', 1),
      ...draw('g1', 2, image('same')),
      say('b', 4),
      // The same address again: a later step may have written a new image there.
      ...draw('g2', 5, image('same')),
      say('c', 7),
      ...draw('g3', 8, image('shown')),
      // A short note that draws the last image itself, by reference.
      say('preview', 10, 'Here it is: ![Preview][result]\n\n[result]: cindy-media://blobs/shown.png'),
      ...tool('t4', 12),
      say('answer', 20),
    ]);
    expect(shape(rows)).toEqual([
      'user:u1',
      'work[a act-g1-use b act-g2-use c act-g3-use] tail=0',
      'assistant:preview',
      'activity:act-t4-use',
      'assistant:answer',
    ]);
    expect(collectWorkMedia(folds(rows)[0]!.children).map((group) => [group.key, group.media.length])).toEqual([
      ['act-g1-use', 1],
      ['act-g2-use', 1],
    ]);
  });

  it('keeps pre-resume work folds settled while an auto-resumed phase is running', () => {
    const base: RawMessage[] = [
      user('u1', 0),
      say('a', 5),
      ...tool('t1', 10),
      say('b', 20),
      ...tool('t2', 25),
      {
        id: 'err',
        role: 'error',
        content: { reason: 'upstream-stream-interrupted', message: 'The request failed during streaming.' },
        createdAt: at(30),
      },
      {
        id: 'resume',
        clientId: 'resume',
        role: 'user',
        content: '[UI_ACTION_TRIGGER] continue',
        createdAt: at(32),
        agentMeta: {
          autoResume: true,
          autoResumeInfo: { reason: 'network-recovery', attempt: 1, maxAttempts: 3 },
        },
      },
    ];

    const waiting = buildTranscriptRows(buildTranscriptItems(base, null, true), true);
    expect(shape(waiting)).toEqual([
      'user:u1',
      'work[a act-t1-use b act-t2-use] tail=2',
      'auto_resume:resume',
    ]);
    expect(folds(waiting)[0]?.running).toBe(false);

    const streamingText = buildTranscriptRows(
      buildTranscriptItems(base, { text: 'Continuing from step 2.', thinking: '', tools: [] }, true),
      true,
    );
    expect(shape(streamingText)).toEqual([
      'user:u1',
      'work[a act-t1-use b act-t2-use] tail=2',
      'auto_resume:resume',
      'assistant:live-text',
    ]);
    expect(folds(streamingText)[0]?.running).toBe(false);
  });
});

describe('work phases', () => {
  beforeEach(resetWorkMemory);

  const call = (id: string, seconds: number, toolName: string, input: unknown, result: unknown = 'ok'): RawMessage[] => [
    { id: `${id}-use`, toolUseId: id, role: 'tool_use', content: { toolName, input }, createdAt: at(seconds) },
    { id: `${id}-result`, toolUseId: id, role: 'tool_result', content: result, createdAt: at(seconds + 1) },
  ];
  /** A group of steps as the computer sends it for history: a count, and lines only while it runs. */
  const historyWork = (id: string, seconds: number, toolCount: number, extra?: Record<string, unknown>): RawMessage => ({
    id,
    clientId: `nara-history-work:${id}`,
    role: HISTORY_WORK_ROLE,
    createdAt: at(seconds),
    content: {
      kind: 'history_work',
      key: id,
      summary: {
        key: id,
        firstMessageId: `${id}-first`,
        lastMessageId: `${id}-last`,
        startedAtMs: at(seconds),
        endedAtMs: at(seconds + 30),
        isStreaming: false,
        messageCount: toolCount * 2,
        toolCount,
        revision: `rev-${id}`,
        ...extra,
      },
    },
  });
  const line = (key: string, action: 'read' | 'edit', hasError = false) => ({
    kind: 'tool',
    key,
    toolName: action === 'read' ? 'Read' : 'Edit',
    status: 'done',
    ...(hasError ? { hasError: true } : {}),
    descriptor: { kind: 'file', toolName: action === 'read' ? 'Read' : 'Edit', action, filePath: `/repo/${key}.ts`, fileName: `${key}.ts` },
  });
  const drawn = (beats: readonly WorkBeat[]) => beats.map((beat) => `${beat.level}${beat.error ? 'e' : ''}`).join('');

  it('says what each phase did: the line that led into it, its steps by kind, its failure and its files', () => {
    const fold = folds(
      rowsOf([
        user('u1', 0),
        say('a', 1, 'Reading **the** code in `user_id.ts` and ~/.config'),
        ...call('r1', 2, 'Read', { file_path: '/repo/a.ts' }),
        ...call('c1', 4, 'Bash', { command: 'pnpm test' }, { content: 'boom', is_error: true }),
        say('b', 10, 'Fixing it'),
        ...call('e1', 12, 'Edit', { file_path: '/repo/src/fix.ts' }),
        ...call('e2', 14, 'Edit', { file_path: '/repo/src/fix.ts' }),
        say('answer', 20),
      ]),
    )[0]!;
    const [first, second] = summarizeWorkPhases(fold.children);
    expect(first).toMatchObject({ headline: 'Reading the code in user_id.ts and ~/.config', failed: 1, files: [] });
    expect(drawn(first!.beats)).toBe('23e');
    expect(first!.firstFailure?.target).toContain('pnpm test');
    expect(second).toMatchObject({ headline: 'Fixing it', failed: 0, files: ['fix.ts'], counts: [0, 0, 0, 0, 2] });
  });

  it('draws a phase read as history as one dot per step, then as bars once its steps have been read', () => {
    const fold = folds(
      rowsOf([
        user('u1', 0),
        say('a', 1),
        historyWork('h1', 2, 3),
        say('b', 40),
        historyWork('h2', 41, 2, { artifacts: [{ path: '/repo/out.md', source: 'tool', createdAt: 'x' }] }),
        say('answer', 90),
      ]),
    )[0]!;
    expect(buildWorkBeats(fold.children, 40).map(drawn)).toEqual(['000', '00']);
    expect(summarizeWorkPhases(fold.children)[1]!.files).toEqual(['out.md']);

    // Opening the first group reads its steps; a read that came back whole leaves no dot behind.
    const read = buildTranscriptItems(
      [...call('r1', 2, 'Read', { file_path: '/a' }), ...tool('t1', 4)],
      null,
      false,
    ).flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    rememberWorkDetails(workMemoryKey('pc\0task', 'act-h1'), read, 'rev-h1', true);
    expect(buildWorkBeats(fold.children, 40, 'pc\0task').map(drawn)).toEqual(['23', '00']);
    // The same history opened as another task, or on another computer, has read nothing yet.
    expect(buildWorkBeats(fold.children, 40, 'laptop\0task').map(drawn)).toEqual(['000', '00']);
  });

  it('answers for the saved steps it read: a read that fell behind leaves dots, a deletion empties it', () => {
    const fold = (toolCount: number, revision: string) =>
      folds(
        rowsOf([
          user('u1', 0),
          say('a', 1),
          historyWork('h1', 2, toolCount, { revision }),
          say('b', 40),
          historyWork('h2', 41, 1),
          say('answer', 90),
        ]),
      )[0]!;
    const read = buildTranscriptItems([...tool('t1', 2), ...tool('t2', 4)], null, false).flatMap((item) =>
      item.kind === 'activity' ? item.steps : [],
    );
    const key = workMemoryKey('', 'act-h1');
    // Read while two steps were saved; the group has three by now.
    rememberWorkDetails(key, read, 'rev-2', false);
    expect(buildWorkBeats(fold(3, 'rev-3').children, 40).map(drawn)).toEqual(['033', '0']);
    // A later partial read that came back shorter takes nothing away from what was read.
    rememberWorkDetails(key, read.slice(0, 1), 'rev-3', false);
    expect(buildWorkBeats(fold(3, 'rev-3').children, 40).map(drawn)).toEqual(['033', '0']);
    // Read again in full: nothing is left to a count.
    rememberWorkDetails(key, [...read, ...read.map((step) => ({ ...step, id: `${step.id}-b` })).slice(0, 1)], 'rev-3', true);
    expect(buildWorkBeats(fold(3, 'rev-3').children, 40).map(drawn)).toEqual(['333', '0']);
    const settled = (revision: string, contentRevision: string) =>
      folds(
        rowsOf([
          user('u1', 0),
          say('a', 1),
          historyWork('h1', 2, 3, { revision, contentRevision }),
          say('b', 40),
          historyWork('h2', 41, 1),
          say('answer', 90),
        ]),
      )[0]!;
    rememberWorkDetails(key, read, 'c-1', true);
    expect(buildWorkBeats(settled('rev-4', 'c-1').children, 40).map(drawn)).toEqual(['33', '0']);
    expect(buildWorkBeats(settled('rev-5', 'c-1').children, 40).map(drawn)).toEqual(['33', '0']);
    expect(buildWorkBeats(settled('rev-5', 'c-2').children, 40).map(drawn)).toEqual(['033', '0']);
    rememberWorkDetails(key, [...read, ...read.map((step) => ({ ...step, id: `${step.id}-b` })).slice(0, 1)], 'rev-3', true);
    // Saved again with every step still there (live rows stored): what was read still stands.
    expect(buildWorkBeats(fold(3, 'rev-3-stored').children, 40).map(drawn)).toEqual(['333', '0']);
    // A message of the task was deleted: nothing remembered of its steps can be vouched for.
    forgetWorkMemory('');
    expect(buildWorkBeats(fold(2, 'rev-4').children, 40).map(drawn)).toEqual(['00', '0']);
  });

  it('knows a call by its saved message: read once and seen on a line, it is one step, and the line can fail it', () => {
    const running = (toolCount: number, lines: unknown[]) =>
      folds(
        rowsOf(
          [user('u1', 0), say('a', 1), historyWork('h1', 2, 1), say('b', 40), historyWork('h2', 41, toolCount, { isStreaming: true, lines })],
          true,
        ),
      )[0]!;
    buildWorkBeats(running(2, [line('l1', 'read'), { ...line('l2', 'edit'), status: 'running' }]).children, 40);
    // Opened mid-run: the two calls come back as saved messages, the second still without a result.
    const saved = (clientId: string, seconds: number, toolName: string, result?: string): RawMessage[] => [
      {
        id: `db-${clientId}`,
        clientId,
        toolUseId: clientId,
        role: 'tool_use',
        content: { toolName, input: { file_path: `/repo/${clientId}.ts` } },
        createdAt: at(seconds),
      },
      ...(result === undefined
        ? []
        : [{ id: `db-${clientId}-r`, toolUseId: clientId, role: 'tool_result', content: result, createdAt: at(seconds + 1) }]),
    ];
    const read = buildTranscriptItems([...saved('l1', 41, 'Read', 'ok'), ...saved('l2', 43, 'Edit')], null, false).flatMap(
      (item) => (item.kind === 'activity' ? item.steps : []),
    );
    rememberWorkDetails(workMemoryKey('', 'act-h2'), read, 'rev-live', false);
    // Since then the edit came back failed and a third call was made.
    const later = running(3, [line('l1', 'read'), line('l2', 'edit', true), line('l3', 'read')]);
    expect(buildWorkBeats(later.children, 40).map(drawn)).toEqual(['0', '24e2']);
    expect(summarizeWorkPhases(later.children)[1]).toMatchObject({ failed: 1, files: [], counts: [0, 0, 2, 0, 1] });
  });

  it('keeps what a group showed before the turn had a fold, so the fold does not start from a count', () => {
    // A turn's first group stands alone while it runs; its lines are seen by the group itself.
    const shown = historyWorkLinesToActivitySteps([line('l1', 'read'), line('l2', 'read', true)] as never, 'act-h1');
    // A strip already on screen hears of it once, and not again for steps it has drawn.
    const heard = vi.fn();
    const unsubscribe = subscribeWorkMemory(heard);
    observeWorkSteps(workMemoryKey('', 'act-h1'), shown);
    observeWorkSteps(workMemoryKey('', 'act-h1'), shown);
    expect(heard).toHaveBeenCalledTimes(1);
    const fold = folds(
      rowsOf([user('u1', 0), say('a', 1), historyWork('h1', 2, 2), say('b', 40), historyWork('h2', 41, 1), say('answer', 90)]),
    )[0]!;
    expect(buildWorkBeats(fold.children, 40).map(drawn)).toEqual(['22e', '0']);

    clearAccountCaches();
    expect(heard).toHaveBeenCalledTimes(2);
    expect(buildWorkBeats(fold.children, 40).map(drawn)).toEqual(['00', '0']);
    resetWorkMemory();
    expect(heard).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('counts calls, not lines: one call drawn as several steps still leaves the unseen calls as dots', () => {
    const fold = folds(
      rowsOf(
        [
          user('u1', 0),
          say('a', 1),
          historyWork('h1', 2, 1),
          say('b', 40),
          historyWork('h2', 41, 3, {
            isStreaming: true,
            lines: [line('c3:action:0', 'read'), line('c3:action:1', 'read'), line('c3:action:2', 'edit')],
          }),
        ],
        true,
      ),
    )[0]!;
    // Three calls so far, the third shown as three steps: the first two were never seen.
    expect(buildWorkBeats(fold.children, 40).map(drawn)).toEqual(['0', '00224']);
  });

  it('draws a very long counted phase from a bounded number of dots, and still says how long it was', () => {
    const fold = folds(
      rowsOf([user('u1', 0), say('a', 1), historyWork('h1', 2, 50_000), say('b', 40), historyWork('h2', 41, 1), say('answer', 90)]),
    )[0]!;
    const [long] = summarizeWorkPhases(fold.children);
    expect(long!.counts[0]).toBe(50_000);
    expect(long!.beats.length).toBeLessThanOrEqual(240);
    expect(buildWorkBeats(fold.children, 40).map((beats) => beats.length)).toEqual([39, 1]);
  });

  it('lists only the files an edit changed, told apart by folder where two share a name', () => {
    const fold = folds(
      rowsOf([
        user('u1', 0),
        say('a', 1),
        ...call('e1', 2, 'Edit', { file_path: '/repo/web/src/index.ts' }),
        ...call('e2', 4, 'Edit', { file_path: '/repo/host/src/index.ts' }),
        ...call('e3', 6, 'Edit', { file_path: '/repo/host/skipped.ts' }, { content: 'no match', is_error: true }),
        // One patch over several files has no single file to open, and still changed each of them.
        ...call('e4', 7, 'file_change', {
          changes: [
            { path: '/repo/docs/a.md', kind: { type: 'update' }, diff: '' },
            { path: '/repo/docs/gone.md', kind: { type: 'delete' }, diff: '' },
            { path: '/repo/docs/b.md', kind: { type: 'add' }, diff: '' },
          ],
        }),
        // Never came back: nothing says this file was changed.
        ...call('e5', 8, 'Edit', { file_path: '/repo/host/pending.ts' }).slice(0, 1),
        say('b', 10),
        historyWork('h2', 12, 2, {
          artifacts: [
            { path: '/repo/out/report.md', source: 'tool', createdAt: 'x' },
            { path: '/repo/out/draft.md', source: 'tool', createdAt: 'x', ready: false },
            // Listed because its call came back; the step read below says the write was refused.
            { path: '/repo/out/locked.md', source: 'tool', createdAt: 'x' },
          ],
        }),
        say('answer', 20),
      ]),
    )[0]!;
    const [edits, history] = summarizeWorkPhases(fold.children);
    expect(edits).toMatchObject({ files: ['web/src/index.ts', 'host/src/index.ts', 'a.md', 'b.md'], failed: 1 });
    expect(history!.files).toEqual(['report.md', 'locked.md']);
    const refused = buildTranscriptItems(
      call('w1', 12, 'Write', { file_path: '/repo/out/locked.md' }, 'Permission denied: /repo/out/locked.md'),
      null,
      false,
    ).flatMap((item) => (item.kind === 'activity' ? item.steps : []));
    rememberWorkDetails(workMemoryKey('', 'act-h2'), refused, 'rev-h2', false);
    expect(summarizeWorkPhases(fold.children)[1]).toMatchObject({ files: ['report.md'], failed: 1 });
  });

  it('keeps the steps a running phase has shown after they scroll out of its latest lines', () => {
    const running = (toolCount: number, lines: unknown[]) =>
      folds(
        rowsOf(
          [user('u1', 0), say('a', 1), historyWork('h1', 2, 1), say('b', 40), historyWork('h2', 41, toolCount, { isStreaming: true, lines })],
          true,
        ),
      )[0]!;
    buildWorkBeats(running(3, [line('l1', 'read'), line('l2', 'read', true), line('l3', 'edit')]).children, 40);
    const later = running(6, [line('l3', 'edit'), line('l4', 'read'), line('l5', 'edit')]);
    // Six steps so far: one never seen (a dot), then the five this page has watched go by.
    expect(buildWorkBeats(later.children, 40).map(drawn)).toEqual(['0', '022e424']);
    expect(summarizeWorkPhases(later.children)[1]).toMatchObject({ failed: 1, running: true, files: ['l3.ts', 'l5.ts'] });
  });

  it('flags hasRunningTools on a collapsed work fold when an unsettled background tool precedes trailing prose during an active turn', () => {
    const activeRows = rowsOf(
      [
        user('u1', 0),
        say('a', 5),
        ...tool('t1', 10, { open: true }),
        say('b', 20),
        ...tool('t2', 25),
        say('reply', 30),
      ],
      true,
    );
    expect(shape(activeRows)).toEqual(['user:u1', 'work[a act-t1-use b act-t2-use] tail=0 *', 'assistant:reply']);
    expect(folds(activeRows)[0]?.hasRunningTools).toBe(true);

    const settledRows = rowsOf(
      [
        user('u1', 0),
        say('a', 5),
        ...tool('t1', 10, { open: true }),
        say('b', 20),
        ...tool('t2', 25),
        say('reply', 30),
      ],
      false,
    );
    expect(folds(settledRows)[0]?.hasRunningTools).toBeUndefined();

    const completedRows = rowsOf(
      [
        user('u1', 0),
        say('a', 5),
        ...tool('t1', 10),
        say('b', 20),
        ...tool('t2', 25),
        say('reply', 30),
      ],
      true,
    );
    expect(folds(completedRows)[0]?.hasRunningTools).toBeUndefined();
  });
});
