import { useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { ArrowUpRight, Bot, ChevronDown, Crown, Forward, TriangleAlert, Zap } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { messageSenderDisplay, type TranscriptMessageSender } from '../messageSender';
import { assistantPlainText } from './AssistantBody';
import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

function senderName(sender: TranscriptMessageSender, t: TranslateFn): string {
  if (sender.kind === 'lead') return t('message.sender.lead');
  if (sender.kind === 'worker') return sender.role ?? t('message.sender.worker');
  if (sender.kind === 'workers') return t('message.sender.workers', { count: sender.count });
  return [sender.buddyName, sender.title].filter(Boolean).join(' · ') || t('message.sender.task');
}

/**
 * A message another agent sent into this thread. Only what the person wrote sits on the right
 * in a bubble; this sits on the reply side, under the sender's name. A long one shows its
 * opening lines until expanded.
 */
export function AgentMessage({
  itemKey,
  clientId,
  sender,
  text,
  mediaContext,
  attachments,
  onOpen,
  children,
}: {
  itemKey: string;
  clientId?: string;
  sender: TranscriptMessageSender;
  text: string;
  mediaContext?: MarkdownMediaContext;
  attachments?: ReactNode;
  /** Opens the sender's own thread; absent when there is nowhere to go. */
  onOpen?: () => void;
  /** The message's action bar. */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const display = useMemo(() => messageSenderDisplay(sender, text), [sender, text]);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // Whether the folded body hides anything depends on the column width and on what the text
  // draws, so it is measured rather than guessed from the text's length.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (expanded || !body || !content) return;
    const measure = () => setOverflowing(content.offsetHeight > body.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [expanded]);

  const foldable = expanded || overflowing;
  // A link or button under the fold must not take keyboard focus unseen.
  const revealOnFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (!expanded && overflowing && event.target.matches(':focus-visible')) setExpanded(true);
  };
  const toggle = () => setExpanded((value) => !value);
  const name = senderName(sender, t);
  const Glyph = sender.kind === 'lead' ? Crown : sender.kind === 'task' ? Forward : Bot;
  const autoLabel =
    display.autoReport === 'failed'
      ? t('message.sender.autoFailed')
      : display.autoReport === 'done'
        ? t('message.sender.autoDone')
        : null;
  const head = (
    <>
      <span className="nara-msg-agent-glyph" aria-hidden="true">
        <Glyph size={12} strokeWidth={1.9} />
      </span>
      <span className="nara-msg-agent-name">{name}</span>
    </>
  );

  return (
    <div
      className={`nara-msg-agent ${display.autoReport === 'failed' ? 'is-failed' : ''}`}
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
    >
      <div className="nara-msg-agent-head">
        {foldable ? (
          <button
            type="button"
            className="nara-msg-agent-who is-foldable"
            aria-expanded={expanded}
            title={t(expanded ? 'thread.interaction.collapse' : 'thread.interaction.expand')}
            onClick={toggle}
          >
            {head}
            <ChevronDown
              size={13}
              strokeWidth={1.9}
              className={`nara-msg-agent-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="nara-msg-agent-who">{head}</span>
        )}
        {autoLabel && (
          <span className="nara-msg-agent-auto" role="img" title={autoLabel} aria-label={autoLabel}>
            {display.autoReport === 'failed' ? (
              <TriangleAlert size={12} strokeWidth={1.9} />
            ) : (
              <Zap size={12} strokeWidth={1.9} />
            )}
          </span>
        )}
        {onOpen && (
          <button
            type="button"
            className="nara-msg-agent-open"
            title={t('message.sender.open')}
            aria-label={t('message.sender.open')}
            onClick={onOpen}
          >
            <ArrowUpRight size={13} strokeWidth={1.9} />
          </button>
        )}
      </div>
      <div className="nara-msg-agent-rail">
        <div
          ref={bodyRef}
          className={`nara-msg-agent-body ${expanded ? '' : 'is-folded'} ${!expanded && overflowing ? 'is-cut' : ''}`}
          onFocus={revealOnFocus}
        >
          <div ref={contentRef} className="nara-msg-agent-content">
            {attachments}
            {display.text && (
              <MarkdownProse text={assistantPlainText(display.text)} mediaContext={mediaContext} />
            )}
          </div>
        </div>
        {!expanded && overflowing && (
          // The header button already does this for the keyboard and for screen readers.
          <button
            type="button"
            className="nara-msg-agent-more"
            tabIndex={-1}
            aria-hidden="true"
            onClick={toggle}
          >
            <ChevronDown size={14} strokeWidth={1.9} />
          </button>
        )}
      </div>
      {children}
    </div>
  );
}
