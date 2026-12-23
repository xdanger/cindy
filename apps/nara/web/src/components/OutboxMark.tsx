import { createContext, useContext } from 'react';
import { CircleAlert, MessageSquareDashed } from 'lucide-react';
import { useI18n } from '../i18n';
import type { OutboxCount } from '../outbox';

type UnsentTotal = Pick<OutboxCount, 'waiting' | 'failed'>;

export const OutboxCountsContext = createContext<ReadonlyMap<string, UnsentTotal>>(new Map());

export function sumUnsent(
  counts: ReadonlyMap<string, UnsentTotal>,
  include: (id: string) => boolean = () => true,
): UnsentTotal {
  let waiting = 0;
  let failed = 0;
  for (const [id, count] of counts) {
    if (!include(id)) continue;
    waiting += count.waiting;
    failed += count.failed;
  }
  return { waiting, failed };
}

export function useUnsentLabel(): (total: UnsentTotal | undefined) => string {
  const { t } = useI18n();
  return (total) =>
    [
      total?.failed ? t('outbox.failedCount', { count: total.failed }) : '',
      total?.waiting ? t('outbox.waitingCount', { count: total.waiting }) : '',
    ]
      .filter(Boolean)
      .join(' · ');
}

const markIcon = (total: UnsentTotal) => (total.failed > 0 ? CircleAlert : MessageSquareDashed);
const markTone = (total: UnsentTotal): string => (total.failed > 0 ? 'is-failed' : 'is-waiting');

export function OutboxMark({ ids }: { ids: readonly string[] }) {
  const counts = useContext(OutboxCountsContext);
  const labelOf = useUnsentLabel();
  const total = sumUnsent(counts, (id) => ids.includes(id));
  const label = labelOf(total);
  if (!label) return null;
  const Icon = markIcon(total);
  return (
    <span
      className={`nara-thread-meta-icon nara-outbox-mark ${markTone(total)}`}
      role="img"
      title={label}
      aria-label={label}
    >
      <Icon size={12} strokeWidth={2.1} />
    </span>
  );
}

export function UnsentButton({
  currentId,
  onOpen,
}: {
  currentId: string | null;
  onOpen: (conversationId: string) => void;
}) {
  const counts = useContext(OutboxCountsContext);
  const labelOf = useUnsentLabel();
  const total = sumUnsent(counts);
  const label = labelOf(total);
  if (!label) return null;
  const Icon = markIcon(total);
  const ids = [...counts]
    .filter(([, count]) => count.waiting + count.failed > 0)
    .sort(([, a], [, b]) => Number(b.failed > 0) - Number(a.failed > 0))
    .map(([id]) => id);
  return (
    <button
      type="button"
      className={`nara-status-btn nara-outbox-mark ${markTone(total)}`}
      title={label}
      aria-label={label}
      onClick={() => onOpen(ids[(ids.indexOf(currentId ?? '') + 1) % ids.length]!)}
    >
      <Icon size={12} strokeWidth={2.1} aria-hidden="true" />
      <span className="nara-status-count">{total.waiting + total.failed}</span>
    </button>
  );
}
