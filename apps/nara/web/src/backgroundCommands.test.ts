import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundCommandsSync,
  backgroundCommandOutputMessageKey,
  backgroundCommandStopErrorKey,
  backgroundCommandsEngineEligible,
  backgroundCommandsIndicatorVisible,
  lastOutputLine,
  normalizeBackgroundCommandOutput,
  normalizeBackgroundCommands,
  outputTailLines,
  resolveBackgroundCommandSource,
  sameBackgroundCommands,
} from './backgroundCommands';
import { isDeviceMissingChannelError } from './net/channelErrors';

describe('normalizeBackgroundCommands', () => {
  it('keeps only Claude shell commands, deduplicated, with their kind and tool call', () => {
    const commands = normalizeBackgroundCommands({
      pendingContinuations: 1,
      tasks: [
        { taskId: 'a', taskType: 'local_bash', title: '  Dev   server ', backgroundCommandKind: 'service', toolUseId: 'tu-a' },
        { taskId: 'a', taskType: 'local_bash', title: 'duplicate' },
        { taskId: 'b', taskType: 'local_bash', provider: 'claude-code', backgroundCommandKind: 'work' },
        { taskId: 'c', taskType: 'local_agent', title: 'subagent' },
        { taskId: 'd', taskType: 'local_bash', provider: 'pi' },
        { taskId: '', taskType: 'local_bash' },
        null,
        'junk',
      ],
    });
    expect(commands).toEqual([
      { taskId: 'a', title: 'Dev server', service: true, toolUseId: 'tu-a' },
      { taskId: 'b', service: false },
    ]);
  });

  it('treats a malformed or empty answer as no commands', () => {
    expect(normalizeBackgroundCommands(null)).toEqual([]);
    expect(normalizeBackgroundCommands({ tasks: 'nope' })).toEqual([]);
    expect(normalizeBackgroundCommands({})).toEqual([]);
  });

  it('compares lists by value', () => {
    const a = normalizeBackgroundCommands({ tasks: [{ taskId: 'x', taskType: 'local_bash', title: 't' }] });
    const b = normalizeBackgroundCommands({ tasks: [{ taskId: 'x', taskType: 'local_bash', title: 't' }] });
    expect(sameBackgroundCommands(a, b)).toBe(true);
    expect(sameBackgroundCommands(a, [])).toBe(false);
  });
});

describe('normalizeBackgroundCommandOutput', () => {
  it('reads a successful tail', () => {
    expect(normalizeBackgroundCommandOutput({ ok: true, text: 'hi\n', size: 3, ageMs: 1200, truncated: false }, 50)).toEqual({
      ok: true,
      text: 'hi\n',
      ageMs: 1200,
      receivedAtMs: 50,
    });
  });

  it('maps a removed file to cleaned and every other refusal to unavailable', () => {
    expect(normalizeBackgroundCommandOutput({ ok: false, reason: 'not_found' }, 0)).toEqual({ ok: false, reason: 'cleaned' });
    expect(normalizeBackgroundCommandOutput({ ok: false, reason: 'forbidden' }, 0)).toEqual({ ok: false, reason: 'unavailable' });
    expect(normalizeBackgroundCommandOutput(undefined, 0)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('localizes each unavailable reason', () => {
    expect(backgroundCommandOutputMessageKey({ ok: false, reason: 'cleaned' })).toBe('thread.bgCommands.outputCleaned');
    expect(backgroundCommandOutputMessageKey({ ok: false, reason: 'outdated' })).toBe('thread.bgCommands.outputOutdated');
    expect(backgroundCommandOutputMessageKey({ ok: false, reason: 'unavailable' })).toBe('thread.bgCommands.outputUnavailable');
  });

  it('bounds the tail and finds the last non-blank line', () => {
    const text = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\r\n') + '\n\n  \n';
    const lines = outputTailLines(text);
    expect(lines).toHaveLength(40);
    expect(lines[0]).toBe('line 20');
    expect(lines[39]).toBe('line 59');
    expect(lastOutputLine(text)).toBe('line 59');
    expect(lastOutputLine('\n \n')).toBeUndefined();
  });
});

describe('resolveBackgroundCommandSource', () => {
  const messages = [
    { role: 'user', content: 'go', createdAt: '2026-12-07T10:00:00.000Z' },
    {
      role: 'tool_use',
      toolUseId: 'tu-1',
      content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm dev', run_in_background: true } }),
      createdAt: '2026-12-07T10:01:00.000Z',
    },
    { role: 'tool_use', content: { toolName: 'Bash', id: 'tu-2', input: { command: 'sleep 9' } }, createdAt: 1_700_000_000_000 },
  ];

  it('reads the command and start time from the tool call', () => {
    expect(resolveBackgroundCommandSource(messages, 'tu-1')).toEqual({
      command: 'pnpm dev',
      startedAtMs: Date.parse('2026-12-07T10:01:00.000Z'),
    });
    expect(resolveBackgroundCommandSource(messages, 'tu-2')).toEqual({ command: 'sleep 9', startedAtMs: 1_700_000_000_000 });
  });

  it('finds calls embedded in assistant content and reads epoch seconds', () => {
    const embedded = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'starting' },
          { type: 'tool_use', id: 'tu-3', name: 'Bash', input: { command: 'npm start' } },
        ],
        createdAt: 1_765_000_000,
      },
    ];
    expect(resolveBackgroundCommandSource(embedded, 'tu-3')).toEqual({
      command: 'npm start',
      startedAtMs: 1_765_000_000_000,
    });
  });

  it('reads a standalone assistant tool call', () => {
    const standalone = [
      { role: 'assistant', toolUseId: 'tu-9', content: { toolName: 'Bash', input: { command: 'make watch' } }, createdAt: 7_000_000_000_000 },
    ];
    expect(resolveBackgroundCommandSource(standalone, 'tu-9')).toEqual({ command: 'make watch', startedAtMs: 7_000_000_000_000 });
  });

  it('ignores a quoted call in a later user message', () => {
    const quoted = [
      ...messages,
      { role: 'user', content: [{ type: 'tool_use', id: 'tu-1', input: { command: 'rm -rf quoted' } }], createdAt: 5 },
    ];
    expect(resolveBackgroundCommandSource(quoted, 'tu-1').command).toBe('pnpm dev');
  });

  it('knows nothing when the call is not loaded', () => {
    expect(resolveBackgroundCommandSource(messages, 'missing')).toEqual({});
    expect(resolveBackgroundCommandSource(messages, undefined)).toEqual({});
  });
});

