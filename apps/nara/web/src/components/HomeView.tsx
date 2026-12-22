import { useMemo, type ReactNode, type Ref } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  MessageCircleQuestion,
  Plus,
  Server,
  TriangleAlert,
} from 'lucide-react';
import { sortByUpcoming } from '../automationTimeline';
import { useDeviceVitals } from '../deviceVitals';
import { formatCompactAge } from '../compactTime';
import { useExecutorPresence } from '../executorPresence';
import { attentionKind, buildHomeDesk, type AttentionKind } from '../homeDesk';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import { createBuddyOwnerResolver } from '../net/buddyTasks';
import { getThreadRecencyTimestamp } from '../threadFilters';
import { threadRowHref, threadRowLinkProps } from '../threadRowLink';
import type { BuddyProfile, RunnerDevice, UnifiedSchedule, UnifiedThread } from '../types';
import { useHorizontalScrollStrip } from '../useHorizontalScrollStrip';
import { useListReorderMotion } from '../useListReorderMotion';
import { useMinuteClock } from '../useMinuteClock';
import { useTimelineRunHistory } from '../useTimelineRunHistory';
import { AutomationTimeline } from './AutomationTimeline';
import { BuddyAvatar } from './BuddyAvatar';
import { DevicePlatformGlyph, LatencyBars, RUNNER_STATE_LABEL_KEY, runnerStateKind } from './deviceVisuals';
import { DeviceVitalsGlyph } from './DeviceVitals';
import { usePrimedThreadPrs } from '../usePrMarks';
import { ThreadPrMark } from './PrMarks';
import { ThreadCrystal } from './ThreadCrystal';

const HOME_PR_READS = 8;
const HOME_TIMELINE_LANES = 4;
const HOME_TIMELINE_PAST_HOURS = 6;

const ATTENTION_ICON: Record<AttentionKind, typeof Check> = {
  awaiting: MessageCircleQuestion,
  error: TriangleAlert,
  unreadDone: Check,
};

