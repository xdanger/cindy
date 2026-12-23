import type { OutboxEntry } from '../outbox';

const SEEDED_KEY = 'nara_demo_outbox_seeded_v1';

export async function seedDemoOutbox(scope: string, now: number): Promise<void> {
  if (sessionStorage.getItem(SEEDED_KEY)) return;
  sessionStorage.setItem(SEEDED_KEY, '1');
  const { listOutbox, putOutboxEntry } = await import('../outbox');
  const seed = (threadId: string, entry: Partial<OutboxEntry> & Pick<OutboxEntry, 'clientId'>) => {
    if (listOutbox(scope, threadId).length > 0) return;
    putOutboxEntry(scope, threadId, {
      state: 'waiting',
      createdAt: now,
      text: '',
      attachments: [],
      deviceId: threadId.split('::')[0]!,
      reason: '',
      ...entry,
    });
  };
  seed('runner-mini::sess-tokens', {
    clientId: 'demo-outbox-waiting',
    text: 'Check the dark palette first, then list the tokens that fail contrast.',
  });
  seed('runner-studio::sess-long', {
    clientId: 'demo-outbox-failed',
    state: 'failed',
    text: 'Add a short summary at the top.',
    reason: 'Device busy',
  });
}
