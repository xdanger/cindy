import { formatCompactAge } from '../compactTime';
import { useI18n } from '../i18n';
import { useMinuteClock } from '../useMinuteClock';

export function ThreadAge({ at }: { at: number }) {
  const { t } = useI18n();
  const age = formatCompactAge(at, useMinuteClock(), t);
  return age ? <time className="nara-thread-age">{age}</time> : null;
}
