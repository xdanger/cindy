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
import { useDocumentVisible, useVisibleSecondCountdown } from '../useDocumentVisible';

export function useAutoContinueWait(
  projection: ThreadInputProjection | null | undefined,
): AutoContinueWaitDisplay | null {
  const expiresAt = autoContinueWaitExpiry(projection);
  const documentVisible = useDocumentVisible();
  const [, setExpiryTick] = useState(0);
  const wait = resolveAutoContinueWait(projection);
  const waitingForExpiry = wait !== null && expiresAt !== null;
  useEffect(() => {
    if (!waitingForExpiry || !documentVisible) return undefined;
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = window.setTimeout(
      () => setExpiryTick((tick) => tick + 1),
      Math.min(delay, 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [documentVisible, expiresAt, waitingForExpiry]);
  return wait;
}

function AutoContinueWaitLabel({ wait }: { wait: AutoContinueWaitDisplay }) {
  const { t, locale } = useI18n();
  const ticking = wait.kind === 'usage-limit' && wait.countdown;
  const now = useVisibleSecondCountdown(ticking ? wait.resumeAt : null, ticking);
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
