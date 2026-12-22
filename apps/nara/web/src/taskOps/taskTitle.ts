import { formatThreadDisplayTitle, type I18nContextValue } from '../i18n';
import { formatOrcaWorkerName } from '../orcaWorkerName';
import type { UnifiedThread } from '../types';

export function formatTaskTitle(
  thread: UnifiedThread,
  threads: readonly UnifiedThread[],
  t: I18nContextValue['t'],
): string {
  for (const lead of threads) {
    const own = lead.orcaWorkers?.find((worker) => worker.id === thread.id);
    if (own) return formatOrcaWorkerName(own, lead.orcaWorkers!, t);
  }
  if (thread.orcaRole !== 'worker') return formatThreadDisplayTitle(thread.title, t);
  const team = threads.filter(
    (item) =>
      item.orcaRole === 'worker' &&
      item.executorId === thread.executorId &&
      item.orcaLeadSessionId === thread.orcaLeadSessionId,
  );
  return formatOrcaWorkerName(thread, team, t);
}
