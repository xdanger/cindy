import { describe, expect, it } from 'vitest';
import {
  buildRewindCommitOptions,
  isUncertainRewindError,
  parseRewindPreview,
  rewindErrorKey,
  rewindRestoresFiles,
} from './rewindModel';

const files = { canRewind: true, filesChanged: ['a.ts'], insertions: 3, deletions: 1 };

describe('rewind preview', () => {
  it('refuses a reply that is not a preview', () => {
    expect(() => parseRewindPreview(null)).toThrow();
    expect(() => parseRewindPreview({ ok: true })).toThrow();
  });

  it('never offers file restore for a conversation-only rewind', () => {
    const preview = parseRewindPreview({ ...files, conversationOnly: true });
    expect(rewindRestoresFiles(preview)).toBe(false);
    expect(buildRewindCommitOptions(preview, true).allowFileRestore).toBe(false);
  });

  it('restores files only when the user keeps the choice on', () => {
    const preview = parseRewindPreview(files);
    expect(buildRewindCommitOptions(preview, true)).toEqual({ stopIfRunning: true });
    expect(buildRewindCommitOptions(preview, false)).toEqual({
      stopIfRunning: true,
      allowFileRestore: false,
    });
  });

  it('confirms exactly the batch that was shown', () => {
    const preview = parseRewindPreview({
      canRewind: true,
      queuedBatchMessages: [{ clientId: 'a', content: 'one' }, { clientId: 'b' }, { content: 'x' }],
    });
    expect(buildRewindCommitOptions(preview, true).confirmedBatchClientIds).toEqual(['a', 'b']);
  });
});

describe('rewind errors', () => {
  it('tells apart moved, conflicting and unanswered rewinds', () => {
    const coded = (code: string) => Object.assign(new Error('x'), { code });
    expect(rewindErrorKey(coded('REWIND_TARGET_NOT_LATEST'))).toBe('rewind.error.moved');
    expect(rewindErrorKey(new Error('[REWIND_GIT_CONFLICT] a.ts'))).toBe('rewind.error.conflict');
    expect(rewindErrorKey(coded('RPC_TIMEOUT'))).toBe('rewind.error.uncertain');
    expect(rewindErrorKey(new Error('boom'))).toBe('rewind.error.failed');
    expect(isUncertainRewindError(coded('SESSION_RUNNING'))).toBe(false);
  });
});
