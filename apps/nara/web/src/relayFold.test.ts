// Basis: in a team, workers report to the lead all the time and the lead answers most reports with
//   a line of bookkeeping. Those turns fold into one line; anything the person needs to see stays.
// Coverage gap: turnFold.test.ts folds the process inside one turn; nothing grouped whole turns.
// Minimal failing input: worker report → tool → short reply, twice. Before the fold this rendered
//   six rows; it must render one relay row holding both turns.
// Tier: unit (pure functions over transcript items, through the real turn fold)
import { describe, expect, it } from 'vitest';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import type { TranscriptItem } from './transcriptModel';
import { buildTranscriptRows } from './turnFold';
import { findRelayFoldKeyForClientId, foldRelayRounds, type DisplayRow, type RelayFoldRow } from './relayFold';

const worker = (role: string): MessageSender => ({ kind: 'worker', role, sessionId: `s-${role}` });

const report = (key: string, sender: MessageSender, text = `report ${key}`): TranscriptItem => ({
  kind: 'user',
  key,
  clientId: key,
  text,
  sender,
});
const ask = (key: string, text = `ask ${key}`): TranscriptItem => ({ kind: 'user', key, clientId: key, text });
const tool = (key: string): TranscriptItem => ({
  kind: 'activity',
  key,
  running: false,
  steps: [{ id: `${key}-1`, verb: 'Ran', target: 'gh pr view', category: 'command' } as never],
});
const reply = (key: string, text = `Silenced: noted ${key}.`): TranscriptItem => ({
  kind: 'assistant',
  key,
  clientId: key,
  text,
});

const fold = (items: TranscriptItem[], inTurn = false, keepsOut?: (key: string) => boolean) =>
  foldRelayRounds(buildTranscriptRows(items, inTurn), inTurn, keepsOut);

const shape = (rows: readonly DisplayRow[]) =>
  rows.map((row) =>
    row.kind === 'relay'
      ? `relay(${row.rows.map((inner) => (inner.kind === 'work' ? inner.key : inner.item.key)).join(',')})`
      : row.kind === 'work' || row.kind === 'unsent'
        ? row.key
        : row.item.key,
  );

describe('foldRelayRounds', () => {
  it('folds consecutive worker reports the lead settled quietly into one row', () => {
    const rows = fold([
      ask('u1'),
      reply('a1', 'Started the team.'),
      report('w1', worker('arch-identity')),
      tool('t1'),
      reply('a2'),
      report('w2', worker('code-relay-blobs')),
      tool('t2'),
      reply('a3', 'Silenced: noted code-relay-blobs filed #394.'),
    ]);
    expect(shape(rows)).toEqual(['u1', 'a1', 'relay(w1,t1,a2,w2,t2,a3)']);
    const relay = rows[2] as RelayFoldRow;
    expect(relay.key).toBe('relay-w1');
    expect(relay.messages).toBe(2);
    expect(relay.senders.map((sender) => (sender.kind === 'worker' ? sender.role : sender.kind))).toEqual([
      'arch-identity',
      'code-relay-blobs',
    ]);
    expect(relay.latest).toBe('Silenced: noted code-relay-blobs filed #394.');
  });

  it('lists each sender once and counts every message', () => {
    const relay = fold([
      report('w1', worker('a')),
      reply('a1'),
      report('w2', worker('a')),
      reply('a2'),
    ])[0] as RelayFoldRow;
    expect(relay.senders).toHaveLength(1);
    expect(relay.messages).toBe(2);
  });

  it('keeps the person’s own turns out and splits the fold around them', () => {
    const rows = fold([
      report('w1', worker('a')),
      reply('a1'),
      ask('u1'),
      reply('a2'),
      report('w2', worker('b')),
      reply('a3'),
    ]);
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'u1', 'a2', 'relay(w2,a3)']);
  });

  it('leaves a report out when the lead answered it with a delivery', () => {
    const delivery = `## Summary\n\n${'Detailed findings. '.repeat(30)}`;
    const rows = fold([report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2', delivery)]);
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'w2', 'a2']);
  });

  it('leaves a report out when the turn holds an error or a card', () => {
    const rows = fold([
      report('w1', worker('a')),
      { kind: 'error', key: 'e1', text: 'quota' },
      reply('a1'),
      report('w2', worker('a')),
      reply('a2'),
    ]);
    expect(shape(rows)).toEqual(['w1', 'e1', 'a1', 'relay(w2,a2)']);
  });

  it('leaves a report out when the turn ended without a reply', () => {
    const rows = fold([report('w1', worker('a')), tool('t1'), report('w2', worker('a')), reply('a2')]);
    expect(shape(rows)).toEqual(['w1', 't1', 'relay(w2,a2)']);
  });

  it('keeps the running turn out of the fold', () => {
    const rows = fold([report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2')], true);
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'w2', 'a2']);
  });

  it('keeps a turn out when one of its rows carries something placed under it', () => {
    const rows = fold(
      [report('w1', worker('a')), reply('a1'), report('w2', worker('a')), reply('a2')],
      false,
      (key) => key === 'a2',
    );
    expect(shape(rows)).toEqual(['relay(w1,a1)', 'w2', 'a2']);
  });

  it('folds a worker’s view of the lead the same way', () => {
    const rows = fold([report('l1', { kind: 'lead' }), reply('a1')]);
    expect(shape(rows)).toEqual(['relay(l1,a1)']);
  });

  it('finds the fold holding a message for a link to it', () => {
    const rows = fold([ask('u1'), reply('a0'), report('w1', worker('a')), tool('t1'), reply('a1')]);
    expect(findRelayFoldKeyForClientId(rows, 'a1')).toBe('relay-w1');
    expect(findRelayFoldKeyForClientId(rows, 'w1')).toBe('relay-w1');
    expect(findRelayFoldKeyForClientId(rows, 'a0')).toBeNull();
  });
});
