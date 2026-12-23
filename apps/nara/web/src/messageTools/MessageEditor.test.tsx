// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { MessageEditContext, type MessageEditValue } from './messageEditContext';
import { EditableUserMessage } from './MessageEditor';
import { MessageToolsContext, type MessageToolsValue } from './messageTools';

const previewRewind = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { previewRewind } }));

it('resends only once it knows which files would be restored', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView ??= () => undefined;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const submit = vi.fn(async () => null);
  const tools = { editingClientId: 'u1', threadId: 'dev::s1' } as MessageToolsValue;
  const edit = { submit, cancel: vi.fn(), blocked: false, noteText: vi.fn() } as unknown as MessageEditValue;
  let fail: (error: Error) => void = () => undefined;
  previewRewind.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
  await act(async () =>
    root.render(
      <I18nProvider>
        <MessageToolsContext value={tools}>
          <MessageEditContext value={edit}>
            <EditableUserMessage clientId="u1" text="hello">
              hello
            </EditableUserMessage>
          </MessageEditContext>
        </MessageToolsContext>
      </I18nProvider>,
    ),
  );
  const send = () => host.querySelector<HTMLButtonElement>('.is-send')!;
  expect(send().disabled).toBe(true);

  await act(async () => fail(new Error('timed out')));
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  previewRewind.mockResolvedValueOnce({ canRewind: true, filesChanged: ['/repo/a.ts'] });
  await act(async () => send().click());
  expect(submit).not.toHaveBeenCalled();
  expect(host.querySelector('[role=switch]')).not.toBeNull();

  await act(async () => send().click());
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ restoreFiles: true }));
  await act(async () => root.unmount());
  host.remove();
});
