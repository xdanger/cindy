import { expect, it, vi } from 'vitest';
import type { OutboxEntry } from './outbox';
import { groupOutboxRoute } from './groupOutbox';

const entry = (overrides: Partial<OutboxEntry>): OutboxEntry => ({
  clientId: 'c', state: 'waiting', createdAt: 1, text: 'hi', attachments: [], deviceId: 'host-b', reason: '',
  ...overrides,
});

it('keeps a message that may already be on one host with that host', () => {
  const online = new Set(['host-a', 'host-b']);
  const deviceFor = vi.fn((boundId: string | null) =>
    [boundId, 'host-a', 'host-b'].find((id) => id && online.has(id)) ?? null,
  );
  const route = groupOutboxRoute({ scope: 's', groupId: 'g', deviceFor, locale: () => 'en' });
  expect(route.ready(entry({ uncertain: true }))).toBe(true);
  expect(deviceFor).toHaveBeenLastCalledWith('host-b');
  online.delete('host-b');
  expect(route.ready(entry({ uncertain: true }))).toBe(false);
  expect(route.ready(entry({}))).toBe(true);
});
