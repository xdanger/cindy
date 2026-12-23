// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from './api';
import type { ScheduleRecentRun, UnifiedSchedule } from './types';
import { useTimelineRunHistory, type TimelineRunHistory } from './useTimelineRunHistory';

let root: Root | null = null;
let history: TimelineRunHistory = new Map();
const firedAt = Date.now() - 60_000;
const run = (status: ScheduleRecentRun['status']) => [{ id: 'r', firedAt, status }];
const schedule = (patch: Partial<UnifiedSchedule>) =>
  ({
    id: 'dev::s',
    executorOnline: true,
    latestRunAt: firedAt,
    lastFiredAt: firedAt,
    lastFinishedAt: null,
    latestRunStatus: 'running',
    running: true,
    ...patch,
  }) as UnifiedSchedule;

function Probe({ schedules }: { schedules: UnifiedSchedule[] }) {
  history = useTimelineRunHistory(schedules, 3_600_000);
  return null;
}
const render = (schedules: UnifiedSchedule[]) =>
  act(async () => root!.render(<Probe schedules={schedules} />));

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.restoreAllMocks();
});

it('reads the history again when a run finishes and ignores the older answer', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  const answers: ((runs: ReturnType<typeof run>) => void)[] = [];
  const read = vi
    .spyOn(api, 'listScheduleRuns')
    .mockImplementation(() => new Promise((resolve) => answers.push(resolve as never)));
  await render([schedule({})]);
  await render([schedule({})]);
  expect(read).toHaveBeenCalledTimes(1);
  await render([schedule({ latestRunStatus: 'success', running: false, lastFinishedAt: firedAt + 5 })]);
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => answers[1]!(run('success')));
  await act(async () => answers[0]!(run('running')));
  expect(history.get('dev::s')?.[0]?.status).toBe('success');
});

it('keeps to three reads at a time while schedules keep changing', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  const answers: (() => void)[] = [];
  const read = vi
    .spyOn(api, 'listScheduleRuns')
    .mockImplementation(() => new Promise((resolve) => answers.push(() => resolve([]))));
  const at = (lastFinishedAt: number) =>
    ['a', 'b', 'c', 'd'].map((id) => schedule({ id, lastFinishedAt }));
  await render(at(1));
  await render(at(2));
  await render(at(3));
  expect(read).toHaveBeenCalledTimes(3);
  for (let index = 0; index < 7; index += 1) await act(async () => answers[index]?.());
  expect(read).toHaveBeenCalledTimes(7);
  expect(new Set(read.mock.calls.slice(3).map(([id]) => id)).size).toBe(4);
});
