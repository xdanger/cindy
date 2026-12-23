import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ArrowDown, ChevronRight } from 'lucide-react';
import {
  buildSubagentConversation,
  presentSubagentTool,
  type SubagentConversationItem,
  type SubagentToolItem,
} from '@cindy/maker-shared/subagent-conversation';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { MarkdownProse, type MarkdownMediaContext } from '../components/MarkdownProse';
import { Reveal } from '../components/Reveal';
import { useI18n } from '../i18n';
import { formatActivityDuration } from '../transcriptModel';
import { useVisibleClock } from '../useDocumentVisible';
import { SubagentStatusDot } from './SubagentStatusDot';
import {
  parseSubagentTabId,
  subagentDurationMs,
  subagentStepTarget,
  type SubagentActivityEntry,
  type SubagentChildRun,
  type SubagentProvider,
  type SubagentRunDetail,
} from './subagentModel';
import { useSubagentRun } from './useSubagentRun';
import { useSubagentRuns } from './useSubagentRuns';

const LATEST_STEPS = 2;
const LONG_TASK_CHARS = 420;
const FOLLOW_DISTANCE = 80;

type ConversationBlock =
  | { kind: 'message'; key: string; item: Exclude<SubagentConversationItem, SubagentToolItem> }
  | { kind: 'steps'; key: string; items: SubagentToolItem[] };

export function groupConversation(items: readonly SubagentConversationItem[]): ConversationBlock[] {
  const blocks: ConversationBlock[] = [];
  for (const item of items) {
    if (item.kind !== 'tool') {
      if (item.content.trim()) blocks.push({ kind: 'message', key: item.id, item });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'steps') last.items.push(item);
    else blocks.push({ kind: 'steps', key: item.id, items: [item] });
  }
  return blocks;
}

