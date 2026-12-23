import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import type { ScheduleWriteSupport } from '../../scheduleEditing';
import { readWriteSupport, refreshWriteSupport } from './useAutomationDevice';

const support = (desktopNotification?: boolean): ScheduleWriteSupport => ({
  intervalNullClear: true,
  modelSelection: true,
  preRunHook: true,
  agentDeviceSelection: true,
  ...(desktopNotification === undefined ? {} : { desktopNotification }),
});

afterEach(() => void vi.restoreAllMocks());

describe('what a device supports', () => {
  it('ignores an answer that arrives after a newer one', async () => {
    let answerOld: (value: ScheduleWriteSupport) => void = () => undefined;
    const ask = vi
      .spyOn(api, 'getScheduleWriteSupport')
      .mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)))
      .mockResolvedValueOnce(support(false));
    const old = refreshWriteSupport('late');
    await refreshWriteSupport('late');
    answerOld(support(true));
    await old;
    await expect(readWriteSupport('late')).resolves.toEqual(support(false));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('waits for a refresh under way instead of trusting the last answer', async () => {
    let answer: (value: ScheduleWriteSupport) => void = () => undefined;
    const ask = vi
      .spyOn(api, 'getScheduleWriteSupport')
      .mockResolvedValueOnce(support(true))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await refreshWriteSupport('busy');
    void refreshWriteSupport('busy');
    const read = readWriteSupport('busy');
    answer(support(false));
    await expect(read).resolves.toEqual(support(false));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('keeps the last answer when a refresh fails, and asks again when there is none', async () => {
    const ask = vi.spyOn(api, 'getScheduleWriteSupport').mockResolvedValueOnce(support(false));
    await refreshWriteSupport('flaky');
    ask.mockRejectedValueOnce(new Error('offline'));
    await expect(refreshWriteSupport('flaky')).rejects.toThrow('offline');
    await expect(readWriteSupport('flaky')).resolves.toEqual(support(false));

    ask.mockResolvedValue(support());
    await readWriteSupport('unsaid');
    ask.mockClear();
    await readWriteSupport('unsaid');
    expect(ask).toHaveBeenCalledOnce();
  });
});
