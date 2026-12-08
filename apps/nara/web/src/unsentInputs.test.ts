import { describe, expect, it } from 'vitest';
import type { TranscriptItem } from './transcriptModel';
import type { TranscriptRow } from './turnFold';
import type { UnsentQueuedInput } from './types';
import { placeUnsentRows, unsentTimelineRow, visibleUnsentInputs } from './unsentInputs';

const unsent = (clientId: string, receivedAt?: number, extra: Partial<UnsentQueuedInput> = {}): UnsentQueuedInput => ({
  generation: `gen-${clientId}`,
  item: { clientId, text: `text ${clientId}` },
  ...(receivedAt !== undefined ? { receivedAt } : {}),
  ...extra,
});

const user = (key: string, createdAtMs: number, delivery?: string): TranscriptRow => ({
  kind: 'item',
  index: 0,
  item: { kind: 'user', key, clientId: key, text: key, createdAtMs, ...(delivery ? { delivery } : {}) },
});

const assistant = (key: string): TranscriptRow => ({
  kind: 'item',
  index: 0,
  item: { kind: 'assistant', key, text: key } as TranscriptItem,
});

const keys = (rows: readonly { kind: string; key?: string; item?: { key: string } }[]) =>
  rows.map((row) => (row.kind === 'unsent' ? row.key : row.item!.key));

describe('visibleUnsentInputs', () => {
  it('is empty for hosts that send no unsent inputs', () => {
    expect(visibleUnsentInputs(null, new Set())).toEqual([]);
    expect(visibleUnsentInputs({ pendingQueue: [] }, new Set())).toEqual([]);
  });

  it('hides inputs already in history or back in the queue, and duplicates', () => {
    const projection = {
      pendingQueue: [{ clientId: 'queued', text: 'queued' }],
      unsentInputs: [unsent('kept'), unsent('delivered'), unsent('queued'), unsent('kept')],
    };
    expect(visibleUnsentInputs(projection, new Set(['delivered'])).map((e) => e.item.clientId)).toEqual(['kept']);
  });
});

describe('unsentTimelineRow', () => {
  it('renders the original content as a user row keyed apart from history', () => {
    const row = unsentTimelineRow(unsent('u-1', 1_000, { persistedContent: JSON.stringify({ text: 'hello there' }) }));
    expect(row.key).toBe('unsent:u-1');
    expect(row.item).toMatchObject({ kind: 'user', key: 'unsent:u-1', clientId: 'u-1', text: 'hello there' });
  });

  it('shows queued attachments when the stored content only has text', () => {
    const row = unsentTimelineRow(
      unsent('u-3', 1_000, {
        persistedContent: 'see attached',
        item: {
          clientId: 'u-3',
          text: 'see attached',
          files: [
            {
              id: 'f-1',
              name: 'notes.txt',
              path: 'xdt-oss-attach://notes',
              ext: '.txt',
              size: 12,
              sha256: '',
              category: 'text',
              mimeType: 'text/plain',
              originalName: 'notes.txt',
            },
          ],
          filesCount: 1,
        },
      }),
    );
    expect(row.item.text).toBe('see attached');
    expect(row.item.files?.map((file) => file.name)).toEqual(['notes.txt']);
  });

  it('shows a plain prompt that looks like JSON exactly as typed', () => {
    const typed = '{"text":"hello"}';
    const row = unsentTimelineRow(unsent('u-4', 1_000, { persistedContent: typed, item: { clientId: 'u-4', text: typed } }));
    expect(row.item.text).toBe(typed);
  });

  it('falls back to the queued text without stored content', () => {
    expect(unsentTimelineRow(unsent('u-2')).item).toMatchObject({ kind: 'user', text: 'text u-2' });
  });
});

describe('placeUnsentRows', () => {
  const rows = [user('t1', 100), assistant('a1'), user('t2', 300), user('steer', 400, 'steer'), assistant('a2')];

  it('places an input before the first turn that started after it was received', () => {
    expect(keys(placeUnsentRows(rows, [unsentTimelineRow(unsent('u', 200))]))).toEqual([
      't1',
      'a1',
      'unsent:u',
      't2',
      'steer',
      'a2',
    ]);
  });

  it('does not anchor on a steer and appends after the last turn otherwise', () => {
    expect(keys(placeUnsentRows(rows, [unsentTimelineRow(unsent('late', 350))]))).toEqual([
      't1',
      'a1',
      't2',
      'steer',
      'a2',
      'unsent:late',
    ]);
  });

  it('appends inputs without a host time and keeps several in received order', () => {
    const placed = placeUnsentRows(rows, [
      unsentTimelineRow(unsent('first', 150)),
      unsentTimelineRow(unsent('second', 160)),
      unsentTimelineRow(unsent('untimed')),
    ]);
    expect(keys(placed)).toEqual(['t1', 'a1', 'unsent:first', 'unsent:second', 't2', 'steer', 'a2', 'unsent:untimed']);
  });

  it('orders inputs in the same gap by when the computer received them', () => {
    const placed = placeUnsentRows(rows, [
      unsentTimelineRow(unsent('newer', 180)),
      unsentTimelineRow(unsent('older', 120)),
    ]);
    expect(keys(placed)).toEqual(['t1', 'a1', 'unsent:older', 'unsent:newer', 't2', 'steer', 'a2']);
  });

  it('shows the input before every loaded turn when older history is not loaded yet', () => {
    expect(keys(placeUnsentRows(rows, [unsentTimelineRow(unsent('old', 10))]))[0]).toBe('unsent:old');
  });
});
