// @vitest-environment jsdom
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawMessage, UnifiedThread } from '../types';
import { MessageEditContext, type MessageEditValue } from './messageEditContext';
import { MessageToolsContext, type MessageToolsValue } from './messageTools';
import { useMessageTools } from './useMessageTools';

const commitRewind = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { commitRewind } }));

const user: RawMessage = { id: 'u1', clientId: 'u1', role: 'user', content: 'old' };
const thread = {
  id: 'dev::s1',
  sessionId: 's1',
  executorId: 'dev',
  executorOnline: true,
  agentKind: 'claude-code',
} as UnifiedThread;

let tools: MessageToolsValue;
let edit: MessageEditValue;
let root: Root;
const deliver = vi.fn();
const applyDraft = vi.fn();
const onToast = vi.fn();

function Probe() {
  tools = useContext(MessageToolsContext);
  edit = useContext(MessageEditContext);
  return null;
}

function Harness({ messages, id = thread.id }: { messages: RawMessage[]; id?: string }) {
  const value = useMessageTools({
    activeThread: { ...thread, id },
    accountScope: 'scope',
    messages,
    busy: false,
    acceptsInput: true,
    composerLocked: false,
    queuedCount: 0,
    capabilities: undefined,
    deliver,
    applyDraft,
    insertQuote: vi.fn(),
    onStop: vi.fn(),
    onToast,
  });
  return value.wrap(<Probe />);
}

const render = (messages: RawMessage[], id?: string) =>
  act(async () => root.render(<Harness messages={messages} id={id} />));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  for (const mock of [commitRewind, deliver, applyDraft, onToast]) mock.mockReset();
});
afterEach(() => act(async () => root.unmount()));

describe('editing the last message', () => {
  it('does not mistake its own rewind for a removal elsewhere', async () => {
    await render([user]);
    await act(async () => tools.onEdit('u1'));
    await act(async () => edit.noteText('new'));
    commitRewind.mockImplementation(async () => act(async () => root.render(<Harness messages={[]} />)));
    deliver.mockResolvedValue('accepted');
    await act(async () => {
      await edit.submit({ clientId: 'u1', text: 'new', restoreFiles: false, batchClientIds: [] });
    });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: 'new' }));
    expect(applyDraft).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('keeps unsent text when the message disappears or the thread changes', async () => {
    await render([user]);
    await act(async () => tools.onEdit('u1'));
    await act(async () => edit.noteText('new'));
    await render([]);
    expect(applyDraft).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'dev::s1', text: 'new' }));

    applyDraft.mockClear();
    await render([user]);
    await act(async () => tools.onEdit('u1'));
    await act(async () => edit.noteText('again'));
    await render([user], 'dev::s2');
    expect(applyDraft).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'dev::s1', text: 'again' }));
  });

  it('keeps the text when the rewind fails after the user has moved on', async () => {
    await render([user]);
    await act(async () => tools.onEdit('u1'));
    commitRewind.mockImplementation(async () => {
      await act(async () => root.render(<Harness messages={[user]} id="dev::s2" />));
      throw new Error('SESSION_RUNNING');
    });
    await act(async () => {
      await edit.submit({ clientId: 'u1', text: 'new', restoreFiles: false, batchClientIds: [] });
    });
    expect(applyDraft).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'dev::s1', text: 'new' }));
    expect(deliver).not.toHaveBeenCalled();
  });
});
