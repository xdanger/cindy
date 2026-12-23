// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ToastNotice } from './ToastNotice';

it('stays while the pointer or the focus is still on it', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onHold = vi.fn();
  const notice = { id: 1, message: 'Archived', kind: 'info' as const, action: { label: 'Undo', run: vi.fn() } };
  await act(async () => root.render(<ToastNotice notice={notice} onHold={onHold} onClose={vi.fn()} />));
  const pointer = (type: string) =>
    act(async () => {
      host.querySelector('.nara-toast')!.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    });
  const undo = host.querySelector('button')!;
  await pointer('pointerover');
  await act(async () => undo.focus());
  await pointer('pointerout');
  expect(onHold).toHaveBeenLastCalledWith(true);
  await act(async () => undo.blur());
  expect(onHold).toHaveBeenLastCalledWith(false);
  await act(async () => root.unmount());
  host.remove();
});
