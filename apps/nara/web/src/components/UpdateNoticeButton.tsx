import { useState } from 'react';
import { useI18n } from '../i18n';

export interface UpdateNoticeButtonProps {
  variant: 'rail' | 'bar';
  updating: boolean;
  shortcutLabel: string;
  onTrigger: () => void;
}

function TwinklingSparkles({ isRail, isActive }: { isRail: boolean; isActive: boolean }) {
  return (
    <span
      className={`nara-update-sparkles ${isRail ? 'is-rail' : ''} ${isActive ? 'is-active' : ''}`}
      aria-hidden="true"
    >
      <span className="nara-update-sparkle-symbol nara-sparkle-main">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z" />
        </svg>
      </span>
      <span className="nara-update-sparkle-symbol nara-sparkle-plus">
        <svg viewBox="17 1 6 6" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="20" cy="4" r="2" />
        </svg>
      </span>
      <span className="nara-update-sparkle-symbol nara-sparkle-dot">
        <svg viewBox="1 17 6 6" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="4" cy="20" r="2" />
        </svg>
      </span>
    </span>
  );
}

export function UpdateNoticeButton({
  variant,
  updating,
  shortcutLabel,
  onTrigger,
}: UpdateNoticeButtonProps) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);

  const label = updating ? t('update.updating') : t('update.reloadToUpdate');
  const isActive = hovered || updating;

  if (variant === 'rail') {
    return (
      <div className="nara-rail-update-wrap">
        <button
          type="button"
          className={`nara-rail-btn nara-rail-update-btn ${updating ? 'is-updating' : ''}`}
          aria-label={label}
          data-testid="nara-rail-reload-to-update"
          disabled={updating}
          onClick={onTrigger}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => {
            if (!updating) setHovered(false);
          }}
        >
          <TwinklingSparkles isRail isActive={isActive} />
        </button>
        <div
          className={`nara-rail-update-tooltip ${updating ? 'is-updating' : ''}`}
          role="tooltip"
          aria-hidden="true"
        >
          <span>{label}</span>
          {shortcutLabel && (
            <kbd className={`nara-update-kbd ${updating ? 'is-updating' : ''}`}>
              {shortcutLabel}
            </kbd>
          )}
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      className={`nara-sidebar-update-bar ${updating ? 'is-updating' : ''}`}
      aria-label={label}
      data-testid="nara-sidebar-reload-to-update"
      disabled={updating}
      onClick={onTrigger}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => {
        if (!updating) setHovered(false);
      }}
    >
      <TwinklingSparkles isRail={false} isActive={isActive} />
      <span className="nara-sidebar-update-label">{label}</span>
      {shortcutLabel && (
        <kbd className={`nara-update-kbd nara-sidebar-update-kbd ${updating ? 'is-updating' : ''}`}>
          {shortcutLabel}
        </kbd>
      )}
    </button>
  );
}
