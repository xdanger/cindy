import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, MessageSquare } from 'lucide-react';
import { matchesSearchText, normalizeSearchText } from '@cindy/maker-shared/search-text';
import { formatThreadDisplayTitle, useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import type { UnifiedThread } from '../../types';
import { usePopoverViewportLayout } from '../ComposerPickers';
import { useDismissableLayer } from '../useDismissableLayer';

const MAX_ROWS = 60;

export function bindableThreads(threads: readonly UnifiedThread[], deviceId: string): UnifiedThread[] {
  return threads.filter(
    (thread) =>
      thread.executorId === deviceId &&
      thread.status === 'active' &&
      !thread.isBuddyThread &&
      thread.source !== 'review' &&
      thread.orcaRole !== 'worker',
  );
}

export function ThreadBindingPicker({
  threads,
  value,
  onSelect,
}: {
  threads: readonly UnifiedThread[];
  value: string;
  onSelect: (thread: UnifiedThread) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const close = () => {
    setOpen(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };
  useDismissableLayer({
    enabled: open,
    refs: [anchorRef],
    pointerTarget: 'document',
    escapeTarget: 'document',
    onPointerDownOutside: () => setOpen(false),
    onEscapeKeyDown: close,
  });
  useEffect(() => {
    if (!open) return setQuery('');
    const timer = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);
  const { openUpward, style } = usePopoverViewportLayout(open, anchorRef, popoverRef);
  const matches = useMemo(() => {
    const rawWanted = query.trim().toLowerCase();
    const wanted = normalizeSearchText(rawWanted);
    if (!wanted) return threads.slice(0, MAX_ROWS);
    return threads
      .filter((thread) => {
        const hay = `${thread.title} ${thread.projectName ?? ''}`;
        return (
          matchesSearchText(hay, wanted) ||
          (rawWanted !== wanted && hay.toLowerCase().includes(rawWanted))
        );
      })
      .slice(0, MAX_ROWS);
  }, [threads, query]);
  const selected = threads.find((thread) => thread.sessionId === value);
  const select = (thread: UnifiedThread) => {
    onSelect(thread);
    close();
  };
  return (
    <div ref={anchorRef} className="nara-composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`nara-composer-pill${open ? ' is-open' : ''}${value ? '' : ' is-muted'}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('automationEditor.chooseThread')}
        onClick={() => setOpen(!open)}
      >
        <MessageSquare size={14} className="nara-composer-pill-icon" aria-hidden="true" />
        <span className="nara-composer-pill-label">
          {selected
            ? formatThreadDisplayTitle(selected.title, t)
            : value || t('automationEditor.chooseThread')}
        </span>
      </button>
      {open && (
        <div
          ref={popoverRef}
          className={`nara-composer-popover nara-workdir-popover${openUpward ? ' is-upward' : ''}`}
          style={style}
          role="dialog"
          aria-label={t('automationEditor.chooseThread')}
        >
          <div className="nara-popover-search-wrap">
            <input
              ref={searchRef}
              type="text"
              className="nara-popover-search-input"
              placeholder={t('automationEditor.searchThreads')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event) || event.key !== 'Enter' || !matches[0]) return;
                event.preventDefault();
                select(matches[0]);
              }}
            />
          </div>
          <div className="nara-popover-scroll" role="listbox">
            {matches.length === 0 ? (
              <div className="nara-popover-empty">{t('automationEditor.noThreads')}</div>
            ) : (
              matches.map((thread) => (
                <button
                  key={thread.id}
                  type="button"
                  role="option"
                  aria-selected={thread.sessionId === value}
                  className={`nara-popover-row${thread.sessionId === value ? ' is-selected' : ''}`}
                  onClick={() => select(thread)}
                >
                  <span className="nara-popover-row-body">
                    <span className="nara-popover-row-title">{formatThreadDisplayTitle(thread.title, t)}</span>
                    {thread.projectName && <span className="nara-popover-row-sub">{thread.projectName}</span>}
                  </span>
                  {thread.sessionId === value && (
                    <Check size={14} className="nara-popover-check" aria-hidden="true" />
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
