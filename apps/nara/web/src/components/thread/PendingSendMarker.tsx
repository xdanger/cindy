import type { OutboxEntry } from '../../outbox';
import { OutboxMarker } from '../OutboxMarker';
import type { OutboxActions } from './useThreadOutbox';

export function PendingSendMarker({
  entry,
  inFlight = false,
  reason,
  outbox,
}: {
  entry: OutboxEntry;
  inFlight?: boolean;
  reason: string;
  outbox: OutboxActions;
}) {
  return (
    <OutboxMarker
      state={inFlight ? 'sending' : 'waiting'}
      reason={inFlight ? undefined : reason}
      onEdit={() => outbox.edit(entry)}
      onDelete={() => outbox.discard(entry)}
    />
  );
}
