import { useState } from 'react';
import { useI18n } from '../../i18n';
import type { TurnDiffHunk, TurnFileDiff } from '../../net/gitReview';

const INITIAL_LINES = 400;
const NO_TEXT_KINDS = new Set(['too-large', 'large-text', 'unrenderable']);

export function DiffLines({
  label,
  hunks,
  numbered = true,
}: {
  label: string;
  hunks: readonly TurnDiffHunk[];
  numbered?: boolean;
}) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const total = hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  let budget = showAll ? Number.POSITIVE_INFINITY : INITIAL_LINES;

  return (
    <div className={`nara-diff${numbered ? '' : ' is-unnumbered'}`} role="region" aria-label={label} tabIndex={0}>
      <div className="nara-diff-sheet">
        {hunks.map((hunk, position) => {
          if (budget <= 0) return null;
          const lines = hunk.lines.slice(0, budget);
          budget -= lines.length;
          return (
            <div key={`${hunk.index}:${position}`} className="nara-diff-hunk">
              {hunk.header ? (
                <div className="nara-diff-hunk-head">{hunk.header}</div>
              ) : position > 0 ? (
                <div className="nara-diff-gap" aria-hidden="true" />
              ) : null}
              {lines.map((line) => (
                <div key={line.index} className={`nara-diff-line is-${line.type}`}>
                  {numbered && (
                    <>
                      <span className="nara-diff-ln is-old" aria-hidden="true">
                        {line.oldLineNumber ?? ''}
                      </span>
                      <span className="nara-diff-ln is-new" aria-hidden="true">
                        {line.newLineNumber ?? line.oldLineNumber ?? ''}
                      </span>
                    </>
                  )}
                  <span className="nara-diff-sign" aria-hidden="true">
                    {line.type === 'add' ? '+' : line.type === 'delete' ? '−' : ''}
                  </span>
                  <span className="nara-diff-code">{line.content || ' '}</span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {!showAll && total > INITIAL_LINES && (
        <button type="button" className="nara-diff-more" onClick={() => setShowAll(true)}>
          {t('workspace.diff.showAll', { count: total })}
        </button>
      )}
    </div>
  );
}

export function FileDiffBody({ diff }: { diff: TurnFileDiff }) {
  const { t } = useI18n();
  if (diff.error) return <div className="nara-diff-note is-error">{diff.error}</div>;
  if (diff.isBinary || diff.kind === 'binary') {
    return <div className="nara-diff-note">{t('turnChanges.binaryFile')}</div>;
  }
  if (diff.hunks.length > 0) return <DiffLines label={diff.path} hunks={diff.hunks} />;
  if (diff.isTooLarge || NO_TEXT_KINDS.has(diff.kind)) {
    return <div className="nara-diff-note">{t('turnChanges.tooLarge')}</div>;
  }
  if (diff.rawPatch.trim()) {
    return <pre className="nara-turnchanges-raw">{diff.rawPatch}</pre>;
  }
  return <div className="nara-diff-note">{t('turnChanges.emptyDiff')}</div>;
}
