import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { describe, expect, it, vi } from 'vitest';
import type { RawMessage } from '../types';
import { editAndResend, type EditAndResendPorts } from './editAndResend';
import {
  NO_MESSAGE_TOOLS,
  clientIdsFrom,
  lastUserMessageClientId,
  resolveMessageToolActions,
  rewoundDraftText,
} from './messageTools';

const message = (id: string, role: RawMessage['role']): RawMessage => ({ id, clientId: id, role, content: id });

function ports(overrides: Partial<EditAndResendPorts> = {}) {
  return {
    commit: vi.fn(async () => undefined),
    onCommitted: vi.fn(),
    resend: vi.fn(async () => 'accepted' as const),
    keepAsDraft: vi.fn(),
    ...overrides,
  };
}

describe('edit and resend', () => {
  it('sends nothing when the rewind is refused', async () => {
    const p = ports({ commit: vi.fn(async () => Promise.reject(new Error('SESSION_RUNNING'))) });
    expect(await editAndResend(p, false)).toEqual({ error: 'rewind.error.running', keptAsDraft: false });
    expect(p.resend).not.toHaveBeenCalled();
    expect(p.onCommitted).not.toHaveBeenCalled();
  });

  it('keeps the text when sending fails after the rewind', async () => {
    const cancelled = ports({ resend: vi.fn(async () => 'cancelled' as const) });
    expect((await editAndResend(cancelled, false)).keptAsDraft).toBe(true);
    expect(cancelled.keepAsDraft).toHaveBeenCalledOnce();
    const thrown = ports({ resend: vi.fn(async () => Promise.reject(new Error('x'))) });
    expect((await editAndResend(thrown, false)).keptAsDraft).toBe(true);
    expect(thrown.keepAsDraft).toHaveBeenCalledOnce();
  });

  it('leaves a retryable failed message to the transcript', async () => {
    const p = ports({ resend: vi.fn(async () => 'failed' as const) });
    expect((await editAndResend(p, false)).keptAsDraft).toBe(false);
    expect(p.keepAsDraft).not.toHaveBeenCalled();
  });

  it('touches files only on request and always targets the latest message', async () => {
    const p = ports();
    await editAndResend(p, false);
    await editAndResend(p, true);
    expect(p.commit.mock.calls).toEqual([
      [{ requireLatestUser: true, allowFileRestore: false }],
      [{ requireLatestUser: true }],
    ]);
  });
});

describe('message actions', () => {
  const tools = { ...NO_MESSAGE_TOOLS, canQuote: true, canRewind: true, editableClientId: 'u2' };
  const subject = { clientId: 'u2', author: 'user' as const, text: 'hi' };

  it('offers edit for the last own message only', () => {
    expect(Object.keys(resolveMessageToolActions(tools, subject))).toEqual(['edit', 'quote', 'rewind']);
    expect(resolveMessageToolActions(tools, { ...subject, clientId: 'u1' }).edit).toBeUndefined();
    expect(resolveMessageToolActions(tools, { ...subject, hasAttachments: true }).edit).toBeUndefined();
    expect(
      resolveMessageToolActions(tools, { ...subject, queuedBatchHeadClientId: 'u1' }).edit,
    ).toBeUndefined();
  });

  it('never rewinds to someone else’s message', () => {
    expect(Object.keys(resolveMessageToolActions(tools, { ...subject, author: 'agent' }))).toEqual(['quote']);
    expect(resolveMessageToolActions(tools, { ...subject, author: 'other-user' }).rewind).toBeUndefined();
  });

  it('finds what a rewind removes', () => {
    const list = [message('u1', 'user'), message('a1', 'assistant'), message('u2', 'user'), message('a2', 'assistant')];
    expect(lastUserMessageClientId(list)).toBe('u2');
    const hidden = [
      { ...message('u3', 'user'), agentMeta: { autoResume: true } },
      { ...message('u4', 'user'), content: `${UI_ACTION_TRIGGER_PREFIX} go` },
    ];
    expect(lastUserMessageClientId([...list, ...hidden])).toBe('u2');
    expect(clientIdsFrom(list, 'u2')).toEqual(['u2', 'a2']);
    expect(clientIdsFrom(list, 'gone')).toEqual(['gone']);
  });

  it('returns every message of a batch to the composer', () => {
    expect(rewoundDraftText('a', [{ content: 'a' }, { content: 'b' }])).toBe('a\n\nb');
    expect(rewoundDraftText('a', [])).toBe('a');
  });
});
