import { useEffect, useState } from 'react';
import { Timer } from 'lucide-react';
import {
  autoContinueWaitExpiry,
  formatAutoContinueTime,
  formatAutoContinueWait,
  resolveAutoContinueWait,
  type AutoContinueWaitDisplay,
} from '../autoContinueWait';
import { useI18n } from '../i18n';
import { splitSlottedText, textSlot } from '../slottedText';
import type { ThreadInputProjection } from '../types';

export function useAutoContinueWait(
  projection: ThreadInputProjection | null | undefined,
): AutoContinueWaitDisplay | null {
  const expiresAt = autoContinueWaitExpiry(projection);
  const [, setExpiredAt] = useState<number | null>(null);
  useEffect(() => {
    if (expiresAt === null) return undefined;
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  return resolveAutoContinueWait(projection);
}

function AutoContinueWaitLabel({ wait }: { wait: AutoContinueWaitDisplay }) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const ticking = wait.kind === 'usage-limit' && wait.countdown;
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  if (wait.kind === 'usage-limit' && !wait.countdown) {
    const time = formatAutoContinueTime(wait.resumeAt, locale);
    return (
      <span>
        {splitSlottedText(t('thread.autoContinue.at', { time: textSlot(0) }), [time]).map((part, index) =>
          part.slot === null ? (
            part.text
          ) : (
            <span key={index} className="nara-auto-continue-time">
              {part.text}
            </span>
          ),
        )}
      </span>
    );
  }
  return (
    <span aria-live={ticking ? 'off' : undefined}>
      {formatAutoContinueWait(wait, locale, t, ticking ? now : Date.now())}
    </span>
  );
}

export function AutoContinueWaitText({
  wait,
  error,
}: {
  wait: AutoContinueWaitDisplay;
  error: string;
}) {
  const [expandedError, setExpandedError] = useState<string | null>(null);
  const expanded = expandedError === error;
  return (
    <span className="nara-auto-continue-text">
      <button
        type="button"
        className="nara-input-error-text nara-auto-continue-toggle"
        aria-expanded={expanded}
        onClick={() => setExpandedError(expanded ? null : error)}
      >
        <Timer size={14} className="nara-input-error-icon nara-auto-continue-icon" aria-hidden="true" />
        <AutoContinueWaitLabel wait={wait} />
      </button>
      {expanded && (
        <span className="nara-auto-continue-detail" tabIndex={0}>
          {error}
        </span>
      )}
    </span>
  );
}