function DeskSection({
  title,
  count,
  tone,
  onMore,
  children,
}: {
  title: string;
  count?: number;
  tone?: 'needs' | 'running';
  onMore?: () => void;
  children: ReactNode;
}) {
  return (
    <section className={`nara-desk-section ${tone ?? ''}`} aria-label={title}>
      <h2 className="nara-desk-section-head">
        {onMore ? (
          <button type="button" className="nara-desk-section-link" onClick={onMore}>
            <span>{title}</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        ) : (
          <span>{title}</span>
        )}
        {count !== undefined && <span className="nara-desk-count">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

function ThreadCardRow({
  threads,
  variant,
  now,
  resolveBuddy,
  onOpenThread,
}: {
  threads: readonly UnifiedThread[];
  variant: 'attention' | 'running' | 'recent';
  now: number;
  resolveBuddy: (thread: UnifiedThread) => BuddyProfile | null;
  onOpenThread: (thread: UnifiedThread) => void;
}) {
  const { t } = useI18n();
  const presence = useExecutorPresence();
  const order = threads.map((thread) => thread.id).join('\n');
  const strip = useHorizontalScrollStrip<HTMLDivElement>(order, { wheel: false });
  useListReorderMotion(strip.ref, order);
  const page = (direction: 1 | -1) => {
    const row = strip.ref.current;
    if (!row) return;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    row.scrollBy({ left: direction * row.clientWidth * 0.8, behavior: calm ? 'auto' : 'smooth' });
  };
  return (
    <div className="nara-desk-strip">
      <div
        ref={strip.ref}
        className={`nara-desk-cards ${strip.edgeClassName}`.trim()}
        role="list"
        onScroll={strip.onScroll}
        data-owns-horizontal-swipe="true"
      >
        {threads.map((thread) => {
          const title = formatThreadDisplayTitle(thread.title, t);
          const waiting = variant === 'attention' ? attentionKind(thread) : null;
          const WaitingIcon = waiting ? ATTENTION_ICON[waiting] : null;
          const buddy = resolveBuddy(thread);
          const offline = presence(thread.executorId, thread.executorOnline) === 'offline';
          const age = formatCompactAge(getThreadRecencyTimestamp(thread), now, t);
          const place = thread.projectName ?? thread.executorName;
          return (
            <div key={thread.id} role="listitem" className="nara-desk-card-slot" data-motion-key={thread.id}>
              <a
                {...threadRowLinkProps(threadRowHref(thread, { statusMode: 'active' }), () =>
                  onOpenThread(thread),
                )}
                className={`nara-desk-card is-${waiting ?? variant} ${offline ? 'is-offline' : ''}`}
              >
                <span className="nara-desk-card-head">
                  <span className={`nara-desk-card-icon ${thread.running ? 'running' : ''}`}>
                    {buddy ? (
                      <BuddyAvatar buddy={buddy} size={16} />
                    ) : (
                      <ThreadCrystal running={thread.running} />
                    )}
                  </span>
                  <span className="nara-desk-card-title" title={title}>
                    {title}
                  </span>
                  {age && <time className="nara-desk-card-age">{age}</time>}
                </span>
                <span className="nara-desk-card-preview">{thread.preview}</span>
                <span className="nara-desk-card-foot">
                  {WaitingIcon && <WaitingIcon className="nara-desk-card-kind" size={13} aria-hidden="true" />}
                  {waiting && waiting !== 'awaiting' && (
                    <span className="nara-desk-card-state">{t(`buddy.tasks.status.${waiting}`)}</span>
                  )}
                  <span className="nara-desk-card-place">{place}</span>
                  <ThreadPrMark threadId={thread.id} />
                </span>
              </a>
            </div>
          );
        })}
      </div>
      {strip.edges.left && (
        <button
          type="button"
          className="nara-desk-page is-left"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => page(-1)}
        >
          <ChevronLeft size={16} />
        </button>
      )}
      {strip.edges.right && (
        <button
          type="button"
          className="nara-desk-page is-right"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => page(1)}
        >
          <ChevronRight size={16} />
        </button>
      )}
    </div>
  );
}

export function HomeView({
  threads,
  schedules,
  runners,
  onlineRunnerCount,
  leadingControl,
  composerSlotRef,
  canCreateThread,
  buddies,
  onNewThread,
  onOpenThread,
  onOpenSchedule,
  onOpenAutomations,
  onOpenRunners,
}: {
  threads: readonly UnifiedThread[];
  schedules: readonly UnifiedSchedule[];
  runners: readonly RunnerDevice[];
  onlineRunnerCount: number;
  leadingControl?: ReactNode;
  composerSlotRef: Ref<HTMLDivElement>;
  canCreateThread: boolean;
  buddies: BuddyProfile[];
  onNewThread: () => void;
  onOpenThread: (thread: UnifiedThread) => void;
  onOpenSchedule: (schedule: UnifiedSchedule) => void;
  onOpenAutomations: () => void;
  onOpenRunners: () => void;
}) {
  const { t } = useI18n();
  const now = useMinuteClock();
  const desk = useMemo(() => buildHomeDesk(threads), [threads]);
  const upcoming = useMemo(
    () =>
      sortByUpcoming(
        schedules.filter((item) => item.running || (item.status === 'active' && !item.manual)),
      ).slice(0, HOME_TIMELINE_LANES),
    [schedules],
  );
  const devices = useMemo(
    () => [...runners].sort((a, b) => Number(b.online) - Number(a.online) || Number(b.busy) - Number(a.busy)),
    [runners],
  );
  const vitals = useDeviceVitals(devices, { active: true });
  const history = useTimelineRunHistory(upcoming, HOME_TIMELINE_PAST_HOURS * 3_600_000);
  const quiet = desk.attention.length === 0 && desk.running.length === 0;
  usePrimedThreadPrs(
    [...desk.attention, ...desk.running, ...(quiet ? desk.recent : [])]
      .filter((thread) => thread.executorOnline)
      .slice(0, HOME_PR_READS)
      .map((thread) => thread.id),
  );
  const buddyOwners = useMemo(() => createBuddyOwnerResolver(buddies), [buddies]);
  const resolveBuddy = buddyOwners.resolveCreatorBuddy;
  const cardProps = { now, resolveBuddy, onOpenThread };
  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
      <div className="nara-desk">
        <div className="nara-desk-hero">
          <span className="nara-desk-crystal" aria-hidden="true">
            <ThreadCrystal running={desk.running.length > 0} size={44} />
          </span>
          {canCreateThread ? (
            <div ref={composerSlotRef} className="nara-desk-composer" />
          ) : (
            <div className="nara-desk-composer is-offline">
              <button type="button" className="nara-pill-cta" disabled onClick={onNewThread}>
                <Plus size={15} />
                <span>{t('home.newThread')}</span>
              </button>
              <button type="button" className="nara-pill-secondary" onClick={onOpenRunners}>
                <Server size={14} />
                <span>{t('home.onlineCount', { count: onlineRunnerCount })}</span>
              </button>
            </div>
          )}
        </div>

        {desk.attention.length > 0 && (
          <DeskSection title={t('threads.needYou')} count={desk.attention.length} tone="needs">
            <ThreadCardRow threads={desk.attention} variant="attention" {...cardProps} />
          </DeskSection>
        )}
        {desk.running.length > 0 && (
          <DeskSection title={t('threads.running')} count={desk.running.length} tone="running">
            <ThreadCardRow threads={desk.running} variant="running" {...cardProps} />
          </DeskSection>
        )}
        {quiet && desk.recent.length > 0 && (
          <DeskSection title={t('home.recent')}>
            <ThreadCardRow threads={desk.recent} variant="recent" {...cardProps} />
          </DeskSection>
        )}

        <div className="nara-desk-lower">
          {upcoming.length > 0 && (
            <DeskSection title={t('automations.title')} onMore={onOpenAutomations}>
              <div className="nara-desk-panel">
                <AutomationTimeline
                  schedules={upcoming}
                  pastHours={HOME_TIMELINE_PAST_HOURS}
                  futureHours={18}
                  tickHours={6}
                  compact
                  history={history}
                  onSelect={onOpenSchedule}
                />
              </div>
            </DeskSection>
          )}
          {devices.length > 0 && (
            <DeskSection title={t('status.tab.devices')} onMore={onOpenRunners}>
              <div className="nara-desk-panel nara-desk-devices" role="list">
                {devices.map((runner) => {
                  const state = runnerStateKind(runner);
                  return (
                    <div key={runner.deviceId} role="listitem">
                      <button
                        type="button"
                        className={`nara-desk-device ${state}`}
                        onClick={onOpenRunners}
                      >
                        <DevicePlatformGlyph platform={runner.platform} size={15} />
                        <span className="nara-desk-device-name">{runner.name}</span>
                        <DeviceVitalsGlyph vitals={vitals.get(runner.deviceId)} />
                        <span className="nara-desk-device-state">{t(RUNNER_STATE_LABEL_KEY[state])}</span>
                        <LatencyBars rttMs={runner.rttMs} online={runner.online} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </DeskSection>
          )}
        </div>
      </div>
    </div>
  );
}
