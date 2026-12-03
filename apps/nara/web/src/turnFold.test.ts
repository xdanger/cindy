// Basis: a turn's process folds into one line so a long run stays one screen, without ever hiding
//   the viewer's own messages, a card, a delivery, or the reply the turn ended on.
// Coverage gap: transcriptModel.test.ts covers how steps group into activity items; nothing covered
//   which of those items a turn shows and which it folds.
// Minimal failing input: user → narration → tool → reply. Before the fold this rendered three rows
//   after the user message; it must render one fold and the reply.
// Tier: unit (pure functions over saved messages, through the real transcript builder)
import { describe, expect, it } from 'vitest';
import { buildTranscriptItems } from './transcriptModel';
import {
  buildTranscriptRows,
  buildWorkBeats,
  collectWorkMedia,
  findWorkFoldKeyForClientId,
  type TranscriptRow,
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
});
