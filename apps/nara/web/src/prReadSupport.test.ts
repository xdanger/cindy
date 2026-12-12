import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';

const { runtimeListeners } = vi.hoisted(() => ({
  runtimeListeners: new Set<(event: { type: string; data: unknown }) => void>(),
}));

vi.mock('./api', () => ({
  api: {
    subscribeEvents: (listener: (event: { type: string; data: unknown }) => void) => {
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    },
  },
}));

import {
  devicePrReadLinkEpoch,
  isDevicePrReadUnsupported,
  noteDevicePrReadFailure,
  observePrReadRuntimeEvent,
  onPrReadSupportReset,
} from './prReadSupport';
import { PR_REFS_LIST_ALL_LIMIT } from './prStatus';
import {
  MAX_UNSUPPORTED_THREADS_PER_PEER,
  clearThreadPrStatusCache,
  setDevicePrStatusUnsupportedObservation,
} from './threadPrStatusCache';
import { createRuntimeState, type BrowserRuntimeContext } from './net/runtime/context';
import {
  PREWARM_PR_REFS_TTL_MS,
  clearDevicePrRefsPrewarm,
  getThreadPrStatus,
  prewarmPrRefsForDevice,
} from './net/runtime/projects';
import { createRuntimeError } from './net/runtime/helpers';
import type { RunnerDevice } from './types';

function makeRef(sessionId: string, prNumber: number, provider: 'github' | 'gitlab' = 'github'): SessionPrRef {
  const host = provider === 'gitlab' ? 'gitlab.com' : 'github.com';
  return {
    id: `${sessionId}-${provider}-${prNumber}`,
    sessionId,
    provider,
    host,
    owner: 'acme',
    repo: 'app',
    prNumber,
    url:
      provider === 'gitlab'
        ? `https://gitlab.com/acme/app/-/merge_requests/${prNumber}`
        : `https://github.com/acme/app/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber * 10,
  };
}

function makeOkStatus(prNumber: number, provider: 'github' | 'gitlab' = 'github'): PrStatusResult {
  const host = provider === 'gitlab' ? 'gitlab.com' : 'github.com';
  return {
    ok: true,
    provider,
    host,
    owner: 'acme',
    repo: 'app',
    prNumber,
    status: 'open',
    title: `Request ${prNumber}`,
    htmlUrl:
      provider === 'gitlab'
        ? `https://gitlab.com/acme/app/-/merge_requests/${prNumber}`
        : `https://github.com/acme/app/pull/${prNumber}`,
    branch: 'feat/test',
    unresolvedCount: 0,
  };
}

function makeRunner(deviceId: string, patch: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId,
    name: deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.1.174',
    lastSeenAt: 1,
    transport: 'device-link',
    path: null,
    rttMs: 10,
    linked: true,
    isSelf: false,
    ...patch,
  };
}

function makeRuntime(options: {
  runners?: RunnerDevice[];
  follower?: boolean;
  invoke?: (
    deviceId: string,
    channel: string,
    args?: unknown[],
    opts?: { preSend?: () => void },
  ) => Promise<unknown>;
} = {}) {
  const invoke = vi.fn(options.invoke ?? (async () => []));
  let follower = options.follower ?? false;
  const base = createRuntimeState({
    facade: {} as BrowserRuntimeContext['facade'],
    auth: {} as BrowserRuntimeContext['auth'],
    controller: { invoke } as unknown as BrowserRuntimeContext['controller'],
    aggregator: {} as BrowserRuntimeContext['aggregator'],
    tabLeader: { getState: () => (follower ? 'follower' : 'leader') } as BrowserRuntimeContext['tabLeader'],
    liveThreads: { dropGenerations: () => [], dropGeneration: () => false } as unknown as BrowserRuntimeContext['liveThreads'],
    localCache: {} as BrowserRuntimeContext['localCache'],
    deviceConfigs: {} as BrowserRuntimeContext['deviceConfigs'],
  });
  base.activeScope = 'global::user-1';
  base.cachedRunners = options.runners ?? [makeRunner('dev-1')];
  const runtime = Object.assign(base, {
    isFollowerProxy: () => follower,
    runOrProxy: async <T,>(_method: string, _args: unknown[], localFn: () => Promise<T>) => localFn(),
    usageInvoke: (signal?: AbortSignal) => (deviceId: string, channel: string, args: unknown[]) => {
      if (signal?.aborted) {
        return Promise.reject(createRuntimeError('Aborted', { name: 'AbortError', code: 'ABORTED' }));
      }
      return invoke(deviceId, channel, args);
    },
  }) as unknown as BrowserRuntimeContext;
  return {
    runtime,
    invoke,
    setFollower(next: boolean) {
      follower = next;
    },
  };
}

