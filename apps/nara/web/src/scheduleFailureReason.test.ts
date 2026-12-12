import { describe, expect, it } from 'vitest';
import { translate, type MessageKey } from './i18n/core';
import { en } from './i18n/en';
import { parseScheduleRuns } from './schedules';
import {
  describeScheduleRunFailure,
  describeScheduleRunPrecheck,
  describeScheduleRunSkip,
  latestUnrecoveredFailedRun,
} from './scheduleFailureReason';

const NOW = 1_000_000;
const t = (key: MessageKey, params?: Record<string, string | number>) => translate('en', key, params);

function describeRow(row: Record<string, unknown>): string | null {
  const [run] = parseScheduleRuns([{ id: 'r1', scheduleId: 'sch-1', firedAt: 1_000, ...row }], 'dev-1');
  return describeScheduleRunFailure(run!, t, 'en', NOW);
}

describe('describeScheduleRunFailure', () => {
  it.each([
    [
      'missing plugin',
      {
        status: 'failed',
        failureKind: 'precheck',
        missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
      },
      t('automations.failure.missingPlugin', { plugin: 'GitHub' }),
    ],
    [
      'missing plugin from the pre-run hook result',
      {
        status: 'failed',
        preRunHookResult: { decision: 'block', missingPlugin: { ghostId: 'cindy-gitlab' } },
      },
      t('automations.failure.missingPlugin', { plugin: 'cindy-gitlab' }),
    ],
    [
      'pr check sign-in',
      {
        status: 'failed',
        failureKind: 'precheck',
        prCheckDiagnosis: { kind: 'auth', device: 'Mac', failures: 1, retryAt: 5_000 },
      },
      en['automations.failure.prCheckAuth'],
    ],
    [
      'pr check rate limit with its diagnosis',
      {
        status: 'failed',
        failureKind: 'rate-limit',
        prCheckDiagnosis: { kind: 'rate-limit', device: 'Mac', failures: 3, retryAt: 5_000 },
      },
      t('automations.failure.prCheck.rateLimit', {
        device: 'Mac',
        host: '',
        failures: 3,
        retry: new Date(5_000).toLocaleString('en'),
      }),
    ],
    [
      'rate-limited pre-run check without a PR diagnosis',
      {
        status: 'failed',
        preRunHookResult: { decision: 'block', stderr: 'API rate limit already exceeded' },
      },
      en['automations.failure.rateLimited'],
    ],
    [
      'upstream overload',
      { status: 'failed', errorMsg: '[UPSTREAM_OVERLOADED] HTTP 529 overloaded_error' },
      en['automations.failure.modelOverloaded'],
    ],
    [
      'expired action authorization that a later run recovered',
      { status: 'failed', errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED', failureRecovered: true },
      en['automations.failure.authRecovered'],
    ],
    [
      'blocked pre-run check',
      { status: 'failed', preRunHookResult: { decision: 'block', stderr: 'no changes' } },
      en['automations.failure.precheck'],
    ],
    [
      'session rebuild',
      {
        status: 'failed',
        errorMsg:
          'schedule model switch requires rebuilding the session before dispatch (model "gpt-5"). The prompt was not sent. Use Run now to retry the automation.',
      },
      en['automations.failure.sessionRebuild'],
    ],
    [
      'plugin engine refusal',
      { status: 'failed', errorMsg: 'Scheduled tasks is not available for tasks running on a plugin engine.' },
      en['automations.failure.pluginEngine'],
    ],
    [
      'model unavailable',
      { status: 'failed', errorMsg: '[MODEL_SELECTION_UNAVAILABLE] removed' },
      en['automations.failure.modelUnavailable'],
    ],
    [
      'expired action authorization',
      { status: 'failed', errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED' },
      en['automations.failure.authExpired'],
    ],
    [
      'subscription sign-in through the shared subscription localizer',
      { status: 'failed', errorMsg: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] re-auth' },
      en['automations.failure.subscription.loginRequired'],
    ],
    [
      'subscription limit wrapped by auto-resume',
      {
        status: 'failed',
        errorMsg: 'scheduled task auto-resume failed: [SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=100',
      },
      en['automations.failure.subscription.limited'],
    ],
    [
      'legacy ambiguous subscription error',
      {
        status: 'failed',
        errorMsg:
          'scheduled task auto-resume failed: [IPC_ERROR] LAZY_CREATE_FAILED: The task subscription account requires login or quota reset',
      },
      en['automations.failure.subscription.legacy'],
    ],
  ])('localizes %s', (_label, row, expected) => {
    expect(describeRow(row)).toBe(expected);
  });

  it('keeps the pre-run check category when its stderr quotes a subscription error', () => {
    expect(
      describeRow({
        status: 'failed',
        errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] quoted in script stderr',
        preRunHookResult: { decision: 'block' },
      }),
    ).toBe(en['automations.failure.precheck']);
  });

  it('returns null for unclassified failures and non-failed runs so callers show the raw message', () => {
    expect(describeRow({ status: 'failed', errorMsg: 'GitHub token expired (HTTP 401).' })).toBeNull();
    expect(describeRow({ status: 'interrupted', errorMsg: 'app restarted' })).toBeNull();
    expect(describeRow({ status: 'success', resultText: 'done' })).toBeNull();
  });

  it('only records failure details for failed runs', () => {
    const [ok, failed] = parseScheduleRuns(
      [
        { id: 'ok', scheduleId: 'sch-1', firedAt: 2_000, status: 'success', missingPlugin: { ghostId: 'x' } },
        { id: 'failed', scheduleId: 'sch-1', firedAt: 1_000, status: 'failed', errorMsg: 'boom' },
      ],
      'dev-1',
    );
    expect(ok).not.toHaveProperty('missingPlugin');
    expect(ok).not.toHaveProperty('failureKind');
    expect(failed).toMatchObject({ failureKind: 'execution' });
  });

  it('ignores malformed failure fields instead of failing the whole run list', () => {
    const runs = parseScheduleRuns(
      [
        { id: 'bad', scheduleId: 'sch-1', firedAt: 2_000, status: 'failed', errorMsg: { nested: true }, failureKind: 'other' },
        { id: 'ok', scheduleId: 'sch-1', firedAt: 1_000, status: 'success' },
      ],
      'dev-1',
    );
    expect(runs.map((run) => run.id)).toEqual(['bad', 'ok']);
    expect(runs[0]).toMatchObject({ errorMsg: null, failureKind: 'execution' });
  });
});

describe('latestUnrecoveredFailedRun', () => {
  const runs = (rows: Array<Record<string, unknown>>) =>
    parseScheduleRuns(
      rows.map((row, index) => ({ id: `r${index}`, scheduleId: 'sch-1', firedAt: 10_000 - index, ...row })),
      'dev-1',
    );

  it('looks past skipped runs to the newest unresolved failure', () => {
    const list = runs([{ status: 'skipped' }, { status: 'failed', errorMsg: 'boom' }, { status: 'success' }]);
    expect(latestUnrecoveredFailedRun(list)?.id).toBe('r1');
  });

  it('skips recovered failures and transient quiet precheck failures without masking earlier active failures', () => {
    expect(latestUnrecoveredFailedRun(runs([{ status: 'success' }, { status: 'failed' }]))).toBeNull();
    expect(latestUnrecoveredFailedRun(runs([{ status: 'failed', failureRecovered: true }]))).toBeNull();
    expect(
      latestUnrecoveredFailedRun(runs([{ status: 'failed', failureRecovered: true }, { status: 'failed' }]))?.id,
    ).toBe('r1');
    expect(
      latestUnrecoveredFailedRun(runs([{ status: 'failed', preRunTransientQuiet: true }])),
    ).toBeNull();
    expect(
      latestUnrecoveredFailedRun(
        runs([{ status: 'failed', preRunHookResult: { decision: 'block', transientQuiet: true } }]),
      ),
    ).toBeNull();
    expect(
      latestUnrecoveredFailedRun(
        runs([{ status: 'failed', preRunTransientQuiet: true }, { status: 'success' }, { status: 'failed' }]),
      ),
    ).toBeNull();
    expect(
      latestUnrecoveredFailedRun(
        runs([
          { status: 'failed', preRunHookResult: { decision: 'block', transientQuiet: true } },
          { status: 'failed', errorMsg: 'earlier real failure' },
        ]),
      )?.id,
    ).toBe('r1');
    expect(
      latestUnrecoveredFailedRun(
        runs([
          { status: 'failed', preRunBlocked: true, errorMsg: 'escalated' },
          { status: 'failed', preRunTransientQuiet: true },
        ]),
      )?.id,
    ).toBe('r0');
    expect(
      latestUnrecoveredFailedRun(
        runs([
          {
            status: 'skipped',
            resultText: 'PR merged; follow-up ended: #42',
            preRunHookResult: { decision: 'skip' },
          },
          { status: 'failed', failureKind: 'precheck', preRunBlocked: true },
        ]),
      )?.id,
    ).toBe('r1');
    expect(
      latestUnrecoveredFailedRun(
        runs([
          {
            status: 'skipped',
            resultText: 'PR merged; follow-up ended: #42',
            preRunHookResult: { decision: 'run', automationHost: { hostOnly: true } },
          },
          { status: 'failed', failureKind: 'precheck', preRunBlocked: true },
        ]),
      ),
    ).toBeNull();
    expect(
      latestUnrecoveredFailedRun(
        runs([
          { status: 'skipped', preRunHookResult: { decision: 'skip', checkSucceeded: true } },
          { status: 'failed', failureKind: 'precheck', preRunBlocked: true },
        ]),
      ),
    ).toBeNull();
    expect(
      latestUnrecoveredFailedRun(
        runs([
          { status: 'skipped', preRunHookResult: { decision: 'skip', checkSucceeded: true } },
          { status: 'failed', preRunBlocked: true, errorMsg: 'custom message without prefix' },
        ]),
      ),
    ).toBeNull();
    expect(latestUnrecoveredFailedRun([])).toBeNull();
  });
});

describe('describeScheduleRunPrecheck', () => {
  const describePrecheck = (row: Record<string, unknown>, scheduleName?: string) => {
    const [run] = parseScheduleRuns([{ id: 'r1', scheduleId: 'sch-1', firedAt: 1_000, ...row }], 'dev-1');
    return describeScheduleRunPrecheck(run!, t, scheduleName);
  };

  it('formats script, error code, and consecutive failure streak for blocked precheck failures', () => {
    expect(
      describePrecheck({
        status: 'failed',
        preRunBlocked: true,
        precheckContext: { script: 'release-check.mjs', failures: 4, code: 'HTTP 404' },
      }),
    ).toBe(`release-check.mjs\nHTTP 404 · ${t('automations.failure.checkStreak', { failures: 4 })}`);

    expect(
      describePrecheck(
        {
          status: 'failed',
          preRunHookResult: {
            decision: 'block',
            precheckContext: { script: 'release-check.mjs', failures: 4, code: 'HTTP 404' },
          },
        },
        'Release monitor',
      ),
    ).toBe(
      `Release monitor · release-check.mjs\nHTTP 404 · ${t('automations.failure.checkStreak', { failures: 4 })}`,
    );
  });

  it('omits streak on single failure and suppresses redundant code/streak for missingPlugin or prCheckDiagnosis', () => {
    expect(
      describePrecheck({
        status: 'failed',
        preRunBlocked: true,
        precheckContext: { script: 'check.mjs', failures: 1, code: 'exit 1' },
      }),
    ).toBe('check.mjs\nexit 1');

    expect(
      describePrecheck({
        status: 'failed',
        preRunBlocked: true,
        precheckContext: { script: 'pr-watch', failures: 3, code: 'HTTP 502' },
        prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 3, retryAt: 5_000 },
      }),
    ).toBe('pr-watch');

    expect(
      describePrecheck({
        status: 'failed',
        preRunBlocked: true,
        precheckContext: { script: 'gh-check.mjs', failures: 2, code: 'exit 1' },
        missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
      }),
    ).toBe(`gh-check.mjs\n${t('automations.failure.checkStreak', { failures: 2 })}`);
  });

  it('returns null when unblocked, non-failed, or lacking precheck context without scheduleName', () => {
    expect(describePrecheck({ status: 'failed', preRunBlocked: true })).toBeNull();
    expect(
      describePrecheck({
        status: 'failed',
        precheckContext: { script: 'check.mjs', failures: 2, code: 'HTTP 500' },
      }),
    ).toBeNull();
    expect(
      describePrecheck({
        status: 'success',
        preRunBlocked: true,
        precheckContext: { script: 'check.mjs', failures: 2, code: 'HTTP 500' },
      }),
    ).toBeNull();
  });
});

