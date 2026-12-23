// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import type { ThreadGoal } from '../../sessionControl';
import { usePlanMode, type PlanModeControl } from './usePlanMode';
import { useThreadGoal, type ThreadGoalControl } from './useThreadGoal';

const GOAL: ThreadGoal = {
  objective: 'Ship',
  status: 'active',
  turnsUsed: 1,
  maxTurns: null,
  noProgressLimit: 3,
  budgetTokens: null,
  usageResetAt: null,
  lastReason: null,
  waitingSince: null,
};

let root: Root;
let emit: (event: unknown) => void = () => undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
    emit = listener as (event: unknown) => void;
    return () => undefined;
  });
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

describe('useThreadGoal', () => {
  let control: ThreadGoalControl;
  function Probe(props: { threadId: string; online: boolean; visible: boolean }) {
    control = useThreadGoal({ ...props, onError: () => undefined });
    return null;
  }
  const render = (props: { threadId: string; online: boolean; visible: boolean }) =>
    act(async () => root.render(<Probe {...props} />));

  it('reads once per opened thread and follows pushes after that', async () => {
    const read = vi.spyOn(api, 'getThreadGoal').mockResolvedValue({ supported: true, goal: GOAL });
    await render({ threadId: 'd::s1', online: true, visible: false });
    expect(read).not.toHaveBeenCalled();
    await render({ threadId: 'd::s1', online: true, visible: true });
    await render({ threadId: 'd::s1', online: true, visible: false });
    await render({ threadId: 'd::s1', online: true, visible: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(control.goal?.turnsUsed).toBe(1);

    const push = (sessionId: string, goal: ThreadGoal | null) =>
      act(async () =>
        emit({
          type: 'remote-push',
          data: {
            deviceId: 'd',
            channel: 'maker:goal:status-changed',
            payload: { sessionId, goal },
          },
        }),
      );
    await push('s2', { ...GOAL, turnsUsed: 9 });
    expect(control.goal?.turnsUsed).toBe(1);
    await push('s1', { ...GOAL, turnsUsed: 2 });
    expect(control.goal?.turnsUsed).toBe(2);
    await push('s1', null);
    expect(control).toMatchObject({ supported: true, goal: null });

    await render({ threadId: 'd::s2', online: true, visible: true });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('waits for a hidden page to come back before reading', async () => {
    const read = vi.spyOn(api, 'getThreadGoal').mockResolvedValue({ supported: true, goal: GOAL });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await render({ threadId: 'd::s1', online: true, visible: true });
    expect(read).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('usePlanMode', () => {
  let control: PlanModeControl;
  function Probe({ planModeEnabled }: { planModeEnabled: boolean }) {
    control = usePlanMode({
      thread: { id: 'd::s1', planModeEnabled },
      available: true,
      shortcut: 'Alt+P',
      shortcutActive: true,
      onError: () => undefined,
    });
    return null;
  }
  const render = (planModeEnabled: boolean) =>
    act(async () => root.render(<Probe planModeEnabled={planModeEnabled} />));

  it('marks one send as a plan, then leaves plan mode', async () => {
    const set = vi.spyOn(api, 'setThreadPlanMode').mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue(undefined);
    await render(false);
    await act(async () => control.withPlanMode(send)('before', 'send'));
    expect(send).toHaveBeenLastCalledWith('before', 'send', undefined, undefined);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'π', code: 'KeyP', altKey: true }));
    });
    expect(set).toHaveBeenLastCalledWith('d::s1', true);
    expect(control.enabled).toBe(true);

    await act(async () => control.withPlanMode(send)('plan it', 'enqueue'));
    expect(send).toHaveBeenLastCalledWith('plan it', 'enqueue', undefined, { planMode: true });
    expect(set).toHaveBeenLastCalledWith('d::s1', false);
    expect(control.enabled).toBe(false);
  });

  it('stays on when the send fails', async () => {
    vi.spyOn(api, 'setThreadPlanMode').mockResolvedValue(undefined);
    await render(true);
    await act(async () => {
      await control
        .withPlanMode(async () => {
          throw new Error('offline');
        })('plan it', 'send')
        .catch(() => undefined);
    });
    expect(control.enabled).toBe(true);
  });
});