function bareRefusal(channel: string) {
  return { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` };
}

describe('prReadSupport', () => {
  beforeEach(() => {
    clearThreadPrStatusCache();
  });

  it('never caches GITHUB_READ_UNSUPPORTED and caches bare CHANNEL_NOT_ALLOWED objects per channel', () => {
    const epoch = devicePrReadLinkEpoch('dev-1');
    expect(
      noteDevicePrReadFailure(
        'dev-1',
        'details',
        new Error('[IPC_ERROR] GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries'),
        epoch,
      ),
    ).toBe(false);
    expect(isDevicePrReadUnsupported('dev-1', 'details')).toBe(false);

    expect(noteDevicePrReadFailure('dev-1', 'list-all', bareRefusal('git-context:pr-refs:list-all'), epoch)).toBe(true);
    expect(isDevicePrReadUnsupported('dev-1', 'list-all')).toBe(true);
    expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(false);

    expect(
      noteDevicePrReadFailure('dev-1', 'status', bareRefusal('git-context:pr-status'), epoch),
    ).toBe(false);
    expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(false);
  });

  it('resets cached refusals on first link-accept, offer or version change, bare link-accept, link-closed, and logout', () => {
    const resets = vi.fn();
    const unsubscribe = onPrReadSupportReset('dev-1::s1', resets);
    try {
      let epoch = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'status', bareRefusal('git-context:pr-refs:list'), epoch);
      expect(
        observePrReadRuntimeEvent({
          type: 'link-accept',
          data: { deviceId: 'dev-1', appVersion: '1.0.0', allowlistHash: 'hash-a', capabilities: ['b', 'a'] },
        }),
      ).toBe(true);
      expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(false);
      expect(resets).toHaveBeenCalledTimes(1);

      epoch = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'status', bareRefusal('git-context:pr-refs:list'), epoch);
      expect(
        observePrReadRuntimeEvent({
          type: 'link-accept',
          data: { deviceId: 'dev-1', appVersion: '1.0.0', allowlistHash: 'hash-a', capabilities: ['a', 'b'] },
        }),
      ).toBe(false);
      expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(true);

      expect(
        observePrReadRuntimeEvent({
          type: 'link-accept',
          data: { deviceId: 'dev-1', appVersion: '1.0.0', allowlistHash: 'hash-b', capabilities: ['a', 'b'] },
        }),
      ).toBe(true);
      expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(false);

      epoch = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'mr-status', bareRefusal('git-context:mr-status'), epoch);
      expect(
        observePrReadRuntimeEvent({
          type: 'link-accept',
          data: { deviceId: 'dev-1', appVersion: '1.0.0', allowlistHash: 'hash-b', capabilities: ['a', 'b', 'c'] },
        }),
      ).toBe(true);
      expect(isDevicePrReadUnsupported('dev-1', 'mr-status')).toBe(false);

      epoch = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'pr-status', bareRefusal('git-context:pr-status'), epoch);
      expect(
        observePrReadRuntimeEvent({
          type: 'presence',
          data: { deviceId: 'dev-1', online: true, remoteControlEnabled: true, becameConnectable: false, appVersion: '1.1.0' },
        }),
      ).toBe(true);
      expect(isDevicePrReadUnsupported('dev-1', 'pr-status')).toBe(false);

      epoch = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'details', bareRefusal('git-context:github-read'), epoch);
      expect(observePrReadRuntimeEvent({ type: 'link-accept', data: { deviceId: 'dev-1' } })).toBe(true);
      expect(isDevicePrReadUnsupported('dev-1', 'details')).toBe(false);

      epoch = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'status', bareRefusal('git-context:pr-refs:list'), epoch);
      expect(observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } })).toBe(true);
      expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(false);

      const beforeLogout = devicePrReadLinkEpoch('dev-1');
      noteDevicePrReadFailure('dev-1', 'list-all', bareRefusal('git-context:pr-refs:list-all'), beforeLogout);
      clearThreadPrStatusCache();
      expect(isDevicePrReadUnsupported('dev-1', 'list-all')).toBe(false);
      expect(noteDevicePrReadFailure('dev-1', 'list-all', bareRefusal('git-context:pr-refs:list-all'), beforeLogout)).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('assigns a fresh eviction epoch so a token captured right before the first eviction is rejected', () => {
    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'peer-0' } });
    const tokenBeforeEviction = devicePrReadLinkEpoch('peer-0');
    for (let i = 1; i <= 256; i += 1) {
      observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: `peer-${i}` } });
    }
    expect(
      noteDevicePrReadFailure('peer-0', 'status', bareRefusal('git-context:pr-refs:list'), tokenBeforeEviction),
    ).toBe(false);
    expect(isDevicePrReadUnsupported('peer-0', 'status')).toBe(false);
  });

  it('bounds unsupported status thread observations per peer with LRU eviction', () => {
    const resets = vi.fn();
    const unsubscribe = onPrReadSupportReset('dev-1::t0', resets);
    try {
      const fillAndTouchFirst = (epoch: string) => {
        for (let i = 0; i < MAX_UNSUPPORTED_THREADS_PER_PEER; i += 1) {
          setDevicePrStatusUnsupportedObservation('dev-1', `dev-1::t${i}`, true, epoch);
        }
        setDevicePrStatusUnsupportedObservation('dev-1', 'dev-1::t0', true, epoch);
        setDevicePrStatusUnsupportedObservation(
          'dev-1',
          `dev-1::t${MAX_UNSUPPORTED_THREADS_PER_PEER}`,
          true,
          epoch,
        );
      };

      const firstEpoch = devicePrReadLinkEpoch('dev-1');
      fillAndTouchFirst(firstEpoch);
      setDevicePrStatusUnsupportedObservation('dev-1', 'dev-1::t0', false, firstEpoch);
      for (let i = 2; i <= MAX_UNSUPPORTED_THREADS_PER_PEER; i += 1) {
        setDevicePrStatusUnsupportedObservation('dev-1', `dev-1::t${i}`, false, firstEpoch);
      }
      observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
      expect(resets).not.toHaveBeenCalled();

      const secondEpoch = devicePrReadLinkEpoch('dev-1');
      fillAndTouchFirst(secondEpoch);
      for (let i = 1; i <= MAX_UNSUPPORTED_THREADS_PER_PEER; i += 1) {
        setDevicePrStatusUnsupportedObservation('dev-1', `dev-1::t${i}`, false, secondEpoch);
      }
      observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
      expect(resets).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});

describe('prewarmPrRefsForDevice and getThreadPrStatus', () => {
  beforeEach(() => {
    clearThreadPrStatusCache();
  });

  it('coalesces batch prewarm once per link epoch and skips the initial per-thread list call', async () => {
    let resolveListAll!: (value: unknown) => void;
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list-all') {
          return new Promise((resolve) => {
            resolveListAll = resolve;
          });
        }
        if (channel === 'git-context:pr-status') {
          return [makeOkStatus(7)];
        }
        if (channel === 'git-context:pr-refs:list') {
          return args?.[0] === 's1' ? [makeRef('s1', 7)] : [];
        }
        return [];
      },
    });

    const firstWarm = prewarmPrRefsForDevice(runtime, 'dev-1');
    const secondWarm = prewarmPrRefsForDevice(runtime, 'dev-1');
    expect(firstWarm).toBe(secondWarm);
    expect(invoke).toHaveBeenCalledTimes(1);

    resolveListAll([makeRef('s1', 7)]);
    expect(await firstWarm).toBe(true);
    const entries = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(entries.map((entry) => entry.ref.prNumber)).toEqual([7]);
    expect(entries[0]?.status?.ok).toBe(true);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession).toBeNull();
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      'git-context:pr-refs:list-all',
      'git-context:pr-status',
    ]);

    expect(await getThreadPrStatus(runtime, 'dev-1::absent')).toEqual([]);
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      'git-context:pr-refs:list-all',
      'git-context:pr-status',
      'git-context:pr-refs:list',
    ]);

    await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      'git-context:pr-refs:list-all',
      'git-context:pr-status',
      'git-context:pr-refs:list',
      'git-context:pr-refs:list',
      'git-context:pr-status',
    ]);

    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list-all')).toHaveLength(1);
  });

  it('does not block opening a thread on an in-flight prewarm and bypasses prewarmed refs for already-read sessions', async () => {
    let resolveListAll!: (value: unknown) => void;
    let directCalls = 0;
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list-all') {
          return new Promise((resolve) => {
            resolveListAll = resolve;
          });
        }
        if (channel === 'git-context:pr-refs:list') {
          if (args?.[0] !== 's1') return [];
          directCalls += 1;
          return directCalls === 1 ? [makeRef('s1', 1)] : [makeRef('s1', 1), makeRef('s1', 2)];
        }
        if (channel === 'git-context:pr-status') {
          const req = args?.[0] as { queries: Array<{ prNumber: number }> };
          return req.queries.map((query) => makeOkStatus(query.prNumber));
        }
        return [];
      },
    });
    const warm = prewarmPrRefsForDevice(runtime, 'dev-1');
    const initial = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(initial.map((entry) => entry.ref.prNumber)).toEqual([1]);

    resolveListAll([makeRef('s1', 1), makeRef('s2', 9)]);
    expect(await warm).toBe(true);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);

    const cueRefresh = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(cueRefresh.map((entry) => entry.ref.prNumber)).toEqual([2, 1]);

    const otherThread = await getThreadPrStatus(runtime, 'dev-1::s2');
    expect(otherThread.map((entry) => entry.ref.prNumber)).toEqual([9]);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list')).toHaveLength(2);
  });

  it('binds prewarm epoch at dispatch via preSend so an initial link-accept does not discard results or refusals', async () => {
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel, _args, opts) => {
        if (channel === 'git-context:pr-refs:list-all') {
          observePrReadRuntimeEvent({
            type: 'link-accept',
            data: { deviceId: 'dev-1', appVersion: '0.1.174', allowlistHash: 'h1', capabilities: [] },
          });
          clearDevicePrRefsPrewarm(runtime, 'dev-1');
          opts?.preSend?.();
          return [makeRef('s1', 15)];
        }
        if (channel === 'git-context:pr-status') return [makeOkStatus(15)];
        return [];
      },
    });
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
    const entries = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(entries.map((entry) => entry.ref.prNumber)).toEqual([15]);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list')).toHaveLength(0);

    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    clearDevicePrRefsPrewarm(runtime, 'dev-1');
    invoke.mockImplementationOnce(async (_deviceId, _channel, _args, opts) => {
      observePrReadRuntimeEvent({
        type: 'link-accept',
        data: { deviceId: 'dev-1', appVersion: '0.1.170', allowlistHash: 'old', capabilities: [] },
      });
      clearDevicePrRefsPrewarm(runtime, 'dev-1');
      opts?.preSend?.();
      throw bareRefusal('git-context:pr-refs:list-all');
    });
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(isDevicePrReadUnsupported('dev-1', 'list-all')).toBe(true);
  });

  it('expires prewarmed refs and drops retained buckets after the freshness TTL without repeating list-all', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const { runtime, invoke } = makeRuntime({
        invoke: async (_deviceId, channel) => {
          if (channel === 'git-context:pr-refs:list-all') return [makeRef('s1', 5)];
          if (channel === 'git-context:pr-refs:list') return [makeRef('s1', 6)];
          if (channel === 'git-context:pr-status') return [makeOkStatus(6)];
          return [];
        },
      });
      expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
      vi.setSystemTime(10_000 + PREWARM_PR_REFS_TTL_MS);
      const entries = await getThreadPrStatus(runtime, 'dev-1::s1');
      expect(entries.map((entry) => entry.ref.prNumber)).toEqual([6]);
      expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession).toBeNull();
      expect(invoke.mock.calls.map((call) => call[1])).toEqual([
        'git-context:pr-refs:list-all',
        'git-context:pr-refs:list',
        'git-context:pr-status',
      ]);
      expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
      expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list-all')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts getThreadPrStatus without invoking pr-status when scope or leadership changes mid-read', async () => {
    let resolveList!: (value: unknown) => void;
    const { runtime, invoke, setFollower } = makeRuntime({
      invoke: async (_deviceId, channel) => {
        if (channel === 'git-context:pr-refs:list') {
          return new Promise((resolve) => {
            resolveList = resolve;
          });
        }
        return [makeOkStatus(1)];
      },
    });
    const pendingScope = getThreadPrStatus(runtime, 'dev-1::s1');
    runtime.scopeGeneration += 1;
    resolveList([makeRef('s1', 1)]);
    await expect(pendingScope).rejects.toMatchObject({ code: 'ABORTED' });

    const pendingLeader = getThreadPrStatus(runtime, 'dev-1::s1');
    runtime.leadershipTerm += 1;
    setFollower(true);
    resolveList([makeRef('s1', 1)]);
    await expect(pendingLeader).rejects.toMatchObject({ code: 'ABORTED' });
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-status')).toHaveLength(0);
  });

  it('rejects getThreadPrStatus when already aborted without consuming the ready prewarmed bucket', async () => {
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel) => {
        if (channel === 'git-context:pr-refs:list-all') return [makeRef('s1', 9)];
        if (channel === 'git-context:pr-status') return [makeOkStatus(9)];
        return [];
      },
    });
    await prewarmPrRefsForDevice(runtime, 'dev-1');
    const controller = new AbortController();
    controller.abort();
    await expect(getThreadPrStatus(runtime, 'dev-1::s1', [], controller.signal)).rejects.toMatchObject({
      code: 'ABORTED',
    });
    const entries = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(entries.map((entry) => entry.ref.prNumber)).toEqual([9]);
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      'git-context:pr-refs:list-all',
      'git-context:pr-status',
    ]);
  });

  it('tracks list-all refusal separately from per-thread pr-refs:list and resets on link-accept', async () => {
    let allowListAll = false;
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel) => {
        if (channel === 'git-context:pr-refs:list-all') {
          if (!allowListAll) throw bareRefusal('git-context:pr-refs:list-all');
          return [makeRef('s1', 11)];
        }
        if (channel === 'git-context:pr-refs:list') return [makeRef('s1', 11)];
        if (channel === 'git-context:pr-status') return [makeOkStatus(11)];
        return [];
      },
    });

    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(isDevicePrReadUnsupported('dev-1', 'list-all')).toBe(true);
    expect(isDevicePrReadUnsupported('dev-1', 'status')).toBe(false);

    const entries = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(entries.map((entry) => entry.ref.prNumber)).toEqual([11]);
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      'git-context:pr-refs:list-all',
      'git-context:pr-refs:list',
      'git-context:pr-status',
    ]);

    allowListAll = true;
    observePrReadRuntimeEvent({
      type: 'link-accept',
      data: { deviceId: 'dev-1', appVersion: '0.1.175', allowlistHash: 'new-hash', capabilities: [] },
    });
    clearDevicePrRefsPrewarm(runtime, 'dev-1');
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list-all')).toHaveLength(2);
  });

  it('ignores null list-all payloads and falls back to per-thread list when list-all hits the row cap', async () => {
    let payload: unknown = null;
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel) => {
        if (channel === 'git-context:pr-refs:list-all') return payload;
        if (channel === 'git-context:pr-refs:list') return [makeRef('s-1', 2)];
        if (channel === 'git-context:pr-status') return [makeOkStatus(2)];
        return [];
      },
    });

    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(isDevicePrReadUnsupported('dev-1', 'list-all')).toBe(false);

    payload = Array.from({ length: PR_REFS_LIST_ALL_LIMIT }, (_, index) => makeRef(`s-${index}`, index + 1));
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list-all')).toHaveLength(2);

    const entries = await getThreadPrStatus(runtime, 'dev-1::s-1');
    expect(entries.map((entry) => entry.ref.prNumber)).toEqual([2]);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-refs:list')).toHaveLength(1);
  });

  it('isolates pr-status and mr-status refusals on mixed threads and avoids locking stale-epoch refusals', async () => {
    let refuseMr = true;
    let refusePr = false;
    const { runtime, invoke } = makeRuntime({
      invoke: async (_deviceId, channel) => {
        if (channel === 'git-context:pr-refs:list') {
          return [makeRef('s1', 7, 'github'), makeRef('s1', 8, 'gitlab')];
        }
        if (channel === 'git-context:pr-status') {
          if (refusePr) throw bareRefusal('git-context:pr-status');
          return [makeOkStatus(7, 'github')];
        }
        if (channel === 'git-context:mr-status') {
          if (refuseMr) throw bareRefusal('git-context:mr-status');
          return [makeOkStatus(8, 'gitlab')];
        }
        return [];
      },
    });

    const first = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(first.find((item) => item.ref.prNumber === 7)?.status?.ok).toBe(true);
    expect(first.find((item) => item.ref.prNumber === 8)?.status).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(isDevicePrReadUnsupported('dev-1', 'mr-status')).toBe(true);
    expect(isDevicePrReadUnsupported('dev-1', 'pr-status')).toBe(false);

    await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:mr-status')).toHaveLength(1);
    expect(invoke.mock.calls.filter((call) => call[1] === 'git-context:pr-status')).toHaveLength(2);

    refusePr = true;
    refuseMr = false;
    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    const second = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(second.find((item) => item.ref.prNumber === 7)?.status).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(second.find((item) => item.ref.prNumber === 8)?.status?.ok).toBe(true);
    expect(isDevicePrReadUnsupported('dev-1', 'pr-status')).toBe(true);
    expect(isDevicePrReadUnsupported('dev-1', 'mr-status')).toBe(false);

    let rejectStaleMr!: (error: unknown) => void;
    let markMrStarted!: () => void;
    const mrStarted = new Promise<void>((resolve) => {
      markMrStarted = resolve;
    });
    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'git-context:pr-refs:list') return [makeRef('s1', 8, 'gitlab')];
      if (channel === 'git-context:mr-status') {
        markMrStarted();
        return new Promise((_resolve, reject) => {
          rejectStaleMr = reject;
        });
      }
      return [];
    });
    const staleRead = getThreadPrStatus(runtime, 'dev-1::s1');
    await mrStarted;
    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    rejectStaleMr(bareRefusal('git-context:mr-status'));
    const staleResult = await staleRead;
    expect(staleResult[0]?.status).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(isDevicePrReadUnsupported('dev-1', 'mr-status')).toBe(false);
  });

  it('discards prewarm results and refusals when offline, stale epoch, superseded scope, or follower', async () => {
    const { runtime, invoke, setFollower } = makeRuntime({
      runners: [makeRunner('dev-1', { online: false })],
    });
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    runtime.cachedRunners = [makeRunner('dev-1')];
    setFollower(true);
    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    setFollower(false);

    let resolveWarm!: (value: unknown) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWarm = resolve;
        }),
    );
    const epochWarm = prewarmPrRefsForDevice(runtime, 'dev-1');
    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    resolveWarm([makeRef('s1', 3)]);
    expect(await epochWarm).toBe(false);
    expect(runtime.prewarmedPrRefs.size).toBe(0);

    let rejectScopeWarm!: (error: unknown) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectScopeWarm = reject;
        }),
    );
    const scopeWarm = prewarmPrRefsForDevice(runtime, 'dev-1');
    runtime.scopeGeneration += 1;
    rejectScopeWarm(bareRefusal('git-context:pr-refs:list-all'));
    expect(await scopeWarm).toBe(false);
    expect(isDevicePrReadUnsupported('dev-1', 'list-all')).toBe(false);

    let resolveOfflineWarm!: (value: unknown) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOfflineWarm = resolve;
        }),
    );
    const offlineWarm = prewarmPrRefsForDevice(runtime, 'dev-1');
    runtime.cachedRunners = [makeRunner('dev-1', { online: false })];
    resolveOfflineWarm([makeRef('s1', 4)]);
    expect(await offlineWarm).toBe(false);
    expect(runtime.prewarmedPrRefs.size).toBe(0);
  });

  it('chunks status reads into batches of 10 and applies skipStatusFor before chunking', async () => {
    const refs = Array.from({ length: 23 }, (_, i) => makeRef('s1', i + 1));
    const batchSizes: number[] = [];
    const { runtime } = makeRuntime({
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list') return refs;
        if (channel === 'git-context:pr-status') {
          const req = (args?.[0] ?? {}) as { queries: Array<{ prNumber: number }> };
          batchSizes.push(req.queries.length);
          return req.queries.slice(0, 10).map((q) => makeOkStatus(q.prNumber));
        }
        return [];
      },
    });

    const full = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(batchSizes).toEqual([10, 10, 3]);
    expect(full).toHaveLength(23);
    expect(full.every((item) => item.status?.ok === true)).toBe(true);

    batchSizes.length = 0;
    const skip = Array.from({ length: 18 }, (_, i) => `github:github.com/acme/app#${i + 1}`);
    const partial = await getThreadPrStatus(runtime, 'dev-1::s1', skip);
    expect(batchSizes).toEqual([5]);
    expect(partial).toHaveLength(23);
    expect(partial.filter((item) => item.status?.ok === true)).toHaveLength(5);
  });

  it('isolates a failed status batch so remaining batches still succeed', async () => {
    const refs = Array.from({ length: 23 }, (_, i) => makeRef('s1', i + 1));
    let callIdx = 0;
    const { runtime } = makeRuntime({
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list') return refs;
        if (channel === 'git-context:pr-status') {
          callIdx += 1;
          if (callIdx === 2) throw new Error('[INVOKE_TIMEOUT] timed out');
          const req = (args?.[0] ?? {}) as { queries: Array<{ prNumber: number }> };
          return req.queries.slice(0, 10).map((q) => makeOkStatus(q.prNumber));
        }
        return [];
      },
    });

    const entries = await getThreadPrStatus(runtime, 'dev-1::s1');
    expect(callIdx).toBe(3);
    expect(entries).toHaveLength(23);
    expect(entries.filter((item) => item.status?.ok === true)).toHaveLength(13);
    expect(
      entries.filter((item) => item.status && !item.status.ok && item.status.reason === 'fetch-failed'),
    ).toHaveLength(10);
  });
});
