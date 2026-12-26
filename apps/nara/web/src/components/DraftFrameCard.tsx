import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, X } from 'lucide-react';
import type { DraftFrameAttrs } from '@cindy/maker-shared/rich-answer';
import { useI18n } from '../i18n';
import { copyTextToClipboard } from '../threadContextMenuModel';

const COPY_ICONS = { idle: Copy, copied: Check, failed: X };
const COPY_LABELS = {
  idle: 'codeBlock.copy',
  copied: 'codeBlock.copied',
  failed: 'ghostCard.copyFailed',
} as const;

export function DraftFrameCard({ draft, source, children }: {
  draft?: DraftFrameAttrs;
  source: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(true);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(source);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState('idle');
      copyTimerRef.current = null;
    }, 1600);
  };

  const title = draft?.title || t('draftFrame.title');
  const CopyIcon = COPY_ICONS[copyState];
  const copyLabel = t(COPY_LABELS[copyState]);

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
          onClick={() => void handleCopy()}
          disabled={!source}
          aria-label={copyLabel}
          title={copyLabel}
        >
          <CopyIcon size={12.5} aria-hidden="true" />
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
