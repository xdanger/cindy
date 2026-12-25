import {
  interactionBlocksRemoteComposer,
  type PendingInteractionLike,
} from '@cindy/maker-shared/interaction';
import type { InteractionRequest, PendingInteractionEntry } from './types';

export interface ParsedRecommendedOption {
  /** Cleaned text for UI display only. Never use as the submitted answer value. */
  displayLabel: string;
  /** Whether the option carries a recommended marker or explicit flag. */
  recommended: boolean;
}

export interface OptionLabelLeadSplit {
  lead: string;
  rest: string;
}

export type QuestionStepStatus = 'answered' | 'skipped' | 'unanswered';

export interface AskUserWizardDraft {
  currentIndex: number;
  selectedOptions: Record<string, string[]>;
  customTexts: Record<string, string>;
  skippedKeys: string[];
}

export interface PlanReviewDraft {
  expanded: boolean;
  requestingChanges: boolean;
  feedback: string;
}

export interface IssueConfirmDraft {
  title: string;
  body: string;
  type: 'bug' | 'feature';
  identityKind: 'platform' | 'github-user';
  publicName: string;
}

const MAX_DRAFT_ENTRIES = 50;

/**
 * Leading recommended markers such as:
 *   "(Recommended) ...", "[Recommended] ...", "Recommended: ...",
 *   "（推荐）...", "(推荐) ...", "[推荐] ...", "推荐：..."
 */
const LEADING_RECOMMENDED_RE =
  /^\s*(?:[([{【（]\s*(?:recommended|推荐|推薦)\s*[)\]}】）]|(?:recommended|推荐|推薦)\s*[:：\-—–])\s*/i;

/**
 * Standalone parenthesized/bracketed recommended markers anywhere in a label,
 * e.g. "Phase 1 完整对齐（推荐）：..." or "Option A (Recommended)".
 */
const INLINE_STANDALONE_RECOMMENDED_RE =
  /\s*[([{【（]\s*(?:recommended|推荐|推薦)\s*[)\]}】）]\s*/gi;

/**
 * Parenthesized marker that also contains an explanation, e.g.
 * "Alt + 1..9（推荐，不占浏览器标签切换）" -> "Alt + 1..9（不占浏览器标签切换）"
 * "Use SQLite (Recommended, zero setup)" -> "Use SQLite (zero setup)"
 */
const PAREN_WITH_REASON_RECOMMENDED_RE =
  /([（(])\s*(?:recommended|推荐|推薦)\s*(?:[，,、：:\-—–]\s*)+([^）)]+)([）)])/gi;

