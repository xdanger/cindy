// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { RewindDialog } from './RewindDialog';

const previewRewind = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { previewRewind } }));

it('asks for a fresh preview when a turn starts while the dialog is open', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onCommit = vi.fn(async () => undefined);
  const render = (running: boolean) =>
    act(async () =>
      root.render(
        <I18nProvider>
          <RewindDialog
            threadId="dev::s1"
            clientId="u1"
            running={running}
            onStop={vi.fn()}
            onCommit={onCommit}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
  const confirm = () => document.querySelector<HTMLButtonElement>('.nara-confirm-pill-danger');
  const preview = (filesChanged: string[]) => ({ canRewind: true, filesChanged });

  previewRewind.mockResolvedValueOnce(preview(['/repo/a.ts']));
  await render(false);
  expect(confirm()?.disabled).toBe(false);

  await render(true);
  expect(confirm()).toBeNull();
  expect(document.body.textContent).not.toContain('a.ts');

  previewRewind.mockResolvedValueOnce(preview(['/repo/b.ts']));
  await render(false);
  expect(document.body.textContent).toContain('b.ts');
  await act(async () => confirm()!.click());
  expect(onCommit).toHaveBeenCalledWith(
    expect.objectContaining({ filesChanged: ['/repo/b.ts'] }),
    expect.anything(),
  );

  await act(async () => root.unmount());
  host.remove();
});