describe('describeScheduleRunSkip', () => {
  const describeSkip = (row: Record<string, unknown>) => {
    const [run] = parseScheduleRuns([{ id: 'r1', scheduleId: 'sch-1', firedAt: 1_000, ...row }], 'dev-1');
    return describeScheduleRunSkip(run!, t);
  };

  it('strips [PR_HOOK_STATUS_ONLY] and preserves trailing detail for skipped runs', () => {
    expect(
      describeSkip({
        status: 'skipped',
        resultText: '[PR_HOOK_STATUS_ONLY] Scheduled round checked PR status only. Set trigger to any.',
      }),
    ).toEqual({
      summary: en['automations.runs.prHookStatusOnly'],
      hint: en['automations.runs.prHookStatusOnlyHint'],
      detail: 'Scheduled round checked PR status only. Set trigger to any.',
    });
  });

  it('supports bare prefix and newline separation', () => {
    expect(describeSkip({ status: 'skipped', resultText: '[PR_HOOK_STATUS_ONLY]' })).toEqual({
      summary: en['automations.runs.prHookStatusOnly'],
      hint: en['automations.runs.prHookStatusOnlyHint'],
      detail: null,
    });
    expect(describeSkip({ status: 'skipped', resultText: '[PR_HOOK_STATUS_ONLY]\nLine two' })).toEqual({
      summary: en['automations.runs.prHookStatusOnly'],
      hint: en['automations.runs.prHookStatusOnlyHint'],
      detail: 'Line two',
    });
  });

  it('ignores non-matching prefixes and non-skipped runs', () => {
    expect(describeSkip({ status: 'skipped', resultText: '[PR_HOOK_STATUS_ONLY_EXTRA] detail' })).toBeNull();
    expect(describeSkip({ status: 'skipped', resultText: 'Plain skip reason' })).toBeNull();
    expect(describeSkip({ status: 'skipped', resultText: null })).toBeNull();
    expect(describeSkip({ status: 'failed', resultText: '[PR_HOOK_STATUS_ONLY] detail' })).toBeNull();
    expect(describeSkip({ status: 'success', resultText: '[PR_HOOK_STATUS_ONLY] detail' })).toBeNull();
  });
});
