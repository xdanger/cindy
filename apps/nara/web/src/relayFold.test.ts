// Basis: in a team, workers report to the lead all the time and the lead answers most reports with
//   a line of bookkeeping. Like a turn's process, the latest two exchanges stay in view at the end
//   of the task and the earlier ones fold into one line; a run the task has moved on from folds
//   whole. Anything the person needs to see stays out of the fold.
// Coverage gap: turnFold.test.ts folds the process inside one turn; nothing grouped whole turns.
// Minimal failing input: four quiet worker exchanges at the end of a task. Before, all four folded
//   and the latest status sat behind the line; the latest two must stay in view.
// Tier: unit (pure functions over transcript items, through the real turn fold)
import { describe, expect, it } from 'vitest';
import { ORCA_AUTO_BRIDGE_FAILURE_MARKER, type MessageSender } from '@cindy/maker-shared/message-sender';
import type { TranscriptItem } from './transcriptModel';
import { buildTranscriptRows, type TranscriptRow } from './turnFold';
import {
  findRelayFoldKeyForClientId,
  foldRelayRounds,
  isRelayFoldOpen,
  relayElementKey,
  RELAY_OPEN_TAIL,
  summarizeRelayRounds,
  type DisplayRow,
  type RelayFoldRow,
} from './relayFold';
import type { TimelineRow, UnsentTimelineRow } from './unsentInputs';

const worker = (role: string): MessageSender => ({ kind: 'worker', role, sessionId: `s-${role}` });

const report = (key: string, sender: MessageSender, text = `report ${key}`): TranscriptItem => ({
  kind: 'user',
  key,
  clientId: key,
  text,
  sender,
});
const ask = (key: string, text = `ask ${key}`): TranscriptItem => ({ kind: 'user', key, clientId: key, text });
const tool = (key: string, step: Record<string, unknown> = {}): TranscriptItem => ({
  kind: 'activity',
  key,
  running: false,
  steps: [{ id: `${key}-1`, verb: 'Ran', target: 'gh pr view', category: 'command', ...step } as never],
});
const thinking = (key: string): TranscriptItem => tool(key, { verb: 'Thought', target: 'hm', category: 'thinking' });
const reply = (key: string, text = `Silenced: noted ${key}.`): TranscriptItem => ({
  kind: 'assistant',
  key,
  clientId: key,
  text,
});

const fold = (items: TranscriptItem[], inTurn = false, keepsOut?: (key: string) => boolean) =>
  foldRelayRounds(buildTranscriptRows(items, inTurn), inTurn, keepsOut);

const keysOf = (rows: readonly TranscriptRow[]) =>
  rows.map((inner) => (inner.kind === 'work' ? inner.key : inner.item.key)).join(',');

const shape = (rows: readonly DisplayRow[]) =>
  rows.map((row) => {
    if (row.kind !== 'relay') return row.kind === 'work' || row.kind === 'unsent' ? row.key : row.item.key;
    const folded = row.rounds.length - row.openTail;
    const head = keysOf(row.rounds.slice(0, folded).flat());
    return row.openTail === 0 ? `relay(${head})` : `relay(${head}|${keysOf(row.rounds.slice(folded).flat())})`;
  });

const summary = (row: RelayFoldRow) => summarizeRelayRounds(row.rounds.slice(0, row.rounds.length - row.openTail));

const movedOn = [ask('next'), reply('answer', 'Here is where things stand.')];

