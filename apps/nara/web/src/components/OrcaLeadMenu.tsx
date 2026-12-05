import { useEffect, useRef, useState } from 'react';
import { Plus, Users, X } from 'lucide-react';
import { useI18n } from '../i18n';

/**
 * The collaboration actions of a Lead's thread header: add a Worker, or end the collaboration.
 * The Workers themselves are the Lead's child rows in the thread list.
 */
export function OrcaLeadMenu({
  isMobile,
  canAddWorker,
  workerLimit,
  onAddWorker,
  onEndCollab,
}: {
  isMobile: boolean;
  canAddWorker: boolean;
  /** Set when the team is full, to say why adding is unavailable. */
  workerLimit: number | null;
  onAddWorker: () => void;
  onEndCollab: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !anchorRef.current?.contains(e.target)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const addWorkerLabel =
    workerLimit != null
      ? t('orca.action.addWorkerLimitReached', { limit: workerLimit })
      : t('orca.action.addWorker');

  return (
    <div className="nara-orca-menu-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`nara-icon-btn ${isMobile ? 'nara-mobile-icon-btn' : ''} ${open ? 'active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={t('orca.panel.title')}
        aria-label={t('orca.panel.title')}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Users size={isMobile ? 16 : 14} strokeWidth={1.85} />
      </button>
      {open && (
        <div className="nara-orca-popover-menu" role="menu">
          <button
            type="button"
            role="menuitem"
            className="nara-orca-menu-item"
            disabled={!canAddWorker}
            title={workerLimit != null ? addWorkerLabel : undefined}
            onClick={() => {
              setOpen(false);
              onAddWorker();
            }}
          >
            <Plus size={13} />
            <span>{addWorkerLabel}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="nara-orca-menu-item danger"
            onClick={() => {
              setOpen(false);
              onEndCollab();
            }}
          >
            <X size={13} />
            <span>{t('orca.action.stop')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