function Step({ item, running }: { item: SubagentToolItem; running: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const view = useMemo(() => presentSubagentTool(item), [item]);
  const label = view.commandLabel ? (view.input ?? view.summary) : view.summary;
  const summary = !label || label === item.toolName ? subagentStepTarget(item.inputJson) : label;
  const name = item.toolName && item.toolName !== summary ? item.toolName : '';
  const canOpen = Boolean(view.input || item.result);
  const live = running && !item.done;
  return (
    <li className="nara-agent-step">
      <button
        type="button"
        className="nara-agent-step-head"
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        onClick={() => setOpen((value) => !value)}
      >
        <SubagentStatusDot tone={live ? 'running' : item.isError ? 'failed' : 'stopped'} />
        {name && <span className="nara-agent-step-tool">{name}</span>}
        <span className="nara-agent-step-text">{summary}</span>
        {canOpen && <ChevronRight size={12} className="nara-agent-chevron" aria-hidden="true" />}
      </button>
      <Reveal open={open && canOpen}>
        <div className="nara-agent-step-body">
          {view.input && (
            <pre tabIndex={0} aria-label={t('thread.activity.input')}>
              {view.input}
            </pre>
          )}
          {item.result && (
            <pre
              tabIndex={0}
              className={item.isError ? 'is-error' : ''}
              aria-label={t(item.isError ? 'thread.activity.outputError' : 'thread.activity.output')}
            >
              {item.result}
            </pre>
          )}
        </div>
      </Reveal>
    </li>
  );
}

function Steps({ items, running }: { items: readonly SubagentToolItem[]; running: boolean }) {
  const { tp } = useI18n();
  const [all, setAll] = useState(false);
  const hidden = items.length - LATEST_STEPS;
  const earlier = hidden > 0 ? items.slice(0, hidden) : [];
  return (
    <div className="nara-agent-steps">
      {earlier.length > 0 && (
        <>
          <button
            type="button"
            className="nara-agent-more"
            aria-expanded={all}
            onClick={() => setAll((value) => !value)}
          >
            <ChevronRight size={12} className="nara-agent-chevron" aria-hidden="true" />
            <span>
              {tp(earlier.length, 'subagents.earlierStepsOne', 'subagents.earlierSteps', {
                count: earlier.length,
              })}
            </span>
          </button>
          <Reveal open={all}>
            <ul>
              {earlier.map((item) => (
                <Step key={item.id} item={item} running={running} />
              ))}
            </ul>
          </Reveal>
        </>
      )}
      <ul>
        {items.slice(-LATEST_STEPS).map((item) => (
          <Step key={item.id} item={item} running={running} />
        ))}
      </ul>
    </div>
  );
}

function Task({ text, mediaContext }: { text: string; mediaContext: MarkdownMediaContext }) {
  const { t } = useI18n();
  const long = text.length > LONG_TASK_CHARS;
  const [open, setOpen] = useState(false);
  return (
    <div className={`nara-agent-task${long && !open ? ' is-clipped' : ''}`}>
      <MarkdownProse text={text} mediaContext={mediaContext} allowPrivilegedLinks={false} />
      {long && (
        <button type="button" className="nara-agent-task-more" onClick={() => setOpen(!open)}>
          {t(open ? 'subagents.showLess' : 'subagents.showMore')}
        </button>
      )}
    </div>
  );
}

function ActivityList({ activity }: { activity: readonly SubagentActivityEntry[] }) {
  return (
    <ul className="nara-agent-activity">
      {activity.map((entry) => {
        const text = entry.summary ?? entry.lastToolName;
        return text ? (
          <li key={entry.sequence}>
            <SubagentStatusDot tone={entry.kind === 'failed' ? 'failed' : 'stopped'} />
            <span>{text}</span>
          </li>
        ) : null;
      })}
    </ul>
  );
}

function ChildRow({ child, mediaContext }: { child: SubagentChildRun; mediaContext: MarkdownMediaContext }) {
  const [open, setOpen] = useState(false);
  const body = child.error ?? child.output ?? child.task;
  return (
    <li>
      <button
        type="button"
        className="nara-agent-step-head"
        disabled={!body}
        aria-expanded={body ? open : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <SubagentStatusDot tone={child.status === 'unknown' ? 'stopped' : child.status} />
        {child.role && <span className="nara-agent-step-tool">{child.role}</span>}
        <span className="nara-agent-step-text">{child.title ?? child.task ?? child.id}</span>
        {body && <ChevronRight size={12} className="nara-agent-chevron" aria-hidden="true" />}
      </button>
      <Reveal open={open && Boolean(body)}>
        <div className="nara-agent-child-body">
          <MarkdownProse text={body ?? ''} mediaContext={mediaContext} allowPrivilegedLinks={false} />
        </div>
      </Reveal>
    </li>
  );
}

function RunFacts({ run }: { run: SubagentRunDetail }) {
  const { t, tp, locale } = useI18n();
  const now = useVisibleClock(1000, run.status === 'running');
  const facts = [
    t(`subagents.status.${run.status}`),
    formatActivityDuration(subagentDurationMs(run, now), locale),
    run.model,
    run.usage?.totalTokens
      ? t('subagents.tokens', { count: formatCompactTokens(run.usage.totalTokens) })
      : undefined,
    run.usage?.toolUses
      ? tp(run.usage.toolUses, 'subagents.stepsOne', 'subagents.steps', { count: run.usage.toolUses })
      : undefined,
  ].filter((fact): fact is string => Boolean(fact));
  return (
    <div className="nara-agent-facts">
      {facts.map((fact, index) => (
        <span key={index}>{fact}</span>
      ))}
    </div>
  );
}

function PaneNotice({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="nara-agent-notice" role="status">
      <span>{children}</span>
      {onRetry && (
        <button type="button" className="nara-agent-retry" onClick={onRetry}>
          {t('subagents.retry')}
        </button>
      )}
    </div>
  );
}

function RunPane({
  threadId,
  provider,
  runId,
  online,
  active,
  mediaContext,
}: {
  threadId: string;
  provider: SubagentProvider;
  runId: string;
  online: boolean;
  active: boolean;
  mediaContext: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const { revision } = useSubagentRuns(threadId, { enabled: online && active, watching: true });
  const { state, run, entries, readingTranscript, transcriptFailed, reload } = useSubagentRun(
    threadId,
    provider,
    runId,
    { enabled: online && active, revision },
  );
  const { items } = useMemo(() => buildSubagentConversation(entries), [entries]);
  const blocks = useMemo(() => groupConversation(items), [items]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(false);
  const [away, setAway] = useState(false);
  const running = run?.status === 'running';

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !running) return;
    if (followRef.current) el.scrollTop = el.scrollHeight;
  }, [blocks, running]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    followRef.current = distance < FOLLOW_DISTANCE;
    setAway(distance > el.clientHeight);
  }, []);

  if (!run) {
    if (!online) return <PaneNotice>{t('subagents.offline')}</PaneNotice>;
    if (state === 'loading') return <div className="nara-agent-loading" aria-busy="true" />;
    return state === 'missing' ? (
      <PaneNotice>{t('subagents.missing')}</PaneNotice>
    ) : state === 'outdated' ? (
      <PaneNotice>{t('subagents.outdated')}</PaneNotice>
    ) : (
      <PaneNotice onRetry={reload}>{t('subagents.failed')}</PaneNotice>
    );
  }

  const hasTranscript = blocks.length > 0;
  const lastMessage = [...items].reverse().find((item) => item.kind === 'subagent');
  const result = run.returnedResult?.trim();
  const showResult =
    Boolean(result) &&
    !(lastMessage && lastMessage.kind !== 'tool' && lastMessage.content.trim() === result);
  const empty =
    !hasTranscript && !showResult && run.activity.length === 0 && !run.children?.length;

  return (
    <div className="nara-agent-pane">
      <div className="nara-agent-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="nara-agent-column">
          <header className="nara-agent-head">
            <h2>
              <SubagentStatusDot tone={run.status} />
              <span>{run.title ?? run.description ?? t('subagents.untitled')}</span>
            </h2>
            <RunFacts run={run} />
          </header>
          {!hasTranscript && run.title && run.description && (
            <Task text={run.description} mediaContext={mediaContext} />
          )}
          {run.children && (
            <ul className="nara-agent-children">
              {run.children.map((child) => (
                <ChildRow key={child.id} child={child} mediaContext={mediaContext} />
              ))}
            </ul>
          )}
          {blocks.map((block) =>
            block.kind === 'steps' ? (
              <Steps key={block.key} items={block.items} running={running} />
            ) : block.item.kind === 'parent' ? (
              <Task key={block.key} text={block.item.content} mediaContext={mediaContext} />
            ) : (
              <div
                key={block.key}
                className={`nara-agent-say${block.item.kind === 'peer' ? ' is-peer' : ''}`}
              >
                <MarkdownProse
                  text={block.item.content}
                  mediaContext={mediaContext}
                  allowPrivilegedLinks={false}
                />
              </div>
            ),
          )}
          {!hasTranscript && !readingTranscript && run.activity.length > 0 && (
            <ActivityList activity={run.activity} />
          )}
          {readingTranscript && !hasTranscript && (
            <div className="nara-agent-loading" aria-busy="true" />
          )}
          {transcriptFailed && (
            <PaneNotice onRetry={reload}>{t('subagents.transcriptFailed')}</PaneNotice>
          )}
          {showResult && (
            <section className="nara-agent-result">
              <h3>{t('subagents.result')}</h3>
              <MarkdownProse text={result!} mediaContext={mediaContext} allowPrivilegedLinks={false} />
            </section>
          )}
          {running && !readingTranscript && (
            <div className="nara-turn-pulse" aria-label={t('subagents.status.running')}>
              <span className="nara-turn-pulse-dot" />
            </div>
          )}
          {empty && !readingTranscript && !running && (
            <PaneNotice>{t('subagents.empty')}</PaneNotice>
          )}
        </div>
      </div>
      {away && (
        <button
          type="button"
          className="nara-scroll-bottom-btn"
          title={t('thread.scrollToBottom')}
          aria-label={t('thread.scrollToBottom')}
          onClick={() => {
            const el = scrollRef.current;
            el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          }}
        >
          <ArrowDown size={15} />
        </button>
      )}
    </div>
  );
}

export function SubagentPane({
  tabId,
  threadId,
  online,
  active,
  mediaContext,
}: {
  tabId: string;
  threadId: string;
  online: boolean;
  active: boolean;
  mediaContext: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const target = parseSubagentTabId(tabId);
  if (!target) return <PaneNotice>{t('subagents.missing')}</PaneNotice>;
  return (
    <RunPane
      key={`${threadId}:${tabId}`}
      threadId={threadId}
      provider={target.provider}
      runId={target.runId}
      online={online}
      active={active}
      mediaContext={mediaContext}
    />
  );
}