describe('foldRelayRounds', () => {
  it('keeps the latest two exchanges in view at the end and folds the earlier ones', () => {
    const rows = fold([
      ask('u1'),
      reply('a1', 'Started the team.'),
      report('w1', worker('arch-identity')),
      tool('t1'),
      reply('a2'),
      report('w2', worker('code-relay-blobs')),
      reply('a3', 'Silenced: noted code-relay-blobs filed #394.'),
      report('w3', worker('arch-identity')),
      reply('a4'),
      report('w4', worker('code-relay-blobs')),
      reply('a5'),
    ]);
    expect(shape(rows)).toEqual(['u1', 'a1', 'relay(w1,t1,a2,w2,a3|w3,a4,w4,a5)']);
    const relay = rows[2] as RelayFoldRow;
    expect(relay.key).toBe('relay-w1');
    expect(relay.openTail).toBe(RELAY_OPEN_TAIL);
    expect(summary(relay).messages).toBe(2);
    expect(summary(relay).senders.map((sender) => (sender.kind === 'worker' ? sender.role : sender.kind))).toEqual([
      'arch-identity',
      'code-relay-blobs',
    ]);
    expect(summary(relay).latest).toBe('Silenced: noted code-relay-blobs filed #394.');
  });

  it('folds nothing while the run at the end is two exchanges or fewer', () => {
    const rows = fold([report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2')]);
    expect(shape(rows)).toEqual(['relay(|w1,a1,w2,a2)']);
    expect(summary(rows[0] as RelayFoldRow).messages).toBe(0);
  });

  it('keeps the running turn in view as the latest exchange', () => {
    const rows = fold(
      [report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2'), report('w3', worker('a')), tool('t3')],
      true,
    );
    expect(shape(rows)).toEqual(['relay(w1,a1|w2,a2,w3,t3)']);
  });

  it('keeps the running turn apart once it shows a card or an error', () => {
    const rows = fold(
      [report('w1', worker('a')), reply('a1'), report('w2', worker('a')), { kind: 'error', key: 'e2', text: 'quota' }],
      true,
    );
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'w2', 'e2']);
  });

  it('folds a run whole once the person writes after it', () => {
    const rows = fold([report('w1', worker('a')), reply('a1'), report('w2', worker('b')), reply('a2'), ...movedOn]);
    expect(shape(rows)).toEqual(['relay(w1,a1,w2,a2)', 'next', 'answer']);
    const relay = rows[0] as RelayFoldRow;
    expect(summary(relay).messages).toBe(2);
    expect(summary(relay).latest).toBe('Silenced: noted a2.');
  });

  it('folds a run whole once the lead answers a report with a delivery', () => {
    const delivery = `## Summary\n\n${'Detailed findings. '.repeat(30)}`;
    const rows = fold([
      report('w1', worker('a')),
      reply('a1'),
      report('w2', worker('a')),
      reply('a2'),
      report('w3', worker('a')),
      reply('a3', delivery),
    ]);
    expect(shape(rows)).toEqual(['relay(w1,a1,w2,a2)', 'w3', 'a3']);
  });

  it('keeps the person’s own turns out and splits the fold around them', () => {
    const rows = fold([
      report('w1', worker('a')),
      reply('a1'),
      ask('u1'),
      reply('a2'),
      report('w2', worker('b')),
      reply('a3'),
      ...movedOn,
    ]);
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'u1', 'a2', 'relay(w2,a3)', 'next', 'answer']);
  });

  it('lists each sender once and counts every message', () => {
    const relay = fold([report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2'), ...movedOn])[0] as RelayFoldRow;
    expect(summary(relay).senders).toHaveLength(1);
    expect(summary(relay).messages).toBe(2);
  });

  it('leaves a report out when the turn holds an error or a card', () => {
    const rows = fold([
      report('w1', worker('a')),
      { kind: 'error', key: 'e1', text: 'quota' },
      reply('a1'),
      report('w2', worker('a')),
      reply('a2'),
      ...movedOn,
    ]);
    expect(shape(rows)).toEqual(['w1', 'e1', 'a1', 'relay(w2,a2)', 'next', 'answer']);
  });

  it('leaves a report out when the turn ended without a reply', () => {
    const rows = fold([report('w1', worker('a')), tool('t1'), report('w2', worker('a')), reply('a2'), ...movedOn]);
    expect(shape(rows)).toEqual(['w1', 't1', 'relay(w2,a2)', 'next', 'answer']);
  });

  it('keeps a turn out when one of its rows carries something placed under it', () => {
    const rows = fold(
      [report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2'), ...movedOn],
      false,
      (key) => key === 'a2',
    );
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'w2', 'a2', 'next', 'answer']);
  });

  it('folds a worker’s view of the lead the same way', () => {
    const rows = fold([report('l1', { kind: 'lead' }), reply('a1'), ...movedOn]);
    expect(shape(rows)).toEqual(['relay(l1,a1)', 'next', 'answer']);
  });

  it('leaves a report out when it failed or carries a picture or a file', () => {
    const rows = fold([
      report('w1', { ...worker('a'), auto: true }, `${ORCA_AUTO_BRIDGE_FAILURE_MARKER}\n\nQuota exceeded.`),
      reply('a1'),
      { ...report('w2', worker('a')), images: [{ src: 'x.png' } as never] },
      reply('a2'),
      { ...report('w3', worker('a')), files: [{ path: '/tmp/r.md' } as never] },
      reply('a3'),
      report('w4', worker('a')),
      reply('a4'),
      ...movedOn,
    ]);
    expect(shape(rows)).toEqual(['w1', 'a1', 'w2', 'a2', 'w3', 'a3', 'relay(w4,a4)', 'next', 'answer']);
  });

  it('leaves a report out when its text draws a picture, it was rerouted, or a batch holds a failure', () => {
    const rows = fold([
      report('w1', worker('a'), 'Done.\n\n![shot](/work/shots/bridge.png)'),
      reply('a1'),
      { ...report('w2', worker('a')), fallbackRoute: { reason: 'offline' } as never },
      reply('a2'),
      report('w3', { kind: 'workers', count: 2 }, `All green.\n\n${ORCA_AUTO_BRIDGE_FAILURE_MARKER}\n\nQuota.`),
      reply('a3'),
      ...movedOn,
    ]);
    expect(shape(rows)).toEqual(['w1', 'a1', 'w2', 'a2', 'w3', 'a3', 'next', 'answer']);
  });

  it('leaves a turn out when the report or the reply draws a reference-style picture', () => {
    const rows = fold([
      report('w1', worker('a'), 'Done.\n\n![shot][s]\n\n[s]: /work/shot.png'),
      reply('a1'),
      report('w2', worker('a'), 'Done.\n\n![shot]\n\n[shot]: /work/shot.png'),
      reply('a2'),
      report('w3', worker('a')),
      reply('a3', 'Done.\n\n![shot][s]\n\n[s]: /work/shot.png'),
      ...movedOn,
    ]);
    expect(shape(rows)).toEqual(['w1', 'a1', 'w2', 'a2', 'w3', 'a3', 'next', 'answer']);
  });

  it('leaves a turn out when the report or the reply links a file, but folds web links', () => {
    const rows = fold([
      report('w1', worker('a'), 'See [report](/work/report.pdf).'),
      reply('a1'),
      report('w2', worker('a')),
      reply('a2', 'Saved as [notes][n].\n\n[n]: ./notes.md'),
      report('w3', worker('a'), 'Merged: [#393](https://github.com/rukhub/ruk.ai/pull/393), see [above](#top).'),
      reply('a3'),
      report('w4', worker('a'), 'Wrote [the spec](spec.md).'),
      reply('a4'),
      ...movedOn,
    ]);
    expect(shape(rows)).toEqual(['w1', 'a1', 'w2', 'a2', 'relay(w3,a3)', 'w4', 'a4', 'next', 'answer']);
  });

  it('leaves a report out when one of its steps failed', () => {
    const rows = fold([report('w1', worker('a')), tool('t1', { isError: true }), reply('a1'), ...movedOn]);
    expect(shape(rows)).toEqual(['w1', 't1', 'a1', 'next', 'answer']);
  });

  it('names merged batches by the largest one and counts each report a batch carries', () => {
    const relay = fold([
      report('w1', { kind: 'workers', count: 2 }),
      reply('a1'),
      report('w2', { kind: 'workers', count: 5 }),
      reply('a2'),
      ...movedOn,
    ])[0] as RelayFoldRow;
    expect(summary(relay).senders).toEqual([{ kind: 'workers', count: 5 }]);
    expect(summary(relay).messages).toBe(7);
  });

  it('lists a worker once however many of its messages are linked', () => {
    const linked = (id: string): MessageSender => ({ ...worker('a'), messageClientId: id });
    const relay = fold([report('w1', linked('m1')), reply('a1'), report('w2', linked('m2')), reply('a2'), ...movedOn])[0] as RelayFoldRow;
    expect(summary(relay).senders).toHaveLength(1);
  });

  it('keeps the latest exchanges in view when an unsent input sits after them', () => {
    const unsent = { kind: 'unsent', key: 'unsent:x', entry: {}, item: ask('x') } as unknown as UnsentTimelineRow;
    const rows: TimelineRow[] = [
      ...buildTranscriptRows(
        [report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2'), report('w3', worker('a'))],
        true,
      ),
      unsent,
    ];
    expect(shape(foldRelayRounds(rows, true))).toEqual(['relay(w1,a1|w2,a2,w3)', 'unsent:x']);
  });

  it('folds a turn whose thinking was saved after its reply', () => {
    const rows = fold([report('w1', worker('a')), reply('a1'), thinking('k1'), report('w2', worker('a')), reply('a2'), ...movedOn]);
    expect(shape(rows)).toEqual(['relay(w1,a1,k1,w2,a2)', 'next', 'answer']);
  });

  it('keeps the run at the end drawn as the same element while older turns join it from above', () => {
    const newer = [report('w2', worker('a')), reply('a2'), report('w3', worker('a')), reply('a3'), report('w4', worker('a')), reply('a4')];
    const before = fold(newer)[0] as RelayFoldRow;
    const after = fold([report('w1', worker('a')), reply('a1'), ...newer])[0] as RelayFoldRow;
    expect(after.key).not.toBe(before.key);
    expect(relayElementKey(after)).toBe(relayElementKey(before));
    const moved = fold([...newer, ...movedOn])[0] as RelayFoldRow;
    expect(relayElementKey(moved)).toBe(moved.key);
  });

  it('stays open when older turns join it from above', () => {
    const newer = [report('w2', worker('a')), reply('a2'), ...movedOn];
    const opened = fold(newer)[0] as RelayFoldRow;
    const open = new Set([opened.key]);
    const extended = fold([report('w1', worker('a')), reply('a1'), ...newer])[0] as RelayFoldRow;
    expect(extended.key).not.toBe(opened.key);
    expect(isRelayFoldOpen(extended, open)).toBe(true);
  });

  it('finds the folded turn holding a message for a link to it, never one in view', () => {
    const rows = fold([
      ask('u1'),
      reply('a0'),
      report('w1', worker('a')),
      tool('t1'),
      reply('a1'),
      report('w2', worker('a')),
      reply('a2'),
      report('w3', worker('a')),
      reply('a3'),
    ]);
    expect(findRelayFoldKeyForClientId(rows, 'a1', new Set())).toBe('relay-w1');
    expect(findRelayFoldKeyForClientId(rows, 'a2', new Set())).toBeNull();
    expect(findRelayFoldKeyForClientId(rows, 'a0', new Set())).toBeNull();
    expect(findRelayFoldKeyForClientId(rows, 'a1', new Set(['relay-w3']))).toBeNull();
  });
});
