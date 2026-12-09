import type { ReactNode } from 'react';
import { Bot, ChevronRight, Crown } from 'lucide-react';
import { useI18n } from '../i18n';
import type { RelayFoldRow } from '../relayFold';
import type { TranscriptRow } from '../turnFold';
import { senderName } from './AgentMessage';
import { FoldSection } from './TurnFold';

const SHOWN_SENDERS = 3;

/**
 * Quiet exchanges with other agents: the latest stay in view, the earlier ones fold into one line
 * that says who wrote and how many times. Opened, the exchanges read as they were.
 */
export function RelayFold({
  row,
  expanded,
  openWorkKeys,
  onToggle,
  renderRow,
}: {
  row: RelayFoldRow;
  expanded: boolean;
  /** Work folds the reader opened; an exchange holding one stays in view until it is closed. */
  openWorkKeys: ReadonlySet<string>;
  onToggle: (row: RelayFoldRow) => void;
  renderRow: (row: TranscriptRow) => ReactNode;
}) {
  const { t, tp } = useI18n();
  const folded = row.rounds.length - row.openTail;
  const names = [...new Set(row.senders.map((sender) => senderName(sender, t)))];
  const shown = names.slice(0, SHOWN_SENDERS).join(', ');
  const Glyph = row.senders.every((sender) => sender.kind === 'lead') ? Crown : Bot;

  return (
    <div className="nara-relay-fold" data-fold-expanded={expanded ? 'true' : undefined}>
      {folded > 0 && (
        <button
          type="button"
          className="nara-relay-fold-head"
          data-transcript-key={row.key}
          aria-expanded={expanded}
          onClick={() => onToggle(row)}
        >
          <span className="nara-relay-fold-line">
            <span className="nara-msg-agent-glyph" aria-hidden="true">
              <Glyph size={12} strokeWidth={1.9} />
            </span>
            <span className="nara-relay-fold-names">{shown}</span>
            {names.length > SHOWN_SENDERS && (
              <span className="nara-relay-fold-more">+{names.length - SHOWN_SENDERS}</span>
            )}
            <span className="nara-relay-fold-count">
              {tp(row.messages, 'thread.relay.messagesOne', 'thread.relay.messagesMany', { count: row.messages })}
            </span>
            <ChevronRight
              size={13}
              aria-hidden="true"
              className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
            />
          </span>
          {!expanded && row.openTail === 0 && row.latest && (
            <span className="nara-relay-fold-latest">{row.latest}</span>
          )}
        </button>
      )}
      {row.rounds.map((round, index) => {
        const tail = index >= folded;
        const reading = round.some((inner) => inner.kind === 'work' && openWorkKeys.has(inner.key));
        return (
          <FoldSection key={row.turnKeys[index]} open={expanded || tail || reading} tail={tail}>
            <div className="nara-relay-fold-rows">{round.map(renderRow)}</div>
          </FoldSection>
        );
      })}
    </div>
  );
}
