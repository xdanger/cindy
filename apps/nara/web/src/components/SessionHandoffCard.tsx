import { useContext } from 'react';
import { ArrowUpRight, CornerDownRight, History } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  sessionDeepLinkHref,
  type SessionCardDeepLink,
} from '../messageLinks';
import { NaraLink } from './NaraLink';

const MS_MINUTE = 60_000;
const MS_HOUR = 60 * MS_MINUTE;
const MS_DAY = 24 * MS_HOUR;

function shortSessionId(sessionId: string): string {
  const cleaned = sessionId.trim();
  return cleaned.length > 10 ? cleaned.slice(0, 8) : cleaned;
}

export function SessionHandoffCard({
  card,
  deviceId,
}: {
  card: SessionCardDeepLink;
  deviceId: string;
}) {
  const { t } = useI18n();
  const isArchived = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);

  const href = sessionDeepLinkHref(
    {
      sessionId: card.sessionId,
      deviceId: card.deviceId ?? deviceId,
      messageClientId: null,
    },
    deviceId,
    isArchived,
    undefined,
    buddies,
  );

  const displayTitle = card.title?.trim() || t('handoffCard.unnamedSession');
  const badgeLabel =
    card.wake === 'created'
      ? t('handoffCard.wake.created')
      : card.wake === 'resumed'
        ? t('handoffCard.wake.resumed')
        : t('handoffCard.wake.alreadyActive');

  const formatLastActive = (value: string): string => {
    const ms = new Date(value).getTime();
    if (Number.isNaN(ms)) return t('handoffCard.lastActive.recently');
    const delta = Math.max(0, Date.now() - ms);
    if (delta < MS_MINUTE) return t('handoffCard.lastActive.justNow');
    if (delta < MS_HOUR) {
      return t('handoffCard.lastActive.minutes', { count: Math.floor(delta / MS_MINUTE) });
    }
    if (delta < MS_DAY) {
      return t('handoffCard.lastActive.hours', { count: Math.floor(delta / MS_HOUR) });
    }
    return t('handoffCard.lastActive.days', { count: Math.floor(delta / MS_DAY) });
  };

  const subParts = [
    card.lastActive ? formatLastActive(card.lastActive) : null,
    shortSessionId(card.sessionId),
  ].filter(Boolean);

  const content = (
    <>
      <span className="nara-handoff-icon" aria-hidden="true">
        {card.wake === 'created' ? (
          <CornerDownRight size={14} strokeWidth={1.9} />
        ) : (
          <History size={14} strokeWidth={1.9} />
        )}
      </span>
      <span className="nara-handoff-copy">
        <span className="nara-handoff-top">
          <span className="nara-handoff-title">{displayTitle}</span>
          <span
            className={`nara-handoff-badge ${
              card.wake === 'created' || card.wake === 'resumed' ? 'is-accent' : ''
            }`}
          >
            {badgeLabel}
          </span>
        </span>
        {subParts.length > 0 && (
          <span className="nara-handoff-meta">{subParts.join(' · ')}</span>
        )}
      </span>
      <ArrowUpRight size={14} className="nara-handoff-arrow" aria-hidden="true" />
    </>
  );

  if (!href) {
    return (
      <span className="nara-handoff-card is-static" data-testid="session-handoff-card">
        {content}
      </span>
    );
  }

  return (
    <NaraLink
      href={href}
      className="nara-handoff-card"
      data-testid="session-handoff-card"
      title={displayTitle}
    >
      {content}
    </NaraLink>
  );
}
