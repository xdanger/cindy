import { useI18n } from '../i18n';

/**
 * A failed project action. The runtime words what it can explain; a device answering in bare
 * codes gets a plain line, with the code kept on hover for a bug report.
 */
export function ProjectError({ message }: { message: string }) {
  const { t } = useI18n();
  const coded = message.startsWith('[');
  return (
    <div className="nara-action-modal-err" role="alert" title={coded ? message : undefined}>
      {coded ? t('projects.actionFailed') : message}
    </div>
  );
}
