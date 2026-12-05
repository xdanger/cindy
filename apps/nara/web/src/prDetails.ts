import type { PrIdentity } from '@cindy/maker-shared';

/**
 * What a request's details are read in: one call to the computer per kind. The open review threads
 * are deliberately not one of them: the computer sends each thread with every comment and the code
 * around it, a few hundred kilobytes for a handful of threads, to show what a count already says.
 */
export type PrDetailKind = 'checks' | 'reviews';

export type PrCheckState = 'failed' | 'running' | 'queued' | 'passed' | 'skipped';

export interface PrCheckItem {
  id: string;
  /** As GitHub names it in the merge box: `workflow / job`, or the bare name. */
  name: string;
  state: PrCheckState;
  startedAt?: number;
  completedAt?: number;
  /** Only an address inside the request's own repository; anything else is dropped. */
  url?: string;
  /** By its names, an earlier run of a job that has run again since. See `currentPrChecks`. */
  superseded?: true;
}

export interface PrReviewer {
  login: string;
  verdict: 'approved' | 'changesRequested';
}

/** A kind is null when it was not asked for or could not be read. */
export interface PrDetails {
  checks: PrCheckItem[] | null;
  reviewers: PrReviewer[] | null;
}

export const EMPTY_PR_DETAILS: PrDetails = { checks: null, reviewers: null };

/** The computer sends at most this many rows of a kind in one answer. */
export const PR_DETAIL_PAGE = 100;
/** A request with more rows of a kind than this many answers hold shows its counts instead. */
const MAX_DETAIL_PAGES = 3;

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function time(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * A link the computer sent is followed only when it stays inside the request's own repository on
 * github.com. A check run by another service points wherever that service likes; it gets no link.
 */
export function prRepoUrl(ref: PrIdentity, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || (ref.provider ?? 'github') !== 'github') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) {
      return undefined;
    }
    const [, owner, repo, section] = url.pathname.split('/');
    if (!section || owner?.toLowerCase() !== ref.owner.toLowerCase() || repo?.toLowerCase() !== ref.repo.toLowerCase()) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

/** The same sorting of states the computer uses for the counts on the card. */
function checkState(state: string): PrCheckState {
  if (state === 'SUCCESS') return 'passed';
  if (state === 'NEUTRAL' || state === 'SKIPPED') return 'skipped';
  if (
    state === 'ERROR' ||
    state === 'FAILURE' ||
    state === 'CANCELLED' ||
    state === 'TIMED_OUT' ||
    state === 'ACTION_REQUIRED' ||
    state === 'STARTUP_FAILURE' ||
    state === 'STALE'
  ) {
    return 'failed';
  }
  return state === 'IN_PROGRESS' ? 'running' : 'queued';
}

const CHECK_ORDER: Readonly<Record<PrCheckState, number>> = { failed: 0, running: 1, queued: 2, passed: 3, skipped: 4 };

/**
 * The checks on the request's head: what needs attention first, then what is still going, then
 * what is done. A job run again leaves its earlier run behind on the same commit. The computer
 * tells such runs apart by ids these rows do not carry, so here they are only marked, by workflow
 * and job name, and `currentPrChecks` decides whether the marks can be trusted.
 */
