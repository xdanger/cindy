import { describe, expect, it } from 'vitest';
import type { NaraSerializedAttachment } from './attachments';
import {
  hasDraftContent,
  isConfirmedStreamingState,
  popStashedDraft,
  pushStashedDraft,
  removeStashedDraft,
  resolveComposerActionButton,
  type ComposerActionButtonInput,
  type StashedComposerDraft,
} from './composerState';

const BASE_INPUT: ComposerActionButtonInput = {
  executorOnline: true,
  creationPending: false,
  sending: false,
  aborting: false,
  awaitingTurnStart: false,
  isStreaming: false,
  hasText: false,
  readyAttachmentCount: 0,
  hasUploadingAttachments: false,
  hasFailedAttachments: false,
};

const SAMPLE_ATTACHMENT: NaraSerializedAttachment = {
  name: 'spec.pdf',
  path: '/tmp/spec.pdf',
  size: 2048,
  category: 'document',
  mimeType: 'application/pdf',
  originalName: 'spec.pdf',
  pathOrigin: 'desktop-host',
};

describe('isConfirmedStreamingState', () => {
  it('stays false while awaiting Desktop confirmation of turn start even when projection marks turnInProgress', () => {
    expect(
      isConfirmedStreamingState({
        inTurn: false,
        streamingHasContent: false,
        awaitingTurnStart: true,
        inputProjection: {
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: true,
          error: null,
          errorRetryText: null,
        },
      }),
    ).toBe(false);
  });

  it('becomes true once live turn state or streaming content is confirmed', () => {
    expect(
      isConfirmedStreamingState({
        inTurn: true,
        streamingHasContent: false,
        awaitingTurnStart: true,
        inputProjection: null,
      }),
    ).toBe(true);
    expect(
      isConfirmedStreamingState({
        inTurn: false,
        streamingHasContent: true,
        awaitingTurnStart: true,
        inputProjection: null,
      }),
    ).toBe(true);
  });

  it('reverts to false once streaming ends and projection reports turnInProgress: false', () => {
    expect(
      isConfirmedStreamingState({
        inTurn: false,
        streamingHasContent: false,
        awaitingTurnStart: false,
        inputProjection: {
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: false,
          error: null,
          errorRetryText: null,
        },
      }),
    ).toBe(false);
  });
});

describe('resolveComposerActionButton', () => {
  it('shows disabled Send while sending or awaiting Desktop handoff to the LLM provider', () => {
    expect(resolveComposerActionButton({ ...BASE_INPUT, sending: true })).toEqual({
      kind: 'send',
      mode: 'send',
      disabled: true,
      loading: true,
    });
    expect(resolveComposerActionButton({ ...BASE_INPUT, awaitingTurnStart: true })).toEqual({
      kind: 'send',
      mode: 'send',
      disabled: true,
      loading: false,
    });
    expect(
      resolveComposerActionButton({ ...BASE_INPUT, awaitingTurnStart: true, hasText: true }),
    ).toEqual({
      kind: 'send',
      mode: 'send',
      disabled: true,
      loading: false,
    });
  });

  it('shows Stop while streaming when the composer is empty', () => {
    expect(resolveComposerActionButton({ ...BASE_INPUT, isStreaming: true })).toEqual({
      kind: 'stop',
      mode: 'stop',
      disabled: false,
      loading: false,
    });
    expect(
      resolveComposerActionButton({ ...BASE_INPUT, isStreaming: true, aborting: true }),
    ).toEqual({
      kind: 'stop',
      mode: 'stop',
      disabled: true,
      loading: true,
    });
  });

  it('switches the single button from Stop to Send (enqueue) when the user enters text or attachments during streaming', () => {
    expect(
      resolveComposerActionButton({ ...BASE_INPUT, isStreaming: true, hasText: true }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: false,
      loading: false,
    });
    expect(
      resolveComposerActionButton({
        ...BASE_INPUT,
        isStreaming: true,
        readyAttachmentCount: 1,
      }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: false,
      loading: false,
    });
    expect(
      resolveComposerActionButton({
        ...BASE_INPUT,
        isStreaming: true,
        hasUploadingAttachments: true,
      }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: true,
      loading: false,
    });
  });

  it('reverts to Send when streaming ends', () => {
    expect(resolveComposerActionButton({ ...BASE_INPUT, isStreaming: false })).toEqual({
      kind: 'send',
      mode: 'send',
      disabled: true,
      loading: false,
    });
    expect(
      resolveComposerActionButton({ ...BASE_INPUT, isStreaming: false, hasText: true }),
    ).toEqual({
      kind: 'send',
      mode: 'send',
      disabled: false,
      loading: false,
    });
  });

  it('keeps the button in Send mode while locking or editing a queued message', () => {
    expect(
      resolveComposerActionButton({ ...BASE_INPUT, isStreaming: true, lockingEdit: true }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: true,
      loading: true,
    });
    expect(
      resolveComposerActionButton({ ...BASE_INPUT, isStreaming: true, editingQueued: true }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: true,
      loading: false,
    });
    expect(
      resolveComposerActionButton({
        ...BASE_INPUT,
        isStreaming: true,
        editingQueued: true,
        hasText: true,
      }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: false,
      loading: false,
    });
  });

  it('blocks sending while switching models without hiding Stop during an active turn', () => {
    expect(
      resolveComposerActionButton({
        ...BASE_INPUT,
        isStreaming: true,
        hasText: false,
        switchingModel: true,
      }),
    ).toEqual({
      kind: 'stop',
      mode: 'stop',
      disabled: false,
      loading: false,
    });
    expect(
      resolveComposerActionButton({
        ...BASE_INPUT,
        isStreaming: true,
        hasText: true,
        switchingModel: true,
      }),
    ).toEqual({
      kind: 'send',
      mode: 'enqueue',
      disabled: true,
      loading: false,
    });
    expect(
      resolveComposerActionButton({
        ...BASE_INPUT,
        isStreaming: false,
        hasText: true,
        switchingModel: true,
      }),
    ).toEqual({
      kind: 'send',
      mode: 'send',
      disabled: true,
      loading: false,
    });
  });
});

describe('stashed composer drafts', () => {
  it('stashes non-empty drafts in LIFO order and restores them after sending an edited queued item', () => {
    const first: StashedComposerDraft = {
      id: 'd-1',
      text: 'Finish migration notes',
      attachments: [],
      createdAt: 1000,
    };
    const second: StashedComposerDraft = {
      id: 'd-2',
      text: '',
      attachments: [{ file: null, uploaded: SAMPLE_ATTACHMENT }],
      createdAt: 2000,
    };
    const empty: StashedComposerDraft = {
      id: 'd-empty',
      text: '   ',
      attachments: [],
      createdAt: 3000,
    };

    expect(hasDraftContent('  ', [])).toBe(false);
    expect(hasDraftContent('', [{ uploaded: SAMPLE_ATTACHMENT }])).toBe(true);

    let stack = pushStashedDraft([], first);
    stack = pushStashedDraft(stack, second);
    stack = pushStashedDraft(stack, empty);
    expect(stack.map((d) => d.id)).toEqual(['d-1', 'd-2']);

    const popped1 = popStashedDraft(stack);
    expect(popped1.restored?.id).toBe('d-2');
    expect(popped1.remaining.map((d) => d.id)).toEqual(['d-1']);

    const afterDiscard = removeStashedDraft(popped1.remaining, 'd-1');
    expect(afterDiscard).toEqual([]);
    expect(popStashedDraft(afterDiscard)).toEqual({ restored: null, remaining: [] });
  });
});
