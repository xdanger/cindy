import { useMemo, useState } from 'react';
import { ChevronDown, TextQuote, X } from 'lucide-react';
import type { BotGroupSelectionQuote } from '@cindy/maker-shared/botGroupChat';
import type { GroupSelectionQuotes } from '../../groupSelectionQuotes';
import { useI18n } from '../../i18n';

const FOLDED_MAX_LINES = 6;
const FOLDED_MAX_CHARS = 240;
const CHIP_MAX_CHARS = 200;

function foldQuote(text: string): string {
  const folded = Array.from(text.split('\n').slice(0, FOLDED_MAX_LINES).join('\n'))
    .slice(0, FOLDED_MAX_CHARS)
    .join('');
  return folded.length < text.length ? `${folded.trimEnd()}…` : text;
}

export function BotGroupSelectionQuoteChips({
  quotes,
  onRemove,
}: {
  quotes: GroupSelectionQuotes;
  onRemove: (quote: BotGroupSelectionQuote) => void;
}) {
  const { t } = useI18n();
  if (quotes.length === 0) return null;
  return (
    <div className="nara-bg-composer-snippets">
      {quotes.map((quote, index) => (
        <div key={index} className="nara-bg-composer-quote is-snippet">
          <TextQuote size={13} aria-hidden="true" />
          <span className="nara-bg-composer-quote-author">{quote.authorName}</span>
          <span className="nara-bg-composer-quote-text">
            {quote.text.slice(0, CHIP_MAX_CHARS).replace(/\s+/g, ' ')}
          </span>
          <button
            type="button"
            className="nara-icon-btn nara-bg-composer-quote-close"
            onClick={() => onRemove(quote)}
            aria-label={t('botGroup.quote.remove')}
            title={t('botGroup.quote.remove')}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function BotGroupSelectionQuoteBlock({ quote }: { quote: BotGroupSelectionQuote }) {
  const [expanded, setExpanded] = useState(false);
  const folded = useMemo(() => foldQuote(quote.text), [quote.text]);
  return (
    <blockquote className="nara-bg-quote-block is-snippet">
      {folded === quote.text ? (
        <span className="nara-bg-quote-author">{quote.authorName}</span>
      ) : (
        <button
          type="button"
          className="nara-bg-quote-author nara-bg-snippet-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{quote.authorName}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      )}
      <span className="nara-bg-snippet-text">{expanded ? quote.text : folded}</span>
    </blockquote>
  );
}
