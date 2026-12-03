/**
 * Explicit export contract for persistent Thin Shell runtime modules proxied into the
 * hot-swappable UI bundle during two-step production builds (`NARA_BUILD_TARGET=ui`).
 *
 * Keeping these 6 runtime modules exclusively inside the Thin Shell prevents the UI bundle
 * from bundling a second copy of `BrowserRuntime`, `BrowserController`, `BrowserAuth`,
 * `@cindy/agent-net`, `@cindy/device-link`, `@cindy/auth-client`, `@noble/*`, and draft sync.
 * If UI code starts importing a new runtime export from one of these modules, add it here
 * and in `shell.ts` — Rollup will fail the UI build immediately if any symbol is missing.
 */
export const SHELL_RUNTIME_MODULE_EXPORTS = {
  'net/browserRuntime': [
    'browserRuntime',
    'CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE',
    'extractVisibleWorkdirs',
    'normalizeInputProjection',
    'normalizeThreadModelSwitchIntent',
    'shouldAcceptInputProjection',
  ],
  'net/browserMedia': [
    'MAX_BROWSER_IN_MEMORY_MEDIA_BYTES',
    'buildRemoteThumbCacheKey',
    'formatMediaUploadError',
    'isTransientAgentNetMediaError',
    'remoteMediaCache',
    'sentMediaPreviewCache',
  ],
  'net/threads': ['makeThreadKey', 'parseOrcaRemoteLead', 'parseThreadKey'],
  draftCloudSocket: ['draftCloudSocket'],
  newThreadDraftStore: [
    'hasMeaningfulNewThreadDraft',
    'isUploadedRefReusable',
    'makeDraftBlobId',
    'newThreadDraftStore',
  ],
  draftSync: [
    'deserializeStashedDrafts',
    'serializeStashedDrafts',
    'threadDraftSync',
  ],
  diagnosticsReporter: [
    'classifySyncErrorCode',
    'diagnosticsReporter',
    'extractErrorMessageAndStack',
  ],
  richAnswerStore: [
    'adoptRichAnswerReceipt',
    'claimRichAnswerSendId',
    'clearRichAnswerViewState',
    'mergeRichAnswerViewState',
    'releaseRichAnswerSendId',
    'richAnswerCallReceipts',
    'richAnswerCalls',
    'richAnswerMemory',
    'richAnswerStillSignedIn',
    'richAnswerSubmissions',
  ],
  modelNameCache: [
    'clearScopedModelNameCache',
    'isModelNameCacheStorageEvent',
    'modelNameCacheStorageKey',
    'readModelNameInvalidationGenerations',
    'recordCatalogModelNames',
    'recordResolvedModelDisplay',
    'recordRunnerMetaModelNames',
    'resolveCachedModelDisplay',
    'subscribeModelNameCache',
  ],
} as const satisfies Record<string, readonly string[]>;

/**
 * Heavy shared workspace packages already embedded in the Thin Shell that are proxied
 * into the UI bundle so cold-start JavaScript never downloads or parses them twice.
 */
export const SHELL_PACKAGE_MODULE_EXPORTS = {
  '@cindy/model-providers': [
    'UNIFIED_AGENT_PRIORITY',
    'isLocalOnlyProviderForAgent',
    'isSubscriptionDirectModel',
    'remoteInvocationModels',
    'resolveStoredModelEntry',
    'unifiedModelEntries',
    'withEffectiveModelContextWindows',
  ],
  '@cindy/model-providers/sections': ['isModelVisible'],
} as const satisfies Record<string, readonly string[]>;

export type ShellRuntimeModuleKey = keyof typeof SHELL_RUNTIME_MODULE_EXPORTS;
