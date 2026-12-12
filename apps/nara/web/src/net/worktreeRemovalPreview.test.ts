import { describe, expect, it, vi } from 'vitest';
import {
  createEndpointInvoker,
  HOST_ENDPOINTS,
  parseWorktreeRemovalPreview,
  type EndpointHost,
  type EndpointTimeoutTable,
} from './endpoints';

const TIMEOUTS: EndpointTimeoutTable = {
  runnerInvoke: 5_000,
  listSchedules: 5_000,
  discoverSso: 5_000,
  orcaWorkerArchiveRpc: 5_000,
  orcaWorkerArchiveInvoke: 5_000,
  remoteDesktopRpc: 5_000,
  mcpAppsOpenRpc: 15_000,
};

function makeHost(invoke: EndpointHost['controller']['invoke']): EndpointHost {
  return {
    controller: { invoke },
    runOrProxy: (_method, _args, localFn) => localFn(),
  } as unknown as EndpointHost;
}

describe('parseWorktreeRemovalPreview', () => {
  it('inspects state before dirty and unmerged fields', () => {
    expect(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, state: 'timed-out' }),
    ).toBe('timed-out');
    expect(
      parseWorktreeRemovalPreview({
        hasWorktree: true,
        dirty: true,
        unmerged: true,
        canDiscardChanges: true,
        state: 'timed-out',
      }),
    ).toBe('timed-out');
    expect(
      parseWorktreeRemovalPreview({
        hasWorktree: true,
        dirty: true,
        canDiscardChanges: true,
        state: 'check-failed',
      }),
    ).toBe('unknown');
    expect(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, state: 'git-operation' }),
    ).toBe('git-operation');
    expect(
      parseWorktreeRemovalPreview({
        hasWorktree: true,
        dirty: true,
        canDiscardChanges: true,
        state: 'git-operation',
      }),
    ).toBe('git-operation-discardable');
    expect(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, state: 'dirty' }),
    ).toBe('dirty');
    expect(
      parseWorktreeRemovalPreview({
        hasWorktree: true,
        dirty: true,
        canDiscardChanges: true,
        state: 'dirty',
      }),
    ).toBe('dirty-discardable');
    expect(
      parseWorktreeRemovalPreview({
        hasWorktree: true,
        dirty: false,
        state: 'clean',
        orphanRebaseHead: true,
      }),
    ).toBe('clean');
  });

  it('preserves legacy host previews that omit state', () => {
    expect(parseWorktreeRemovalPreview({ hasWorktree: false, dirty: false })).toBe('clean');
    expect(parseWorktreeRemovalPreview({ hasWorktree: false })).toBe('clean');
    expect(parseWorktreeRemovalPreview({ hasWorktree: true, dirty: false })).toBe('clean');
    expect(parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true })).toBe('dirty');
    expect(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, canDiscardChanges: true }),
    ).toBe('dirty-discardable');
    expect(
      parseWorktreeRemovalPreview({ hasWorktree: true, dirty: true, unmerged: true }),
    ).toBe('unmerged');
    expect(
      parseWorktreeRemovalPreview({
        hasWorktree: true,
        dirty: true,
        unmerged: true,
        canDiscardChanges: true,
      }),
    ).toBe('unmerged-discardable');
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['primitive', 'clean'],
    ['empty object', {}],
    ['missing dirty', { hasWorktree: true }],
    ['partial clean missing dirty', { hasWorktree: true, state: 'clean' }],
    ['partial timed-out missing dirty', { hasWorktree: true, state: 'timed-out' }],
    ['non-boolean dirty', { hasWorktree: true, dirty: 'false', state: 'clean' }],
    ['contradictory clean with dirty true', { hasWorktree: true, dirty: true, state: 'clean' }],
    ['unrecognized clean state', { hasWorktree: true, dirty: false, state: 'future-state' }],
    ['unrecognized dirty state', { hasWorktree: true, dirty: true, state: 'future-state' }],
  ])('fails closed to unknown when preview is %s', (_label, malformed) => {
    expect(parseWorktreeRemovalPreview(malformed)).toBe('unknown');
  });

  it('wires endpoint parsing and fallback to unknown on invalid key or RPC failure', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'timed-out' })
      .mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'check-failed' })
      .mockRejectedValueOnce(new Error('CHANNEL_NOT_ALLOWED'));
    const host = makeHost(invoke as EndpointHost['controller']['invoke']);
    const call = createEndpointInvoker(
      'getWorktreeRemovalPreview',
      HOST_ENDPOINTS.getWorktreeRemovalPreview,
      TIMEOUTS,
    );

    await expect(call(host, 'dev-1::s1')).resolves.toBe('timed-out');
    await expect(call(host, 'dev-1::s1')).resolves.toBe('unknown');
    await expect(call(host, 'dev-1::s1')).resolves.toBe('unknown');
    await expect(call(host, 'invalid-key')).resolves.toBe('unknown');
  });
});
