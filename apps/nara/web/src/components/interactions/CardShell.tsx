import type { ReactNode, Ref } from 'react';
import { AlertCircle, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { InteractionQueueMeta } from './helpers';

export function CardShell({
  tone = 'neutral',
  icon,
  title,
  titleMeta,
  badge,
  badgeTone = 'muted',
  headerAction,
  queueMeta,
  onCollapse,
  cardRef,
  askWizard,
  busy,
  error,
  children,
  footer,
}: {
  tone?: 'neutral' | 'caution' | 'danger' | 'desktop';
  icon: ReactNode;
  title: ReactNode;
  titleMeta?: ReactNode;
  badge?: ReactNode;
  badgeTone?: 'muted' | 'danger' | 'accent';
  headerAction?: ReactNode;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  cardRef?: Ref<HTMLDivElement>;
  askWizard?: boolean;
  busy?: boolean;
  error?: string | null;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      ref={cardRef}
      tabIndex={askWizard ? -1 : undefined}
      className={`nara-icard is-tone-${tone}`}
      data-composer-busy={busy ? 'true' : undefined}
      data-ask-wizard={askWizard ? 'true' : undefined}
      role="region"
    >
      <div className="nara-icard-header">
        <div className="nara-icard-header-main">
          <span className={`nara-icard-icon is-tone-${tone}`} aria-hidden="true">
            {icon}
          </span>
          <span className="nara-icard-title">{title}</span>
          {titleMeta}
        </div>
        <div className="nara-icard-header-right">
          {badge && <span className={`nara-icard-badge is-${badgeTone}`}>{badge}</span>}
          {headerAction}
          {queueMeta && queueMeta.total > 1 && (
            <div className="nara-icard-queue-switch">
              <button
                type="button"
                className="nara-icard-icon-btn is-compact"
                disabled={queueMeta.index <= 0}
                title={t('thread.interaction.prevPending')}
                aria-label={t('thread.interaction.prevPending')}
                onClick={() => queueMeta.onSelect(Math.max(0, queueMeta.index - 1))}
              >
                <ChevronLeft size={13} />
              </button>
              <span className="nara-icard-queue-count">
                {queueMeta.index + 1}/{queueMeta.total}
              </span>
              <button
                type="button"
                className="nara-icard-icon-btn is-compact"
                disabled={queueMeta.index >= queueMeta.total - 1}
                title={t('thread.interaction.nextPending')}
                aria-label={t('thread.interaction.nextPending')}
                onClick={() => queueMeta.onSelect(Math.min(queueMeta.total - 1, queueMeta.index + 1))}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          )}
          {onCollapse && (
            <button
              type="button"
              className="nara-icard-icon-btn"
              title={t('thread.interaction.collapse')}
              aria-label={t('thread.interaction.collapse')}
              onClick={onCollapse}
            >
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      </div>

      {children && <div className="nara-icard-body">{children}</div>}

      {error && (
        <div className="nara-icard-error" role="alert">
          <AlertCircle size={13} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {footer && <div className="nara-icard-footer">{footer}</div>}
    </div>
  );
}

export function DesktopOnlyCard({
  icon,
  title,
  body,
  badge,
  queueMeta,
  onCollapse,
  footer,
  error,
  busy,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  badge: string;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  footer?: ReactNode;
  error?: string | null;
  busy?: boolean;
}) {
  return (
    <CardShell
      tone="desktop"
      icon={icon}
      title={title}
      badge={badge}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={busy}
      error={error}
      footer={footer}
    >
      <div className="nara-icard-desktop-row">
        <span className="nara-icard-live-dot" aria-hidden="true" />
        <span className="nara-icard-desc">{body}</span>
      </div>
    </CardShell>
  );
}
