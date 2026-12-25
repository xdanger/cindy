import {
  ACP_MODEL_NOT_OFFERED_MESSAGE,
  formatSubscriptionResetTime,
  formatUnavailableModelGroup,
  pluginPoolUnavailableMessage,
  PROVIDER_SAFETY_REFUSAL_REASON,
  REQUEST_BUDGET_EXCEEDED_REASON,
} from '@cindy/maker-shared/error-redaction';
import { describe, expect, it, vi } from 'vitest';
import {
  canSwitchFromUnavailablePiModel,
  isAcpModelNotOfferedError,
  isCompanionModelRefusal,
  isMaintenanceRetryError,
  isSafetyRefusalError,
  isTurnPermissionPolicyUnsupportedReason,
  localizeCodedError,
  resolveWorkdirBlockedClientId,
  MAINTENANCE_RETRY_WIRE_MESSAGE,
  toMaintenanceRetryWireMessage,
} from './codedError';
import { loadAllLocaleCatalogs, SUPPORTED_LOCALES, translate, type MessageKey } from './i18n/core';
import { en } from './i18n/en';
import { normalizeInputProjection } from './inputProjection';
import type { BrowserRuntimeContext } from './net/runtime/context';
import { sendMessage } from './net/runtime/threadInput';
import { MAINTENANCE_RETRY_ERROR_CODE } from './runtimeErrorCodes';
import { flattenMessage } from './transcript/flatten';
import { buildTranscriptItems } from './transcriptModel';

const tEn = (key: MessageKey, params?: Record<string, string | number>) => translate('en', key, params);

function makeProjection(recoveryKind?: 'active-turn' | 'queue-head', recoveryClientId = 'cid-1', headId = 'cid-1') {
  return {
    pendingQueue: [{ clientId: headId, text: 'hello' }],
    ...(recoveryKind ? { recoveryKind, recoveryClientId } : {}),
  };
}

