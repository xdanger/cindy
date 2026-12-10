import { useEffect, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import {
  getAnnouncementAgeDays,
  isSafeAnnouncementHref,
  localizeAnnouncement,
  type NaraAnnouncement,
} from '../announcements';
import { formatLocalizedIsoDate, useI18n } from '../i18n';
import { isHashOnlyHref, resolveInternalNaraLink } from '../router';
import { MarkdownProse } from './MarkdownProse';
import { NaraLink } from './NaraLink';
import { SHELL_FOCUS_FALLBACK_SELECTOR, useModalFocusScope } from './useModalFocusScope';

export interface AnnouncementModalProps {
  announcement: NaraAnnouncement | null;
  onClose: () => void;
}

export function AnnouncementModal({ announcement, onClose }: AnnouncementModalProps) {
  const { locale, t, tp } = useI18n();
  const [imageBroken, setImageBroken] = useState(false);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setImageBroken(false);
  }, [announcement?.slug]);

  const announcementSlug = announcement?.slug ?? null;

  useModalFocusScope(modalRef, onClose, closeBtnRef, {
    enabled: announcementSlug !== null,
    resetKey: announcementSlug,
    restoreFallbackSelector: SHELL_FOCUS_FALLBACK_SELECTOR,
  });

  if (!announcement) return null;

  const localized = localizeAnnouncement(announcement, locale);
  const ageDays = getAnnouncementAgeDays(announcement.publishedAt);
  const ageText =
    ageDays <= 0
      ? t('announcements.ageToday')
      : tp(ageDays, 'announcements.ageOneDay', 'announcements.ageDaysAgo');
  const formattedDate = formatLocalizedIsoDate(announcement.publishedAt, locale);
  const bodyMarkdown = localized.body || localized.summary;
  const safeHref = isSafeAnnouncementHref(announcement.href) ? announcement.href : null;
  const isExternalHref = safeHref
    ? !isHashOnlyHref(safeHref) && resolveInternalNaraLink(safeHref) === null
    : false;

  return (
    <div
      className="nara-modal-backdrop nara-announcement-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nara-announcement-modal-title"
      data-testid="nara-announcement-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="nara-announcement-modal" ref={modalRef}>
        {announcement.imageUrl && !imageBroken && (
          <div className="nara-announcement-modal-hero">
            <img
              src={announcement.imageUrl}
              alt=""
              draggable={false}
              onError={() => setImageBroken(true)}
            />
          </div>
        )}

        <div className="nara-announcement-modal-head">
          <div className="nara-announcement-modal-eyebrow">
            <span>{t('announcements.eyebrow')}</span>
            <span aria-hidden="true">·</span>
            <span>{ageText}</span>
            <span className="nara-announcement-modal-date">{formattedDate}</span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="nara-icon-btn nara-announcement-modal-close"
            onClick={onClose}
            aria-label={t('announcements.close')}
            title={t('announcements.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-announcement-modal-body">
          <h2 id="nara-announcement-modal-title" className="nara-announcement-modal-title">
            {localized.title}
          </h2>
          {localized.body && localized.summary && (
            <p className="nara-announcement-modal-lead">{localized.summary}</p>
          )}
          <div className="nara-announcement-modal-prose">
            <MarkdownProse text={bodyMarkdown} />
          </div>
        </div>

        <div className="nara-announcement-modal-foot">
          {safeHref ? (
            <NaraLink
              href={safeHref}
              className="nara-announcement-modal-link"
              onInternalNavigate={onClose}
            >
              <span>{t('announcements.learnMore')}</span>
              {isExternalHref && <ExternalLink size={13} aria-hidden="true" />}
            </NaraLink>
          ) : (
            <span />
          )}
          <button type="button" className="nara-btn-primary nara-announcement-modal-done" onClick={onClose}>
            {t('announcements.done')}
          </button>
        </div>
      </div>
    </div>
  );
}
