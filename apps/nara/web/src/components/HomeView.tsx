import type { ReactNode } from 'react';
import { SquarePen, Server } from 'lucide-react';
import { useI18n } from '../i18n';

export function HomeView({
  onlineRunnerCount,
  newThreadShortcut,
  leadingControl,
  onNewThread,
  onOpenRunners,
}: {
  onlineRunnerCount: number;
  newThreadShortcut: string;
  leadingControl?: ReactNode;
  onNewThread: () => void;
  onOpenRunners: () => void;
}) {
  const { t } = useI18n();
  const hintTemplate = t('home.hint');
  const hintParts = hintTemplate.split('{shortcut}');
  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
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
        <div className="nara-home-hint">
          {hintParts.length === 2 ? (
            <>
              {hintParts[0]}
              <span className="nara-kbd">{newThreadShortcut}</span>
              {hintParts[1]}
            </>
          ) : (
            t('home.hint', { shortcut: newThreadShortcut })
          )}
        </div>
      </div>
    </div>
  );
}
