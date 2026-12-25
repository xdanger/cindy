import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Ban,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Copy,
  Minus,
  TimerOff,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  prCheckNotPassed,
  type PrCheckItem,
  type PrCheckState,
  type PrDetails,
  type PrReviewer,
} from '@cindy/maker-shared';
import { useI18n, type MessageKey } from '../i18n';
import { resolvePrSignal, type PrSignalTone } from '../prSignal';
import { prCommentCount, type OkPrStatus, type ThreadPrEntry } from '../prStatus';
import { copyTextToClipboard } from '../threadContextMenuModel';
import { formatActivityDuration } from '../transcriptModel';
import { useVisibleClock } from '../useDocumentVisible';
import { usePrDetails } from '../usePrDetails';
import { formatRelativeMessageTime } from './MessageActionBar';
import { prChecksLabel, prSignalHint } from './PrStatusParts';
import { Reveal } from './Reveal';

const MAX_SKELETON_ROWS = 6;
const CHECKS_SHOWN_WHOLE = 8;
const COPIED_SHOWN_MS = 1_600;
const SKELETON_WIDTHS = [62, 44, 71, 38, 55, 48];

const CHECK_LABELS: Readonly<Record<PrCheckState, MessageKey>> = {
  failed: 'thread.pr.checks.failed',
  cancelled: 'thread.pr.checks.cancelled',
  timedOut: 'thread.pr.checks.timedOut',
  running: 'thread.pr.checks.running',
  queued: 'thread.pr.checks.queued',
  passed: 'thread.pr.checks.passed',
  skipped: 'thread.pr.checks.skipped',
};

const CHECK_ICONS: Readonly<Record<Exclude<PrCheckState, 'running'>, LucideIcon>> = {
  failed: X,
  cancelled: Ban,
  timedOut: TimerOff,
  queued: CircleDashed,
  passed: Check,
  skipped: Minus,
};

function useNow(running: boolean): number {
  return useVisibleClock(1000, running);
}

function CheckIcon({ state }: { state: PrCheckState }) {
  if (state === 'running') {
    return <span className="nara-pr-detail-running-dot" aria-hidden="true" />;
  }
  const Icon = CHECK_ICONS[state];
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
): { key: MessageKey; tone: PrSignalTone } | null {
  const decision = status.reviewDecision;
  const asked =
    decision === 'CHANGES_REQUESTED' || reviewers?.some((r) => r.verdict === 'changesRequested');
  if (asked && decision !== 'APPROVED') {
    return { key: 'thread.pr.headline.changesRequested', tone: 'act' };
  }
  if (decision === 'APPROVED') return { key: 'thread.pr.detail.approved', tone: 'good' };
  if (decision === 'REVIEW_REQUIRED') {
    return { key: 'thread.pr.headline.reviewRequired', tone: 'wait' };
  }
  return reviewers?.length ? { key: 'thread.pr.detail.approved', tone: 'good' } : null;
}

function mergeState(status: OkPrStatus): { key: MessageKey; tone: PrSignalTone } | null {
  if (status.status !== 'open' && status.status !== 'draft') return null;
  if (status.mergeState === 'DIRTY' || status.conflicts === true) {
    return { key: 'thread.pr.headline.conflict', tone: 'bad' };
  }
  switch (status.mergeState) {
    case 'BEHIND':
      return { key: 'thread.pr.headline.behind', tone: 'act' };
    case 'BLOCKED':
      return { key: 'pr.signal.blocked', tone: 'wait' };
    case 'CLEAN':
    case 'HAS_HOOKS':
    case 'UNSTABLE':
      return {
        key: status.status === 'draft' ? 'pr.detail.clean' : 'thread.pr.headline.ready',
        tone: 'good',
      };
    default:
      return status.conflicts === false ? { key: 'pr.detail.clean', tone: 'good' } : null;
  }
}

const isOpenCheck = (check: PrCheckItem) =>
  prCheckNotPassed(check.state) || check.state === 'running' || check.state === 'queued';

