import { useLayoutEffect, useRef } from 'react';
import {
  ArrowDownToLine,
  Ban,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleSlash,
  Eye,
  KeyRound,
  Lock,
  MessageSquare,
  SquareTerminal,
  TriangleAlert,
  UserCheck,
  X,
  type LucideIcon,
} from 'lucide-react';
import { prNumberLabel, type PrChecksSummary, type SessionPrRef } from '@cindy/maker-shared';
import { translatePlural, type MessageKey, type SupportedLocale } from '../i18n';
import { animateOnce } from '../motionTokens';
import type { OkPrStatus, ThreadPrEntry } from '../prStatus';
import type { PrMark, PrMarkKey, PrSignal, PrSignalKey } from '../prSignal';
import { PrFlatGlyph } from './PrFlatGlyph';
import { PrGlyph } from './PrGlyph';

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;
type Plural = readonly [one: MessageKey, many: MessageKey];

const SIGNAL_TEXT: Readonly<Record<PrSignalKey, MessageKey | Plural>> = {
  conflict: 'thread.pr.headline.conflict',
  checksFailed: ['thread.pr.headline.checksFailedOne', 'thread.pr.headline.checksFailedMany'],
  changesRequested: 'thread.pr.headline.changesRequested',
  threadsOpen: ['thread.pr.headline.threadsOpenOne', 'thread.pr.headline.threadsOpenMany'],
  optionalFailed: ['pr.signal.optionalFailedOne', 'pr.signal.optionalFailedMany'],
  behind: 'thread.pr.headline.behind',
  ready: 'thread.pr.headline.ready',
  approved: 'pr.signal.approved',
  checksRunning: ['thread.pr.headline.checksRunningOne', 'thread.pr.headline.checksRunningMany'],
  reviewRequired: 'thread.pr.headline.reviewRequired',
  blocked: 'pr.signal.blocked',
  checksPassed: 'thread.pr.headline.checksPassed',
  draft: 'thread.pr.headline.draft',
  open: 'thread.pr.headline.open',
  signIn: 'pr.signal.signIn',
  sso: 'pr.signal.sso',
  cliMissing: 'pr.signal.cliMissing',
  unsupported: 'pr.signal.unsupported',
  unavailable: 'thread.pr.headline.unavailable',
  unread: 'pr.signal.unread',
  gone: 'pr.signal.gone',
  closed: 'thread.pr.headline.closed',
  merged: 'thread.pr.headline.merged',
};

const SIGNAL_HINTS: Readonly<Partial<Record<PrSignalKey, MessageKey>>> = {
  signIn: 'pr.hint.signIn',
  sso: 'pr.hint.sso',
  cliMissing: 'pr.hint.cliMissing',
  unsupported: 'pr.hint.unsupported',
  unavailable: 'pr.hint.unavailable',
  gone: 'pr.hint.gone',
};

export const SIGNAL_ICONS: Readonly<Partial<Record<PrSignalKey, LucideIcon>>> = {
  conflict: TriangleAlert,
  checksFailed: X,
  changesRequested: CircleAlert,
  threadsOpen: MessageSquare,
  optionalFailed: X,
  behind: ArrowDownToLine,
  ready: CircleCheck,
  approved: UserCheck,
  checksRunning: CircleDashed,
  reviewRequired: Eye,
  blocked: Lock,
  checksPassed: Check,
  signIn: KeyRound,
  sso: KeyRound,
  cliMissing: SquareTerminal,
  unsupported: ArrowDownToLine,
  unavailable: CircleHelp,
  unread: CircleHelp,
  gone: Ban,
};

const MARK_ICONS: Readonly<Record<PrMarkKey, LucideIcon>> = {
  changesRequested: CircleAlert,
  approved: UserCheck,
  threads: MessageSquare,
  failed: X,
};

const MARK_TEXT: Readonly<Record<PrMarkKey, MessageKey>> = {
  changesRequested: 'thread.pr.headline.changesRequested',
  approved: 'pr.signal.approved',
  threads: 'thread.pr.threads',
  failed: 'thread.pr.checks.failed',
};

function prToolName(ref: Pick<SessionPrRef, 'provider'>): string {
  return ref.provider === 'gitlab' ? 'glab' : 'gh';
}

export function prSignalText(
  signal: PrSignal,
  ref: Pick<SessionPrRef, 'provider'>,
  locale: SupportedLocale,
  t: Translate,
): string {
  const text = SIGNAL_TEXT[signal.key];
  return typeof text === 'string'
    ? t(text, { tool: prToolName(ref) })
    : translatePlural(locale, signal.count ?? 0, text[0], text[1]);
}

export function prSignalHint(
  signal: PrSignal,
  ref: Pick<SessionPrRef, 'provider'>,
  t: Translate,
): string | null {
  const hint = SIGNAL_HINTS[signal.key];
  return hint ? t(hint, { tool: prToolName(ref) }) : null;
}

