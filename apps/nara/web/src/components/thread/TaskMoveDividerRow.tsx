import { useLayoutEffect, useRef, useState } from 'react';
import { MonitorUp } from 'lucide-react';
import { useI18n } from '../../i18n';
import { splitSlottedText, textSlot } from '../../slottedText';
import type { TranscriptItem } from '../../transcriptModel';

export function TaskMoveDividerRow({
  item,
}: {
  item: Extract<TranscriptItem, { kind: 'task_move' }>;
}) {
  const { t } = useI18n();
  const pillRef = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const other = t('thread.taskMoveAnotherComputer');
  const devices = [item.divider.from ?? other, item.divider.to ?? other];
  const label = t('thread.taskMoveDivider', { from: devices[0], to: devices[1] });
  const labelParts = splitSlottedText(
    t('thread.taskMoveDivider', { from: textSlot(0), to: textSlot(1) }),
    devices,
  );
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!pill || expanded) return;
    const measure = () => {
      const nodes = pill.querySelectorAll<HTMLElement>(
        '.nara-task-move-divider-label, .nara-task-move-divider-device',
      );
      setTruncated([...nodes].some((node) => node.scrollWidth > node.clientWidth));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [expanded, label]);
  const parts = labelParts.map((part, index) => (
    <span key={index} className={part.slot === null ? undefined : 'nara-task-move-divider-device'}>
      {part.text}
    </span>
  ));
  const disclosable = truncated || expanded;
  return (
    <div
      className="nara-task-move-divider"
      role={disclosable ? undefined : 'separator'}
      aria-label={disclosable ? undefined : label}
      data-transcript-key={item.key}
    >
      <span ref={pillRef} className="nara-task-move-divider-pill">
        <MonitorUp size={12} strokeWidth={1.9} aria-hidden="true" />
        {disclosable ? (
          <button
            type="button"
            className={`nara-task-move-divider-label${expanded ? ' is-expanded' : ''}`}
            title={label}
            aria-label={label}
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {parts}
          </button>
        ) : (
          <span className="nara-task-move-divider-label">{parts}</span>
        )}
      </span>
      {item.divider.model && (
        <span className="nara-task-move-divider-note">
          {t('thread.taskMoveModelChanged', item.divider.model)}
        </span>
      )}
    </div>
  );
}