function CheckRows({ checks, now }: { checks: readonly PrCheckItem[]; now: number }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { first, rest } = useMemo(() => {
    if (checks.length <= CHECKS_SHOWN_WHOLE) return { first: checks, rest: [] };
    return { first: checks.filter(isOpenCheck), rest: checks.filter((check) => !isOpenCheck(check)) };
  }, [checks]);
  const rows = (items: readonly PrCheckItem[]) => (
    <ul className="nara-pr-detail-list nara-pr-detail-checks">
      {items.map((check, index) => (
        <CheckRow key={check.id} check={check} now={now} index={index} />
      ))}
    </ul>
  );
  const passed = rest.filter((check) => check.state === 'passed').length;
  const restLabel = prChecksLabel(
    { total: rest.length, failed: 0, pending: 0, passed, skipped: rest.length - passed },
    t,
  );
  return (
    <>
      {first.length > 0 && rows(first)}
      {rest.length > 0 && (
        <>
          <button
            type="button"
            className="nara-pr-fold"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronRight
              size={12}
              className={`nara-pr-card-chevron${open ? ' is-open' : ''}`}
              aria-hidden="true"
            />
            <span>{restLabel}</span>
          </button>
          <Reveal open={open}>{rows(rest)}</Reveal>
        </>
      )}
    </>
  );
}

function BranchLine({ branch, baseBranch }: { branch: string; baseBranch?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const label = t(copied ? 'pr.detail.copied' : 'pr.detail.copyBranch');
  const Icon = copied ? Check : Copy;
  return (
    <span className="nara-pr-detail-branch">
      <button
        type="button"
        title={label}
        aria-label={`${label}: ${branch}`}
        onClick={async () => {
          if (!(await copyTextToClipboard(branch))) return;
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), COPIED_SHOWN_MS);
        }}
      >
        <span>{branch}</span>
        <Icon size={11} strokeWidth={2.1} aria-hidden="true" />
      </button>
      {baseBranch && <span className="nara-pr-detail-base">{`→ ${baseBranch}`}</span>}
    </span>
  );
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
  const allPassed = checks !== null && checks.passed === checks.total;
  const unresolved = status.unresolvedCount;
  const comments = prCommentCount(status);
  const reviewers = details?.reviewers ?? null;
  const approval = approvalState(status, reviewers);
  const merge = mergeState(status);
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
            <span
              className="nara-pr-detail-value"
              data-tone={checks.failed > 0 ? 'bad' : undefined}
              title={checksLabel}
            >
              {allPassed ? `${checks.passed}/${checks.total}` : checksLabel}
            </span>
          ) : (
            none
          )}
        </div>
        {rows && rows.length > 0 ? (
          <CheckRows checks={rows} now={now} />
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
        ) : null}
      </section>

      <section className="nara-pr-detail-section">
        <div className="nara-pr-detail-row-head">
          <span className="nara-pr-detail-label">{t('thread.pr.detail.comments')}</span>
          {comments != null ? (
            <span className="nara-pr-detail-value" data-tone={unresolved ? 'act' : undefined}>
              {comments.toLocaleString(locale)}
              {unresolved ? ` · ${t('thread.pr.detail.unresolved', { count: unresolved })}` : null}
            </span>
          ) : unresolved == null ? (
            none
          ) : unresolved > 0 ? (
            <span className="nara-pr-detail-value" data-tone="act">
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
                  data-tone={approved ? 'good' : 'act'}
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

      {merge && (
        <section className="nara-pr-detail-section">
          <div className="nara-pr-detail-row-head">
            <span className="nara-pr-detail-label">{t('pr.detail.merge')}</span>
            <span className="nara-pr-detail-value" data-tone={merge.tone}>
              {t(merge.key)}
            </span>
          </div>
        </section>
      )}
    </>
  );
}

export function PrDetailSections({
  threadId,
  entry,
  now,
}: {
  threadId: string;
  entry: ThreadPrEntry;
  now: number;
}) {
  const { t, tp } = useI18n();
  const { details, loading } = usePrDetails(threadId, entry, true);
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const hint = prSignalHint(resolvePrSignal(entry.status), ref, t);
  const branch = status?.branch?.trim();
  const baseBranch = status?.baseBranch?.trim();
  const observedAt = status?.observedAt;

  return (
    <div className="nara-pr-detail" data-state={status?.status ?? 'unknown'}>
      <div className="nara-pr-detail-sub">
        <span className="nara-pr-detail-repo">{`${ref.owner}/${ref.repo}`}</span>
        {branch && <BranchLine branch={branch} baseBranch={baseBranch} />}
      </div>
      {hint && <p className="nara-pr-detail-hint">{hint}</p>}
      {status && <StatusSections status={status} details={details} loading={loading} />}
      {observedAt !== undefined && observedAt > 0 && (
        <p className="nara-pr-detail-observed">
          {t('pr.checkedAt', { time: formatRelativeMessageTime(observedAt, t, tp, now) })}
        </p>
      )}
    </div>
  );
}
