// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useSubagentRun, type SubagentRunView } from './useSubagentRun';

const { readSubagentRun, readSubagentTranscript } = vi.hoisted(() => ({
  readSubagentRun: vi.fn(),
  readSubagentTranscript: vi.fn(),
}));
vi.mock('../api', () => ({ api: { readSubagentRun, readSubagentTranscript } }));

it('stops reading while covered, resumes where it was, and clears a run that is gone', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement('div'));
  let view: SubagentRunView | null = null;
  function Probe({ enabled, revision }: { enabled: boolean; revision: number }) {
    view = useSubagentRun('dev::s1', 'claude-code', 'r1', { enabled, revision });
    return null;
  }
  const render = (enabled: boolean, revision = 0) =>
    act(async () => root.render(<Probe enabled={enabled} revision={revision} />));
  readSubagentRun.mockResolvedValue({
    supported: true,
    run: {
      id: 'r1',
      provider: 'claude-code',
      status: 'running',
      startedAt: 1,
      capabilities: { viewFullTranscript: true },
    },
  });
  const answers: ((page: unknown) => void)[] = [];
  readSubagentTranscript.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  const cursors = () => readSubagentTranscript.mock.calls.map(([, page]) => page.cursor);

  await render(true);
  await act(async () => answers[0]!({ supported: true, entries: [], nextCursor: 'p2' }));
  expect(cursors()).toEqual([undefined, 'p2']);
  await render(false);
  await act(async () => answers[1]!({ supported: true, entries: [], nextCursor: 'p3' }));
  expect(cursors()).toHaveLength(2);
  await render(true);
  expect(cursors()).toEqual([undefined, 'p2', 'p2']);
  await act(async () => answers[2]!({ supported: true, entries: [], nextCursor: null }));
  expect(view!.run?.id).toBe('r1');

  readSubagentRun.mockResolvedValue({ supported: true, run: null });
  await render(true, 1);
  expect(view!).toMatchObject({ state: 'missing', run: null, entries: [] });
  await act(async () => root.unmount());
});
