import { describe, expect, it } from 'vitest';
import { normalizeInputProjection } from './inputProjection';
import type { NaraSerializedAttachment } from './attachments';
import { createPendingSend, presentPendingSends } from './pendingSends';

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

describe('presentPendingSends', () => {
  const send = createPendingSend({ clientId: 'c', mode: 'enqueue', text: 'before', attachments: [] })!;
  const queue = [{ clientId: 'c', text: 'edited' }];
  const projection = normalizeInputProjection({ pendingQueue: queue })!;

  it('retains edited queue items until history and shows them during dispatch', () => {
    const queued = presentPendingSends([send], projection, new Set());
    expect(queued.retained[0]?.userItem.text).toBe('edited');
    expect(queued.tailPendingSends).toHaveLength(0);
    expect(queued.queuedPendingSends).toHaveLength(0);
    const dispatch = normalizeInputProjection({
      pendingQueue: queue,
      queueSnapshot: { host: 'host', sequence: 3, dispatchClientId: 'c' },
    });
    expect(dispatch?.queueSnapshot?.dispatchClientId).toBe('c');
    const handingOff = presentPendingSends(queued.retained, dispatch, new Set());
    expect(handingOff.tailPendingSends).toEqual(queued.retained);
    expect(handingOff.composerProjection?.pendingQueue).toEqual([]);
    expect(presentPendingSends(queued.retained, null, new Set()).tailPendingSends).toEqual(queued.retained);
    expect(presentPendingSends(queued.retained, projection, new Set(['c'])).retained).toEqual([]);
  });

  it('rebuilds a dispatched bubble after an attachment-only edit', () => {
    const original = createPendingSend({
      clientId: 'c', mode: 'enqueue', text: 'same', attachments: [IMAGE], now: 5000,
    })!;
    const edited = { ...projection, pendingQueue: [{ clientId: 'c', text: 'same', files: [] }] };
    const queued = presentPendingSends([original], edited, new Set());
    const dispatched = presentPendingSends(queued.retained, null, new Set());
    const bubble = dispatched.tailPendingSends[0]!.userItem;
    expect(bubble.createdAtMs).toBe(original.userItem.createdAtMs);
    expect(bubble.images ?? []).toHaveLength(0);
    expect(original.userItem.images).toHaveLength(1);
  });

  it('keeps idle sends in the transcript unless the queue pauses', () => {
    const idle = { ...send, mode: 'send' as const };
    const view = presentPendingSends([idle], projection, new Set());
    expect(view.composerProjection?.pendingQueue).toEqual([]);
    expect(view.tailPendingSends).toHaveLength(1);
    const paused = presentPendingSends([idle], { ...projection, queuePaused: true }, new Set());
    expect(paused.composerProjection?.pendingQueue).toEqual(queue);
    expect(paused.tailPendingSends).toHaveLength(0);
  });

  it('moves an idle send the host refused into the queue until it goes out', () => {
    const idle = { ...send, mode: 'send' as const };
    const refused = {
      ...projection,
      error: 'WORKDIR_MISSING: working directory is missing for session s',
      recoveryKind: 'queue-head' as const,
      recoveryClientId: 'c',
    };
    const blocked = presentPendingSends([idle], refused, new Set());
    expect(blocked.composerProjection?.pendingQueue).toEqual(queue);
    expect(blocked.tailPendingSends).toHaveLength(0);
    for (const other of [{ recoveryClientId: 'x' }, { recoveryKind: null }, { error: null }]) {
      const view = presentPendingSends([idle], { ...refused, ...other }, new Set());
      expect(view.composerProjection?.pendingQueue).toEqual([]);
      expect(view.tailPendingSends).toHaveLength(1);
    }
    const retried = { ...refused, error: null, recoveryKind: null, recoveryClientId: null };
    expect(presentPendingSends(blocked.retained, retried, new Set()).tailPendingSends).toHaveLength(1);
  });
});