export function normalizePrChecks(ref: PrIdentity, raw: unknown): PrCheckItem[] {
  if (!Array.isArray(raw)) return [];
  const runs: Array<{ item: PrCheckItem; job: string; suite: string; runId: number }> = [];
  const items: PrCheckItem[] = [];
  for (const row of raw) {
    if (!isRow(row)) continue;
    if (row.__typename === 'StatusContext') {
      const name = text(row.context);
      if (!name) continue;
      const startedAt = time(row.createdAt);
      const url = prRepoUrl(ref, row.targetUrl);
      items.push({
        id: text(row.id) || `status:${name}`,
        name,
        state: checkState(text(row.state)),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(url ? { url } : {}),
      });
      continue;
    }
    const job = text(row.name);
    if (!job) continue;
    const suite = isRow(row.checkSuite) ? row.checkSuite : null;
    const workflowRun = suite && isRow(suite.workflowRun) ? suite.workflowRun : null;
    const workflow = workflowRun && isRow(workflowRun.workflow) ? text(workflowRun.workflow.name) : '';
    const startedAt = time(row.startedAt);
    const completedAt = time(row.completedAt);
    const url = prRepoUrl(ref, row.detailsUrl);
    const item: PrCheckItem = {
      id: text(row.id) || `run:${workflow}/${job}/${runs.length}`,
      name: workflow && workflow !== job ? `${workflow} / ${job}` : job,
      state: checkState(row.status === 'COMPLETED' ? text(row.conclusion) : text(row.status)),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(url ? { url } : {}),
    };
    runs.push({
      item,
      job: `${workflow}\u0000${job}`,
      suite: suite ? text(suite.id) : '',
      runId: typeof row.databaseId === 'number' ? row.databaseId : 0,
    });
  }
  // Runs of one job in two suites: the suite holding the newest run is the current one. Several
  // runs of one name inside a single suite (a matrix) are separate jobs. A run with no workflow
  // or no suite cannot be told from another service's check of the same name and is never marked.
  const newestSuite = new Map<string, { suite: string; runId: number }>();
  const suitesOf = new Map<string, Set<string>>();
  for (const run of runs) {
    suitesOf.set(run.job, (suitesOf.get(run.job) ?? new Set()).add(run.suite));
    const newest = newestSuite.get(run.job);
    if (!newest || run.runId > newest.runId) newestSuite.set(run.job, { suite: run.suite, runId: run.runId });
  }
  for (const run of runs) {
    const superseded =
      run.suite !== '' &&
      !run.job.startsWith('\u0000') &&
      (suitesOf.get(run.job)?.size ?? 0) > 1 &&
      newestSuite.get(run.job)?.suite !== run.suite;
    items.push(superseded ? { ...run.item, superseded: true } : run.item);
  }
  return items.sort(
    (a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state] || a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id, 'en'),
  );
}

/**
 * The checks to list beside a card that counts `total` of them. Two workflows may share a name, so
 * a run marked as superseded might be another workflow's only run, and hiding it could hide a
 * failure. The card's count comes from the computer, which knows the workflows apart: the marked
 * runs are left out only when what remains is exactly that many, and all are listed otherwise.
 */
export function currentPrChecks(checks: readonly PrCheckItem[], total: number | null | undefined): readonly PrCheckItem[] {
  const current = checks.filter((check) => !check.superseded);
  return current.length === checks.length || current.length === total ? current : checks;
}

/**
 * Who has given a verdict, each with their latest one. A plain comment neither gives a verdict nor
 * takes one back; a dismissed review does take it back. Changes asked for come first.
 */
export function normalizePrReviewers(raw: unknown): PrReviewer[] {
  if (!Array.isArray(raw)) return [];
  const rows = raw
    .filter(isRow)
    .map((row, index) => ({
      login: isRow(row.author) ? text(row.author.login) : '',
      state: text(row.state),
      at: time(row.submittedAt) ?? time(row.createdAt) ?? 0,
      index,
    }))
    .filter((row) => row.login)
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const verdicts = new Map<string, PrReviewer['verdict']>();
  for (const row of rows) {
    if (row.state === 'APPROVED') verdicts.set(row.login, 'approved');
    else if (row.state === 'CHANGES_REQUESTED') verdicts.set(row.login, 'changesRequested');
    else if (row.state === 'DISMISSED') verdicts.delete(row.login);
  }
  return [...verdicts]
    .map(([login, verdict]) => ({ login, verdict }))
    .sort((a, b) => Number(b.verdict === 'changesRequested') - Number(a.verdict === 'changesRequested'));
}

/**
 * Every row of one kind, an answer at a time. Null when the computer could not read it all, or
 * there is more of it than is worth carrying: rows that are not the whole list would be shown as
 * the whole list, a failed check or a later verdict missing among them.
 */
export async function readPrDetailRows(readPage: (after?: string) => Promise<unknown>): Promise<unknown[] | null> {
  const rows: unknown[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_DETAIL_PAGES; page += 1) {
    const answer = await readPage(after);
    if (!isRow(answer) || answer.ok !== true || answer.partial === true || !Array.isArray(answer.items)) return null;
    rows.push(...answer.items);
    if (answer.has_more !== true) return rows;
    if (typeof answer.next_cursor !== 'string' || !answer.next_cursor) return null;
    after = answer.next_cursor;
  }
  return null;
}

/** Turns the rows read for one kind into what the request's panel shows; null rows stay unknown. */
export function normalizePrDetail(ref: PrIdentity, kind: PrDetailKind, rows: unknown[] | null): Partial<PrDetails> {
  return kind === 'checks'
    ? { checks: rows && normalizePrChecks(ref, rows) }
    : { reviewers: rows && normalizePrReviewers(rows) };
}

/** Whether a read taught anything; one that taught nothing is asked again sooner. */
export function hasPrDetails(details: PrDetails): boolean {
  return details.checks !== null || details.reviewers !== null;
}