describe('localizeCodedError', () => {
  it('decodes plugin engine pool rejection variants and formats future resetAtMs', () => {
    const futureMs = Date.now() + 3_600_000;
    const formatted = formatSubscriptionResetTime(futureMs, 'en');

    expect(localizeCodedError(pluginPoolUnavailableMessage('login'), tEn, { locale: 'en' })).toBe(
      en['thread.error.subLoginRequired'],
    );
    expect(localizeCodedError(pluginPoolUnavailableMessage('verification'), tEn, { locale: 'en' })).toBe(
      en['thread.error.subPoolVerification'],
    );
    const quota = localizeCodedError(pluginPoolUnavailableMessage('quota', futureMs), tEn, { locale: 'en' });
    expect(quota).toBe(
      `${en['thread.error.subPoolModelLimited']} ${tEn('thread.error.subPoolRetryUntil', { resetAt: formatted })}`,
    );
    expect(quota).not.toContain(String(futureMs));
    expect(quota).not.toContain('PLUGIN_ENGINE_POOL_UNAVAILABLE');

    const cooling = localizeCodedError(pluginPoolUnavailableMessage('cooling', futureMs), tEn, { locale: 'en' });
    expect(cooling).toBe(
      `${en['thread.error.subPoolCooling']} ${tEn('thread.error.subPoolRetryUntil', { resetAt: formatted })}`,
    );

    const pastMs = Date.now() - 60_000;
    const expired = localizeCodedError(pluginPoolUnavailableMessage('quota', pastMs), tEn, { locale: 'en' });
    expect(expired).toBe(en['thread.error.subPoolModelLimited']);
    expect(expired).not.toContain(String(pastMs));

    expect(localizeCodedError('[PLUGIN_ENGINE_POOL_UNAVAILABLE] other', tEn, { locale: 'en' })).toBe(
      en['thread.error.subPoolUnavailable'],
    );
  });

  it('decodes provider-group member and subscription account codes with classical locale normalization', () => {
    const futureMs = Date.now() + 7_200_000;
    const twFormatted = formatSubscriptionResetTime(futureMs, 'zh-TW');
    const retryMs = Date.UTC(2026, 11, 12, 8, 30, 15);
    const retryFormatted = new Intl.DateTimeFormat('en', { timeStyle: 'medium' }).format(retryMs);

    expect(
      localizeCodedError(
        'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member is paused and no replacement is available',
        tEn,
      ),
    ).toBe(en['thread.error.providerGroupMemberPaused']);
    expect(
      localizeCodedError(
        'REHYDRATE_FAILED: [SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member was removed from the group and no replacement is available',
        tEn,
      ),
    ).toBe(en['thread.error.providerGroupMemberRemoved']);
    expect(
      localizeCodedError(
        '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member is paused or no longer available',
        tEn,
      ),
    ).toBe(en['thread.error.providerGroupMemberUnavailable']);
    expect(
      localizeCodedError('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Account missing', tEn),
    ).toBe(en['thread.error.subUnavailable']);
    expect(
      localizeCodedError(`[SUBSCRIPTION_ACCOUNT_LIMITED] limited\nresetAtMs=${futureMs}`, tEn, {
        locale: 'zh-Hant-x-lzh',
      }),
    ).toBe(tEn('thread.error.subLimitedUntil', { resetAt: twFormatted }));
    expect(
      localizeCodedError(
        `[SUBSCRIPTION_POOL_MODEL_LIMITED] limited\nresetAtMs=${futureMs}\notherAccountSignedOut=true`,
        tEn,
        { locale: 'en' },
      ),
    ).toBe(
      `${en['thread.error.subPoolModelLimited']} ${tEn('thread.error.subPoolRetryUntil', { resetAt: formatSubscriptionResetTime(futureMs, 'en') })} ${en['thread.error.subPoolOtherSignedOut']}`,
    );
    expect(
      localizeCodedError(`[CODEX_ACCOUNT_READ_RETRY] retryAtMs=${retryMs}`, tEn, { locale: 'en' }),
    ).toBe(tEn('thread.error.subRechecking', { resetAt: retryFormatted }));
    expect(
      localizeCodedError('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] offline', tEn),
    ).toBe(en['thread.error.subUnreachable']);
    expect(localizeCodedError('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] busy', tEn)).toBe(
      en['thread.error.subSigningIn'],
    );
    expect(localizeCodedError('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] sign in', tEn)).toBe(
      en['thread.error.subLoginRequired'],
    );
    expect(
      localizeCodedError('LAZY_CREATE_FAILED: The task subscription account requires login or quota reset', tEn),
    ).toBe(en['thread.error.subLegacy']);
    expect(
      localizeCodedError('LAZY_CREATE_FAILED: The agent needs you to sign in before it can start a session', tEn),
    ).toBe(en['thread.error.subLoginRequired']);
  });

  it('decodes REMOTE_AGENT_GROUP_COOLING variants across all 12 locales without leaking keys', async () => {
    await loadAllLocaleCatalogs();
    const futureMs = Date.now() + 7_200_000;
    const payloads = [
      {
        raw: `[REMOTE_AGENT_GROUP_COOLING] cooling\nmodel=claude-sonnet-5\nresetAtMs=${futureMs}`,
        expectModel: true,
        expectReset: true,
      },
      {
        raw: '[REMOTE_AGENT_GROUP_COOLING] cooling\nmodel=claude-sonnet-5',
        expectModel: true,
        expectReset: false,
      },
      {
        raw: `[REMOTE_AGENT_GROUP_COOLING] cooling\nresetAtMs=${futureMs}`,
        expectModel: false,
        expectReset: true,
      },
      {
        raw: '[REMOTE_AGENT_GROUP_COOLING] cooling',
        expectModel: false,
        expectReset: false,
      },
    ];

    for (const locale of SUPPORTED_LOCALES) {
      const tLoc = (key: MessageKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);
      const formatLocale =
        locale === 'zh-Hant-x-lzh' ? 'zh-TW' : locale === 'zh-Hans-x-lzh' ? 'zh-CN' : locale;
      const expectedTime = formatSubscriptionResetTime(futureMs, formatLocale);
      for (const { raw, expectModel, expectReset } of payloads) {
        const rendered = localizeCodedError(raw, tLoc, { locale });
        expect(rendered).not.toContain('chat.subscriptionAccountError.');
        expect(rendered).not.toContain('{model}');
        expect(rendered).not.toContain('{resetAt}');
        expect(rendered).not.toContain('{{model}}');
        if (expectModel) expect(rendered).toContain('claude-sonnet-5');
        if (expectReset) expect(rendered).toContain(expectedTime);
      }
    }
  });

  it('decodes coded agent, plugin resume timeout, and unknown model context window errors', () => {
    expect(
      localizeCodedError(
        '[IPC_ERROR] REHYDRATE_FAILED: [PLUGIN_ENGINE_RESUME_TIMEOUT] ACP session/resume did not answer within 30000 ms',
        tEn,
      ),
    ).toBe(en['thread.error.pluginEngineResumeTimeout']);
    expect(
      localizeCodedError('[PLUGIN_ENGINE_RESUME_UNAVAILABLE] resume failed', tEn),
    ).toBe(en['thread.error.pluginEngineResumeUnavailable']);
    expect(
      localizeCodedError('[PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED] unsupported', tEn),
    ).toBe(en['thread.error.pluginEngineRemoteToolsUnsupported']);
    expect(localizeCodedError('[SUBSCRIPTION_ACCOUNTS_FULL] full', tEn)).toBe(
      en['thread.error.subscriptionAccountsFull'],
    );
    expect(
      localizeCodedError('[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] window not verified', tEn),
    ).toBe(en['thread.error.modelWindowTargetContextUnknown']);
  });

  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])(
    'says a %s Pi restore timeout kept the message queued when only held rows are ahead',
    (code) => {
      const error = `${code}: pi rpc timeout after 60000ms: switch_session`;
      const row = (clientId: string, held?: boolean) => ({
        clientId,
        text: clientId,
        ...(held ? { held } : {}),
      });
      const show = (
        pendingQueue: ReturnType<typeof row>[],
        extra: { queueHoldPerMessage?: boolean; recoveryKind?: 'active-turn' | 'queue-head' } = {},
      ) =>
        localizeCodedError(error, tEn, {
          projection: {
            pendingQueue,
            recoveryKind: 'queue-head',
            recoveryClientId: 'a',
            queueHoldPerMessage: true,
            ...extra,
          },
        });
      const queued = en['thread.error.piRestoreTimeoutQueued'];
      expect(show([row('a'), row('b')])).toBe(queued);
      expect(show([row('a', true)])).toBe(queued);
      expect(show([row('h1', true), row('h2', true), row('a')])).toBe(queued);
      expect(show([row('a')], { queueHoldPerMessage: false })).toBe(queued);
      expect(show([row('h', true), row('a')], { queueHoldPerMessage: false })).toBe(error);
      expect(show([row('h', true), row('x'), row('a')])).toBe(error);
      expect(show([row('h', true)])).toBe(error);
      expect(show([])).toBe(error);
      expect(show([row('a')], { recoveryKind: 'active-turn' })).toBe(error);
    },
  );

  it('says a Codex rehydrate without sign-in was not sent only at the queue head', () => {
    const error = 'REHYDRATE_FAILED: codex not authenticated: no_oauth';
    expect(localizeCodedError(error, tEn, { projection: makeProjection('queue-head') })).toBe(
      en['thread.error.codexStartupAuthBlocked'],
    );
    expect(
      localizeCodedError(error, tEn, { projection: makeProjection('queue-head', 'cid-1', 'cid-2') }),
    ).toBe(en['thread.error.codexAuthRequired']);
    expect(
      localizeCodedError(error, tEn, {
        projection: {
          pendingQueue: [
            { clientId: 'held', text: 'later', held: true },
            { clientId: 'cid-1', text: 'hello' },
          ],
          recoveryKind: 'queue-head',
          recoveryClientId: 'cid-1',
          queueHoldPerMessage: true,
        },
      }),
    ).toBe(en['thread.error.codexStartupAuthBlocked']);
    expect(localizeCodedError(error, tEn)).toBe(en['thread.error.codexAuthRequired']);
  });

  it('names the current and target model when a switch is refused for unknown context usage', async () => {
    await loadAllLocaleCatalogs();
    const refusal = '[MODEL_CONTEXT_USAGE_UNKNOWN] current context usage is unknown';
    const named = `${refusal} models=["GPT-5.5","Claude Opus 5.6"]`;
    for (const locale of SUPPORTED_LOCALES) {
      const tLoc = (key: MessageKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);
      for (const raw of [
        named,
        `[IPC_ERROR] ${named}`,
        `Error invoking remote method 'maker:switch-agent': Error: ${named}`,
      ]) {
        const text = localizeCodedError(raw, tLoc, { locale });
        expect(text).toContain(translate(locale, 'thread.error.modelContextUsageUnknown'));
        expect(text).toContain(translate(locale, 'thread.error.currentModelLabel', { model: 'GPT-5.5' }));
        expect(text).toContain(translate(locale, 'thread.error.targetModelLabel', { model: 'Claude Opus 5.6' }));
        expect(text).not.toMatch(/models=|MODEL_CONTEXT/);
      }
    }
    const tNamed = (key: MessageKey, params?: Record<string, string | number>) =>
      translate('en', key, params);
    const plain = en['thread.error.modelContextUsageUnknown'];
    expect(localizeCodedError(refusal, tNamed)).toBe(plain);
    expect(localizeCodedError(`${refusal} models=[null,"Opus"]`, tNamed)).toBe(`${plain} Target model: Opus`);
    for (const unsafe of ['sk-abcdefghijkl', 'https://example.com', 'Bearer abc']) {
      expect(localizeCodedError(`${refusal} models=["${unsafe}",null]`, tNamed)).toBe(plain);
    }
    expect(localizeCodedError(`${refusal} models=[broken]`, tNamed)).toBe(plain);
    for (const message of [
      'current context usage is unknown and the target window cannot be verified to retain it',
      'verified model-window confirmation usage is unavailable',
      'Pi cannot verify the replacement window before retiring the current runtime',
      'the final Pi window cannot safely retain the current context',
    ]) {
      expect(localizeCodedError(`[PRECONDITION_FAILED] ${message}`, tNamed)).toBe(plain);
      expect(localizeCodedError(`[IPC_ERROR] [PRECONDITION_FAILED] ${message}`, tNamed)).toBe(plain);
    }
    expect(
      localizeCodedError(refusal, tNamed, {
        projection: {
          pendingQueue: [{ clientId: 'cid-1', text: 'next' }],
          recoveryKind: 'queue-head',
          recoveryClientId: 'cid-1',
        },
      }),
    ).toBe(en['thread.error.modelReselectRequired']);
    expect(localizeCodedError('[PRECONDITION_FAILED] session is busy', tNamed)).toBe(
      '[PRECONDITION_FAILED] session is busy',
    );
    expect(
      localizeCodedError(
        '[MODEL_CONTEXT_USAGE_UNKNOWN] Current context usage cannot be verified; choose the model again models=["GPT-5.5","Opus"]',
        tNamed,
      ),
    ).toBe(`${en['thread.error.modelReselectRequired']} Current model: GPT-5.5 · Target model: Opus`);
  });

  it('explains why an attachment or image kept the message unsent in every language', async () => {
    await loadAllLocaleCatalogs();
    const transfer = (reason: string) =>
      `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (${reason})`;
    const rejected = (code: string) =>
      `provider-rejected-before-dispatch: [${code}] Your message was not sent.`;
    const cases: Array<[string, MessageKey]> = [
      [transfer('download_timeout'), 'thread.error.attachmentDownloadTimeout'],
      [transfer('download_empty'), 'thread.error.attachmentDownloadEmpty'],
      [transfer('download_failed'), 'thread.error.attachmentDownloadFailed'],
      [transfer('peer_cancelled'), 'thread.error.attachmentPeerCancelled'],
      [transfer('media_backend_unavailable'), 'thread.error.attachmentBackendUnavailable'],
      [transfer('download_http_403'), 'thread.error.attachmentDownloadHttp403'],
      [transfer('download_http_503'), 'thread.error.attachmentDownloadHttp503'],
      [transfer('integrity_mismatch'), 'thread.error.attachmentIntegrityMismatch'],
      [transfer('peer_denied'), 'thread.error.attachmentPeerDenied'],
      [transfer('peer_unavailable'), 'thread.error.attachmentPeerUnavailable'],
      [transfer('local_storage_failed'), 'thread.error.attachmentLocalStorageFailed'],
      [transfer('source_unavailable'), 'thread.error.attachmentSourceUnavailable'],
      [transfer('something_new'), 'thread.error.attachmentTransferFailed'],
      ['[DEVICE_LINK_MEDIA_TRANSFER_FAILED] x', 'thread.error.attachmentTransferFailed'],
      ['[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment.', 'thread.error.attachmentAccessDenied'],
      ['LAZY_CREATE_FAILED: [DEVICE_LINK_MEDIA_ACCESS_DENIED] denied', 'thread.error.attachmentAccessDenied'],
      ['[ATTACHMENT_SOURCE_UNAVAILABLE] sample.png', 'thread.error.attachmentSourceUnavailable'],
      ['[ATTACHMENT_SOURCE_UNAVAILABLE]', 'thread.error.attachmentSourceUnavailable'],
      [
        "Error invoking remote method 'maker:input:enqueue': Error: [ATTACHMENT_SOURCE_UNAVAILABLE] sample.png",
        'thread.error.attachmentSourceUnavailable',
      ],
      ['LAZY_CREATE_FAILED: [ATTACHMENT_SOURCE_UNAVAILABLE] sample.png', 'thread.error.attachmentSourceUnavailable'],
      [rejected('ACP_IMAGE_PROMPT_TOO_LARGE'), 'thread.error.acpImagePromptTooLarge'],
      [rejected('SHARED_TURN_BUSY'), 'thread.error.sharedTurnBusy'],
      [rejected('SHARED_TURN_STOPPED'), 'thread.error.sharedTurnStopped'],
    ];
    for (const locale of SUPPORTED_LOCALES) {
      const tLoc = (key: MessageKey) => translate(locale, key);
      for (const [error, key] of cases) {
        for (const raw of [error, `[IPC_ERROR] ${error}`]) {
          expect(localizeCodedError(raw, tLoc, { locale })).toBe(translate(locale, key));
        }
      }
    }
    expect(localizeCodedError('User quoted [ATTACHMENT_SOURCE_UNAVAILABLE] in text', tEn)).toBe(
      'User quoted [ATTACHMENT_SOURCE_UNAVAILABLE] in text',
    );
    expect(localizeCodedError(rejected('PI_RETRY_CONTEXT_UNAVAILABLE'), tEn)).toBe(
      rejected('PI_RETRY_CONTEXT_UNAVAILABLE'),
    );
  });

  it('says a missing working folder kept the message unsent and names only the row the Host failed', async () => {
    await loadAllLocaleCatalogs();
    const error = 'WORKDIR_MISSING: working directory is missing for session s-1';
    for (const locale of SUPPORTED_LOCALES) {
      const tLoc = (key: MessageKey) => translate(locale, key);
      for (const raw of [error, `[IPC_ERROR] ${error}`]) {
        expect(localizeCodedError(raw, tLoc, { locale })).toBe(translate(locale, 'thread.error.workdirMissing'));
      }
      expect(tLoc('thread.error.workdirMissing')).not.toContain('WORKDIR_MISSING');
    }
    expect(localizeCodedError('LAZY_CREATE_FAILED: WORKDIR_MISSING: x', tEn)).toBe('LAZY_CREATE_FAILED: WORKDIR_MISSING: x');

    const blocked = (overrides: Record<string, unknown> = {}) =>
      resolveWorkdirBlockedClientId({ ...makeProjection('queue-head'), error, ...overrides });
    expect(blocked()).toBe('cid-1');
    expect(blocked({ error: `[IPC_ERROR] ${error}` })).toBe('cid-1');
    expect(
      blocked({
        pendingQueue: [{ clientId: 'h', text: 'h', held: true }, { clientId: 'cid-1', text: 'a' }],
        queueHoldPerMessage: true,
      }),
    ).toBe('cid-1');
    expect(blocked({ error: null })).toBeNull();
    expect(blocked({ error: 'LAZY_CREATE_FAILED: other' })).toBeNull();
    expect(blocked({ recoveryKind: 'active-turn' })).toBeNull();
    expect(blocked({ pendingQueue: [{ clientId: 'newer', text: 'n' }, { clientId: 'cid-1', text: 'a' }] })).toBeNull();
    expect(blocked({ pendingQueue: [{ clientId: 'cid-1', text: 'a', held: true }] })).toBeNull();
    expect(blocked({ pendingQueue: [] })).toBeNull();
  });

  it('separates your own sharing limit from the limits the sharer set', async () => {
    await loadAllLocaleCatalogs();
    const cases: Array<[string, MessageKey]> = [
      ['REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED', 'thread.error.ownerTokenLimitPaused'],
      ['REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED', 'thread.error.memberTokenLimitPaused'],
      ['REMOTE_AGENT_MEMBER_BUDGET_PAUSED', 'thread.error.memberBudgetPaused'],
    ];
    for (const locale of SUPPORTED_LOCALES) {
      const tLoc = (key: MessageKey) => translate(locale, key);
      for (const [code, key] of cases) {
        for (const prefix of ['', 'LAZY_CREATE_FAILED: ', '[IPC_ERROR] REHYDRATE_FAILED: ', '403 proxy: ']) {
          expect(localizeCodedError(`${prefix}[${code}] limit reached`, tLoc, { locale })).toBe(tLoc(key));
        }
      }
      expect(new Set(cases.map(([, key]) => tLoc(key))).size).toBe(cases.length);
    }
    expect(localizeCodedError('REMOTE_AGENT_MEMBER_BUDGET_PAUSED', tEn)).toBe('REMOTE_AGENT_MEMBER_BUDGET_PAUSED');
  });

  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])(
    'offers another model for a %s Pi catalog miss only on the row the Host will retry',
    (code) => {
      const error = `${code}: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.`;
      const text = tEn('thread.error.piModelUnavailable', { model: 'gpt-6.3-astra' });
      expect(localizeCodedError(error, tEn)).toBe(text);
      expect(localizeCodedError(`${error} Choose a different model for this task.`, tEn)).toBe(text);
      expect(localizeCodedError(error.replace('chatgpt/gpt-6.3-astra', 'cohere/north-mini-code:free'), tEn)).toBe(
        'north-mini-code:free is unavailable in Pi.',
      );
      expect(localizeCodedError(`Upstream said: ${error}`, tEn)).toBe(`Upstream said: ${error}`);
      expect(localizeCodedError(`${error} Extra.`, tEn)).toBe(`${error} Extra.`);

      const row = { clientId: 'a', text: 'a' };
      const offers = (overrides: Record<string, unknown> = {}) =>
        canSwitchFromUnavailablePiModel(
          normalizeInputProjection({
            pendingQueue: [row],
            error,
            errorRetryText: 'original',
            recovery: { kind: 'queue-head', clientId: 'a' },
            tailRecovery: { id: 't', action: 'retry', targetClientId: 'a' },
            ...overrides,
          }),
        );
      const heldFirst = [{ clientId: 'h', text: 'h', held: true }, row];
      expect(offers()).toBe(true);
      expect(offers({ pendingQueue: heldFirst, queueHoldPerMessage: true })).toBe(true);
      for (const overrides of [
        { pendingQueue: heldFirst },
        { error: `Upstream said: ${error}` },
        { errorRetryText: null },
        { recovery: null },
        { recovery: { kind: 'active-turn', item: { clientId: 'a' } } },
        { tailRecovery: null },
        { tailRecovery: { id: 't', action: 'dismiss' } },
        { tailRecovery: { id: 't', action: 'retry', targetClientId: 'other' } },
        { pendingQueue: [] },
        { pendingQueue: [{ ...row, held: true }] },
        { pendingQueue: [{ clientId: 'newer', text: 'n' }, row] },
      ]) {
        expect(offers(overrides)).toBe(false);
      }
      expect(canSwitchFromUnavailablePiModel(null)).toBe(false);
    },
  );

  it('localizes a Pi exit that left a tool result unknown', () => {
    expect(
      localizeCodedError('Pi process exited (code 1)', tEn, { reason: 'pi-tool-result-unknown' }),
    ).toBe(en['thread.error.piToolResultUnknown']);
  });

  it('decodes image refusal, Pi restore timeout, Pi gateway auth, Codex OAuth, and structured reasons', () => {
    const piTimeout = 'LAZY_CREATE_FAILED: pi rpc timeout after 30000ms: switch_session';
    const codexNoOauth = 'LAZY_CREATE_FAILED: codex not authenticated: no_oauth';

    expect(
      localizeCodedError('[MODEL_IMAGE_INPUT_UNSUPPORTED] Image input is not enabled.', tEn),
    ).toBe(en['thread.error.modelImageInputUnsupported']);
    expect(localizeCodedError('[PI_IMAGE_INPUT_UNSUPPORTED] No vision.', tEn)).toBe(
      en['thread.error.piImageInputUnsupported'],
    );
    expect(
      localizeCodedError('LAZY_CREATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable', tEn),
    ).toBe(en['thread.error.piGatewayAuthUnavailable']);
    expect(
      localizeCodedError('REHYDRATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable', tEn),
    ).toBe(en['thread.error.piGatewayAuthUnavailable']);
    expect(
      localizeCodedError(piTimeout, tEn, { projection: makeProjection('queue-head', 'cid-1', 'cid-1') }),
    ).toBe(en['thread.error.piRestoreTimeoutQueued']);
    expect(
      localizeCodedError(piTimeout, tEn, { projection: makeProjection('active-turn', 'cid-1', 'cid-1') }),
    ).toBe(piTimeout);
    expect(
      localizeCodedError(piTimeout, tEn, { projection: makeProjection('queue-head', 'cid-1', 'cid-2') }),
    ).toBe(piTimeout);
    expect(
      localizeCodedError(codexNoOauth, tEn, { projection: makeProjection('queue-head', 'cid-1', 'cid-1') }),
    ).toBe(en['thread.error.codexStartupAuthBlocked']);
    expect(
      localizeCodedError(codexNoOauth, tEn, { projection: makeProjection('active-turn', 'cid-1', 'cid-1') }),
    ).toBe(en['thread.error.codexAuthRequired']);
    expect(
      localizeCodedError('REHYDRATE_FAILED: codex not authenticated: user_disconnected', tEn),
    ).toBe(en['thread.error.codexAuthRequired']);
    expect(
      localizeCodedError('429 exceeded budget', tEn, { reason: REQUEST_BUDGET_EXCEEDED_REASON }),
    ).toBe(en['thread.error.requestBudgetExceeded']);
    expect(
      localizeCodedError('Session closed (Orca Lead requested Worker archive)', tEn, {
        reason: 'orca_worker_archived_mid_turn',
      }),
    ).toBe(en['thread.error.orcaWorkerArchivedMidTurn']);
    expect(localizeCodedError('', tEn, { reason: 'session_closed_mid_turn' })).toBe(
      en['thread.error.sessionClosedMidTurn'],
    );
    expect(localizeCodedError('crash', tEn, { reason: 'session_event_loop_crashed' })).toBe(
      en['thread.error.sessionInterrupted'],
    );
    expect(
      localizeCodedError('Provider refused output', tEn, { reason: PROVIDER_SAFETY_REFUSAL_REASON }),
    ).toBe(en['thread.error.providerSafetyRefusal']);
    expect(localizeCodedError('', tEn, { reason: PROVIDER_SAFETY_REFUSAL_REASON })).toBe(
      en['thread.error.providerSafetyRefusal'],
    );
    expect(
      localizeCodedError('This content was flagged for possible cybersecurity risk.', tEn),
    ).toBe(en['thread.error.providerSafetyRefusal']);
    expect(
      localizeCodedError('[IPC_ERROR] Error: This content was flagged for possible cybersecurity risk.', tEn),
    ).toBe(en['thread.error.providerSafetyRefusal']);
    expect(
      isSafetyRefusalError('This content was flagged for possible cybersecurity risk.'),
    ).toBe(true);
    expect(isSafetyRefusalError('Raw text', PROVIDER_SAFETY_REFUSAL_REASON)).toBe(true);
    expect(isSafetyRefusalError('ECONNRESET: socket hang up')).toBe(false);
    expect(
      localizeCodedError('[PRECONDITION_FAILED] 请先选择已开启的伙伴模型', tEn, {
        reason: PROVIDER_SAFETY_REFUSAL_REASON,
      }),
    ).toBe(en['thread.companionModelRequired']);
    expect(
      isSafetyRefusalError(
        '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型',
        PROVIDER_SAFETY_REFUSAL_REASON,
      ),
    ).toBe(false);
  });

  it('detects and localizes MAINTENANCE_RETRY refusals and preserves ordinary errors verbatim', () => {
    expect(isMaintenanceRetryError('[PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later')).toBe(true);
    expect(isMaintenanceRetryError('[IPC_ERROR] [PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later')).toBe(true);
    expect(
      isMaintenanceRetryError(
        Object.assign(new Error('MAINTENANCE_RETRY: retry later'), { code: 'PRECONDITION_FAILED' }),
      ),
    ).toBe(true);
    expect(
      isMaintenanceRetryError(
        Object.assign(new Error('busy'), { code: MAINTENANCE_RETRY_ERROR_CODE }),
      ),
    ).toBe(true);
    expect(
      isMaintenanceRetryError(
        "Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] MAINTENANCE_RETRY: draining",
      ),
    ).toBe(true);
    expect(isMaintenanceRetryError('[PRECONDITION_FAILED] Session is not active')).toBe(false);
    expect(
      localizeCodedError('[IPC_ERROR] [PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later', tEn),
    ).toBe(en['thread.error.maintenanceRetry']);
    const wrappedCompanion =
      "Error invoking remote method 'maker:input:enqueue': Error: [PRECONDITION_FAILED] 请先选择已开启的伙伴模型";
    expect(isCompanionModelRefusal(wrappedCompanion)).toBe(true);
    expect(isCompanionModelRefusal('Error: something [PRECONDITION_FAILED] 请先选择已开启的伙伴模型')).toBe(false);
    expect(localizeCodedError(wrappedCompanion, tEn)).toBe(en['thread.companionModelRequired']);
    expect(localizeCodedError('[IPC_ERROR] [PRECONDITION_FAILED] 请先选择已开启的伙伴模型', tEn)).toBe(
      en['thread.companionModelRequired'],
    );
    expect(localizeCodedError('ECONNRESET: socket hang up', tEn)).toBe('ECONNRESET: socket hang up');
    expect(localizeCodedError('[UNKNOWN_CODE] raw detail', tEn, { reason: 'unknown_reason' })).toBe(
      '[UNKNOWN_CODE] raw detail',
    );
    expect(localizeCodedError('plain failure', tEn, { reason: 'constructor' })).toBe('plain failure');
    expect(localizeCodedError('plain failure', tEn, { reason: '__proto__' })).toBe('plain failure');
    expect(
      toMaintenanceRetryWireMessage(
        Object.assign(new Error('MAINTENANCE_RETRY: draining'), { code: 'PRECONDITION_FAILED' }),
      ),
    ).toBe('[PRECONDITION_FAILED] MAINTENANCE_RETRY: draining');
    expect(
      toMaintenanceRetryWireMessage(Object.assign(new Error('busy'), { code: MAINTENANCE_RETRY_ERROR_CODE })),
    ).toBe(MAINTENANCE_RETRY_WIRE_MESSAGE);
  });

  it('detects and localizes ACP model-not-offered startup errors across transport wrappers', async () => {
    await loadAllLocaleCatalogs();
    const tZh = (key: MessageKey, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params);
    const matching = [
      `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
      `REHYDRATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
      'LAZY_CREATE_FAILED: The agent does not offer model "gpt-premium"',
      'REHYDRATE_FAILED: The agent does not offer model "gpt-premium"',
      `[IPC_ERROR] LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
      `Error invoking remote method 'maker:input:enqueue': Error: REHYDRATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
    ];
    for (const raw of matching) {
      expect(isAcpModelNotOfferedError(raw)).toBe(true);
      expect(localizeCodedError(raw, tEn)).toBe(en['thread.error.acpModelNotOffered']);
      expect(localizeCodedError(raw, tZh)).toBe(translate('zh-CN', 'thread.error.acpModelNotOffered'));
    }

    const nonMatching = [
      '',
      null,
      undefined,
      'SEND_FAILED: The agent does not offer model "gpt-premium"',
      'LAZY_CREATE_FAILED: The agent did not select model "gpt-premium"',
      `SEND_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
    ];
    for (const raw of nonMatching) {
      expect(isAcpModelNotOfferedError(raw)).toBe(false);
    }
    expect(
      localizeCodedError('SEND_FAILED: The agent does not offer model "gpt-premium"', tEn),
    ).toBe('SEND_FAILED: The agent does not offer model "gpt-premium"');
  });

  it('localizes MODEL_SELECTION_UNAVAILABLE route-unavailable and reserve-floor payloads across all 12 locales', async () => {
    await loadAllLocaleCatalogs();
    const namedReserve = `[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('Daily', ['belowReserve'])}`;
    const namedMulti = `[IPC_ERROR] [MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('Daily', ['belowReserve', 'limited', 'unknownReason'])}`;
    const unnamedReserve = `LAZY_CREATE_FAILED: [MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('', ['belowReserve'])}`;
    const allReasons = `[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('Work', ['off', 'unavailable', 'limited', 'belowReserve', 'tight', 'noVision'])}`;

    expect(localizeCodedError(namedReserve, tEn)).toBe(
      `${tEn('thread.error.routeSwitchUnavailable', { name: 'Daily' })} ${en['thread.error.routeWhyBelowReserve']}`,
    );
    expect(localizeCodedError(namedReserve, tEn)).not.toContain('Route unavailable:');
    expect(localizeCodedError(namedReserve, tEn)).not.toContain('belowReserve');
    expect(localizeCodedError(namedMulti, tEn)).toBe(
      `${tEn('thread.error.routeSwitchUnavailable', { name: 'Daily' })} ${en['thread.error.routeWhyBelowReserve']} ${en['thread.error.routeWhyLimited']}`,
    );
    expect(localizeCodedError(unnamedReserve, tEn)).toBe(
      `${en['thread.error.routeSelectedUnavailable']} ${en['thread.error.routeWhyBelowReserve']}`,
    );
    expect(localizeCodedError(allReasons, tEn)).toBe(
      [
        tEn('thread.error.routeSwitchUnavailable', { name: 'Work' }),
        en['thread.error.routeWhyOff'],
        en['thread.error.routeWhyUnavailable'],
        en['thread.error.routeWhyLimited'],
        en['thread.error.routeWhyBelowReserve'],
        en['thread.error.routeWhyTight'],
        en['thread.error.routeWhyNoVision'],
      ].join(' '),
    );

    for (const locale of SUPPORTED_LOCALES) {
      const tLoc = (key: MessageKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);
      const rendered = localizeCodedError(namedReserve, tLoc, { locale });
      expect(rendered).toContain('Daily');
      expect(rendered).not.toContain('{name}');
      expect(rendered).not.toContain('belowReserve');
      expect(rendered).not.toContain('Route unavailable');
    }

    const malformed = '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {not-json';
    expect(localizeCodedError(malformed, tEn)).toBe(malformed);
  });

  it('detects and localizes TURN_PERMISSION_POLICY_UNSUPPORTED:agent:* reasons without matching mode reasons', async () => {
    await loadAllLocaleCatalogs();
    const tZh = (key: MessageKey, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params);

    expect(isTurnPermissionPolicyUnsupportedReason('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask')).toBe(true);
    expect(
      isTurnPermissionPolicyUnsupportedReason(' TURN_PERMISSION_POLICY_UNSUPPORTED:agent:bypassPermissions '),
    ).toBe(true);
    expect(
      isTurnPermissionPolicyUnsupportedReason('TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions'),
    ).toBe(false);
    expect(isTurnPermissionPolicyUnsupportedReason('TURN_PERMISSION_POLICY_UNSUPPORTED:ask')).toBe(false);
    expect(isTurnPermissionPolicyUnsupportedReason(null)).toBe(false);

    expect(
      localizeCodedError('Raw unsupported engine message', tEn, {
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
      }),
    ).toBe(en['thread.error.turnPolicyUnsupported']);
    expect(
      localizeCodedError('', tZh, {
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:auto',
      }),
    ).toBe(translate('zh-CN', 'thread.error.turnPolicyUnsupported'));
    expect(
      localizeCodedError('Mode policy refused', tEn, {
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions',
      }),
    ).toBe('Mode policy refused');
  });
});

describe('projection recoveryKind and transcript error reason preservation', () => {
  it('preserves recoveryKind, errorReason, and errorInstanceId in normalizeInputProjection', () => {
    expect(
      normalizeInputProjection({
        pendingQueue: [{ clientId: 'cid-1', text: 'hi' }],
        error: 'LAZY_CREATE_FAILED: pi rpc timeout after 15000ms: switch_session',
        errorReason: 'request_budget_exceeded',
        errorInstanceId: '  inst-1  ',
        recovery: { kind: 'queue-head', clientId: 'cid-1' },
      }),
    ).toMatchObject({
      recoveryKind: 'queue-head',
      recoveryClientId: 'cid-1',
      errorReason: 'request_budget_exceeded',
      errorInstanceId: 'inst-1',
    });
    expect(
      normalizeInputProjection({
        pendingQueue: [],
        recovery: { kind: 'active-turn', item: { clientId: 'cid-2' } },
      }),
    ).toMatchObject({
      recoveryKind: 'active-turn',
      recoveryClientId: 'cid-2',
    });
    const withoutExtras = normalizeInputProjection({
      pendingQueue: [],
      errorReason: '   ',
      errorInstanceId: '   ',
      recovery: { kind: 'unknown', clientId: 'cid-3' },
    });
    expect(withoutExtras).not.toHaveProperty('recoveryKind');
    expect(withoutExtras).not.toHaveProperty('recoveryClientId');
    expect(withoutExtras).not.toHaveProperty('errorReason');
    expect(withoutExtras).not.toHaveProperty('errorInstanceId');
  });

  it('preserves reason when flattening and building transcript error items', () => {
    const raw = {
      id: 'm-1',
      role: 'error' as const,
      content: JSON.stringify({
        message: 'Session closed before the current turn delivered a terminal event (Orca Lead requested Worker archive)',
        reason: 'orca_worker_archived_mid_turn',
      }),
    };
    expect(flattenMessage(raw, 0)).toEqual([
      {
        kind: 'error',
        key: 'm-1',
        text: 'Session closed before the current turn delivered a terminal event (Orca Lead requested Worker archive)',
        reason: 'orca_worker_archived_mid_turn',
      },
    ]);
    expect(buildTranscriptItems([raw])).toEqual([
      {
        kind: 'error',
        key: 'm-1',
        text: 'Session closed before the current turn delivered a terminal event (Orca Lead requested Worker archive)',
        reason: 'orca_worker_archived_mid_turn',
      },
    ]);
    const plain = { id: 'm-2', role: 'error' as const, content: 'plain failure' };
    expect(flattenMessage(plain, 1)[0]).not.toHaveProperty('reason');
  });

  it('maps MAINTENANCE_RETRY rejections in runtime sendMessage preserving wire text for render-time localization', async () => {
    const invoke = vi.fn(async (_executorId: string, channel: string) => {
      if (channel === 'maker:input:enqueue') {
        throw Object.assign(new Error('[PRECONDITION_FAILED] MAINTENANCE_RETRY: draining'), {
          code: 'PRECONDITION_FAILED',
          deviceAnswered: true,
        });
      }
      return null;
    });
    const runtime = {
      runOrProxy: async <T,>(_method: string, _args: unknown[], fn: () => Promise<T>) => fn(),
      requireThreadKey: () => ({ executorId: 'dev-1', sessionId: 'sess-1' }),
      threadStopGeneration: new Map<string, number>(),
      pendingTimedOutSteers: new Set<string>(),
      cancelledEnqueueClientIds: new Set<string>(),
      pendingEnqueueClientIds: new Map<string, Set<string>>(),
      trackPendingEnqueue: () => () => {},
      scopeGeneration: 1,
      aggregator: { getCachedThread: () => null },
      threadMessagesMemCache: new Map(),
      controller: { invoke },
    } as unknown as BrowserRuntimeContext;

    const rejected = await sendMessage(runtime, 'dev-1::sess-1', 'hello').catch((err: unknown) => err);
    expect(rejected).toMatchObject({
      message: '[PRECONDITION_FAILED] MAINTENANCE_RETRY: draining',
      code: MAINTENANCE_RETRY_ERROR_CODE,
      uncertainDelivery: false,
    });
    expect(localizeCodedError((rejected as Error).message, tEn, { locale: 'en' })).toBe(
      en['thread.error.maintenanceRetry'],
    );
  });
});
