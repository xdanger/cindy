import type { LiveStreamingTool } from './transcriptModel';
import type { RawMessage } from './types';

export interface StreamingState {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
  persistId?: string | null;
}

export const EMPTY_STREAMING: StreamingState = {
  text: '',
  thinking: '',
  tools: [],
  persistId: null,
};

/**
 * Reconciles live in-flight streaming state against refreshed persisted message
 * history (e.g. after `maker:session-sync` with `resyncRequired: true`).
 *
 * - Removes the live text block once its persisted counterpart (`persistId`) is present.
 * - Clears all stale streaming output when the host reports the turn is no longer active.
 * - Preserves genuinely in-flight streaming output while `inTurn` is true and not yet persisted.
 */
export function reconcileStreamingWithMessages(
  streaming: StreamingState,
  messages: readonly RawMessage[],
  inTurn: boolean,
): StreamingState {
  const hasLive = Boolean(streaming.text || streaming.thinking || streaming.tools.length > 0);
  if (!hasLive) return streaming;

  if (!inTurn) {
    return EMPTY_STREAMING;
  }

  if (streaming.persistId) {
    const persisted = messages.some(
      (m) =>
        (typeof m.clientId === 'string' && m.clientId === streaming.persistId) ||
        (typeof m.id === 'string' && m.id === streaming.persistId),
    );
    if (persisted) {
      if (!streaming.thinking && streaming.tools.length === 0) {
        return EMPTY_STREAMING;
      }
      return {
        ...streaming,
        text: '',
        persistId: null,
      };
    }
  }

  return streaming;
}
