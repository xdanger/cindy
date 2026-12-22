// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { TurnChangeSetSummary } from '../../net/gitReview';
import { TurnChangesCard } from '../TurnChangesCard';

let root: Root;
let host: HTMLDivElement;

const summary: TurnChangeSetSummary = {
  id: 'cs-1',
  sessionId: 'sess-1',
  anchorClientId: 'm-1',
  provider: 'claude-code',
  providerTurnId: null,
  cwd: '/w',
  state: 'complete',
  workspaceState: 'applied',
  isReversible: true,
  incompleteReasons: [],
  createdAt: 1,
  completedAt: 2,
  files: [
    { id: 'a', path: 'src/a.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 },
    { id: 'b', path: 'src/b.ts', oldPath: null, status: 'added', additions: 2, deletions: 0 },
  ],
  fileCount: 2,
  additions: 3,
  deletions: 0,
};

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(props: Partial<Parameters<typeof TurnChangesCard>[0]> = {}) {
  act(() =>
    root.render(
      <I18nProvider>
        <TurnChangesCard
          summary={summary}
          mediaContext={{ executorId: 'dev-1', sessionId: 'sess-1', workingDir: '/w' } as never}
          onLoadDetail={vi.fn().mockResolvedValue(null)}
          {...props}
        />
      </I18nProvider>,
    ),
  );
}

const action = () => document.querySelector<HTMLButtonElement>('.nara-turnchanges-action');
const confirm = () => document.querySelector<HTMLButtonElement>('.nara-undo-dialog .nara-btn-danger');

it('names every file before it undoes anything', async () => {
  const onApplyAction = vi.fn().mockResolvedValue(undefined);
  show({ onApplyAction });
  act(() => action()!.click());
  expect(onApplyAction).not.toHaveBeenCalled();
  expect(
    [...document.querySelectorAll('.nara-undo-files li')].map((row) => row.getAttribute('title')),
  ).toEqual(['src/a.ts', 'src/b.ts']);
  await act(async () => confirm()!.click());
  expect(onApplyAction).toHaveBeenCalledWith('cs-1', 'undo');
  expect(document.querySelector('.nara-undo-dialog')).toBeNull();
});

it('stays open and explains a refusal', async () => {
  show({ onApplyAction: vi.fn().mockRejectedValue(new Error('[STALE_DIFF] x')) });
  act(() => action()!.click());
  await act(async () => confirm()!.click());
  expect(document.querySelector('.nara-undo-dialog [role="alert"]')?.textContent).toBeTruthy();
  expect(confirm()!.disabled).toBe(false);
});

it('waits for the task to stop and hides when it cannot be undone', () => {
  const onApplyAction = vi.fn();
  show({ onApplyAction, busy: true });
  expect(action()!.disabled).toBe(true);
  show({ onApplyAction, summary: { ...summary, isReversible: false } });
  expect(action()).toBeNull();
  show();
  expect(action()).toBeNull();
});
