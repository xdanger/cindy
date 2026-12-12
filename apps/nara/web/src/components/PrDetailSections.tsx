import { useEffect, useState, type CSSProperties } from 'react';
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Minus,
  X,
} from 'lucide-react';
import type { PrCheckItem, PrCheckState, PrDetails, PrReviewer } from '@cindy/maker-shared';
import { useI18n, type MessageKey } from '../i18n';
import {
  prCommentCount,
  resolvePrHeadline,
  type OkPrStatus,
  type PrTone,
  type ThreadPrEntry,
} from '../prStatus';
import { formatActivityDuration } from '../transcriptModel';
import { usePrDetails } from '../usePrDetails';
import { ChecksMeter, HEADLINE_ICONS, prChecksLabel, prHeadlineText } from './PrStatusParts';

const MAX_SKELETON_ROWS = 6;
const SKELETON_WIDTHS = [62, 44, 71, 38, 55, 48];

const CHECK_LABELS: Readonly<Record<PrCheckState, MessageKey>> = {
  failed: 'thread.pr.checks.failed',
  running: 'thread.pr.checks.running',
  queued: 'thread.pr.checks.queued',
  passed: 'thread.pr.checks.passed',
  skipped: 'thread.pr.checks.skipped',
};

function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

function CheckIcon({ state }: { state: PrCheckState }) {
  if (state === 'running') {
    return <span className="nara-pr-detail-running-dot" aria-hidden="true" />;
  }
  const Icon =
    state === 'failed'
      ? X
      : state === 'passed'
        ? Check
        : state === 'skipped'
          ? Minus
          : CircleDashed;
  return <Icon size={13} strokeWidth={2.4} aria-hidden="true" />;
}

function CheckRow({ check, now, index }: { check: PrCheckItem; now: number; index: number }) {
  const { t, locale } = useI18n();
  const took =
    check.startedAt === undefined || check.state === 'queued'
      ? null
      : check.state === 'running'
        ? now - check.startedAt
        : check.completedAt !== undefined
          ? check.completedAt - check.startedAt
          : null;
  const label = t(CHECK_LABELS[check.state]);
  const body = (
    <>
      <span className="nara-pr-detail-check-icon" title={label} role="img" aria-label={label}>
        <CheckIcon state={check.state} />
      </span>
      <span className="nara-pr-detail-check-name">{check.name}</span>
      {took !== null && took >= 0 && (
        <span className="nara-pr-detail-check-time">{formatActivityDuration(took, locale)}</span>
      )}
    </>
  );
  const shared = {
    className: 'nara-pr-detail-check',
    'data-state': check.state,
    style: { '--i': Math.min(index, 10) } as CSSProperties,
  };
  return (
    <li>
      {check.url ? (
        <a {...shared} href={check.url} target="_blank" rel="noreferrer">
          {body}
        </a>
      ) : (
        <span {...shared}>{body}</span>
      )}
    </li>
  );
}

function approvalState(
  status: OkPrStatus,
  reviewers: readonly PrReviewer[] | null,
): { key: MessageKey; tone: PrTone } | null {
  const decision = status.reviewDecision;
  const asked =
    decision === 'CHANGES_REQUESTED' || reviewers?.some((r) => r.verdict === 'changesRequested');
  if (asked && decision !== 'APPROVED') {
    return { key: 'thread.pr.headline.changesRequested', tone: 'wait' };
  }
  if (decision === 'APPROVED') return { key: 'thread.pr.detail.approved', tone: 'good' };
  if (decision === 'REVIEW_REQUIRED') {
    return { key: 'thread.pr.headline.reviewRequired', tone: 'wait' };
  }
  return reviewers?.length ? { key: 'thread.pr.detail.approved', tone: 'good' } : null;
}

