// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Set<(event: { type: string; data?: unknown }) => void>();
const apiMock = vi.hoisted(() => ({
  listBackgroundCommands: vi.fn(),
  readBackgroundCommandOutput: vi.fn(),
  stopBackgroundCommand: vi.fn(),
  subscribeEvents: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock }));

import { BackgroundCommandsIndicator, placePopoverInPane, withoutAcknowledgedStops } from './BackgroundCommandsIndicator';

const THREAD = 'mac::sess-1';
let container: HTMLDivElement;
let root: Root;

function render(props: Partial<Parameters<typeof BackgroundCommandsIndicator>[0]> = {}) {
  act(() => {
    root.render(
      <BackgroundCommandsIndicator
        threadId={THREAD}
        executorOnline={true}
        messages={[]}
        canStop={true}
        visible={true}
        {...props}
      />,
    );
  });
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const trigger = () => container.querySelector<HTMLButtonElement>('.nara-bgcmd-trigger');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  listeners.clear();
  apiMock.subscribeEvents.mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  apiMock.listBackgroundCommands.mockResolvedValue({
    tasks: [
      { taskId: 'a', taskType: 'local_bash', title: 'Dev server', backgroundCommandKind: 'service' },
      { taskId: 'b', taskType: 'local_bash', title: 'Build' },
    ],
  });
  apiMock.readBackgroundCommandOutput.mockResolvedValue({ ok: true, text: 'one\ntwo\n', ageMs: 0 });
  apiMock.stopBackgroundCommand.mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('BackgroundCommandsIndicator', () => {
  it('stays hidden with no running commands and shows a count when there are some', async () => {
    apiMock.listBackgroundCommands.mockResolvedValueOnce({ tasks: [] });
    render();
    await flush();
    expect(trigger()).toBeNull();
    await flush(15_000);
    expect(trigger()?.textContent).toBe('2');
  });

  it('stays hidden without error on a computer that lacks the channel', async () => {
    apiMock.listBackgroundCommands.mockRejectedValue(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:session-background-tasks:list'));
    render({ threadId: 'old::sess-1' });
    await flush(60_000);
    expect(trigger()).toBeNull();
    expect(apiMock.listBackgroundCommands).toHaveBeenCalledTimes(1);
  });

  it('probes again later so an updated computer shows its commands without reopening the thread', async () => {
    apiMock.listBackgroundCommands.mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:session-background-tasks:list'));
    render({ threadId: 'upgraded::sess-1' });
    await flush();
    expect(trigger()).toBeNull();
    await flush(9 * 60_000);
    expect(apiMock.listBackgroundCommands).toHaveBeenCalledTimes(1);
    await flush(60_000 + 100);
    expect(apiMock.listBackgroundCommands).toHaveBeenCalledTimes(2);
    expect(trigger()?.textContent).toBe('2');
  });

  it('does not poll while the thread view is not visible', async () => {
    render({ visible: false });
    await flush(60_000);
    expect(apiMock.listBackgroundCommands).not.toHaveBeenCalled();
  });

  it('reloads on a task update push for this thread only', async () => {
    render();
    await flush();
    expect(apiMock.listBackgroundCommands).toHaveBeenCalledTimes(1);
    const push = (sessionId: string) =>
      act(() => {
        for (const listener of listeners) {
          listener({
            type: 'remote-push',
            data: { deviceId: 'mac', channel: 'maker:event', payload: { sessionId, event: { type: 'agent_task_update' } } },
          });
        }
      });
    push('other');
    await flush(1_000);
    expect(apiMock.listBackgroundCommands).toHaveBeenCalledTimes(1);
    push('sess-1');
    await flush(1_000);
    expect(apiMock.listBackgroundCommands).toHaveBeenCalledTimes(2);
  });

  it('reads output once on open, polls only the expanded row, and stops when closed', async () => {
    render();
    await flush();
    expect(apiMock.readBackgroundCommandOutput).not.toHaveBeenCalled();
    act(() => trigger()!.click());
    await flush();
    expect(apiMock.readBackgroundCommandOutput).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.nara-bgcmd-last')?.textContent).toBe('two');
    await flush(20_000);
    expect(apiMock.readBackgroundCommandOutput).toHaveBeenCalledTimes(2);

    act(() => container.querySelectorAll<HTMLButtonElement>('.nara-bgcmd-row-title')[1]!.click());
    await flush(8_000);
    const expandedReads = apiMock.readBackgroundCommandOutput.mock.calls.filter(([, id]) => id === 'b').length;
    expect(expandedReads).toBeGreaterThanOrEqual(3);
    expect(container.querySelector('.nara-bgcmd-output')?.textContent).toBe('one\ntwo');

    act(() => trigger()!.click());
    const before = apiMock.readBackgroundCommandOutput.mock.calls.length;
    await flush(20_000);
    expect(apiMock.readBackgroundCommandOutput.mock.calls.length).toBe(before);
  });

  it('removes a stopped row and shows localized copy when stopping fails', async () => {
    apiMock.stopBackgroundCommand
      .mockRejectedValueOnce(Object.assign(new Error('host said something raw'), { code: 'INVOKE_TIMEOUT' }))
      .mockResolvedValueOnce(undefined);
    render({ threadId: 'mac::stop-once' });
    await flush();
    act(() => trigger()!.click());
    await flush();
    const stopFirst = () => container.querySelector<HTMLButtonElement>('.nara-bgcmd-stop')!;
    act(() => stopFirst().click());
    expect(container.querySelector('.nara-bgcmd-row.is-stopping')).not.toBeNull();
    await flush();
    const error = container.querySelector('.nara-bgcmd-error')?.textContent ?? '';
    expect(error).not.toContain('host said something raw');
    expect(error).toContain('confirmed');
    act(() => stopFirst().click());
    await flush();
    expect(apiMock.stopBackgroundCommand).toHaveBeenLastCalledWith('mac::stop-once', 'a');
    expect(container.querySelectorAll('.nara-bgcmd-row')).toHaveLength(1);
  });

  it('does not poll for engines that never report background commands', async () => {
    render({ agentKind: 'codex' });
    await flush(60_000);
    expect(apiMock.listBackgroundCommands).not.toHaveBeenCalled();
  });

  it('stops presenting old output as current once reads fail', async () => {
    render();
    await flush();
    act(() => trigger()!.click());
    await flush();
    act(() => container.querySelectorAll<HTMLButtonElement>('.nara-bgcmd-row-title')[0]!.click());
    await flush();
    expect(container.querySelector('.nara-bgcmd-output')).not.toBeNull();
    apiMock.readBackgroundCommandOutput.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] slow'));
    await flush(4_000);
    expect(container.querySelector('.nara-bgcmd-output')).toBeNull();
    expect(container.querySelector('.nara-bgcmd-note')?.textContent).toContain("Can't read");
  });

  it('keeps a pending stop across closing and reopening the popover', async () => {
    let reject: (err: unknown) => void = () => {};
    apiMock.stopBackgroundCommand.mockImplementationOnce(() => new Promise((_, r) => (reject = r)));
    render({ threadId: 'mac::stop-pending' });
    await flush();
    act(() => trigger()!.click());
    await flush();
    act(() => container.querySelector<HTMLButtonElement>('.nara-bgcmd-stop')!.click());
    act(() => trigger()!.click());
    act(() => trigger()!.click());
    await flush();
    act(() => container.querySelector<HTMLButtonElement>('.nara-bgcmd-stop')!.click());
    expect(apiMock.stopBackgroundCommand).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.nara-bgcmd-row.is-stopping')).not.toBeNull();
    act(() => trigger()!.click());
    reject(new Error('[INVALID_PARAMS] raw'));
    await flush();
    act(() => trigger()!.click());
    await flush();
    expect(container.querySelector('.nara-bgcmd-error')?.textContent).toContain("Couldn't stop");
  });

  it('does not read output a computer cannot serve', async () => {
    render({ outputReadable: false });
    await flush();
    act(() => trigger()!.click());
    act(() => container.querySelectorAll<HTMLButtonElement>('.nara-bgcmd-row-title')[0]!.click());
    await flush(20_000);
    expect(apiMock.readBackgroundCommandOutput).not.toHaveBeenCalled();
    expect(container.querySelector('.nara-bgcmd-note')?.textContent).toContain("Can't read");
  });

  it('shows the full command in the expanded row when the task has no title', async () => {
    const longCommand = 'pnpm --filter @cindy/nara exec vitest --watch --reporter verbose transcriptModel threadView';
    apiMock.listBackgroundCommands.mockResolvedValue({
      tasks: [{ taskId: 'x', taskType: 'local_bash', toolUseId: 'tu-x' }],
    });
    render({
      threadId: 'mac::no-title',
      messages: [{ role: 'tool_use', toolUseId: 'tu-x', content: { toolName: 'Bash', input: { command: longCommand } } }],
    });
    await flush();
    act(() => trigger()!.click());
    await flush();
    act(() => container.querySelector<HTMLButtonElement>('.nara-bgcmd-row-title')!.click());
    await flush();
    expect(container.querySelector('.nara-bgcmd-detail .nara-bgcmd-command')?.textContent).toBe(longCommand);
  });

  it('shows the full command alongside a title', async () => {
    apiMock.listBackgroundCommands.mockResolvedValue({
      tasks: [{ taskId: 'y', taskType: 'local_bash', title: 'Watch tests', toolUseId: 'tu-y' }],
    });
    render({
      threadId: 'mac::titled',
      messages: [{ role: 'tool_use', toolUseId: 'tu-y', content: { toolName: 'Bash', input: { command: 'make watch ARGS="-v"' } } }],
    });
    await flush();
    act(() => trigger()!.click());
    await flush();
    act(() => container.querySelector<HTMLButtonElement>('.nara-bgcmd-row-title')!.click());
    await flush();
    expect(container.querySelector('.nara-bgcmd-detail .nara-bgcmd-command')?.textContent).toBe('make watch ARGS="-v"');
  });

  it('offers no stop for a task that moved to another computer', async () => {
    render({ canStop: false });
    await flush();
    act(() => trigger()!.click());
    await flush();
    expect(container.querySelectorAll('.nara-bgcmd-row')).toHaveLength(2);
    expect(container.querySelector('.nara-bgcmd-stop')).toBeNull();
  });
});

describe('placePopoverInPane', () => {
  it('hangs from the trigger when the pane has room and otherwise starts at the pane edge', () => {
    expect(placePopoverInPane({ left: 760, right: 800 }, { left: 320, width: 960 })).toEqual({ width: 380 });
    expect(placePopoverInPane({ left: 474, right: 514 }, { left: 320, width: 480 })).toEqual({
      width: 380,
      right: 'auto',
      left: -146,
    });
    expect(placePopoverInPane({ left: 200, right: 240 }, { left: 0, width: 300 })).toEqual({
      width: 284,
      right: 'auto',
      left: -192,
    });
  });
});

describe('withoutAcknowledgedStops', () => {
  it('hides a stopped command until the list drops it or the wait runs out', () => {
    const listed = [
      { taskId: 'a', service: false },
      { taskId: 'b', service: false },
    ];
    const stopped = new Map([['t\na', 1_000]]);
    expect(withoutAcknowledgedStops(listed, stopped, 500, 't').map((c) => c.taskId)).toEqual(['b']);
    expect(stopped.has('t\na')).toBe(true);
    expect(withoutAcknowledgedStops([listed[1]!], stopped, 600, 't').map((c) => c.taskId)).toEqual(['b']);
    expect(stopped.size).toBe(0);
    stopped.set('t\na', 1_000);
    expect(withoutAcknowledgedStops(listed, stopped, 1_000, 't').map((c) => c.taskId)).toEqual(['a', 'b']);
    expect(stopped.size).toBe(0);
  });
});
