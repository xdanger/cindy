import { describe, expect, it } from 'vitest';
import type { NaraSerializedAttachment } from './attachments';
import { createPendingSend, isPendingSendSettled } from './pendingSends';

const IMAGE: NaraSerializedAttachment = {
  id: 'a-1',
  path: '/uploads/shot.png',
  name: 'shot.png',
  ext: 'png',
  originalName: 'shot.png',
  size: 10,
  sha256: 'abc',
  mimeType: 'image/png',
  category: 'image',
};

describe('createPendingSend', () => {
  it('builds the same user bubble history will show', () => {
    const pending = createPendingSend({ clientId: 'c-1', mode: 'send', text: '  hi  ', attachments: [], now: 5 });
    expect(pending?.userItem).toMatchObject({ kind: 'user', key: 'pending:c-1', clientId: 'c-1', text: 'hi', createdAtMs: 5 });
    expect(pending?.item).toEqual({ clientId: 'c-1', text: 'hi' });
    expect(pending?.acked).toBe(false);
  });

  it('carries attachments and slash ranges for the bubble and the queue row', () => {
    const pending = createPendingSend({
      clientId: 'c-2',
      mode: 'enqueue',
      text: '/review now',
      attachments: [IMAGE],
      slashCommandRanges: [{ start: 0, end: 7 }],
    });
    expect(pending?.item).toEqual({
      clientId: 'c-2',
      text: '/review now',
      filesCount: 1,
      slashCommandRanges: [{ start: 0, end: 7 }],
    });
    expect(pending?.userItem.images?.length).toBe(1);
  });

  it('returns null for an empty message', () => {
    expect(createPendingSend({ clientId: 'c-3', mode: 'send', text: '  ', attachments: [] })).toBeNull();
  });
});

describe('isPendingSendSettled', () => {
  const base = { pendingQueue: [], unsentInputs: [], steeringQueueClientIds: [] };

  it('stays pending until any source shows the input', () => {
    expect(isPendingSendSettled('c-1', base, new Set())).toBe(false);
    expect(isPendingSendSettled('c-1', null, new Set())).toBe(false);
  });

  it.each([
    ['history', base, new Set(['c-1'])],
    ['queue', { ...base, pendingQueue: [{ clientId: 'c-1', text: 'x' }] }, new Set<string>()],
    ['steering', { ...base, steeringQueueClientIds: ['c-1'] }, new Set<string>()],
    ['unsent', { ...base, unsentInputs: [{ generation: 'g', item: { clientId: 'c-1', text: 'x' } }] }, new Set<string>()],
  ])('settles once %s has it', (_source, projection, history) => {
    expect(isPendingSendSettled('c-1', projection, history)).toBe(true);
  });
});
