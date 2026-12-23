import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';

export function WorkspaceNotice({
  icon,
  children,
  onRetry,
}: {
  icon?: ReactNode;
  children: ReactNode;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="nara-ws-notice" role="status">
      {icon && (
        <span className="nara-ws-notice-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{children}</span>
      {onRetry && (
        <button type="button" className="nara-ws-retry" onClick={onRetry}>
          {t('thread.activity.retry')}
        </button>
      )}
    </div>
  );
}

export function WorkspaceLoading({ label }: { label: string }) {
  return (
    <div className="nara-ws-loading" role="status" aria-label={label}>
      {[72, 54, 64].map((width) => (
        <span key={width} style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}
