import { useId, useState } from 'react';
import { AlertCircle, Check, ChevronDown, Puzzle } from 'lucide-react';
import { useI18n } from '../../i18n';

export interface GhostCardHeaderPillProps {
  pluginName: string;
  iconUrl?: string;
  busy?: boolean;
  error?: boolean;
  toolName?: string;
  rawInput?: unknown;
}

function formatRawInput(rawInput: unknown): string | null {
  if (rawInput === undefined || rawInput === null) return null;
  if (typeof rawInput === 'string') return rawInput.trim() || null;
  try {
    return JSON.stringify(rawInput, null, 2);
  } catch {
    return String(rawInput);
  }
}

export function GhostCardHeaderPill({
  pluginName,
  iconUrl,
  busy = false,
  error = false,
  toolName,
  rawInput,
}: GhostCardHeaderPillProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const formattedInput = formatRawInput(rawInput);
  const hasDetails = Boolean(toolName || formattedInput);

  const badge = (
    <>
      <span className="nara-gcard-pill-icon" aria-hidden="true">
        {iconUrl ? (
          <img src={iconUrl} alt="" className="nara-gcard-pill-img" />
        ) : (
          <Puzzle size={13} strokeWidth={1.85} />
        )}
      </span>
      <span className="nara-gcard-pill-name">{pluginName}</span>
      <span
        className={`nara-gcard-pill-status ${busy ? 'is-busy' : error ? 'is-error' : 'is-done'}`}
        aria-hidden="true"
      >
        {busy ? (
          <span className="nara-gcard-breathe-dot" />
        ) : error ? (
          <AlertCircle size={12} strokeWidth={2} />
        ) : (
          <Check size={12} strokeWidth={2.2} />
        )}
      </span>
      {hasDetails && (
        <ChevronDown
          size={12}
          strokeWidth={2}
          aria-hidden="true"
          className={`nara-gcard-pill-chevron ${expanded ? 'is-open' : ''}`}
        />
      )}
    </>
  );

  return (
    <div className="nara-gcard-pill-wrap">
      {hasDetails ? (
        <button
          type="button"
          className="nara-gcard-pill"
          aria-expanded={expanded}
          aria-controls={detailsId}
          title={t('ghostCard.toggleParams')}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {badge}
        </button>
      ) : (
        <span className="nara-gcard-pill is-static">{badge}</span>
      )}
      {hasDetails && expanded && (
        <div id={detailsId} className="nara-gcard-params">
          {toolName && <div className="nara-gcard-params-tool">{toolName}</div>}
          {formattedInput && <pre className="nara-gcard-params-pre">{formattedInput}</pre>}
        </div>
      )}
    </div>
  );
}
