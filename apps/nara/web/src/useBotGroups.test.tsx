// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
} from '@cindy/maker-shared/botGroupChat';
import type { RemoteCollectionListResponse } from '@cindy/device-link';
import { api } from './api';
import { diagnosticsReporter } from './diagnosticsReporter';
import { I18nProvider } from './i18n';
import type { RunnerDevice } from './types';
import { useBotGroups, type UseBotGroupsResult } from './useBotGroups';

type Listener = Parameters<typeof api.subscribeEvents>[0];

const runner = (deviceId: string, online = true): RunnerDevice => ({
  deviceId,
  name: deviceId,
  platform: 'darwin',
  online,
  remoteControlEnabled: true,
  linked: true,
  rttMs: 1,
});
const listed = (deviceId: string): RemoteCollectionListResponse => ({
  collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
  revision: '1',
  items: [
    {
      ref: {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        kind: BOT_GROUP_REMOTE_RESOURCE_KIND,
        id: `group-${deviceId}`,
      },
      display: { title: deviceId },
      links: [],
      revision: '1',
    },
  ],
});
const failure = () => Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] no reply'));

let root: Root;
let mounted: boolean;
let result: UseBotGroupsResult;
let listeners: Set<Listener>;
let hidden: boolean;
const list = vi.fn<(deviceId: string) => Promise<RemoteCollectionListResponse>>();

function Probe(props: Parameters<typeof useBotGroups>[0]) {
  result = useBotGroups(props);
  return null;
}

async function render(
  runners: RunnerDevice[] = [runner('a')],
  accountScope: string | null = 'account-1',
) {
  await act(async () => {
    root.render(
      <I18nProvider>
        <Probe authenticated={accountScope !== null} accountScope={accountScope} runners={runners} />
      </I18nProvider>,
    );
  });
}
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const calls = (deviceId = 'a') => list.mock.calls.filter(([id]) => id === deviceId).length;
const groupIds = () => result.groups.map(({ id }) => id).sort();
const changed = async (deviceId = 'a') => {
  act(() => {
    for (const listener of listeners) {
      listener({
        type: 'remote-resources-changed',
        data: { deviceId, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
      } as Parameters<Listener>[0]);
    }
  });
  await advance(150);
};
const setHidden = async (next: boolean) => {
  hidden = next;
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
};
const unmount = () => {
  if (mounted) act(() => root.unmount());
  mounted = false;
};

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  localStorage.clear();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
    hidden ? 'hidden' : 'visible',
  );
  listeners = new Set();
  vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  vi.spyOn(api, 'retainBotGroupView').mockReturnValue(() => undefined);
  list.mockReset().mockImplementation(failure);
  vi.spyOn(api, 'remoteResourceList').mockImplementation((deviceId) => list(deviceId));
  root = createRoot(document.createElement('div'));
  mounted = true;
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('retries only the device that failed and stops once it answers', async () => {
  list.mockImplementation((id) => (id === 'a' ? failure() : Promise.resolve(listed(id))));
  await render([runner('a'), runner('b')]);
  expect(groupIds()).toEqual(['group-b']);
  await advance(4_999);
  expect(calls()).toBe(1);
  list.mockImplementation(async (id) => listed(id));
  await advance(1);
  expect(groupIds()).toEqual(['group-a', 'group-b']);
  await advance(600_000);
  expect([calls('a'), calls('b')]).toEqual([2, 1]);
});

it('does not wait for a slow device before retrying another', async () => {
  list.mockImplementation((id) => (id === 'a' ? failure() : new Promise(() => undefined)));
  await render([runner('a'), runner('b')]);
  list.mockImplementation(async (id) => listed(id));
  await advance(5_000);
  expect([calls('a'), calls('b')]).toEqual([2, 1]);
  expect(groupIds()).toEqual(['group-a']);
});

it('gives up after two retries until a change starts over', async () => {
  await render();
  await advance(5_000);
  expect(calls()).toBe(2);
  await advance(9_999);
  expect(calls()).toBe(2);
  await advance(1);
  expect(calls()).toBe(3);
  await advance(600_000);
  expect(calls()).toBe(3);
  await changed();
  expect(calls()).toBe(4);
  await advance(600_000);
  expect(calls()).toBe(6);
});