function StatusSections({
  status,
  details,
  loading,
}: {
  status: OkPrStatus;
  details: PrDetails | null;
  loading: boolean;
}) {
  const { t, locale } = useI18n();
  const checks = status.checks ?? null;
  const rows = details?.checks ?? null;
  const now = useNow(rows?.some((check) => check.state === 'running') === true);
  const checksLabel = prChecksLabel(checks, t);
  const unresolved = status.unresolvedCount;
  const comments = prCommentCount(status);
  const reviewers = details?.reviewers ?? null;
  const approval = approvalState(status, reviewers);
  const none = (
    <span className="nara-pr-detail-value" data-tone="none">
      —
    </span>
  );

  return (
    <>
      <section className="nara-pr-detail-section">
        <div className="nara-pr-detail-row-head">
          <span className="nara-pr-detail-label">{t('thread.pr.detail.checks')}</span>
          {checks && checks.total > 0 ? (
            <>
              <ChecksMeter status={status} label={checksLabel} />
              <span className="nara-pr-detail-value">
                {`${checks.total - checks.pending}/${checks.total}`}
              </span>
            </>
          ) : (
            none
          )}
        </div>
        {rows && rows.length > 0 ? (
          <ul className="nara-pr-detail-list nara-pr-detail-checks">
            {rows.map((check, index) => (
              <CheckRow key={check.id} check={check} now={now} index={index} />
            ))}
          </ul>
        ) : loading && checks && checks.total > 0 ? (
          <div className="nara-pr-detail-skeleton" aria-hidden="true">
            {Array.from({ length: Math.min(checks.total, MAX_SKELETON_ROWS) }, (_, index) => (
              <span
                key={index}
                style={
                  {
                    '--i': index,
                    '--w': `${SKELETON_WIDTHS[index % SKELETON_WIDTHS.length]}%`,
                  } as CSSProperties
                }
              />
            ))}
          </div>
        ) : (
          checksLabel && <div className="nara-pr-detail-note">{checksLabel}</div>
        )}
      </section>

      <section className="nara-pr-detail-section">
        <div className="nara-pr-detail-row-head">
          <span className="nara-pr-detail-label">{t('thread.pr.detail.comments')}</span>
          {comments != null ? (
            <span className="nara-pr-detail-value" data-tone={unresolved ? 'wait' : undefined}>
              {comments.toLocaleString(locale)}
              {unresolved ? ` · ${t('thread.pr.detail.unresolved', { count: unresolved })}` : null}
            </span>
          ) : unresolved == null ? (
            none
          ) : unresolved > 0 ? (
            <span className="nara-pr-detail-value" data-tone="wait">
              {t('thread.pr.detail.unresolved', { count: unresolved })}
            </span>
          ) : (
            <span className="nara-pr-detail-value" data-tone="good">
              {t('thread.pr.detail.noneOpen')}
            </span>
          )}
        </div>
      </section>

      <section className="nara-pr-detail-section">
        <div className="nara-pr-detail-row-head">
          <span className="nara-pr-detail-label">{t('thread.pr.detail.approvals')}</span>
          {approval ? (
            <span className="nara-pr-detail-value" data-tone={approval.tone}>
              {t(approval.key)}
            </span>
          ) : (
            none
          )}
        </div>
        {reviewers && reviewers.length > 0 && (
          <ul className="nara-pr-detail-reviewers">
            {reviewers.map((reviewer, index) => {
              const approved = reviewer.verdict === 'approved';
              const label = t(
                approved ? 'thread.pr.detail.approved' : 'thread.pr.headline.changesRequested',
              );
              const Icon = approved ? CircleCheck : CircleAlert;
              return (
                <li
                  key={reviewer.login}
                  data-tone={approved ? 'good' : 'wait'}
                  title={label}
                  style={{ '--i': Math.min(index, 10) } as CSSProperties}
                >
                  <Icon size={12} strokeWidth={2.3} role="img" aria-label={label} />
                  <span>{reviewer.login}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}

export function PrDetailSections({
  threadId,
  entry,
}: {
  threadId: string;
  entry: ThreadPrEntry;
}) {
  const { t, locale } = useI18n();
  const { details, loading } = usePrDetails(threadId, entry, true);
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const headline = resolvePrHeadline(entry.status);
  const HeadlineIcon = HEADLINE_ICONS[headline.key];
  const repo = `${ref.owner}/${ref.repo}`;
  const fullTitle = status?.title?.trim() || '';
  const branch = status?.branch?.trim();
  const baseBranch = status?.baseBranch?.trim();

  return (
    <div className="nara-pr-detail" data-state={status?.status ?? 'unknown'}>
      <div className="nara-pr-detail-summary">
        {fullTitle && <div className="nara-pr-detail-full-title">{fullTitle}</div>}
        <div className="nara-pr-detail-sub">
          <span className="nara-pr-detail-repo">{repo}</span>
          {branch && (
            <span
              className="nara-pr-detail-branch"
              title={baseBranch ? `${branch} → ${baseBranch}` : branch}
            >
              <span>{branch}</span>
              {baseBranch && <span className="nara-pr-detail-base">{`→ ${baseBranch}`}</span>}
            </span>
          )}
        </div>
        <div className="nara-pr-detail-headline" data-tone={headline.tone}>
          {HeadlineIcon && <HeadlineIcon size={12} strokeWidth={2.3} aria-hidden="true" />}
          <span>{prHeadlineText(headline, locale, t)}</span>
        </div>
      </div>
      {status && <StatusSections status={status} details={details} loading={loading} />}
    </div>
  );
}
