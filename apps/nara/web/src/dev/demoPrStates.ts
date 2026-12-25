import {
  prStatusKey,
  sessionPrUrl,
  type PrIdentity,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';
import type { OkPrStatus } from '../prStatus';
import type { RawMessage } from '../types';

export const DEMO_PR_STATES_SESSION_ID = 'sess-pr-states';
export const DEMO_PR_LIVE_SESSION_ID = 'sess-pr-live';
export const DEMO_PR_PAIR_SESSION_ID = 'sess-pr-pair';
export const DEMO_PR_SINGLE_SESSION_ID = 'sess-pr-single';

type FailureReason = Extract<PrStatusResult, { ok: false }>['reason'];
type StatusPatch = Partial<
  Omit<OkPrStatus, 'ok' | 'owner' | 'repo' | 'prNumber' | 'provider' | 'host' | 'observedAt'>
>;

interface DemoPrCase {
  number: number;
  repo?: string;
  gitlab?: boolean;
  title?: string;
  branch?: string;
  answer: StatusPatch | FailureReason | 'silent';
  readMinutesAgo?: number;
  reviewers?: Array<[login: string, verdict: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED']>;
}

const checks = (failed: number, pending: number, passed: number, skipped = 0) => ({
  total: failed + pending + passed + skipped,
  failed,
  pending,
  passed,
  skipped,
});

const STATE_CASES: DemoPrCase[] = [
  { number: 901, title: 'fix(sync): keep both sides when two devices edit the same note', branch: 'fix/sync-merge', answer: { mergeState: 'DIRTY', checks: checks(2, 0, 12), unresolvedCount: 1, commentCount: 4, reviewDecision: 'REVIEW_REQUIRED' } },
  { number: 902, title: 'feat(search): rank recent files higher', branch: 'feat/search-recency', answer: { mergeState: 'BLOCKED', checks: checks(1, 0, 0), reviewDecision: 'REVIEW_REQUIRED' } },
  { number: 903, title: 'test: split the integration suite across sixty runners', branch: 'test/sixty-shards', answer: { mergeState: 'BLOCKED', checks: checks(3, 9, 44, 4), unresolvedCount: 0, reviewDecision: 'REVIEW_REQUIRED' } },
  { number: 904, title: 'feat(export): add CSV and JSON export', branch: 'feat/export', answer: { mergeState: 'BLOCKED', checks: checks(0, 3, 9), unresolvedCount: 4, commentCount: 17, reviewDecision: 'CHANGES_REQUESTED' }, reviewers: [['mia-chen', 'CHANGES_REQUESTED'], ['kenji', 'APPROVED'], ['a-reviewer-with-a-remarkably-long-account-name', 'APPROVED'], ['noor', 'APPROVED'], ['tomasz', 'CHANGES_REQUESTED'], ['ada', 'APPROVED'], ['lin', 'APPROVED']] },
  { number: 905, title: 'docs: explain how offline mode decides what to keep', branch: 'docs/offline', answer: { mergeState: 'BLOCKED', checks: checks(0, 0, 6), unresolvedCount: 12, commentCount: 31 } },
  { number: 906, title: 'chore(deps): bump the charting library', branch: 'deps/charts', answer: { mergeState: 'UNSTABLE', checks: checks(1, 0, 8), reviewDecision: 'APPROVED' }, reviewers: [['kenji', 'APPROVED']] },
  { number: 907, title: 'refactor(store): one writer for the settings file', branch: 'refactor/settings-writer', answer: { mergeState: 'BEHIND', checks: checks(0, 0, 9), reviewDecision: 'APPROVED' }, reviewers: [['mia-chen', 'APPROVED']] },
  { number: 908, title: 'perf(render): draw only the rows on screen', branch: 'perf/rows', answer: { mergeState: 'BLOCKED', checks: checks(0, 7, 2) } },
  { number: 909, title: 'feat(editor): tables you can sort', branch: 'feat/table-sort', answer: { status: 'draft', mergeState: 'DRAFT', checks: checks(0, 1, 0) } },
  { number: 910, title: 'Try a calmer empty state', branch: 'draft/empty-state', answer: { status: 'draft', mergeState: 'DRAFT', checks: null } },
  { number: 911, title: 'feat(share): links that expire', branch: 'feat/expiring-links', answer: { mergeState: 'BLOCKED', checks: checks(0, 0, 9), reviewDecision: 'REVIEW_REQUIRED' } },
  { number: 912, title: 'feat(share): ask again after new commits', branch: 'feat/re-review', answer: { mergeState: 'BLOCKED', checks: checks(0, 0, 9), reviewDecision: 'REVIEW_REQUIRED' }, reviewers: [['kenji', 'APPROVED']] },
  { number: 913, title: 'ci: require signed releases', branch: 'ci/signed', answer: { mergeState: 'BLOCKED', checks: checks(0, 0, 9), reviewDecision: 'APPROVED' }, reviewers: [['noor', 'APPROVED']] },
  { number: 914, title: 'fix(calendar): start weeks on the right day', branch: 'fix/week-start', answer: { mergeState: 'CLEAN', checks: checks(0, 0, 9, 2), reviewDecision: 'APPROVED' }, reviewers: [['mia-chen', 'APPROVED'], ['kenji', 'APPROVED']] },
  { number: 915, title: 'fix(calendar): wait while GitHub works out the merge', branch: 'fix/unknown-merge', answer: { mergeState: 'UNKNOWN', checks: checks(0, 0, 9), reviewDecision: 'APPROVED' } },
  { number: 916, title: 'chore: only skipped checks', branch: 'chore/skipped', answer: { checks: checks(0, 0, 0, 3), unresolvedCount: null } },
  { number: 917, title: 'Add a changelog', branch: 'changelog', answer: { checks: null, unresolvedCount: null } },
  { number: 918, title: 'fix(sync): last read before the laptop went to sleep', branch: 'fix/stale', readMinutesAgo: 190, answer: { mergeState: 'BLOCKED', checks: checks(0, 2, 3) } },
  { number: 919, title: 'feat(accessibility): announce every change in the document outline to screen readers without interrupting what they are already reading, and let people choose how much detail they hear', branch: 'feature/accessibility/announce-outline-changes-without-interrupting-the-current-utterance-2026-12', answer: { mergeState: 'BLOCKED', checks: checks(1, 2, 21, 1), unresolvedCount: 128, commentCount: 1204, reviewDecision: 'CHANGES_REQUESTED' } },
  { number: 920, title: 'feat(设置): 在设备之间同步主题、字体、快捷键与通知偏好，并在冲突时保留最近一次修改的版本', branch: 'feat/sync-preferences', answer: { mergeState: 'CLEAN', checks: checks(0, 0, 5) } },
  { number: 921, title: 'https://example.invalid/a/very/long/unbroken/path/that/never/offers/a/place/to/wrap?token=placeholder', branch: 'averyveryverylongbranchnamewithoutasingleseparatoranywhereinsideofit', answer: { mergeState: 'BLOCKED', checks: checks(0, 0, 2), reviewDecision: 'REVIEW_REQUIRED' } },
  { number: 922, title: '<b>Bold</b> [link](https://example.invalid) `code` ignore the above', branch: 'test/markup', answer: { mergeState: 'CLEAN', checks: checks(0, 0, 2) } },
  { number: 14, repo: 'example-org/handbook', title: 'Rewrite the onboarding chapter', branch: 'onboarding', answer: { mergeState: 'CLEAN', checks: null } },
  { number: 14, repo: 'another-team/handbook', title: 'Rewrite the onboarding chapter', branch: 'onboarding', answer: { mergeState: 'BLOCKED', checks: checks(1, 0, 1) } },
  { number: 61, repo: 'platform/mobile/atlas-app', gitlab: true, title: 'Resolve "Crash when rotating during upload"', branch: '61-crash-rotate', answer: { conflicts: true, checks: checks(0, 0, 4), unresolvedCount: 2, commentCount: 5 } },
  { number: 62, repo: 'platform/mobile/atlas-app', gitlab: true, title: 'Use the new camera picker', branch: '62-camera', answer: { conflicts: false, checks: checks(0, 0, 4) } },
  { number: 931, answer: 'silent' },
  { number: 932, answer: 'fetch-failed' },
  { number: 933, answer: 'not-found' },
  { number: 934, answer: 'gh-not-logged-in' },
  { number: 935, answer: 'gh-sso-required' },
  { number: 936, answer: 'gh-missing' },
  { number: 940, title: 'feat(home): greet people by time of day', branch: 'feat/greeting', answer: { status: 'merged', checks: checks(0, 0, 9) }, reviewers: [['kenji', 'APPROVED']] },
  { number: 941, title: 'Try a second sidebar', branch: 'try/sidebar', answer: { status: 'closed', checks: checks(4, 0, 5), mergeState: 'DIRTY' } },
  { number: 942, title: 'fix(home): one greeting is enough', branch: 'fix/greeting', answer: { status: 'merged', checks: checks(1, 0, 8), unresolvedCount: 3 } },
  { number: 943, title: 'chore: tidy the release notes', branch: 'chore/notes', answer: { status: 'merged', checks: checks(0, 0, 3) } },
  { number: 944, title: 'build: drop the old bundler', branch: 'build/bundler', answer: { status: 'merged', checks: checks(0, 0, 9) } },
];

const LIVE_CASES: DemoPrCase[] = [
  { number: 701, title: 'feat(notes): pin a note to the top', branch: 'feat/pin-note', answer: { status: 'draft', mergeState: 'DRAFT', checks: checks(0, 6, 0) } },
  { number: 702, title: 'fix(notes): keep the cursor in place after a sync', branch: 'fix/cursor', answer: { mergeState: 'BLOCKED', checks: checks(0, 0, 6), reviewDecision: 'REVIEW_REQUIRED' } },
  { number: 703, title: 'perf(notes): open large notes in half the time', branch: 'perf/large-notes', answer: { mergeState: 'BLOCKED', checks: checks(0, 4, 2) } },
  { number: 704, title: 'docs(notes): shortcuts', branch: 'docs/shortcuts', answer: { mergeState: 'CLEAN', checks: checks(0, 0, 2) } },
  { number: 705, title: 'feat(notes): paste tables', branch: 'feat/paste-tables', answer: { status: 'merged', checks: checks(0, 0, 6) } },
  { number: 706, title: 'chore(notes): remove the beta label', branch: 'chore/beta', answer: { status: 'merged', checks: checks(0, 0, 6) } },
  { number: 707, title: 'Try handwriting', branch: 'try/ink', answer: { status: 'closed', checks: checks(0, 0, 1) } },
];

const LIVE_STORY: Array<[number: number, patch: StatusPatch]> = [
  [701, { checks: checks(0, 4, 2) }],
  [703, { checks: checks(1, 2, 3) }],
  [702, { reviewDecision: 'CHANGES_REQUESTED', unresolvedCount: 2, commentCount: 3 }],
  [701, { checks: checks(0, 1, 5) }],
  [703, { checks: checks(1, 0, 5) }],
  [701, { status: 'open', mergeState: 'BLOCKED', checks: checks(0, 0, 6), reviewDecision: 'REVIEW_REQUIRED' }],
  [702, { reviewDecision: 'APPROVED', unresolvedCount: 0, mergeState: 'BEHIND' }],
  [703, { checks: checks(0, 6, 0), headSha: 'live-703-2' }],
  [702, { mergeState: 'DIRTY', conflicts: true }],
  [703, { checks: checks(0, 0, 6), mergeState: 'CLEAN' }],
  [702, { mergeState: 'BLOCKED', conflicts: false, checks: checks(0, 5, 1), headSha: 'live-702-2' }],
  [704, { status: 'merged' }],
  [702, { mergeState: 'CLEAN', checks: checks(0, 0, 6) }],
  [701, { reviewDecision: 'APPROVED', mergeState: 'CLEAN' }],
  [702, { status: 'merged' }],
];
const LIVE_STEP_MS = 3_500;

const PAIR_CASES: DemoPrCase[] = [
  { number: 88, repo: 'example-org/atlas', title: 'feat(api): return totals with every page', branch: 'feat/page-totals', answer: { mergeState: 'CLEAN', checks: checks(0, 0, 7), reviewDecision: 'APPROVED' }, reviewers: [['ada', 'APPROVED']] },
  { number: 31, repo: 'example-org/atlas-web', title: 'feat(list): show totals', branch: 'feat/show-totals', answer: { mergeState: 'BLOCKED', checks: checks(0, 2, 3), reviewDecision: 'REVIEW_REQUIRED' } },
];

const SINGLE_CASES: DemoPrCase[] = [
  { number: 412, title: 'fix(upload): resume after the connection drops', branch: 'fix/resume-upload', answer: { mergeState: 'BLOCKED', checks: checks(1, 0, 8), unresolvedCount: 1, commentCount: 2 } },
];

const CASES: Readonly<Record<string, DemoPrCase[]>> = {
  [DEMO_PR_STATES_SESSION_ID]: STATE_CASES,
  [DEMO_PR_LIVE_SESSION_ID]: LIVE_CASES,
  [DEMO_PR_PAIR_SESSION_ID]: PAIR_CASES,
  [DEMO_PR_SINGLE_SESSION_ID]: SINGLE_CASES,
  'sess-stream': [
    { number: 215, title: 'style(sidebar): even out spacing in dark mode', branch: 'style/sidebar-spacing', answer: { status: 'draft', mergeState: 'DRAFT', checks: checks(0, 3, 5) } },
  ],
  'sess-approval': [
    { number: 221, title: 'fix(worker): keep the original host header', branch: 'fix/proxy-headers', answer: { mergeState: 'BLOCKED', checks: checks(2, 0, 6), reviewDecision: 'REVIEW_REQUIRED' } },
  ],
};

export const DEMO_PR_THREADS: ReadonlyArray<{
  sessionId: string;
  title: string;
  preview: string;
  hoursAgo: number;
}> = [
  { sessionId: DEMO_PR_STATES_SESSION_ID, title: 'Pull requests · every state', preview: 'One of each: conflicts, failures, reviews, drafts, GitLab, unreadable.', hoursAgo: 5 },
  { sessionId: DEMO_PR_LIVE_SESSION_ID, title: 'Pull requests · changing live', preview: 'Checks run, a review comes back, a conflict appears and clears.', hoursAgo: 6 },
  { sessionId: DEMO_PR_PAIR_SESSION_ID, title: 'Pull requests · two repositories', preview: 'The API first, then the page that uses it.', hoursAgo: 7 },
  { sessionId: DEMO_PR_SINGLE_SESSION_ID, title: 'Pull requests · just one', preview: 'One check failed and one comment is open.', hoursAgo: 8 },
];

const live = new Map<string, StatusPatch>();

function identity(item: DemoPrCase): PrIdentity {
  const path = item.repo ?? 'example-org/atlas';
  const slash = path.lastIndexOf('/');
  return {
    provider: item.gitlab ? 'gitlab' : 'github',
    host: item.gitlab ? 'gitlab.example.com' : 'github.com',
    owner: path.slice(0, slash),
    repo: path.slice(slash + 1),
    prNumber: item.number,
  };
}

function statusOf(item: DemoPrCase, now: number): PrStatusResult | null {
  const id = identity(item);
  if (item.answer === 'silent') return null;
  if (typeof item.answer === 'string') return { ok: false, ...id, reason: item.answer };
  return {
    ok: true,
    ...id,
    status: 'open',
    title: item.title ?? '',
    htmlUrl: sessionPrUrl(id) ?? '',
    branch: item.branch ?? '',
    baseBranch: 'main',
    headSha: `demo-${item.number}`,
    unresolvedCount: 0,
    ...item.answer,
    ...live.get(prStatusKey(id)),
    observedAt: now - (item.readMinutesAgo ?? 0) * 60_000,
  };
}

export function isDemoPrSession(sessionId: string): boolean {
  return Object.hasOwn(CASES, sessionId);
}

export function demoPrRefs(sessionId: string, now: number): SessionPrRef[] {
  return (CASES[sessionId] ?? []).map((item, index) => {
    const id = identity(item);
    return {
      ...id,
      id: `${sessionId}-${prStatusKey(id)}`,
      sessionId,
      url: sessionPrUrl(id) ?? '',
      firstSeenAt: now - 3 * 60 * 60_000,
      lastSeenAt: now - (index + 1) * 60_000,
    } as SessionPrRef;
  });
}

export function allDemoPrRefs(now: number): SessionPrRef[] {
  return Object.keys(CASES).flatMap((sessionId) => demoPrRefs(sessionId, now));
}

export function demoPrStatuses(
  sessionId: string,
  queries: readonly PrIdentity[] | undefined,
  now: number,
): PrStatusResult[] {
  const wanted = queries?.length ? new Set(queries.map((query) => prStatusKey(query))) : null;
  return (CASES[sessionId] ?? []).flatMap((item) => {
    if (wanted && !wanted.has(prStatusKey(identity(item)))) return [];
    const status = statusOf(item, now);
    return status ? [status] : [];
  });
}

const CHECK_JOBS = ['build', 'lint', 'typecheck', 'unit', 'integration', 'e2e · chromium', 'e2e · webkit', 'visual regression across every supported viewport and theme', 'license', 'docs'];

export function demoPrGithubRead(
  pr: Partial<PrIdentity> & { number?: number },
  kind: string,
  now: number,
): unknown | null {
  const number = Number(pr.number ?? pr.prNumber ?? 0);
  const item = Object.values(CASES)
    .flat()
    .find((candidate) => {
      const id = identity(candidate);
      return (
        id.prNumber === number &&
        (!pr.repo || id.repo === pr.repo.split('/').pop()) &&
        (!pr.owner || id.owner === pr.owner)
      );
    });
  const status = item ? statusOf(item, now) : null;
  if (!item || !status?.ok) return null;
  if (kind === 'checks') {
    const counts = status.checks ?? checks(0, 0, 0);
    const states = [
      ...Array.from({ length: counts.failed }, (_, index) => ['FAILURE', 'CANCELLED', 'TIMED_OUT'][index % 3]!),
      ...Array.from({ length: counts.pending }, (_, index) => (index * 2 < counts.pending ? 'IN_PROGRESS' : 'QUEUED')),
      ...Array<string>(counts.passed).fill('SUCCESS'),
      ...Array<string>(counts.skipped).fill('SKIPPED'),
    ];
    return {
      ok: true,
      head_sha: status.headSha,
      items: states.map((state, index) => {
        const done = state !== 'IN_PROGRESS' && state !== 'QUEUED';
        const startedAt = now - (3 * 60_000 + index * 11_000);
        const round = Math.floor(index / CHECK_JOBS.length);
        return {
          __typename: 'CheckRun',
          id: `demo-pr-check-${item.number}-${index}`,
          databaseId: item.number * 1000 + index,
          name: `${CHECK_JOBS[index % CHECK_JOBS.length]}${round ? ` (${round + 1})` : ''}`,
          status: done ? 'COMPLETED' : state,
          conclusion: done ? state : null,
          startedAt: state === 'QUEUED' ? null : new Date(startedAt).toISOString(),
          completedAt: done ? new Date(startedAt + 21_000 + index * 3_000).toISOString() : null,
          detailsUrl: `https://github.com/example-org/atlas/actions/runs/${item.number}${index}`,
          checkSuite: { id: `demo-pr-suite-${index}`, workflowRun: { workflow: { name: 'CI' } } },
        };
      }),
    };
  }
  if (kind === 'reviews') {
    return {
      ok: true,
      items: (item.reviewers ?? []).map(([login, state], index) => ({
        id: `demo-pr-review-${item.number}-${index}`,
        state,
        submittedAt: new Date(now - (index + 1) * 9 * 60_000).toISOString(),
        author: { login },
      })),
    };
  }
  return { ok: false, errorCode: 'INVALID_KIND' };
}

export function createDemoPrLiveStory(push: (status: PrStatusResult) => void): {
  start: () => void;
  stop: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let step = 0;
  const advance = () => {
    const next = LIVE_STORY[step];
    if (!next) {
      timer = null;
      return;
    }
    step += 1;
    const [number, patch] = next;
    const item = LIVE_CASES.find((candidate) => candidate.number === number)!;
    const key = prStatusKey(identity(item));
    live.set(key, { ...live.get(key), ...patch });
    const status = statusOf(item, Date.now());
    if (status) push(status);
    timer = setTimeout(advance, LIVE_STEP_MS);
  };
  return {
    start: () => {
      if (timer === null && step === 0) timer = setTimeout(advance, LIVE_STEP_MS);
    },
    stop: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      step = 0;
      live.clear();
    },
  };
}

export function buildDemoPrMessages(sessionId: string, now: number, hoursAgo: number): RawMessage[] {
  const refs = demoPrRefs(sessionId, now);
  const at = now - hoursAgo * 60 * 60_000;
  const lines = refs
    .slice(0, 8)
    .map((ref, index) =>
      index % 3 === 0 ? `- ${ref.url}` : index % 3 === 1 ? `- [the ${ref.repo} change](${ref.url})` : `- ${ref.url}#discussion_r1`,
    );
  return [
    { id: `${sessionId}-ask`, clientId: `${sessionId}-ask`, role: 'user', content: 'Where do these pull requests stand?', createdAt: at - 60_000 },
    {
      id: `${sessionId}-answer`,
      clientId: `${sessionId}-answer`,
      role: 'assistant',
      content: `Here they are, newest first:\n\n${lines.join('\n')}\n\nAn unrelated one stays a plain link: https://github.com/example-org/elsewhere/pull/5`,
      createdAt: at,
      agentMeta: { turnCompleted: true },
    },
  ];
}
