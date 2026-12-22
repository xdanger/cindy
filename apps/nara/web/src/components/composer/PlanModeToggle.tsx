import { ListChecks } from 'lucide-react';
import { useI18n } from '../../i18n';

export function PlanModeToggle({
  enabled,
  disabled = false,
  shortcut = null,
  onToggle,
}: {
  enabled: boolean;
  disabled?: boolean;
  shortcut?: string | null;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const action = t(enabled ? 'composerMode.planExit' : 'composerMode.plan');
  return (
    <button
      type="button"
      className={`nara-attach-btn nara-plan-toggle ${enabled ? 'is-on' : ''}`}
      disabled={disabled}
      aria-pressed={enabled}
      aria-label={t('composerMode.plan')}
      title={shortcut ? `${action} (${shortcut})` : action}
      onClick={onToggle}
    >
      <ListChecks size={15} />
    </button>
  );
}