const INLINE_CODE_SPAN_RE = /(`[^`\n]+`)/g;

/**
 * Extracts and strips textual "Recommended" / "推荐" markers for UI display while
 * leaving inline `code` spans and the original `label` (used for submission) untouched.
 */
export function parseRecommendedOption(
  label: string,
  explicitRecommended?: boolean,
): ParsedRecommendedOption {
  const raw = typeof label === 'string' ? label : '';
  let detected = explicitRecommended === true;

  // Split around inline code spans so literal filenames/identifiers inside backticks
  // such as `draft (Recommended).md` are never mutated or misclassified.
  const segments = raw.split(INLINE_CODE_SPAN_RE);
  const cleanedSegments = segments.map((segment, segIdx) => {
    const isCodeSpan =
      segment.startsWith('`') && segment.endsWith('`') && segment.length > 2;
    if (isCodeSpan) return segment;

    let text = segment;

    // 1. Strip leading prefix only at the very start of the label.
    if (segIdx === 0) {
      for (let i = 0; i < 3; i += 1) {
        const next = text.replace(LEADING_RECOMMENDED_RE, '');
        if (next === text) break;
        detected = true;
        text = next;
      }
    }

    // 2. Strip standalone inline/trailing parenthesized tags like "(Recommended)" or "（推荐）".
    text = text.replace(INLINE_STANDALONE_RECOMMENDED_RE, (match, offset: number) => {
      detected = true;
      const before = offset > 0 ? text[offset - 1] ?? '' : '';
      const after = text[offset + match.length] ?? '';
      if (/[A-Za-z0-9]/.test(before) && /[A-Za-z0-9]/.test(after)) {
        return ' ';
      }
      return '';
    });

    // 3. Strip recommended prefix inside a parenthesized explanation while keeping the reason.
    text = text.replace(
      PAREN_WITH_REASON_RECOMMENDED_RE,
      (_m, open: string, reason: string, close: string) => {
        detected = true;
        return `${open}${reason.trim()}${close}`;
      },
    );

    return text
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+([：:，,。.;；!?！？）)])/g, '$1');
  });

  const cleaned = cleanedSegments.join('').trim();

  if (!cleaned) {
    return { displayLabel: raw.trim(), recommended: detected };
  }
  return { displayLabel: cleaned, recommended: detected };
}

/**
 * For long option labels that pack "Short title: long explanation" into a single label
 * without a separate `description` field, splits the concise lead phrase so the UI
 * can emphasize it lightly for faster scanning.
 */
export function splitOptionLabelLead(label: string): OptionLabelLeadSplit | null {
  const trimmed = label.trim();
  if (trimmed.length < 44) return null;

  // Match either full-width colon `：` or ASCII `: ` (avoid URLs like `https://`).
  const match = /^([^：:`\n]{2,34})(：|:\s+)(.+)$/.exec(trimmed);
  if (!match) return null;
  const lead = match[1]?.trim() ?? '';
  const sep = match[2] ?? '';
  const tail = match[3] ?? '';
  if (!lead || !tail.trim()) return null;
  if (/^https?$/i.test(lead)) return null;
  // Avoid breaking inside an unclosed parenthesis.
  const openParens = (lead.match(/[(（]/g) ?? []).length;
  const closeParens = (lead.match(/[)）]/g) ?? []).length;
  if (openParens !== closeParens) return null;

  return {
    lead,
    rest: `${sep}${tail}`,
  };
}

/**
 * Unwraps the inner `InteractionRequest` from a `PendingInteractionEntry`.
 */
export function unwrapInteractionRequest(
  entry: PendingInteractionEntry | null | undefined,
): InteractionRequest | null {
  if (!entry) return null;
  const req = (entry.request ?? entry) as InteractionRequest;
  return req?.requestId ? req : null;
}

/**
 * Returns true when an interaction should take over the bottom composer slot
 * while expanded. Follows the shared `interactionBlocksRemoteComposer` contract
 * so non-blocking confirmations (like `ghost_grant_confirm` and desktop-only
 * cards) keep the composer and Stop control available.
 */
export function isWebActionableInteraction(
  entry: PendingInteractionEntry | null | undefined,
): boolean {
  const req = unwrapInteractionRequest(entry);
  if (!req) return false;
  if (req.kind === 'ask_user_question') {
    return Array.isArray(req.questions) && req.questions.length > 0;
  }
  return interactionBlocksRemoteComposer({ request: req } as unknown as PendingInteractionLike);
}

/**
 * Finds the next question index (wrapping around) that has neither an answer
 * nor an explicit skip. Returns `-1` when every question has been addressed.
 */
export function findNextUnaddressedIndex(
  keys: readonly string[],
  answeredKeys: ReadonlySet<string>,
  skippedKeys: ReadonlySet<string>,
  fromIndex: number,
): number {
  const total = keys.length;
  if (total <= 1) return -1;
  for (let offset = 1; offset < total; offset += 1) {
    const idx = (fromIndex + offset) % total;
    const k = keys[idx];
    if (k !== undefined && !answeredKeys.has(k) && !skippedKeys.has(k)) {
      return idx;
    }
  }
  return -1;
}

export function getQuestionStepStatus(
  key: string,
  answeredKeys: ReadonlySet<string>,
  skippedKeys: ReadonlySet<string>,
): QuestionStepStatus {
  if (answeredKeys.has(key)) return 'answered';
  if (skippedKeys.has(key)) return 'skipped';
  return 'unanswered';
}

function cloneNullProtoRecord<T>(src: Record<string, T>, cloneVal: (v: T) => T): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  for (const [k, v] of Object.entries(src)) {
    out[k] = cloneVal(v);
  }
  return out;
}

class AskUserDraftCache {
  private entries = new Map<string, AskUserWizardDraft>();
  private sources = new Map<string, { threadId: string; entry: PendingInteractionEntry }>();

  private makeKey(threadId: string | undefined, requestId: string): string {
    return `${threadId ?? '_'}::${requestId}`;
  }

  get(threadId: string | undefined, requestId: string): AskUserWizardDraft | null {
    const key = this.makeKey(threadId, requestId);
    const hit = this.entries.get(key);
    if (!hit) return null;
    // Refresh recency for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return {
      currentIndex: hit.currentIndex,
      selectedOptions: cloneNullProtoRecord(hit.selectedOptions, (list) => [...list]),
      customTexts: cloneNullProtoRecord(hit.customTexts, (s) => s),
      skippedKeys: [...hit.skippedKeys],
    };
  }

  set(threadId: string | undefined, requestId: string, draft: AskUserWizardDraft, source?: PendingInteractionEntry): void {
    const key = this.makeKey(threadId, requestId);
    if (threadId && source) this.sources.set(key, { threadId, entry: source });
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= MAX_DRAFT_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
        this.sources.delete(oldest);
      }
    }
    this.entries.set(key, {
      currentIndex: draft.currentIndex,
      selectedOptions: cloneNullProtoRecord(draft.selectedOptions, (list) => [...list]),
      customTexts: cloneNullProtoRecord(draft.customTexts, (s) => s),
      skippedKeys: [...draft.skippedKeys],
    });
  }

  delete(threadId: string | undefined, requestId: string): void {
    const key = this.makeKey(threadId, requestId);
    this.entries.delete(key);
    this.sources.delete(key);
  }

  getSource(threadId: string, requestId: string): PendingInteractionEntry | null {
    return this.sources.get(this.makeKey(threadId, requestId))?.entry ?? null;
  }

  findThreadId(requestId: string, accepts: (threadId: string) => boolean): string | null {
    for (const { threadId, entry } of this.sources.values()) {
      if (entry.request?.requestId === requestId && accepts(threadId)) return threadId;
    }
    return null;
  }

  startedRequestIds(threadId: string): string[] {
    const ids: string[] = [];
    for (const [key, source] of this.sources) {
      const requestId = source.entry.request?.requestId;
      const draft = this.entries.get(key);
      if (source.threadId !== threadId || !requestId || !draft) continue;
      const started =
        Object.values(draft.selectedOptions).some((list) => list.length > 0) ||
        Object.values(draft.customTexts).some((text) => text.trim().length > 0);
      if (started) ids.push(requestId);
    }
    return ids;
  }

  clear(): void {
    this.entries.clear();
    this.sources.clear();
  }
}

export const askUserDraftStore = new AskUserDraftCache();

export interface InteractionSubmissionState {
  submitting: boolean;
  error: string | null;
}

const IDLE_SUBMISSION_STATE: InteractionSubmissionState = Object.freeze({
  submitting: false,
  error: null,
});

/**
 * Request-scoped submission state surviving collapse/expand and queue switches
 * so slow-network submits cannot be double-sent or lose error feedback.
 */
class InteractionSubmissionStore {
  private states = new Map<string, InteractionSubmissionState>();
  private listeners = new Map<string, Set<() => void>>();

  makeKey(threadId: string | undefined, requestId: string): string {
    return `${threadId ?? '_'}::${requestId}`;
  }

  get(key: string): InteractionSubmissionState {
    return this.states.get(key) ?? IDLE_SUBMISSION_STATE;
  }

  subscribe(key: string, listener: () => void): () => void {
    let bucket = this.listeners.get(key);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(key, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  set(key: string, next: InteractionSubmissionState): void {
    if (!next.submitting && next.error === null) {
      this.states.delete(key);
    } else {
      if (this.states.has(key)) {
        this.states.delete(key);
      } else if (this.states.size >= MAX_DRAFT_ENTRIES) {
        const oldest = this.states.keys().next().value;
        if (oldest !== undefined) this.states.delete(oldest);
      }
      this.states.set(key, next);
    }
    this.notify(key);
  }

  delete(key: string): void {
    if (this.states.delete(key)) {
      this.notify(key);
    }
  }

  clear(): void {
    const keys = [...this.states.keys()];
    this.states.clear();
    for (const k of keys) this.notify(k);
  }

  private notify(key: string): void {
    const bucket = this.listeners.get(key);
    if (!bucket) return;
    for (const fn of bucket) fn();
  }
}

export const interactionSubmissionStore = new InteractionSubmissionStore();

class PlanReviewDraftCache {
  private entries = new Map<string, PlanReviewDraft>();

  private makeKey(threadId: string | undefined, requestId: string): string {
    return `${threadId ?? '_'}::${requestId}`;
  }

  get(threadId: string | undefined, requestId: string): PlanReviewDraft | null {
    const key = this.makeKey(threadId, requestId);
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return { ...hit };
  }

  set(threadId: string | undefined, requestId: string, draft: PlanReviewDraft): void {
    const key = this.makeKey(threadId, requestId);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= MAX_DRAFT_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { ...draft });
  }

  delete(threadId: string | undefined, requestId: string): void {
    this.entries.delete(this.makeKey(threadId, requestId));
  }

  clear(): void {
    this.entries.clear();
  }
}

export const planReviewDraftStore = new PlanReviewDraftCache();

class IssueConfirmDraftCache {
  private entries = new Map<string, IssueConfirmDraft>();

  private makeKey(threadId: string | undefined, requestId: string): string {
    return `${threadId ?? '_'}::${requestId}`;
  }

  get(threadId: string | undefined, requestId: string): IssueConfirmDraft | null {
    const key = this.makeKey(threadId, requestId);
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return { ...hit };
  }

  set(threadId: string | undefined, requestId: string, draft: IssueConfirmDraft): void {
    const key = this.makeKey(threadId, requestId);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= MAX_DRAFT_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { ...draft });
  }

  delete(threadId: string | undefined, requestId: string): void {
    this.entries.delete(this.makeKey(threadId, requestId));
  }

  clear(): void {
    this.entries.clear();
  }
}

export const issueConfirmDraftStore = new IssueConfirmDraftCache();

/**
 * Releases all in-memory interaction drafts and submission guards on sign-out
 * or account/region switches.
 */
export function shouldOptimisticallyDropInteraction(decision: unknown): boolean {
  const decisionKind =
    decision && typeof decision === 'object' && !Array.isArray(decision)
      ? (decision as { kind?: unknown }).kind
      : undefined;
  return decisionKind !== 'plugin_setup' && decisionKind !== 'input_handoff';
}

export function clearAllInteractionDrafts(): void {
  askUserDraftStore.clear();
  planReviewDraftStore.clear();
  issueConfirmDraftStore.clear();
  interactionSubmissionStore.clear();
}

