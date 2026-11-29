import { SquarePen, Server } from 'lucide-react';
import { useI18n } from '../i18n';

export function HomeView({
  onlineRunnerCount,
  newThreadShortcut,
  onNewThread,
  onOpenRunners,
}: {
  onlineRunnerCount: number;
  newThreadShortcut: string;
  onNewThread: () => void;
  onOpenRunners: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="nara-home">
      <div className="nara-home-actions">
        <button
          type="button"
          className="nara-pill-cta"
          onClick={onNewThread}
          disabled={onlineRunnerCount === 0}
          title={
            onlineRunnerCount === 0
              ? t('threads.noOnlineDevices')
              : t('threads.newThread', { shortcut: newThreadShortcut })
          }
        >
          <SquarePen size={15} />
          <span>{t('home.newThread')}</span>
        </button>
        <button type="button" className="nara-pill-secondary" onClick={onOpenRunners}>
          <Server size={14} />
          <span>{t('home.onlineCount', { count: onlineRunnerCount })}</span>
        </button>
      </div>
      <div style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }}>
        {t('home.hintPrefix')} <span className="nara-kbd">{newThreadShortcut}</span> {t('home.hintSuffix')}
      </div>
    </div>
  );
}