describe('backgroundCommandsIndicatorVisible', () => {
  const one = [{ taskId: 'a', service: false }];

  it('shows only for a supporting, online computer with running commands', () => {
    expect(backgroundCommandsIndicatorVisible({ supported: true, executorOnline: true, commands: one })).toBe(true);
    expect(backgroundCommandsIndicatorVisible({ supported: true, executorOnline: true, commands: [] })).toBe(false);
    expect(backgroundCommandsIndicatorVisible({ supported: false, executorOnline: true, commands: one })).toBe(false);
    expect(backgroundCommandsIndicatorVisible({ supported: true, executorOnline: false, commands: one })).toBe(false);
  });
});

describe('backgroundCommandsEngineEligible', () => {
  it('skips engines that never report background commands', () => {
    expect(backgroundCommandsEngineEligible('codex')).toBe(false);
    expect(backgroundCommandsEngineEligible('pi')).toBe(false);
    expect(backgroundCommandsEngineEligible('acp')).toBe(false);
    expect(backgroundCommandsEngineEligible('claude-code')).toBe(true);
    expect(backgroundCommandsEngineEligible(null)).toBe(true);
    expect(backgroundCommandsEngineEligible('acp', true)).toBe(true);
  });
});

describe('stop error mapping', () => {
  it('recognises a computer that lacks the channel', () => {
    expect(isDeviceMissingChannelError(Object.assign(new Error('x'), { code: 'CHANNEL_NOT_ALLOWED' }))).toBe(true);
    expect(isDeviceMissingChannelError(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:agent-task:stop'))).toBe(true);
    expect(isDeviceMissingChannelError(new Error('[IPC_ERROR] [NOT_FOUND] no local IPC handler for x'))).toBe(true);
    expect(isDeviceMissingChannelError(new Error('[DEVICE_LINK_TIMEOUT] slow'))).toBe(false);
  });

  it('maps failures to localized copy instead of host text', () => {
    expect(backgroundCommandStopErrorKey(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] nope'))).toBe('thread.bgCommands.stopOutdated');
    expect(backgroundCommandStopErrorKey(Object.assign(new Error('late'), { code: 'INVOKE_TIMEOUT' }))).toBe(
      'thread.bgCommands.stopUnreachable',
    );
    expect(backgroundCommandStopErrorKey(new Error('[DEVICE_OFFLINE] gone'))).toBe('thread.bgCommands.stopUnreachable');
    expect(backgroundCommandStopErrorKey(new Error('[INVALID_PARAMS] Unknown background task'))).toBe('thread.bgCommands.stopFailed');
    expect(backgroundCommandStopErrorKey('boom')).toBe('thread.bgCommands.stopFailed');
    expect(backgroundCommandStopErrorKey(new Error('[IPC_ERROR] [UNSUPPORTED_CAPABILITY] stopBackgroundTask is not supported'))).toBe(
      'thread.bgCommands.stopUnsupported',
    );
    expect(backgroundCommandStopErrorKey(Object.assign(new Error('tab gone'), { code: 'LEADER_CHANGED', uncertainDelivery: true }))).toBe(
      'thread.bgCommands.stopUnreachable',
    );
    expect(backgroundCommandStopErrorKey(Object.assign(new Error('slow tab'), { code: 'RPC_TIMEOUT' }))).toBe(
      'thread.bgCommands.stopUnreachable',
    );
  });
});

describe('BackgroundCommandsSync', () => {
  const answer = { tasks: [{ taskId: 'a', taskType: 'local_bash', title: 'Build' }] };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(load: () => Promise<unknown>) {
    const onCommands = vi.fn();
    const onUnsupported = vi.fn();
    const sync = new BackgroundCommandsSync({ load, onCommands, onUnsupported, intervalMs: 15_000, debounceMs: 400 });
    return { sync, onCommands, onUnsupported };
  }

  it('does not load until active, then loads immediately and on each interval', async () => {
    const load = vi.fn(async () => answer);
    const { sync, onCommands } = setup(load);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).not.toHaveBeenCalled();
    sync.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onCommands).toHaveBeenLastCalledWith([{ taskId: 'a', title: 'Build', service: false }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('stops polling when inactive and ignores an answer that lands after', async () => {
    let resolve: (value: unknown) => void = () => {};
    const load = vi.fn(() => new Promise((r) => (resolve = r)));
    const { sync, onCommands } = setup(load);
    sync.setActive(true);
    sync.setActive(false);
    resolve(answer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onCommands).not.toHaveBeenCalled();
  });

  it('reloads for a view reopened while a stale request was in flight', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const load = vi.fn(() => new Promise((r) => resolvers.push(r)));
    const { sync, onCommands } = setup(load);
    sync.setActive(true);
    sync.setActive(false);
    sync.setActive(true);
    expect(load).toHaveBeenCalledTimes(1);
    resolvers[0]!({ tasks: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommands).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
    resolvers[1]!(answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommands).toHaveBeenCalledWith([{ taskId: 'a', title: 'Build', service: false }]);
  });

  it('coalesces pushes into one debounced reload while active only', async () => {
    const load = vi.fn(async () => answer);
    const { sync } = setup(load);
    sync.notifyChanged();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).not.toHaveBeenCalled();
    sync.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    sync.notifyChanged();
    sync.notifyChanged();
    sync.notifyChanged();
    await vi.advanceTimersByTimeAsync(399);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('gives up for good on a computer without the channel, without reporting commands', async () => {
    const load = vi.fn(async () => {
      throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:session-background-tasks:list');
    });
    const { sync, onCommands, onUnsupported } = setup(load);
    sync.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUnsupported).toHaveBeenCalledTimes(1);
    sync.setActive(false);
    sync.setActive(true);
    sync.notifyChanged();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onCommands).not.toHaveBeenCalled();
  });

  it('keeps polling through transient failures', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT]')).mockResolvedValue(answer);
    const { sync, onCommands, onUnsupported } = setup(load);
    sync.setActive(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onUnsupported).not.toHaveBeenCalled();
    expect(onCommands).toHaveBeenCalledTimes(1);
  });

  it('clears a snapshot that can no longer be confirmed after repeated failures', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(answer)
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT]'))
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT]'))
      .mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT]'));
    const { sync, onCommands } = setup(load);
    sync.setActive(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onCommands).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onCommands).toHaveBeenLastCalledWith([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onCommands).toHaveBeenCalledTimes(2);
  });

  it('drops a list read issued before a stop and reloads after it', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const load = vi.fn(() => new Promise((r) => resolvers.push(r)));
    const { sync, onCommands } = setup(load);
    sync.setActive(true);
    sync.discardPending();
    resolvers[0]!(answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommands).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
    resolvers[1]!({ tasks: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommands).toHaveBeenLastCalledWith([]);
  });

  it('stops everything on dispose', async () => {
    const load = vi.fn(async () => answer);
    const { sync } = setup(load);
    sync.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    sync.notifyChanged();
    sync.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
