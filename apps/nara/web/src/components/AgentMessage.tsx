import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Bot, ChevronRight, Crown, Forward, TriangleAlert, Zap } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { messageSenderDisplay, type MessageSender } from '@cindy/maker-shared/message-sender';
import { assistantPlainText } from './AssistantBody';
import { MarkdownProse, MarkdownResizedContext, type MarkdownMediaContext } from './MarkdownProse';

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

export function senderName(sender: MessageSender, t: TranslateFn): string {
  if (sender.kind === 'lead') return t('message.sender.lead');
  if (sender.kind === 'worker') return sender.role ?? t('message.sender.worker');
  if (sender.kind === 'workers') return t('message.sender.workers', { count: sender.count });
  return [sender.buddyName, sender.title].filter(Boolean).join(' · ') || t('message.sender.task');
}

/**
 * A message another agent sent into this thread. Only what the person wrote sits on the right
 * in a bubble; this sits on the reply side as one line naming the sender. Opened, the message
 * reads in a box that scrolls once it is taller than the box may grow.
 */
export function AgentMessage({
  itemKey,
  clientId,
  sender,
  text,
  followUpEvent = false,
  mediaContext,
  attachments,
  onOpen,
  children,
}: {
  itemKey: string;
  clientId?: string;
  sender: MessageSender;
  text: string;
  followUpEvent?: boolean;
  mediaContext?: MarkdownMediaContext;
  attachments?: ReactNode;
  onOpen?: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const display = useMemo(() => messageSenderDisplay(sender, text), [sender, text]);
  const splitAt = followUpEvent ? display.text.indexOf('\n\n') : -1;
  const followUpSummary = followUpEvent
    ? splitAt < 0
      ? display.text
      : display.text.slice(0, splitAt)
    : '';
  const markdownBody = followUpEvent
    ? splitAt < 0
      ? ''
      : display.text.slice(splitAt + 2)
    : display.text;
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const toggleId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const openedByHandRef = useRef(false);
  const transcriptResized = useContext(MarkdownResizedContext);
  const hasBody = Boolean(followUpSummary.trim() || markdownBody.trim());
  const bodyMediaContext = useMemo(
    () => (mediaContext ? { ...mediaContext, visible: expanded && (mediaContext.visible ?? true) } : undefined),
    [mediaContext, expanded],
  );

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    if (expanded) {
      box.removeAttribute('hidden');
    } else {
      box.setAttribute('hidden', 'until-found');
    }
    if (expanded && openedByHandRef.current) box.scrollIntoView?.({ block: 'nearest' });
    openedByHandRef.current = false;
  }, [expanded, hasBody]);

  useEffect(() => {
    const box = boxRef.current;
    if (!expanded || !box || !transcriptResized || typeof ResizeObserver === 'undefined') return;
    let height = box.offsetHeight;
    const observer = new ResizeObserver(() => {
      const next = box.offsetHeight;
      if (next === height) return;
      const grewBy = next - height;
      height = next;
      transcriptResized(box, grewBy);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [expanded, hasBody, transcriptResized]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const onBeforeMatch = () => setExpanded(true);
    box.addEventListener('beforematch', onBeforeMatch);
    return () => box.removeEventListener('beforematch', onBeforeMatch);
  }, [hasBody]);

  const toggle = () => {
    openedByHandRef.current = !expanded;
    setExpanded(!expanded);
  };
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
      data-message-origin="agent"
    >
      <div className="nara-msg-agent-head">
        {hasBody ? (
          <button
            type="button"
            id={toggleId}
            className="nara-msg-agent-who is-foldable"
            aria-expanded={expanded}
            aria-controls={bodyId}
            title={t(expanded ? 'thread.interaction.collapse' : 'thread.interaction.expand')}
            onClick={toggle}
          >
            {head}
            <ChevronRight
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
      {hasBody && (
        <div
          ref={boxRef}
          id={bodyId}
          className="nara-msg-agent-box"
          role="group"
          aria-labelledby={toggleId}
          tabIndex={expanded ? 0 : undefined}
          hidden={!expanded}
        >
          <div className="nara-msg-agent-content">
            {followUpSummary && <p className="nara-msg-agent-followup-summary">{followUpSummary}</p>}
            {markdownBody && (
              <MarkdownResizedContext.Provider value={null}>
                <MarkdownProse
                  text={assistantPlainText(markdownBody)}
                  mediaContext={bodyMediaContext}
                  allowPrivilegedLinks={!followUpEvent}
                />
              </MarkdownResizedContext.Provider>
            )}
          </div>
        </div>
      )}
      {attachments && <div className="nara-msg-agent-extras">{attachments}</div>}
      {(expanded || !hasBody) && children}
    </div>
  );
}