it('logs each exhausted budget once per device without private details', async () => {
  const record = vi.spyOn(diagnosticsReporter, 'record').mockImplementation(() => undefined);
  list.mockImplementation((id) =>
    id === 'b' ? Promise.resolve(listed(id)) : Promise.reject(new Error('timeout reading "Secret plans" group-42')),
  );
  await render([runner('a'), runner('b')]);
  await advance(14_999);
  expect(record).not.toHaveBeenCalled();
  await advance(600_000);
  expect(record).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith({
    level: 'warn',
    category: 'sync-error',
    code: 'BOT_GROUP_LIST_RETRY_EXHAUSTED',
    message: 'Group list retries exhausted',
    runnerId: 'a',
    meta: { attempts: 2, errorCode: 'SYNC_TIMEOUT' },
  });
  await changed();
  await advance(600_000);
  expect(record).toHaveBeenCalledTimes(2);
});

it('does not retry a device without group support', async () => {
  list.mockImplementation(() => Promise.reject(new Error('CHANNEL_NOT_ALLOWED')));
  await render();
  await advance(600_000);
  expect(calls()).toBe(1);
});

it('drops the pending retry when a newer read succeeds', async () => {
  await render();
  await advance(3_000);
  list.mockImplementation(async (id) => listed(id));
  await changed();
  await advance(600_000);
  expect(calls()).toBe(2);
});

it('ignores a late failure of a read that was replaced', async () => {
  let fail!: (error: Error) => void;
  list.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  list.mockImplementation(async (id) => listed(id));
  await render();
  await changed();
  await act(async () => fail(new Error('timeout')));
  await advance(600_000);
  expect(calls()).toBe(2);
  expect(groupIds()).toEqual(['group-a']);
});

it('waits while the page is hidden and reads again when it is shown', async () => {
  await render();
  await setHidden(true);
  await advance(600_000);
  expect(calls()).toBe(1);
  await setHidden(false);
  expect(calls()).toBe(2);
  await advance(5_000);
  expect(calls()).toBe(3);
});

it('waits while the device is offline and reads again when it returns', async () => {
  await render();
  await render([runner('a', false)]);
  await advance(600_000);
  expect(calls()).toBe(1);
  await render();
  expect(calls()).toBe(2);
  await advance(5_000);
  expect(calls()).toBe(3);
});

it.each([
  ['signing out', () => render([runner('a')], null), 1],
  ['switching account', () => render([runner('a')], 'account-2'), 2],
  ['unmounting', async () => unmount(), 1],
])('cancels the retry when %s', async (_name, leave, reads) => {
  await render();
  await advance(3_000);
  list.mockImplementation(async (id) => listed(id));
  await leave();
  await advance(600_000);
  expect(calls()).toBe(reads);
});

it('schedules nothing for a read that fails after unmounting', async () => {
  let fail!: (error: Error) => void;
  list.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
  await render();
  unmount();
  fail(new Error('timeout'));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(calls()).toBe(1);
});

it('cancels a pending coalesced refresh on sign-out and account switch', async () => {
  list.mockImplementation(async (id) => listed(id));
  await render([runner('a')], 'account-1');
  expect(calls('a')).toBe(1);

  act(() => {
    for (const listener of listeners) {
      listener({
        type: 'remote-resources-changed',
        data: { deviceId: 'a', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
      } as Parameters<Listener>[0]);
    }
  });
  await render([runner('a')], null);
  await advance(500);
  expect(calls('a')).toBe(1);

  await render([runner('a')], 'account-1');
  expect(calls('a')).toBe(2);
  act(() => {
    for (const listener of listeners) {
      listener({
        type: 'remote-resources-changed',
        data: { deviceId: 'a', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
      } as Parameters<Listener>[0]);
    }
  });
  await render([runner('a')], 'account-2');
  expect(calls('a')).toBe(3);
  await advance(500);
  expect(calls('a')).toBe(3);
});
