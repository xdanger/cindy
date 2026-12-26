import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import type { DraftFrameAttrs } from '@cindy/maker-shared/rich-answer';
import { useI18n } from '../i18n';

export function DraftFrameCard({ draft, source, children }: {
  draft?: DraftFrameAttrs;
  source: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(source)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1600);
      })
      .catch(() => {});
  };

  const title = draft?.title || t('draftFrame.title');
  const copyLabel = copied ? t('codeBlock.copied') : t('codeBlock.copy');

  return (
    <section className="nara-draft" aria-label={title}>
      <div className="nara-draft-head">
        <button
          type="button"
          className="nara-draft-toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDown size={14} aria-hidden="true" />
          <span>{title}</span>
        </button>
        <button
          type="button"
          className="nara-code-icon-btn"
          onClick={handleCopy}
          disabled={!source}
          aria-label={copyLabel}
          title={copyLabel}
        >
          {copied ? <Check size={12.5} aria-hidden="true" /> : <Copy size={12.5} aria-hidden="true" />}
        </button>
      </div>
      <div id={bodyId} className="nara-draft-body" hidden={!expanded}>
        <div className="nara-draft-text" style={{ maxWidth: draft?.width, textAlign: draft?.align }}>
          {children}
        </div>
      </div>
    </section>
  );
}
