import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bot, ChevronRight, Crown } from 'lucide-react';
import { useI18n } from '../i18n';
import { summarizeRelayRounds, type RelayFoldRow } from '../relayFold';
import type { TranscriptRow } from '../turnFold';
import { senderName } from './AgentMessage';
import { FoldSection } from './TurnFold';

const SHOWN_SENDERS = 3;

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

/**
 * Quiet exchanges with other agents: the latest stay in view, the earlier ones fold into one line
 * that says who wrote and how many times. Opened, the exchanges read as they were. An exchange
 * the reader has something open in (a step, a long report) stays in view when it would fold,
 * until the next exchange arrives and it is looked at again.
 */
export function RelayFold({
  row,
  expanded,
  onToggle,
  renderRow,
}: {
  row: RelayFoldRow;
  expanded: boolean;
  onToggle: (row: RelayFoldRow) => void;
  renderRow: (row: TranscriptRow) => ReactNode;
}) {
  const { t, tp } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const folded = row.rounds.length - row.openTail;
  const [reading, setReading] = useState<ReadonlySet<string>>(() => new Set());

  const turnSignature = row.turnKeys.join('\0');
  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const foldedKeys = new Set(turnSignature.split('\0').slice(0, folded));
    const next = new Set<string>();
    for (const section of container.querySelectorAll<HTMLElement>('[data-relay-round]')) {
      const key = section.dataset.relayRound!;
      if (foldedKeys.has(key) && section.querySelector('[aria-expanded="true"]')) next.add(key);
    }
    setReading((prev) => (sameKeys(prev, next) ? prev : next));
  }, [folded, turnSignature]);

  useLayoutEffect(() => {
    if (!expanded) setReading((prev) => (prev.size === 0 ? prev : new Set()));
  }, [expanded]);

  const hidden = useMemo(
    () => row.rounds.filter((_round, index) => index < folded && !reading.has(row.turnKeys[index]!)),
    [row.rounds, row.turnKeys, folded, reading],
  );
  const showsLine = hidden.length > 0 || (expanded && folded > 0);
  const summary = useMemo(
    () => summarizeRelayRounds(hidden.length > 0 ? hidden : row.rounds.slice(0, folded)),
    [hidden, row.rounds, folded],
  );
  const names = [...new Set(summary.senders.map((sender) => senderName(sender, t)))];
  const shown = names.slice(0, SHOWN_SENDERS).join(', ');
  const Glyph = summary.senders.every((sender) => sender.kind === 'lead') ? Crown : Bot;

  return (
    <div ref={ref} className="nara-relay-fold" data-fold-expanded={expanded ? 'true' : undefined}>
      {showsLine && (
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
              {tp(summary.messages, 'thread.relay.messagesOne', 'thread.relay.messagesMany', {
                count: summary.messages,
              })}
            </span>
            <ChevronRight
              size={13}
              aria-hidden="true"
              className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
            />
          </span>
          {!expanded && row.openTail === 0 && summary.latest && (
            <span className="nara-relay-fold-latest">{summary.latest}</span>
          )}
        </button>
      )}
      {row.rounds.map((round, index) => {
        const key = row.turnKeys[index]!;
        const tail = index >= folded;
        return (
          <FoldSection key={key} open={expanded || tail || reading.has(key)} tail={tail}>
            <div className="nara-relay-fold-rows" data-relay-round={key}>
              {round.map(renderRow)}
            </div>
          </FoldSection>
        );
      })}
    </div>
  );
}
