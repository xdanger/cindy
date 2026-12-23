import { describe, expect, it, vi } from 'vitest';
import {
  createEndpointInvoker,
  HOST_ENDPOINTS,
  type EndpointHost,
  type EndpointSpec,
  type EndpointTimeoutTable,
} from './endpoints';

const reader = createEndpointInvoker(
  'getScheduleWriteSupport',
  HOST_ENDPOINTS.getScheduleWriteSupport as EndpointSpec,
  { runnerInvoke: 5_000 } as EndpointTimeoutTable,
);

function askHost(answer: (agent: string) => unknown) {
  const asked: string[] = [];
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    expect(channel).toBe('maker:get-capabilities');
    asked.push(String(args[0]));
    const reply = answer(String(args[0]));
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const host = {
    controller: { invoke },
    runOrProxy: (_method: string, _args: unknown, localFn: () => Promise<unknown>) => localFn(),
  } as unknown as EndpointHost;
  return { asked, result: reader(host, 'dev-1') };
}

const missing = (agent: string) =>
  new Error(`[MAKER_NOT_FOUND] Agent '${agent}' is not registered (available: none)`);

describe('getScheduleWriteSupport', () => {
  it.each([
    ['claude-code', ['claude-code']],
    ['codex', ['claude-code', 'codex']],
    ['pi', ['claude-code', 'codex', 'pi']],
  ])('finds the capabilities on a host that has %s', async (installed, expected) => {
    const { asked, result } = askHost((agent) =>
      agent === installed ? { supportsScheduleModelSelection: true } : missing(agent),
    );
    await expect(result).resolves.toMatchObject({ modelSelection: true });
    expect(asked).toEqual(expected);
  });

  it('surfaces any other failure without asking further', async () => {
    const offline = new Error('[DEVICE_OFFLINE] Device is offline');
    const { asked, result } = askHost((agent) => (agent === 'claude-code' ? missing(agent) : offline));
    await expect(result).rejects.toBe(offline);
    expect(asked).toEqual(['claude-code', 'codex']);
  });

  it('fails when the host has no built-in agent', async () => {
    await expect(askHost(missing).result).rejects.toThrow("Agent 'pi' is not registered");
  });
});
