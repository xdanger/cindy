import type { NaraSerializedAttachment } from './attachments';
import type { ThreadInputProjection } from './types';

export type ComposerActionButtonKind = 'send' | 'stop';
export type ComposerActionButtonMode = 'send' | 'enqueue' | 'stop';

export interface ComposerActionButtonInput {
  canCompose: boolean;
  canAbort: boolean;
  aborting: boolean;
  awaitingTurnStart: boolean;
  isStreaming: boolean;
  hasText: boolean;
  attachmentCount: number;
  attachmentsSendable: boolean;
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
  sendClientId?: string;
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
 * 1. Send never waits for the network, an earlier send, a model switch or a turn start: every
 *    message goes to the local outbox, which holds it until the computer can take it.
 * 2. While streaming, an empty composer shows Stop and any input shows Send (`enqueue`).
 * 3. Send is disabled only when there is nothing to send, when an attachment has no bytes to
 *    send, or when the conversation itself takes no input (`canCompose`).
 */
export function resolveComposerActionButton(
  input: ComposerActionButtonInput,
): ComposerActionButtonState {
  const busy = input.isStreaming || input.awaitingTurnStart;
  const hasInput = input.hasText || input.attachmentCount > 0;
  if (input.isStreaming && (!hasInput || (!input.canCompose && input.canAbort))) {
    return {
      kind: 'stop',
      mode: 'stop',
      disabled: !input.canAbort || input.aborting,
      loading: input.aborting,
    };
  }
  return {
    kind: 'send',
    mode: busy ? 'enqueue' : 'send',
    disabled: !input.canCompose || !hasInput || !input.attachmentsSendable,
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
