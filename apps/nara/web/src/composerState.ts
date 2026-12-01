import type { NaraSerializedAttachment } from './attachments';
import type { ThreadInputProjection } from './types';

export type ComposerActionButtonKind = 'send' | 'stop';
export type ComposerActionButtonMode = 'send' | 'enqueue' | 'stop';

export interface ComposerActionButtonInput {
  executorOnline: boolean;
  creationPending: boolean;
  sending: boolean;
  switchingModel?: boolean;
  aborting: boolean;
  awaitingTurnStart: boolean;
  isStreaming: boolean;
  editingQueued?: boolean;
  lockingEdit?: boolean;
  hasText: boolean;
  readyAttachmentCount: number;
  hasUploadingAttachments: boolean;
  hasFailedAttachments: boolean;
}

export interface ComposerActionButtonState {
  kind: ComposerActionButtonKind;
  mode: ComposerActionButtonMode;
  disabled: boolean;
  loading: boolean;
}

export interface StashedDraftAttachment {
  file: File | null;
  uploaded: NaraSerializedAttachment;
}

export interface StashedComposerDraft {
  id: string;
  text: string;
  attachments: readonly StashedDraftAttachment[];
  createdAt: number;
  reuploadOnRestore?: boolean;
}

/**
 * Determines whether the active thread is confirmed to be streaming / executing
 * an active LLM turn.
 *
 * When `awaitingTurnStart` is true (a message was just sent and Desktop has not
 * yet confirmed that it handed the turn off to the LLM provider), we do NOT let
 * an optimistic `inputProjection.turnInProgress` promote the UI to Stop before
 * Desktop confirms active execution via live turn state or streaming output.
 */
export function isConfirmedStreamingState(opts: {
  inTurn: boolean;
  streamingHasContent: boolean;
  awaitingTurnStart: boolean;
  inputProjection: ThreadInputProjection | null;
}): boolean {
  if (opts.streamingHasContent || opts.inTurn) return true;
  if (opts.awaitingTurnStart) return false;
  return opts.inputProjection?.turnInProgress === true;
}

/**
 * Resolves the single unified Send / Stop composer action button state.
 *
 * Contract:
 * 1. While submitting or awaiting Desktop confirmation that the turn was handed
 *    off to the LLM provider (`sending`, `creationPending`, or `awaitingTurnStart`
 *    before streaming starts): show disabled Send.
 * 2. While streaming (`isStreaming === true`):
 *    - If the composer has user input (text or attachments): show Send (`enqueue`).
 *    - If the composer is empty: show Stop (`stop`).
 * 3. When idle (`isStreaming === false` and not awaiting start): show Send (`send`),
 *    enabled when the executor is online and there is submittable content.
 */
export function resolveComposerActionButton(
  input: ComposerActionButtonInput,
): ComposerActionButtonState {
  const hasSubmittableContent = input.hasText || input.readyAttachmentCount > 0;
  const hasAnyComposerInput =
    hasSubmittableContent || input.hasUploadingAttachments || input.hasFailedAttachments;

  if (input.sending || input.creationPending || input.lockingEdit) {
    return {
      kind: 'send',
      mode: input.isStreaming || input.editingQueued ? 'enqueue' : 'send',
      disabled: true,
      loading: true,
    };
  }

  if (input.editingQueued) {
    return {
      kind: 'send',
      mode: 'enqueue',
      disabled:
        Boolean(input.switchingModel) ||
        !input.executorOnline ||
        !hasSubmittableContent ||
        input.hasUploadingAttachments ||
        input.hasFailedAttachments,
      loading: false,
    };
  }

  if (input.isStreaming) {
    if (hasAnyComposerInput) {
      return {
        kind: 'send',
        mode: 'enqueue',
        disabled:
          Boolean(input.switchingModel) ||
          !input.executorOnline ||
          !hasSubmittableContent ||
          input.hasUploadingAttachments ||
          input.hasFailedAttachments,
        loading: false,
      };
    }
    return {
      kind: 'stop',
      mode: 'stop',
      disabled: !input.executorOnline || input.aborting,
      loading: input.aborting,
    };
  }

  if (input.awaitingTurnStart) {
    return {
      kind: 'send',
      mode: 'send',
      disabled: true,
      loading: false,
    };
  }

  return {
    kind: 'send',
    mode: 'send',
    disabled:
      Boolean(input.switchingModel) ||
      !input.executorOnline ||
      !hasSubmittableContent ||
      input.hasUploadingAttachments ||
      input.hasFailedAttachments,
    loading: false,
  };
}

export function hasDraftContent(
  text: string,
  attachments: readonly { uploaded?: NaraSerializedAttachment | null }[],
): boolean {
  return text.trim().length > 0 || attachments.length > 0;
}

export function pushStashedDraft(
  stack: readonly StashedComposerDraft[],
  draft: StashedComposerDraft,
): StashedComposerDraft[] {
  if (!draft.text.trim() && draft.attachments.length === 0) {
    return [...stack];
  }
  return [...stack, draft];
}

export function popStashedDraft(
  stack: readonly StashedComposerDraft[],
): { restored: StashedComposerDraft | null; remaining: StashedComposerDraft[] } {
  if (stack.length === 0) {
    return { restored: null, remaining: [] };
  }
  const restored = stack[stack.length - 1] ?? null;
  return {
    restored,
    remaining: stack.slice(0, -1),
  };
}

export function removeStashedDraft(
  stack: readonly StashedComposerDraft[],
  id: string,
): StashedComposerDraft[] {
  return stack.filter((entry) => entry.id !== id);
}
