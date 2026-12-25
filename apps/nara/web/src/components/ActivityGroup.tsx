import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { prefersReducedMotion } from '../frameClock';
import { ChevronRight, FileText, Image as ImageIcon } from 'lucide-react';
import { Spinner } from './Spinner';
import { StepExtras } from '../subagents/StepExtras';
import { ToolStepDetail, useToolStepView } from './workspace/ToolStepDetail';
import type { FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import { useDocumentVisible } from '../useDocumentVisible';
import { WorkDetailsReadError, warnWorkDetailsRefreshFailure } from '../workDetailsDiagnostics';
import { historyDetailRevision, type HistoryWorkSummary } from '../historyView';
import type { ThreadWorkDetailRef, ThreadWorkDetailsResult } from '../net/runtimeContract';
import { pluginNamesSignature, type PluginNames } from '../pluginCalls';
import type { RawMessage } from '../types';
import { groupMediaBySteps, withoutInlineStepMedia, type StepMediaGroup } from '../stepMedia';
import { useElapsedMs } from '../useElapsedMs';
import {
  MAX_LIVE_ACTIVITY_STEPS,
  buildActivityHeaderLabel,
  buildActivityStepsFromWorkMessages,
  formatActivityDuration,
  formatActivityTarget,
  formatActivityVerb,
  resolveActivityGroupView,
  type ActivityStep,
  type TranscriptToolMedia,
} from '../transcriptModel';
import { observeWorkSteps, rememberWorkDetails } from '../turnFold';

/** Must cover the `.nara-activity-body` collapse transition in styles.css. */
const COLLAPSE_MS = 300;
/** Must cover the `[data-activity-settled]` animations in styles.css. */
const SETTLE_MS = 700;
const REFRESH_RETRY_MS = 3_000;
const REFRESH_RETRY_MAX_MS = 60_000;
const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
/** Lets the fold around the group and the group's own list finish opening before scrolling to it. */
const REVEAL_SETTLE_MS = 360;
/** Must cover the `[data-located]` animation in styles.css. */
const LOCATED_MS = 1600;

type StepState = 'running' | 'error' | 'done' | 'pending';
type StepDetailLoadState = 'loading' | 'error' | 'empty';

/** Lets a step's file open from its row. */
export interface ActivityFileLinks {
  /** What opening the file shows, or null when the device cannot be asked for that path. */
  resolve: (filePath: string) => FilePreviewTarget | null;
  /** Offline, the name stays where it is but does not open. */
  online: boolean;
  open: (target: FilePreviewTarget) => void;
}

function resolveStepState(step: ActivityStep): StepState {
  if (step.running) return 'running';
  if (step.isError) return 'error';
  // A tool that stopped without a result is unknown, not successful.
  if (step.category === 'thinking' || step.outputText !== undefined) return 'done';
  return 'pending';
}

/**
 * One-shot entrance motion. Run through the Web Animations API rather than a CSS animation so it
 * cannot replay when the transcript returns from `display: none` (the chat tab is kept mounted).
 */
function playOnce(el: HTMLElement | null, keyframes: Keyframe[], duration: number): void {
  if (!el || typeof el.animate !== 'function') return;
  if (prefersReducedMotion()) return;
  el.animate(keyframes, { duration, easing: EASE_OUT });
}

function ActivityStepRow({
  step,
  live,
  expanded,
  onToggle,
  animateEnter,
  fileLinks,
  detailLoadState,
  onRetryDetails,
  media,
}: {
  step: ActivityStep;
  live: boolean;
  expanded: boolean;
  onToggle: (stepId: string) => void;
  animateEnter: boolean;
  fileLinks?: ActivityFileLinks;
  detailLoadState?: StepDetailLoadState;
  onRetryDetails?: () => void;
  media?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const { filePath } = step;
  const resolveFile = fileLinks?.resolve;
  const fileTarget = useMemo(
    () => (filePath && resolveFile ? resolveFile(filePath) : null),
    [filePath, resolveFile],
  );
  const hasDetail = Boolean(step.inputText || step.outputText);
  const canExpand = hasDetail || detailLoadState !== undefined;
  const showDetail = expanded && canExpand;
  const toolView = useToolStepView(step, showDetail);
  const verbLabel = formatActivityVerb(step, locale);
  const targetLabel = formatActivityTarget(step, locale);
  const isThinking = step.category === 'thinking' && step.verbKey !== 'failedAttempt';
  const rowTitle = isThinking
    ? targetLabel || verbLabel
    : targetLabel
      ? `${verbLabel} ${targetLabel}`
      : verbLabel;

  const itemRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  // Mount-only: reads the value `animateEnter` had when the row appeared.
  useLayoutEffect(() => {
    if (!animateEnter) return;
    playOnce(
      itemRef.current,
      [
        { opacity: 0, transform: 'translateY(5px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      340,
    );
  }, []);
  useLayoutEffect(() => {
    if (!showDetail) return;
    playOnce(
      detailRef.current,
      [
        { opacity: 0, transform: 'translateY(-3px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      240,
    );
  }, [showDetail]);

  const fileLabel = fileTarget && (
    <>
      {fileTarget.kind === 'image' ? (
        <ImageIcon size={12} strokeWidth={1.75} aria-hidden="true" />
      ) : (
        <FileText size={12} strokeWidth={1.75} aria-hidden="true" />
      )}
      {/* The file that opens, which for a moved file is its new name. */}
      <span className="nara-activity-file-name">{fileTarget.fileName}</span>
    </>
  );
  // `asLink` is false for the sheen's copy, which mirrors the text without a second control.
  const renderRowText = (asLink: boolean) =>
    isThinking ? (
      <span className="nara-activity-thinking-text">{targetLabel || verbLabel}</span>
    ) : (
      <>
        <span className="nara-activity-verb">{verbLabel}</span>
        {fileTarget && asLink ? (
          <button
            type="button"
            className="nara-activity-target nara-activity-file"
            disabled={!fileLinks?.online}
            onClick={() => fileLinks?.open(fileTarget)}
            title={filePath}
          >
            {fileLabel}
          </button>
        ) : fileTarget ? (
          <span className="nara-activity-target nara-activity-file">{fileLabel}</span>
        ) : (
          targetLabel && (
            <span className={`nara-activity-target ${step.monoTarget ? 'mono' : ''}`}>{targetLabel}</span>
          )
        )}
      </>
    );

  const rowContent = (
    <>
      <span className="nara-activity-node" aria-hidden="true" />

      <span className="nara-activity-row-text">
        {renderRowText(true)}
        {/* The light crossing the live step: a moving window onto a brighter copy of the same text. */}
        {live && (
          <span className="nara-activity-sheen" aria-hidden="true">
            <span className="nara-activity-sheen-text">{renderRowText(false)}</span>
          </span>
        )}
      </span>

      {!isThinking && step.isError && (
        <span className="nara-activity-err-badge">
          {step.backgroundFailure?.exitCode !== undefined
            ? t('systemCard.cmd.exitCode', { code: step.backgroundFailure.exitCode })
            : t('thread.activity.error')}
        </span>
      )}

      {canExpand && (
        <ChevronRight
          size={12}
          aria-hidden="true"
          className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
        />
      )}
    </>
  );

  return (
    <div
      ref={itemRef}
      className="nara-activity-item"
      data-step-id={step.id}
      data-activity-step={step.category}
      data-step-state={resolveStepState(step)}
      data-step-live={live ? 'true' : undefined}
    >
      {canExpand && fileTarget ? (
        <div className="nara-activity-row has-file">
          <button
            type="button"
            className="nara-activity-row-hit"
            onClick={() => onToggle(step.id)}
            aria-expanded={expanded}
            aria-label={rowTitle}
            title={rowTitle}
          />
          {rowContent}
        </div>
      ) : canExpand ? (
        <button
          type="button"
          className="nara-activity-row"
          onClick={() => onToggle(step.id)}
          aria-expanded={expanded}
          title={rowTitle}
        >
          {rowContent}
        </button>
      ) : (
        <div className="nara-activity-row is-static" title={rowTitle}>
          {rowContent}
        </div>
      )}

      <StepExtras step={step} />

      {showDetail && (
        <div
          ref={detailRef}
          className={`nara-activity-detail ${hasDetail && step.category === 'thinking' ? 'prose' : 'mono'}${toolView ? ' has-tool-view' : ''}`}
        >
          {hasDetail ? (
            <>
              {step.category === 'thinking' ? (
                step.outputText
              ) : toolView ? (
                <ToolStepDetail step={step} view={toolView} />
              ) : (
                <>
                  {step.inputText && (
                    <div className="nara-activity-detail-section">
                      <div className="nara-activity-detail-label">{t('thread.activity.input')}</div>
                      <pre className="nara-activity-detail-pre">{step.inputText}</pre>
                    </div>
                  )}
                  {step.outputText && (
                    <div className="nara-activity-detail-section">
                      <div className="nara-activity-detail-label">
                        {step.isError ? t('thread.activity.outputError') : t('thread.activity.output')}
                      </div>
                      <pre className="nara-activity-detail-pre">{step.outputText}</pre>
                    </div>
                  )}
                </>
              )}
              {detailLoadState === 'error' ? (
                <div className="nara-activity-status-row is-error">
                  <span>{t('thread.activity.loadDetailsFailed')}</span>
                  {onRetryDetails && (
                    <button
                      type="button"
                      className="nara-activity-retry-btn"
                      onClick={onRetryDetails}
                    >
                      {t('thread.activity.retry')}
                    </button>
                  )}
                </div>
              ) : detailLoadState === 'loading' ? (
                <div className="nara-activity-status-row" role="status">
                  <Spinner size={12} />
                  <span>{t('thread.activity.loadingDetails')}</span>
                </div>
              ) : null}
            </>
          ) : detailLoadState === 'error' ? (
            <div className="nara-activity-status-row is-error">
              <span>{t('thread.activity.loadDetailsFailed')}</span>
              {onRetryDetails && (
                <button
                  type="button"
                  className="nara-activity-retry-btn"
                  onClick={onRetryDetails}
                >
                  {t('thread.activity.retry')}
                </button>
              )}
            </div>
          ) : detailLoadState === 'empty' ? (
            <div className="nara-activity-status-row">{t('thread.activity.noDetails')}</div>
          ) : (
            <div className="nara-activity-status-row" role="status">
              <Spinner size={12} />
              <span>{t('thread.activity.loadingDetails')}</span>
            </div>
          )}
        </div>
      )}

      {media}
    </div>
  );
}

function isDeferredWorkLineStep(step: ActivityStep): boolean {
  return step.id.includes(':line:') && Boolean(step.sourceKey);
}

function stepExpansionKey(step: ActivityStep): string {
  return step.sourceKey && !/:action:\d+$/.test(step.id) ? `src:${step.sourceKey}` : step.id;
}

function hasSplitActionExpansion(expandedStepIds: ReadonlySet<string>, sourceKey: string): boolean {
  const marker = `:line:${sourceKey}:action:`;
  for (const key of expandedStepIds) {
    if (key.includes(marker)) return true;
  }
  return false;
}

function isStepExpanded(step: ActivityStep, expandedStepIds: ReadonlySet<string>): boolean {
  if (expandedStepIds.has(stepExpansionKey(step))) return true;
  if (step.sourceKey && expandedStepIds.has(`src:${step.sourceKey}`)) return true;
  if (!isDeferredWorkLineStep(step) && step.sourceKey) {
    return hasSplitActionExpansion(expandedStepIds, step.sourceKey);
  }
  return false;
}

function readToolUseIdField(value: unknown, keys: readonly string[]): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = obj[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function parseRawMessageObject(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  const trimmed = content.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return content;
  try {
    return JSON.parse(trimmed);
  } catch {
    return content;
  }
}

function filterOrphanPreviewToolResults(messages: readonly RawMessage[]): RawMessage[] {
  const knownToolUseIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === 'tool_use') {
      const parsed = parseRawMessageObject(msg.content);
      const id =
        (typeof msg.toolUseId === 'string' && msg.toolUseId.trim()) ||
        readToolUseIdField(parsed, ['toolUseId', 'id']);
      if (id) knownToolUseIds.add(id);
    } else if (msg.role === 'assistant') {
      const parsed = parseRawMessageObject(msg.content);
      if (Array.isArray(parsed)) {
        for (const block of parsed) {
          if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_use') {
            const id = readToolUseIdField(block, ['id', 'toolUseId']);
            if (id) knownToolUseIds.add(id);
          }
        }
      } else {
        const id =
          (typeof msg.toolUseId === 'string' && msg.toolUseId.trim()) ||
          readToolUseIdField(parsed, ['toolUseId', 'id']);
        if (id) knownToolUseIds.add(id);
      }
    }
  }
  return messages.filter((msg) => {
    if (msg.role !== 'tool_result') return true;
    const parsed = parseRawMessageObject(msg.content);
    const id =
      (typeof msg.toolUseId === 'string' && msg.toolUseId.trim()) ||
      readToolUseIdField(parsed, ['toolUseId', 'tool_use_id']);
    return !id || knownToolUseIds.has(id);
  });
}

function findHydratedStepMatch(
  sourceKey: string,
  hydratedSteps: readonly ActivityStep[] | undefined,
): ActivityStep | undefined {
  if (!hydratedSteps || hydratedSteps.length === 0) return undefined;
  for (let i = hydratedSteps.length - 1; i >= 0; i -= 1) {
    const candidate = hydratedSteps[i]!;
    if ((candidate.sourceKey && candidate.sourceKey === sourceKey) || candidate.id === sourceKey) {
      return candidate;
    }
  }
  return undefined;
}

export function enrichWorkLineStep(step: ActivityStep, hydrated: ActivityStep): ActivityStep {
  const next: ActivityStep = {
    ...step,
    ...(hydrated.outputText !== undefined ? { outputText: hydrated.outputText } : {}),
    ...(step.isError || hydrated.isError ? { isError: true } : {}),
    ...(hydrated.backgroundFailure ? { backgroundFailure: hydrated.backgroundFailure } : {}),
    ...(hydrated.startedTask ? { startedTask: hydrated.startedTask } : {}),
  };
  if (hydrated.backgroundFailure) delete next.running;
  if (hydrated.inputText !== undefined) {
    next.inputText = hydrated.inputText;
    if (hydrated.toolInput !== undefined) next.toolInput = hydrated.toolInput;
    else delete next.toolInput;
    if (hydrated.changedFiles?.length) next.changedFiles = hydrated.changedFiles;
    else delete next.changedFiles;
  }
  return next;
}

function mergeDetailMessages(
  prev: readonly RawMessage[],
  next: readonly RawMessage[],
): RawMessage[] {
  if (prev.length === 0) return next as RawMessage[];
  if (next.length === 0) return prev as RawMessage[];
  const seen = new Set<string>();
  const merged: RawMessage[] = [];
  for (const msg of prev) {
    const id = msg.id || msg.clientId;
    if (id) seen.add(id);
    merged.push(msg);
  }
  for (const msg of next) {
    const id = msg.id || msg.clientId;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    merged.push(msg);
  }
  return merged;
}

type LoadWorkDetails = (
  ref: ThreadWorkDetailRef,
  opts?: { signal?: AbortSignal; after?: string },
) => Promise<ThreadWorkDetailsResult>;

async function readWholeWorkDetails(
  load: LoadWorkDetails,
  summary: HistoryWorkSummary,
  signal: AbortSignal,
  isSuperseded: () => boolean,
): Promise<{ messages: RawMessage[]; complete: true; nextCursor: null }> {
  const seenCursors = new Set<string>();
  let messages: RawMessage[] = [];
  let after: string | undefined;
  while (true) {
    const page = await load(summary, { signal, ...(after ? { after } : {}) });
    if (isSuperseded()) throw new WorkDetailsReadError('SUPERSEDED');
    messages = mergeDetailMessages(messages, page.messages);
    if (page.complete) return { messages, complete: true, nextCursor: null };
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
      throw new WorkDetailsReadError('CURSOR_STUCK');
    }
    seenCursors.add(page.nextCursor);
    after = page.nextCursor;
  }
}

function failedReadScope(key: string, summary: HistoryWorkSummary): string {
  return `${key}\0failed\0${summary.revision}\0${summary.contentRevision ?? ''}`;
}

function partialReadScope(key: string, summary: HistoryWorkSummary): string {
  return `${key}\0partial\0${historyDetailRevision(summary)}`;
}

function settleSingleHydratedStep(step: ActivityStep): ActivityStep {
  return {
    ...step,
    running: false,
    ...(step.category === 'thinking' && step.verbKey === 'thinking'
      ? { verb: 'Thought', verbKey: 'thought' as const }
      : {}),
  };
}

function settleHydratedSteps(steps: readonly ActivityStep[]): ActivityStep[] {
  if (!steps.some((step) => step.running)) return steps as ActivityStep[];
  return steps.map((step) => (step.running ? settleSingleHydratedStep(step) : step));
}

function stepMatchesKeySet(step: ActivityStep, keys: ReadonlySet<string>): boolean {
  return Boolean(
    (step.sourceKey && keys.has(step.sourceKey)) ||
      keys.has(step.id) ||
      (step.toolUseId && keys.has(step.toolUseId)),
  );
}

function extractHostRunningLineKeys(summary: HistoryWorkSummary | undefined): {
  authoritative: boolean;
  runningKeys: Set<string>;
  settledKeys: Set<string>;
  possiblyTruncated: boolean;
  hasCollapsedLine: boolean;
} {
  const lines =
    summary?.lines && summary.lines.length > 0
      ? summary.lines
      : summary?.preview?.lines && summary.preview.lines.length > 0
        ? summary.preview.lines
        : null;
  const runningKeys = new Set<string>();
  const settledKeys = new Set<string>();
  let hasCollapsedLine = false;
  if (!lines) {
    return {
      authoritative: false,
      runningKeys,
      settledKeys,
      possiblyTruncated: false,
      hasCollapsedLine: false,
    };
  }
  for (const line of lines) {
    if (!line || line.kind !== 'tool' || typeof line.key !== 'string' || !line.key) continue;
    if (typeof line.repeatCount === 'number' && line.repeatCount > 1) {
      hasCollapsedLine = true;
    }
    const source = line.key.replace(/:action:\d+$/, '');
    if (!source) continue;
    if (line.status === 'running') runningKeys.add(source);
    else settledKeys.add(source);
  }
  for (const key of runningKeys) {
    settledKeys.delete(key);
  }
  return {
    authoritative: true,
    runningKeys,
    settledKeys,
    possiblyTruncated: lines.length >= MAX_LIVE_ACTIVITY_STEPS,
    hasCollapsedLine,
  };
}

const RUNNING_PREVIEW_TOOL_CAP = 5;

function parseRevisionRunningIndexes(revision: string | undefined): number[] | null {
  if (!revision) return null;
  const match = /:running:(\d+(?:,\d+)*)$/.exec(revision);
  if (!match) return null;
  const indexes = match[1]!.split(',').map((part) => Number(part));
  return indexes.every((idx) => Number.isSafeInteger(idx) && idx >= 0) ? indexes : null;
}

function addRawMessageKeys(msg: RawMessage, target: Set<string>): void {
  if (typeof msg.id === 'string' && msg.id) target.add(msg.id);
  if (typeof msg.clientId === 'string' && msg.clientId) target.add(msg.clientId);
  if (typeof msg.toolUseId === 'string' && msg.toolUseId) target.add(msg.toolUseId);
  if (msg.content && typeof msg.content === 'object' && !Array.isArray(msg.content)) {
    const obj = msg.content as Record<string, unknown>;
    if (typeof obj.toolUseId === 'string' && obj.toolUseId) target.add(obj.toolUseId);
    if (typeof obj.id === 'string' && obj.id) target.add(obj.id);
  }
}

function extractExactRevisionRunningKeys(
  sourceSummary: HistoryWorkSummary | undefined,
  sourceMessages: readonly RawMessage[] | undefined,
  sourceComplete: boolean | undefined,
  sourceRevision: string | undefined,
): Set<string> | null {
  if (!sourceComplete || !sourceSummary || !sourceMessages) return null;
  if (sourceRevision !== historyDetailRevision(sourceSummary)) return null;
  if (sourceMessages.length !== sourceSummary.messageCount) return null;
  const indexes = parseRevisionRunningIndexes(sourceSummary.revision);
  if (!indexes) return null;
  const keys = new Set<string>();
  for (const idx of indexes) {
    const msg = sourceMessages[idx];
    if (!msg || msg.role !== 'tool_use') return null;
    addRawMessageKeys(msg, keys);
  }
  return keys.size > 0 ? keys : null;
}

function findRunningPreviewLowerBound(
  hydratedSteps: readonly ActivityStep[],
  summary: HistoryWorkSummary | undefined,
  summaryRunningCount: number | null,
): number {
  const preview = summary?.preview;
  if (!preview || preview.isStreaming || !preview.hasRunningTools) return 0;
  const previewRunningCount = parseRevisionRunningIndexes(preview.revision)?.length ?? null;
  if (summaryRunningCount !== null && previewRunningCount !== null) {
    if (previewRunningCount < summaryRunningCount) return 0;
  } else if (previewRunningCount !== null) {
    if (previewRunningCount >= RUNNING_PREVIEW_TOOL_CAP) return 0;
  } else if (preview.toolCount >= RUNNING_PREVIEW_TOOL_CAP) {
    return 0;
  }
  const startKeys = new Set<string>();
  if (preview.firstMessageId) startKeys.add(preview.firstMessageId);
  if (preview.anchorClientId) startKeys.add(preview.anchorClientId);
  if (startKeys.size === 0) return 0;
  const idx = hydratedSteps.findIndex((step) => stepMatchesKeySet(step, startKeys));
  return idx > 0 ? idx : 0;
}

function reconcileHydratedSteps(
  hydratedSteps: readonly ActivityStep[],
  opts: {
    running: boolean;
    hasRunningTools: boolean;
    summary: HistoryWorkSummary | undefined;
    sourceSummary?: HistoryWorkSummary | undefined;
    sourceMessages?: readonly RawMessage[] | undefined;
    sourceComplete?: boolean | undefined;
    sourceRevision?: string | undefined;
  },
): ActivityStep[] {
  if (!opts.running && !opts.hasRunningTools) {
    return settleHydratedSteps(hydratedSteps);
  }
  if (!opts.running) {
    const exactRunningKeys = extractExactRevisionRunningKeys(
      opts.sourceSummary,
      opts.sourceMessages,
      opts.sourceComplete,
      opts.sourceRevision,
    );
    if (exactRunningKeys) {
      let changed = false;
      const exact = hydratedSteps.map((step) => {
        if (!step.running || stepMatchesKeySet(step, exactRunningKeys)) return step;
        changed = true;
        return settleSingleHydratedStep(step);
      });
      return changed ? exact : (hydratedSteps as ActivityStep[]);
    }
  }
  const summaryRunningCount = !opts.running
    ? (parseRevisionRunningIndexes(opts.summary?.revision)?.length ?? null)
    : null;
  const minTruncatedIdx = !opts.running
    ? findRunningPreviewLowerBound(hydratedSteps, opts.summary, summaryRunningCount)
    : 0;
  const { authoritative, runningKeys, settledKeys, possiblyTruncated, hasCollapsedLine } =
    extractHostRunningLineKeys(opts.summary);
  if (!authoritative) {
    if (opts.running || minTruncatedIdx <= 0) return hydratedSteps as ActivityStep[];
    let changed = false;
    const bounded = hydratedSteps.map((step, index) => {
      if (!step.running || index >= minTruncatedIdx) return step;
      changed = true;
      return settleSingleHydratedStep(step);
    });
    return changed ? bounded : (hydratedSteps as ActivityStep[]);
  }
  const matchedRunningSteps = hydratedSteps.filter((step) => stepMatchesKeySet(step, runningKeys));
  const hasMissingRevisionRunning =
    summaryRunningCount !== null &&
    (runningKeys.size < summaryRunningCount || matchedRunningSteps.length < summaryRunningCount);
  const allRunningAccountedFor =
    !opts.running && summaryRunningCount !== null && !hasMissingRevisionRunning;
  const effectiveTruncated =
    !allRunningAccountedFor &&
    (possiblyTruncated || hasMissingRevisionRunning || hasCollapsedLine);
  const runningReadTargets = !opts.running && !allRunningAccountedFor
    ? new Set(
        matchedRunningSteps
          .filter((step) => step.category === 'read' && Boolean(step.target))
          .map((step) => step.target),
      )
    : null;
  let earliestReportedIdx = -1;
  if (!opts.running && (effectiveTruncated || (runningReadTargets && runningReadTargets.size > 0))) {
    earliestReportedIdx = hydratedSteps.findIndex(
      (step) => stepMatchesKeySet(step, runningKeys) || stepMatchesKeySet(step, settledKeys),
    );
  }
  let changed = false;
  const reconciled = hydratedSteps.map((step, index) => {
    if (!step.running) return step;
    if (!opts.running) {
      if (stepMatchesKeySet(step, runningKeys)) return step;
      if (stepMatchesKeySet(step, settledKeys)) {
        changed = true;
        return settleSingleHydratedStep(step);
      }
      const beforeReported =
        index >= minTruncatedIdx && (earliestReportedIdx < 0 || index < earliestReportedIdx);
      if (
        beforeReported &&
        (effectiveTruncated ||
          Boolean(step.category === 'read' && step.target && runningReadTargets?.has(step.target)))
      ) {
        return step;
      }
      changed = true;
      return settleSingleHydratedStep(step);
    }
    if (stepMatchesKeySet(step, runningKeys) || !stepMatchesKeySet(step, settledKeys)) return step;
    changed = true;
    return settleSingleHydratedStep(step);
  });
  return changed ? reconciled : (hydratedSteps as ActivityStep[]);
}

export function ActivityGroup({
  steps,
  running,
  hasRunningTools = false,
  runningToolsOnly = false,
  startedAtMs,
  durationMs,
  visible = true,
  deferredWork,
  onLoadWorkDetails,
  detailsInvalidationRev = 0,
  online = true,
  refreshVisible = true,
  media,
  mediaScope = '',
  replyMediaUrls,
  onInlineMediaChange,
  renderHydratedMedia,
  headless = false,
  fileLinks,
  rhythmKey,
  reveal,
  onWorkExpandedChange,
}: {
  steps: readonly ActivityStep[];
  running: boolean;
  hasRunningTools?: boolean;
  runningToolsOnly?: boolean;
  startedAtMs?: number;
  durationMs?: number;
  visible?: boolean;
  deferredWork?: {
    key: string;
    summary: HistoryWorkSummary;
    pluginNames?: PluginNames;
  };
  onLoadWorkDetails?: LoadWorkDetails;
  detailsInvalidationRev?: number;
  online?: boolean;
  refreshVisible?: boolean;
  media?: readonly TranscriptToolMedia[];
  mediaScope?: string;
  replyMediaUrls?: readonly string[];
  onInlineMediaChange?: (urls: readonly string[]) => void;
  renderHydratedMedia?: (media: readonly TranscriptToolMedia[], cacheScope: string) => ReactNode;
  headless?: boolean;
  fileLinks?: ActivityFileLinks;
  rhythmKey?: string;
  reveal?: { nonce: number; done?: () => void };
  onWorkExpandedChange?: (expanded: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [seenReveal, setSeenReveal] = useState<number>();
  const [doneReveal, setDoneReveal] = useState<number>();
  if (reveal && reveal.nonce !== seenReveal) {
    setSeenReveal(reveal.nonce);
    if (!expanded) setExpanded(true);
  }
  const revealNonce = reveal && reveal.nonce !== doneReveal ? reveal.nonce : undefined;
  const pluginNamesRef = useRef(deferredWork?.pluginNames);
  pluginNamesRef.current = deferredWork?.pluginNames;
  const hasRunningPropToolStep = steps.some(
    (step) => step.running === true && step.category !== 'thinking',
  );
  const effectiveHasRunningTools = Boolean(hasRunningTools || hasRunningPropToolStep);
  const keepUnsettledRunning = running || effectiveHasRunningTools;
  const keepUnsettledRunningRef = useRef(keepUnsettledRunning);
  keepUnsettledRunningRef.current = keepUnsettledRunning;
  const revealDoneRef = useRef(reveal?.done);
  revealDoneRef.current = reveal?.done;
  const [expandedStepIds, setExpandedStepIds] = useState<ReadonlySet<string>>(() => new Set());
  const [prevRunning, setPrevRunning] = useState(running);
  // Set only for a run this component watched finish on screen, so history never plays the settle motion.
  const [justSettled, setJustSettled] = useState(false);
  const [loadedDetails, setLoadedDetails] = useState<{
    key: string;
    revision: string;
    messages: RawMessage[];
    steps: ActivityStep[];
    media: TranscriptToolMedia[];
    complete: boolean;
    nextCursor: string | null;
  } | null>(null);
  const loadedDetailsRef = useRef(loadedDetails);
  loadedDetailsRef.current = loadedDetails;
  const pluginNamesKey = pluginNamesSignature(deferredWork?.pluginNames);
  const [loadedPreview, setLoadedPreview] = useState<{
    key: string;
    revision: string;
    messages: RawMessage[];
    steps: ActivityStep[];
    cachedSteps: ReadonlyMap<string, ActivityStep>;
    complete: boolean;
    nextCursor: string | null;
    requestedSourceKeys: ReadonlySet<string>;
  } | null>(null);
  const loadedPreviewRef = useRef(loadedPreview);
  loadedPreviewRef.current = loadedPreview;
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  useEffect(() => {
    setLoadedDetails((current) =>
      current
        ? {
            ...current,
            steps: buildActivityStepsFromWorkMessages(current.messages, pluginNamesRef.current, {
              keepUnsettledRunning: keepUnsettledRunningRef.current,
            }).steps,
          }
        : current,
    );
    setLoadedPreview((current) => {
      if (!current) return current;
      const rebuilt = buildActivityStepsFromWorkMessages(
        filterOrphanPreviewToolResults(current.messages),
        pluginNamesRef.current,
        { keepUnsettledRunning: keepUnsettledRunningRef.current },
      ).steps;
      const nextCached = new Map(current.cachedSteps);
      for (const s of rebuilt) {
        if (s.sourceKey) nextCached.set(s.sourceKey, s);
      }
      return { ...current, steps: rebuilt, cachedSteps: nextCached };
    });
  }, [pluginNamesKey]);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [detailsErrorKey, setDetailsErrorKey] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewErrorKey, setPreviewErrorKey] = useState<string | null>(null);
  const detailsReqSeqRef = useRef(0);
  const detailsAbortRef = useRef<AbortController | null>(null);
  const detailsInFlightRef = useRef(false);
  const previewReqSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const connectionRef = useRef(0);
  const refreshFailuresRef = useRef(0);
  const wasOnlineRef = useRef(online);
  useEffect(() => {
    if (online && !wasOnlineRef.current) {
      connectionRef.current += 1;
      refreshFailuresRef.current = 0;
      setDetailsErrorKey(null);
      setPreviewErrorKey(null);
    }
    wasOnlineRef.current = online;
  }, [online]);

  const abortDeferredFetch = useCallback(() => {
    detailsAbortRef.current?.abort();
    detailsAbortRef.current = null;
    detailsInFlightRef.current = false;
  }, []);

  const abortPreviewFetch = useCallback(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    previewInFlightRef.current = false;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortDeferredFetch();
      abortPreviewFetch();
    };
  }, [abortDeferredFetch, abortPreviewFetch]);

  const deferredKey = deferredWork?.key ?? null;
  const deferredRevision = deferredWork ? historyDetailRevision(deferredWork.summary) : null;
  const latestContentRevisionRef = useRef(deferredWork?.summary.contentRevision);
  latestContentRevisionRef.current = deferredWork?.summary.contentRevision;
  const effectiveExpandedFlag = !runningToolsOnly && expanded && !(headless && running);
  const showRunningToolsPreview =
    !running && effectiveHasRunningTools && (runningToolsOnly || !effectiveExpandedFlag);
  const previewSummary =
    (running || effectiveHasRunningTools) &&
    (runningToolsOnly || !effectiveExpandedFlag) &&
    deferredWork?.summary.preview
      ? deferredWork.summary.preview
      : null;
  const detailsError = Boolean(
    deferredWork &&
      detailsErrorKey &&
      (detailsErrorKey === failedReadScope(deferredWork.key, deferredWork.summary) ||
        detailsErrorKey === partialReadScope(deferredWork.key, deferredWork.summary)),
  );
  const currentPreviewErrorScope =
    deferredKey && previewSummary ? failedReadScope(deferredKey, previewSummary) : null;
  const previewError = Boolean(currentPreviewErrorScope && previewErrorKey === currentPreviewErrorScope);
  const hasCurrentLoadedDetails = Boolean(
    deferredKey &&
      deferredRevision &&
      loadedDetails &&
      loadedDetails.key === deferredKey &&
      loadedDetails.revision === deferredRevision &&
      loadedDetails.complete,
  );
  const hasCurrentLoadedPreview = Boolean(
    deferredKey &&
      previewSummary &&
      loadedPreview &&
      loadedPreview.key === deferredKey &&
      loadedPreview.revision === historyDetailRevision(previewSummary) &&
      loadedPreview.complete,
  );
  const refreshesInPlace = Boolean(loadedDetails && loadedDetails.key === deferredKey && loadedDetails.complete);
  const documentVisible = useDocumentVisible();
  const refreshPaused = refreshesInPlace && !(documentVisible && refreshVisible);
  const canLoadDeferred = Boolean(deferredWork && onLoadWorkDetails);
  const hydratedPreviewSteps = useMemo(
    () =>
      loadedPreview && loadedPreview.key === deferredKey
        ? reconcileHydratedSteps(loadedPreview.steps, {
            running,
            hasRunningTools: effectiveHasRunningTools,
            summary: deferredWork?.summary,
            sourceSummary: deferredWork?.summary.preview,
            sourceMessages: loadedPreview.messages,
            sourceComplete: loadedPreview.complete,
            sourceRevision: loadedPreview.revision,
          })
        : undefined,
    [deferredKey, deferredWork?.summary, effectiveHasRunningTools, loadedPreview, running],
  );
  const cachedPreviewBySource =
    loadedPreview && loadedPreview.key === deferredKey ? loadedPreview.cachedSteps : undefined;
  const hydratedFullSteps = useMemo(
    () =>
      loadedDetails && loadedDetails.key === deferredKey
        ? reconcileHydratedSteps(loadedDetails.steps, {
            running,
            hasRunningTools: effectiveHasRunningTools,
            summary: deferredWork?.summary,
            sourceSummary: deferredWork?.summary,
            sourceMessages: loadedDetails.messages,
            sourceComplete: loadedDetails.complete,
            sourceRevision: loadedDetails.revision,
          })
        : undefined,
    [deferredKey, deferredWork?.summary, effectiveHasRunningTools, loadedDetails, running],
  );

  const hasAuthoritativeHostWorkLines = running
    ? Array.isArray(deferredWork?.summary.lines)
    : Array.isArray(deferredWork?.summary.lines) && deferredWork.summary.lines.length > 0;
  const { effectiveSteps, currentMatchedWorkLineIds } = useMemo(() => {
    const currentMatched = new Set<string>();
    if ((!effectiveExpandedFlag && running) || showRunningToolsPreview) {
      if (steps.length > 0 && (!showRunningToolsPreview || hasRunningPropToolStep)) {
        if (!hydratedPreviewSteps && !hydratedFullSteps && !cachedPreviewBySource) {
          return { effectiveSteps: steps, currentMatchedWorkLineIds: currentMatched };
        }
        const primaryHydrated =
          hasCurrentLoadedDetails && !hasCurrentLoadedPreview ? hydratedFullSteps : hydratedPreviewSteps;
        const primaryIsCurrent =
          primaryHydrated === hydratedPreviewSteps ? hasCurrentLoadedPreview : hasCurrentLoadedDetails;
        const secondaryHydrated =
          primaryHydrated === hydratedPreviewSteps ? hydratedFullSteps : hydratedPreviewSteps;
        const secondaryIsCurrent =
          secondaryHydrated === hydratedPreviewSteps ? hasCurrentLoadedPreview : hasCurrentLoadedDetails;
        const enriched = steps.map((step) => {
          if (!isDeferredWorkLineStep(step)) return step;
          const primaryMatch = findHydratedStepMatch(step.sourceKey!, primaryHydrated);
          if (primaryMatch) {
            if (primaryIsCurrent) currentMatched.add(step.id);
            return enrichWorkLineStep(step, primaryMatch);
          }
          const secondaryMatch = findHydratedStepMatch(step.sourceKey!, secondaryHydrated);
          if (secondaryMatch) {
            if (secondaryIsCurrent) currentMatched.add(step.id);
            return enrichWorkLineStep(step, secondaryMatch);
          }
          const cachedMatch = cachedPreviewBySource?.get(step.sourceKey!);
          if (cachedMatch) {
            return enrichWorkLineStep(step, cachedMatch);
          }
          return step;
        });
        return { effectiveSteps: enriched, currentMatchedWorkLineIds: currentMatched };
      }
      if (!hasAuthoritativeHostWorkLines) {
        if (hydratedPreviewSteps && hydratedPreviewSteps.length > 0) {
          return { effectiveSteps: hydratedPreviewSteps, currentMatchedWorkLineIds: currentMatched };
        }
        if (showRunningToolsPreview && hydratedFullSteps && hydratedFullSteps.length > 0) {
          return { effectiveSteps: hydratedFullSteps, currentMatchedWorkLineIds: currentMatched };
        }
      }
    }
    if (!hydratedFullSteps) {
      if (steps.length > 0 && (hydratedPreviewSteps || cachedPreviewBySource)) {
        const enriched = steps.map((step) => {
          if (!isDeferredWorkLineStep(step)) return step;
          const match =
            findHydratedStepMatch(step.sourceKey!, hydratedPreviewSteps) ??
            cachedPreviewBySource?.get(step.sourceKey!);
          return match ? enrichWorkLineStep(step, match) : step;
        });
        return { effectiveSteps: enriched, currentMatchedWorkLineIds: currentMatched };
      }
      return { effectiveSteps: steps, currentMatchedWorkLineIds: currentMatched };
    }
    const mergedFullSteps =
      !hasCurrentLoadedDetails && hydratedPreviewSteps
        ? hydratedFullSteps.map((s) => {
            const match =
              (s.sourceKey && findHydratedStepMatch(s.sourceKey, hydratedPreviewSteps)) ||
              (s.toolUseId ? hydratedPreviewSteps.find((p) => p.toolUseId === s.toolUseId) : undefined);
            return match ? enrichWorkLineStep(s, match) : s;
          })
        : hydratedFullSteps;
    if (!running || steps.length === 0) {
      return { effectiveSteps: mergedFullSteps, currentMatchedWorkLineIds: currentMatched };
    }
    const existingToolIds = new Set<string>();
    const existingSourceKeys = new Set<string>();
    for (const s of mergedFullSteps) {
      if (s.toolUseId) existingToolIds.add(s.toolUseId);
      if (s.sourceKey) existingSourceKeys.add(s.sourceKey);
    }
    const extraPreview: ActivityStep[] = [];
    if (!hasCurrentLoadedDetails && hydratedPreviewSteps) {
      for (const s of hydratedPreviewSteps) {
        if (s.toolUseId && existingToolIds.has(s.toolUseId)) continue;
        if (s.sourceKey && existingSourceKeys.has(s.sourceKey)) continue;
        if (s.toolUseId) existingToolIds.add(s.toolUseId);
        if (s.sourceKey) existingSourceKeys.add(s.sourceKey);
        extraPreview.push(s);
      }
    }
    const extraLive = steps.filter(
      (s) => !s.id.includes(':line:') && (!s.toolUseId || !existingToolIds.has(s.toolUseId)),
    );
    const extras = extraPreview.length > 0 ? [...extraPreview, ...extraLive] : extraLive;
    return {
      effectiveSteps: extras.length > 0 ? [...mergedFullSteps, ...extras] : mergedFullSteps,
      currentMatchedWorkLineIds: currentMatched,
    };
  }, [
    cachedPreviewBySource,
    effectiveExpandedFlag,
    hasAuthoritativeHostWorkLines,
    hasCurrentLoadedDetails,
    hasCurrentLoadedPreview,
    hasRunningPropToolStep,
    hydratedFullSteps,
    hydratedPreviewSteps,
    showRunningToolsPreview,
    steps,
    running,
  ]);

  const view = resolveActivityGroupView({
    steps: effectiveSteps,
    running,
    expanded: effectiveExpandedFlag,
    hasDeferredWork: Boolean(deferredWork),
  });
  const isWorkExpanded = view.effectiveExpanded || view.isLivePreview;
  useEffect(() => {
    onWorkExpandedChange?.(isWorkExpanded);
  }, [isWorkExpanded, onWorkExpandedChange]);
  const runningToolSteps = useMemo(
    () =>
      showRunningToolsPreview
        ? effectiveSteps
            .filter((step) => step.running === true && step.category !== 'thinking')
            .slice(-MAX_LIVE_ACTIVITY_STEPS)
        : [],
    [effectiveSteps, showRunningToolsPreview],
  );
  const activePreviewSteps = view.isLivePreview
    ? view.visibleSteps
    : showRunningToolsPreview
      ? runningToolSteps
      : [];

  const expandedDeferredPreviewSteps =
    activePreviewSteps.length > 0
      ? activePreviewSteps.filter(
          (step) => isStepExpanded(step, expandedStepIds) && isDeferredWorkLineStep(step),
        )
      : [];
  const hasExpandedDeferredPreviewStep = expandedDeferredPreviewSteps.length > 0;
  const hasMissingExpandedSourceKey = expandedDeferredPreviewSteps.some(
    (step) => !currentMatchedWorkLineIds.has(step.id),
  );
  const legacyPreviewWanted = Boolean(
    previewSummary && !hasAuthoritativeHostWorkLines,
  );
  const previewWanted = Boolean(
    canLoadDeferred &&
      previewSummary &&
      (legacyPreviewWanted || (hasExpandedDeferredPreviewStep && hasMissingExpandedSourceKey)),
  );
  const hasCompletedPreviewForGroup = Boolean(
    deferredKey &&
      loadedPreview &&
      loadedPreview.key === deferredKey &&
      loadedPreview.complete,
  );
  const hasPreviewMissForExpanded =
    hasCompletedPreviewForGroup &&
    expandedDeferredPreviewSteps.some(
      (step) =>
        (hasCurrentLoadedPreview || loadedPreview!.requestedSourceKeys.has(step.sourceKey!)) &&
        !findHydratedStepMatch(step.sourceKey!, hydratedPreviewSteps),
    );
  const needsRunningPreviewFullFallback = Boolean(
    canLoadDeferred &&
      showRunningToolsPreview &&
      !hasRunningPropToolStep &&
      !hasAuthoritativeHostWorkLines &&
      !previewSummary,
  );
  const needsFullFallback = Boolean(
    needsRunningPreviewFullFallback ||
      (canLoadDeferred &&
        hasExpandedDeferredPreviewStep &&
        hasMissingExpandedSourceKey &&
        (!previewSummary || hasPreviewMissForExpanded || loadingDetails)),
  );
  const fullDetailsWanted = view.effectiveExpanded || needsFullFallback;

  const fetchDeferredDetails = useCallback(() => {
    if (!deferredWork || !onLoadWorkDetails || !visible) return;
    if (detailsInFlightRef.current) return;
    abortDeferredFetch();
    const controller = new AbortController();
    detailsAbortRef.current = controller;
    detailsInFlightRef.current = true;
    const reqSeq = ++detailsReqSeqRef.current;
    const targetKey = deferredWork.key;
    const targetRevision = historyDetailRevision(deferredWork.summary);
    const connection = connectionRef.current;
    const prevLoaded = loadedDetailsRef.current;
    const resumeFrom =
      prevLoaded &&
      prevLoaded.key === targetKey &&
      prevLoaded.revision === targetRevision &&
      !prevLoaded.complete &&
      prevLoaded.nextCursor
        ? prevLoaded
        : null;
    setLoadingDetails(true);
    setDetailsErrorKey(null);
    const refreshing = prevLoaded?.key === targetKey && prevLoaded.complete;
    const request = refreshing
        ? readWholeWorkDetails(onLoadWorkDetails, deferredWork.summary, controller.signal, () => {
            const latest = latestContentRevisionRef.current;
            const reading = deferredWork.summary.contentRevision;
            return latest !== undefined && reading !== undefined && latest !== reading;
          })
        : onLoadWorkDetails(deferredWork.summary, {
            signal: controller.signal,
            ...(resumeFrom?.nextCursor ? { after: resumeFrom.nextCursor } : {}),
          });
    void request
      .then((result) => {
        if (detailsAbortRef.current === controller) {
          detailsAbortRef.current = null;
        }
        if (!mountedRef.current || detailsReqSeqRef.current !== reqSeq || controller.signal.aborted) {
          return;
        }
        detailsInFlightRef.current = false;
        const combinedMessages = resumeFrom
          ? mergeDetailMessages(resumeFrom.messages, result.messages)
          : result.messages;
        const { steps: hydratedSteps, media: hydratedMedia } =
          buildActivityStepsFromWorkMessages(combinedMessages, pluginNamesRef.current, {
            keepUnsettledRunning: keepUnsettledRunningRef.current,
          });
        setLoadedDetails({
          key: targetKey,
          revision: targetRevision,
          messages: combinedMessages,
          steps: hydratedSteps,
          media: hydratedMedia,
          complete: result.complete,
          nextCursor: result.complete ? null : (result.nextCursor ?? null),
        });
        setLoadingDetails(false);
        if (result.complete) refreshFailuresRef.current = 0;
        setDetailsErrorKey(
          result.complete || connectionRef.current !== connection
            ? null
            : partialReadScope(targetKey, deferredWork.summary),
        );
      })
      .catch((error: unknown) => {
        if (detailsAbortRef.current === controller) {
          detailsAbortRef.current = null;
        }
        if (
          !mountedRef.current ||
          detailsReqSeqRef.current !== reqSeq ||
          controller.signal.aborted
        ) {
          return;
        }
        if (refreshing) warnWorkDetailsRefreshFailure(error);
        detailsInFlightRef.current = false;
        setLoadingDetails(false);
        setDetailsErrorKey(
          connectionRef.current === connection ? failedReadScope(targetKey, deferredWork.summary) : null,
        );
      });
  }, [abortDeferredFetch, deferredWork, onLoadWorkDetails, visible]);

  const fetchPreviewDetails = useCallback(() => {
    if (!previewSummary || !deferredKey || !onLoadWorkDetails || !visible) return;
    if (previewInFlightRef.current) return;
    abortPreviewFetch();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    previewInFlightRef.current = true;
    const reqSeq = ++previewReqSeqRef.current;
    const targetKey = deferredKey;
    const targetRevision = historyDetailRevision(previewSummary);
    const errorScope = failedReadScope(targetKey, previewSummary);
    const connection = connectionRef.current;
    const prevPreview = loadedPreviewRef.current;
    const resumeFrom =
      prevPreview &&
      prevPreview.key === targetKey &&
      prevPreview.revision === targetRevision &&
      !prevPreview.complete &&
      prevPreview.nextCursor
        ? prevPreview
        : null;
    const requestedSourceKeys = new Set<string>(resumeFrom?.requestedSourceKeys);
    for (const step of stepsRef.current) {
      if (isDeferredWorkLineStep(step)) requestedSourceKeys.add(step.sourceKey!);
    }
    setLoadingPreview(true);
    setPreviewErrorKey(null);
    void onLoadWorkDetails(previewSummary, {
      signal: controller.signal,
      ...(resumeFrom?.nextCursor ? { after: resumeFrom.nextCursor } : {}),
    })
      .then((result) => {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
        }
        if (!mountedRef.current || previewReqSeqRef.current !== reqSeq || controller.signal.aborted) {
          return;
        }
        previewInFlightRef.current = false;
        const combinedMessages = resumeFrom
          ? mergeDetailMessages(resumeFrom.messages, result.messages)
          : result.messages;
        const { steps: previewSteps } = buildActivityStepsFromWorkMessages(
          filterOrphanPreviewToolResults(combinedMessages),
          pluginNamesRef.current,
          { keepUnsettledRunning: keepUnsettledRunningRef.current },
        );
        const activeSourceKeys = new Set<string>();
        for (const s of stepsRef.current) {
          if (isDeferredWorkLineStep(s)) activeSourceKeys.add(s.sourceKey!);
        }
        const nextCachedSteps = new Map<string, ActivityStep>();
        if (
          activeSourceKeys.size > 0 &&
          loadedPreviewRef.current &&
          loadedPreviewRef.current.key === targetKey
        ) {
          for (const [k, v] of loadedPreviewRef.current.cachedSteps) {
            if (activeSourceKeys.has(k)) nextCachedSteps.set(k, v);
          }
        }
        for (const s of previewSteps) {
          if (s.sourceKey && activeSourceKeys.has(s.sourceKey)) nextCachedSteps.set(s.sourceKey, s);
        }
        setLoadedPreview({
          key: targetKey,
          revision: targetRevision,
          messages: combinedMessages,
          steps: previewSteps,
          cachedSteps: nextCachedSteps,
          complete: result.complete,
          nextCursor: result.complete ? null : (result.nextCursor ?? null),
          requestedSourceKeys,
        });
        setLoadingPreview(false);
        setPreviewErrorKey(result.complete || connectionRef.current !== connection ? null : errorScope);
      })
      .catch(() => {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
        }
        if (
          !mountedRef.current ||
          previewReqSeqRef.current !== reqSeq ||
          controller.signal.aborted
        ) {
          return;
        }
        previewInFlightRef.current = false;
        setLoadingPreview(false);
        setPreviewErrorKey(connectionRef.current === connection ? errorScope : null);
      });
  }, [abortPreviewFetch, deferredKey, onLoadWorkDetails, previewSummary, visible]);

  useEffect(() => {
    abortDeferredFetch();
    abortPreviewFetch();
    detailsReqSeqRef.current += 1;
    previewReqSeqRef.current += 1;
    refreshFailuresRef.current = 0;
    setLoadingDetails(false);
    setDetailsErrorKey(null);
    setLoadingPreview(false);
    setPreviewErrorKey(null);
    setLoadedDetails(null);
    setLoadedPreview(null);
    return () => {
      abortDeferredFetch();
      abortPreviewFetch();
      detailsReqSeqRef.current += 1;
      previewReqSeqRef.current += 1;
    };
  }, [deferredKey, detailsInvalidationRev, abortDeferredFetch, abortPreviewFetch]);

  useEffect(() => {
    if (!fullDetailsWanted || !visible) {
      abortDeferredFetch();
      detailsReqSeqRef.current += 1;
      setLoadingDetails(false);
      if (!fullDetailsWanted) {
        setDetailsErrorKey(null);
      }
    }
  }, [fullDetailsWanted, visible, abortDeferredFetch]);

  useEffect(() => {
    if (!previewWanted || !visible) {
      abortPreviewFetch();
      previewReqSeqRef.current += 1;
      setLoadingPreview(false);
      if (!previewWanted || legacyPreviewWanted) {
        setPreviewErrorKey(null);
      }
    }
  }, [previewWanted, legacyPreviewWanted, visible, abortPreviewFetch]);

  useEffect(() => {
    if (
      !previewWanted ||
      !visible ||
      hasCurrentLoadedPreview ||
      loadingPreview ||
      previewError
    ) {
      return;
    }
    fetchPreviewDetails();
  }, [
    previewWanted,
    visible,
    hasCurrentLoadedPreview,
    loadingPreview,
    previewError,
    fetchPreviewDetails,
  ]);

  useEffect(() => {
    if (
      !fullDetailsWanted ||
      !visible ||
      refreshPaused ||
      !canLoadDeferred ||
      hasCurrentLoadedDetails ||
      loadingDetails ||
      detailsError
    ) {
      return;
    }
    fetchDeferredDetails();
  }, [
    fullDetailsWanted,
    visible,
    refreshPaused,
    canLoadDeferred,
    hasCurrentLoadedDetails,
    loadingDetails,
    detailsError,
    fetchDeferredDetails,
  ]);

  useEffect(() => {
    if (!refreshesInPlace || !detailsError || !fullDetailsWanted || !visible || refreshPaused || !online) return;
    const delay = Math.min(REFRESH_RETRY_MAX_MS, REFRESH_RETRY_MS * 2 ** refreshFailuresRef.current);
    const timer = window.setTimeout(() => {
      refreshFailuresRef.current += 1;
      setDetailsErrorKey(null);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [refreshesInPlace, detailsError, fullDetailsWanted, visible, refreshPaused, online]);

  // The steps read on opening are what the fold's rhythm strip was missing: the saved ones only,
  // since a call that is not saved yet reaches the strip on its own.
  const readSteps = loadedDetails && loadedDetails.key === deferredKey ? loadedDetails.steps : null;
  const readRevision = loadedDetails?.revision ?? '';
  // Whole only when the read covered the group as it is saved now, after it finished.
  const readComplete = hasCurrentLoadedDetails && !running;
  useEffect(() => {
    if (rhythmKey && readSteps) rememberWorkDetails(rhythmKey, readSteps, readRevision, readComplete);
  }, [rhythmKey, readSteps, readRevision, readComplete]);
  // So are the steps shown here as they go by, before the turn has a fold to draw them on: the
  // computer's lines, or on a computer that sends none, the latest saved steps it lets through.
  const passingSteps =
    steps.length > 0 ? steps : loadedPreview && loadedPreview.key === deferredKey ? loadedPreview.steps : null;
  useEffect(() => {
    if (rhythmKey && deferredKey && passingSteps) observeWorkSteps(rhythmKey, passingSteps);
  }, [rhythmKey, deferredKey, passingSteps]);

  // A reveal waits for the steps it may have to read, then lands on the failed one.
  const revealWaiting =
    revealNonce !== undefined && expanded && canLoadDeferred && !hasCurrentLoadedDetails && !detailsError;
  useEffect(() => {
    if (revealNonce === undefined || revealWaiting) return;
    const timer = window.setTimeout(() => {
      setDoneReveal(revealNonce);
      revealDoneRef.current?.();
      const root = rootRef.current;
      if (!root) return;
      const failed = root.querySelector<HTMLElement>('[data-step-state="error"] > .nara-activity-row');
      const target = failed ?? root.querySelector<HTMLElement>('.nara-activity-header') ?? root;
      const calm = prefersReducedMotion();
      target.scrollIntoView?.({ block: failed ? 'center' : 'start', behavior: calm ? 'auto' : 'smooth' });
      target.setAttribute('data-located', '');
      // The tint outlives this effect: it fades on its own clock wherever the group goes next.
      window.setTimeout(() => target.removeAttribute('data-located'), LOCATED_MS);
    }, REVEAL_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [revealNonce, revealWaiting]);

  // Auto-collapse as soon as tool execution finishes so completed turns stay compact. A group the
  // rhythm strip was asked to show stays open until the page has landed on it.
  if (running !== prevRunning) {
    setPrevRunning(running);
    setJustSettled(prevRunning && !running && visible);
    if (prevRunning && !running && expanded && revealNonce === undefined) {
      setExpanded(false);
    }
  }

  // Hiding the chat cancels the settle animations; drop the flag so they cannot restart on return.
  if (justSettled && !visible) {
    setJustSettled(false);
  }

  useEffect(() => {
    if (!justSettled) return;
    const timer = window.setTimeout(() => setJustSettled(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [justSettled]);

  const elapsedMs = useElapsedMs(running, startedAtMs, visible);
  const visibleCount = view.visibleSteps.length;

  // Keep the rows mounted while the list folds shut, then drop them.
  const [retainedCount, setRetainedCount] = useState(visibleCount);
  if (visibleCount > 0 && retainedCount !== visibleCount) {
    setRetainedCount(visibleCount);
  }
  const showDetailsStatus = view.effectiveExpanded && !refreshesInPlace && (loadingDetails || detailsError);
  const closing = visibleCount === 0 && retainedCount > 0 && !showDetailsStatus;
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => setRetainedCount(0), COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [closing]);
  const renderedSteps = closing ? effectiveSteps.slice(-retainedCount) : view.visibleSteps;
  const hydratedMedia = loadedDetails && loadedDetails.key === deferredKey ? loadedDetails.media : undefined;
  const hydratedScope = `${deferredKey}:hydrated`;
  const replyUrls = new Set(replyMediaUrls);
  const stepMedia =
    view.effectiveExpanded && !runningToolsOnly && renderHydratedMedia
      ? groupMediaBySteps(
          renderedSteps,
          [
            { media: media ?? [], scope: mediaScope },
            { media: hydratedMedia ?? [], scope: hydratedScope },
          ],
          replyUrls,
        )
      : new Map<string, StepMediaGroup>();
  const inlineUrls = [...stepMedia.values()].flatMap((group) => group.media.map((item) => item.url));
  const inlineUrlsKey = inlineUrls.join('\0');
  const ownUrls = new Set((media ?? []).map((item) => item.url));
  const hydratedStrip = withoutInlineStepMedia(hydratedMedia ?? [], inlineUrls).filter(
    (item) => !replyUrls.has(item.url) && !(item.toolUseId && ownUrls.has(item.url)),
  );
  useLayoutEffect(() => {
    if (!inlineUrlsKey || !onInlineMediaChange) return;
    onInlineMediaChange(inlineUrlsKey.split('\0'));
    return () => onInlineMediaChange([]);
  }, [inlineUrlsKey, onInlineMediaChange]);
  const bodyMounted = renderedSteps.length > 0 || showDetailsStatus;

  // The full list unfolds and folds on one reversible CSS transition, so closing mid-open simply
  // turns around. It mounts folded, and opens once that folded state has been laid out.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyEntered, setBodyEntered] = useState(false);
  useLayoutEffect(() => {
    if (!bodyMounted) {
      setBodyEntered(false);
      return;
    }
    bodyRef.current?.getBoundingClientRect();
    setBodyEntered(true);
  }, [bodyMounted]);
  // The live preview appears in place, row by row, without unfolding.
  const bodyOpen = !closing && (view.isLivePreview || bodyEntered);

  // Rolling live preview: when older rows leave as new ones arrive, slide the surviving rows up from
  // where they were. Row positions are re-read on every commit as layout offsets inside the list
  // (which is their offset parent), so neither a slide in flight nor a row's own entrance skews
  // them. The slide covers the first surviving row's real displacement plus whatever an earlier
  // slide still had left, capped at half the preview so a tall row leaving never slides every row
  // out of view.
  const listRef = useRef<HTMLDivElement>(null);
  const rowTopsRef = useRef<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const prevTops = rowTopsRef.current;
    const nextTops = new Map<string, number>();
    rowTopsRef.current = nextTops;
    const list = listRef.current;
    if (!list || !view.isLivePreview) return;
    let displacement: number | null = null;
    for (const child of list.children) {
      const row = child as HTMLElement;
      const stepId = row.dataset.stepId;
      if (!stepId) continue;
      nextTops.set(stepId, row.offsetTop);
      const prevTop = prevTops.get(stepId);
      if (displacement === null && prevTop !== undefined) {
        displacement = prevTop - row.offsetTop;
      }
    }
    if (displacement === null || displacement < 1) return;
    if (typeof list.getAnimations !== 'function' || typeof DOMMatrixReadOnly === 'undefined') return;
    const inFlight = new DOMMatrixReadOnly(getComputedStyle(list).transform).m42;
    for (const animation of list.getAnimations()) animation.cancel();
    const offset = Math.min(displacement + Math.max(0, inFlight), list.offsetHeight / 2);
    playOnce(list, [{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }], 340);
  });

  const toggleStep = (step: ActivityStep) => {
    const key = stepExpansionKey(step);
    const sharedKey = step.sourceKey ? `src:${step.sourceKey}` : null;
    setExpandedStepIds((prev) => {
      const next = new Set(prev);
      let removed = next.delete(key);
      if (sharedKey && sharedKey !== key && next.delete(sharedKey)) {
        removed = true;
      }
      if (!isDeferredWorkLineStep(step) && step.sourceKey) {
        const marker = `:line:${step.sourceKey}:action:`;
        for (const existing of [...next]) {
          if (existing.includes(marker)) {
            next.delete(existing);
            removed = true;
          }
        }
      }
      if (!removed) next.add(key);
      return next;
    });
  };

  // A fast tool returns in milliseconds, long before the agent issues its next call. Until then the
  // newest step still marks where the run is, so it stays live even though its own result is in.
  // It only stands in when no shown step is executing, so overlapping calls pulse on the one still running.
  const liveTailId =
    running && !renderedSteps.some((step) => step.running)
      ? renderedSteps[renderedSteps.length - 1]?.id
      : undefined;

  const hasCompleteFullDetails = Boolean(
    hydratedFullSteps && loadedDetails?.key === deferredKey && loadedDetails.complete,
  );
  const headerSteps =
    !running && deferredWork
      ? hasCompleteFullDetails
        ? hydratedFullSteps!
        : []
      : effectiveSteps;
  const headerLabel = buildActivityHeaderLabel(
    headerSteps,
    running,
    locale,
    deferredWork?.summary,
  );
  const durationLabel =
    running && startedAtMs !== undefined
      ? formatActivityDuration(elapsedMs, locale)
      : !running && durationMs !== undefined
        ? formatActivityDuration(durationMs, locale)
        : null;

  const headerContent = (
    <>
      {/* An orbiting ring while running; it settles into the node that heads the rail. */}
      <span className="nara-activity-glyph" aria-hidden="true">
        <span className="nara-activity-glyph-ring" />
        <span className="nara-activity-glyph-dot" />
      </span>
      <span className="nara-activity-header-text">{headerLabel}</span>
      {durationLabel && <span className="nara-activity-duration">{durationLabel}</span>}
      {view.canToggle && (
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={view.effectiveExpanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
        />
      )}
    </>
  );

  const resolveStepDetailLoadState = (
    step: ActivityStep,
  ): { state: StepDetailLoadState; onRetry?: () => void } | undefined => {
    if ((!view.isLivePreview && !showRunningToolsPreview) || !canLoadDeferred || !isDeferredWorkLineStep(step)) {
      return undefined;
    }
    const hasDetail = Boolean(step.inputText || step.outputText);
    if (currentMatchedWorkLineIds.has(step.id) || hasCurrentLoadedDetails) {
      return hasDetail ? undefined : { state: 'empty' };
    }
    const resumingPartialPreview = Boolean(
      loadingPreview && loadedPreview && loadedPreview.key === deferredKey && !loadedPreview.complete,
    );
    const resumingPartialDetails = Boolean(
      loadingDetails && loadedDetails && loadedDetails.key === deferredKey && !loadedDetails.complete,
    );
    if (previewSummary && !hasCurrentLoadedPreview) {
      if (previewError) return { state: 'error', onRetry: fetchPreviewDetails };
      if (resumingPartialPreview) return { state: 'loading' };
      const previewMissedStep =
        hasCompletedPreviewForGroup &&
        (hasCurrentLoadedPreview || loadedPreview!.requestedSourceKeys.has(step.sourceKey!)) &&
        !findHydratedStepMatch(step.sourceKey!, hydratedPreviewSteps);
      if (!previewMissedStep) return hasDetail ? undefined : { state: 'loading' };
    }
    if (detailsError) return { state: 'error', onRetry: fetchDeferredDetails };
    if (resumingPartialDetails) return { state: 'loading' };
    return hasDetail ? undefined : { state: 'loading' };
  };

  if (runningToolsOnly) {
    if (runningToolSteps.length === 0) return null;
    return (
      <div
        ref={rootRef}
        className="nara-activity-group is-running-tools-preview"
        data-activity-running="false"
        data-activity-headless="true"
        data-running-tools-preview="true"
      >
        <div className="nara-activity-body" data-open="true" data-live-preview="true">
          <div className="nara-activity-list">
            {runningToolSteps.map((step) => {
              const detailLoad = resolveStepDetailLoadState(step);
              return (
                <ActivityStepRow
                  key={step.id}
                  step={step}
                  live
                  expanded={isStepExpanded(step, expandedStepIds)}
                  onToggle={() => toggleStep(step)}
                  animateEnter={false}
                  fileLinks={fileLinks}
                  detailLoadState={detailLoad?.state}
                  onRetryDetails={detailLoad?.onRetry}
                />
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="nara-activity-group"
      data-activity-running={running ? 'true' : 'false'}
      data-activity-expanded={view.effectiveExpanded ? 'true' : undefined}
      data-activity-headless={headless && running ? 'true' : undefined}
      data-activity-settled={justSettled ? 'true' : undefined}
    >
      {headless && running ? null : view.canToggle ? (
        <button
          type="button"
          className={`nara-activity-header ${running ? 'is-running' : ''}`}
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={view.effectiveExpanded}
        >
          {headerContent}
        </button>
      ) : (
        <div className={`nara-activity-header is-static ${running ? 'is-running' : ''}`}>
          {headerContent}
        </div>
      )}

      {!bodyMounted && showRunningToolsPreview && runningToolSteps.length > 0 && (
        <div
          className="nara-activity-body nara-activity-running-preview"
          data-open="true"
          data-live-preview="true"
          data-running-tools-preview="true"
        >
          <div className="nara-activity-list">
            {runningToolSteps.map((step) => {
              const detailLoad = resolveStepDetailLoadState(step);
              return (
                <ActivityStepRow
                  key={step.id}
                  step={step}
                  live
                  expanded={isStepExpanded(step, expandedStepIds)}
                  onToggle={() => toggleStep(step)}
                  animateEnter={false}
                  fileLinks={fileLinks}
                  detailLoadState={detailLoad?.state}
                  onRetryDetails={detailLoad?.onRetry}
                />
              );
            })}
          </div>
        </div>
      )}

      {bodyMounted && (
        <div
          ref={bodyRef}
          className="nara-activity-body"
          data-open={bodyOpen ? 'true' : 'false'}
          data-live-preview={view.isLivePreview ? 'true' : undefined}
          inert={closing}
        >
          <div className="nara-activity-list" ref={listRef}>
            {renderedSteps.map((step) => {
              const detailLoad = resolveStepDetailLoadState(step);
              const ownMedia = stepMedia.get(step.id);
              return (
                <ActivityStepRow
                  key={step.id}
                  step={step}
                  live={step.running === true || step.id === liveTailId}
                  expanded={isStepExpanded(step, expandedStepIds)}
                  onToggle={() => toggleStep(step)}
                  animateEnter={view.isLivePreview}
                  fileLinks={fileLinks}
                  detailLoadState={detailLoad?.state}
                  onRetryDetails={detailLoad?.onRetry}
                  media={ownMedia && renderHydratedMedia?.(ownMedia.media, ownMedia.scope)}
                />
              );
            })}
            {showDetailsStatus && loadingDetails && (
              <div className="nara-activity-status-row" role="status">
                <Spinner size={12} />
                <span>{t('thread.activity.loadingDetails')}</span>
              </div>
            )}
            {showDetailsStatus && !loadingDetails && (
              <div className="nara-activity-status-row is-error">
                <span>{t('thread.activity.loadDetailsFailed')}</span>
                <button
                  type="button"
                  className="nara-activity-retry-btn"
                  onClick={fetchDeferredDetails}
                >
                  {t('thread.activity.retry')}
                </button>
              </div>
            )}
          </div>
          {view.effectiveExpanded &&
            hydratedStrip.length > 0 &&
            renderHydratedMedia?.(hydratedStrip, hydratedScope)}
        </div>
      )}
    </div>
  );
}