export function prMarkText(mark: PrMark, t: Translate): string {
  return mark.count === undefined ? t(MARK_TEXT[mark.key]) : `${t(MARK_TEXT[mark.key])} ${mark.count}`;
}

export function prChecksLabel(checks: PrChecksSummary | null | undefined, t: Translate): string {
  if (!checks) return '';
  const kinds: ReadonlyArray<readonly [MessageKey, number]> = [
    ['thread.pr.checks.failed', checks.failed],
    ['thread.pr.checks.running', checks.pending],
    ['thread.pr.checks.passed', checks.passed],
    ['thread.pr.checks.skipped', checks.skipped],
  ];
  return kinds
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${t(label)} ${count}`)
    .join(' · ');
}

export function prFullName(ref: SessionPrRef): string {
  return `${ref.owner}/${ref.repo}${prNumberLabel(ref)}`;
}

export function prEntryTitle(entry: ThreadPrEntry): string {
  return (entry.status?.ok && entry.status.title?.trim()) || `${entry.ref.owner}/${entry.ref.repo}`;
}

export function isPrWorking(status: OkPrStatus | null): boolean {
  return (
    (status?.status === 'open' || status?.status === 'draft') && (status.checks?.pending ?? 0) > 0
  );
}

export function PrSignalIcon({ signal, size = 12 }: { signal: PrSignal; size?: number }) {
  const Icon = SIGNAL_ICONS[signal.key];
  return Icon ? (
    <Icon
      size={size}
      strokeWidth={2.3}
      className="nara-pr-signal-icon"
      data-signal={signal.key}
      aria-hidden="true"
    />
  ) : null;
}

export function PrSignalLabel({
  signal,
  text,
  animate,
}: {
  signal: PrSignal;
  text: string;
  animate: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!animate) return;
    animateOnce(
      ref.current,
      [
        { opacity: 0, transform: 'translateY(3px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      'enter',
    );
  }, []);
  return (
    <span ref={ref} className="nara-pr-signal" data-tone={signal.tone} data-signal={signal.key}>
      <PrSignalIcon signal={signal} />
      <span className="nara-pr-signal-text">{text}</span>
    </span>
  );
}

export function PrMarkIcon({ mark }: { mark: PrMark }) {
  const Icon = MARK_ICONS[mark.key];
  return (
    <span className="nara-pr-card-mark" data-tone={mark.tone} data-mark={mark.key}>
      <Icon size={12} strokeWidth={2.2} aria-hidden="true" />
      {mark.count !== undefined && <span>{mark.count}</span>}
    </span>
  );
}

const FLAT_BELOW_PX = 18;

export function PrStateFigure({
  status,
  size,
  working,
}: {
  status: OkPrStatus | null;
  size: number;
  working: boolean;
}) {
  if (status && size < FLAT_BELOW_PX) return <PrFlatGlyph state={status.status} size={size} />;
  return status ? (
    <PrGlyph state={status.status} working={working} size={size} />
  ) : (
    <CircleSlash size={size - 4} strokeWidth={1.8} aria-hidden="true" />
  );
}

export function StateGlyph({
  status,
  pending,
  animate,
}: {
  status: OkPrStatus | null;
  pending: boolean;
  animate: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const rippleRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!animate) return;
    animateOnce(
      ref.current,
      [
        { opacity: 0, transform: 'scale(0.6)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      'spring',
      'spring',
    );
    animateOnce(
      rippleRef.current,
      [
        { opacity: 0.5, transform: 'scale(1)' },
        { opacity: 0, transform: 'scale(1.9)' },
      ],
      'spring',
    );
  }, []);
  return (
    <span className="nara-pr-glyph" data-state={status?.status ?? 'unknown'} aria-hidden="true">
      <span ref={rippleRef} className="nara-pr-glyph-ripple" />
      <span ref={ref} className="nara-pr-glyph-icon">
        <PrStateFigure status={status} size={18} working={pending} />
      </span>
    </span>
  );
}

/**
 * Check results as one bar, a segment for each kind that has any: failed first, so a failure sits
 * in the same place however many others passed, and what still runs last, where it shrinks.
 */
export function ChecksMeter({ status, label }: { status: OkPrStatus; label: string }) {
  const checks = status.checks;
  if (!checks || checks.total <= 0) return null;
  const parts: Array<[kind: string, count: number]> = [
    ['failed', checks.failed],
    ['passed', checks.passed],
    ['skipped', checks.skipped],
    ['pending', checks.pending],
  ];
  return (
    <span className="nara-pr-meter" role="img" aria-label={label}>
      {parts
        .filter(([, count]) => count > 0)
        .map(([kind, count]) => (
          <span
            key={kind}
            className="nara-pr-meter-part"
            data-kind={kind}
            style={{ flexGrow: Math.max(0, count) }}
          >
            {kind === 'pending' && <span className="nara-pr-meter-sheen" />}
          </span>
        ))}
    </span>
  );
}
