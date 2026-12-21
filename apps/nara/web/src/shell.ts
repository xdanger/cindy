/**
 * Persistent Thin Shell entry for Nara (`index.html`).
 *
 * Owns all long-lived browser connections and in-memory caches (`browserRuntime`,
 * `draftCloudSocket`, media caches, draft stores, diagnostics) so UI-only updates can
 * hot-swap `ui-entry.tsx` + CSS without dropping Agent-Net / WebSocket / WebRTC sessions.
 */
import type {
  SHELL_RUNTIME_MODULE_EXPORTS,
  ShellRuntimeModuleKey,
} from '../shellRuntimeExports';
import type * as AvatarCacheModule from './net/avatarCache';
import type * as BrowserMediaModule from './net/browserMedia';
import type * as BrowserRuntimeModule from './net/browserRuntime';
import type * as DiagnosticsReporterModule from './diagnosticsReporter';
import type * as DraftCloudSocketModule from './draftCloudSocket';
import type * as DraftSyncModule from './draftSync';
import type * as ModelNameCacheModule from './modelNameCache';
import type * as NewThreadDraftStoreModule from './newThreadDraftStore';
import type * as RichAnswerStoreModule from './richAnswerStore';
import {
  createNaraShellHost,
  getNaraBootConfig,
  isSafeUiBundleManifest,
  setNaraShellHost,
  type NaraUiModule,
} from './shellHost';
import { installVersionHeaderObserver } from './versionUpdate';
import { installModuleLoadRecovery } from './moduleLoadRecovery';
import { parseDemoScenario } from './dev/demoRuntime';
import { preloadCoreWasmModule } from './net/browserController';
import { api } from './api';
import {
  classifySyncErrorCode,
  diagnosticsReporter,
  extractErrorMessageAndStack,
} from './diagnosticsReporter';
import {
  hasMeaningfulNewThreadDraft,
  isUploadedRefReusable,
  makeDraftBlobId,
  newThreadDraftStore,
} from './newThreadDraftStore';
import { draftCloudSocket } from './draftCloudSocket';
import {
  deserializeStashedDrafts,
  serializeStashedDrafts,
  threadDraftSync,
} from './draftSync';
import { MANAGED_BLOB_AVATAR_RE, buddyAvatarCache } from './net/avatarCache';
import {
  MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
  MEDIA_EXCEEDS_MAX_BYTES_CODE,
  buildRemoteThumbCacheKey,
  buildRemoteVideoCacheKey,
  formatMediaUploadError,
  isMediaPreflightUnsupportedError,
  isTransientAgentNetMediaError,
  parseMediaExceedsMaxBytesError,
  remoteMediaCache,
  remoteVideoCache,
  sentMediaPreviewCache,
} from './net/browserMedia';
import {
  browserRuntime,
  extractVisibleWorkdirs,
  normalizeThreadModelSwitchIntent,
  resolveSessionPatchModelSwitchIntent,
  shouldAcceptInputProjection,
} from './net/browserRuntime';
import {
  clearScopedModelNameCache,
  installModelNameCatalog,
  modelNameCacheStorageKey,
  readModelNameInvalidationGenerations,
  recordResolvedModelDisplay,
  recordRunnerMetaModelNames,
  resolveCachedModelDisplay,
  subscribeModelNameCache,
} from './modelNameCache';
import {
  adoptRichAnswerReceipt,
  claimRichAnswerSendId,
  clearRichAnswerViewState,
  mergeRichAnswerViewState,
  releaseRichAnswerSendId,
  richAnswerCallReceipts,
  richAnswerCalls,
  richAnswerMemory,
  richAnswerStillSignedIn,
  richAnswerSubmissions,
} from './richAnswerStore';

// Dev-only `?demo=` scenarios run on a fake runtime and must not touch the real one.
const demoActive =
  import.meta.env.DEV &&
  typeof window !== 'undefined' &&
  Boolean(parseDemoScenario(window.location.search));

// 1. Start fetching & streaming-compiling Agent-Net core.wasm at the earliest possible tick.
if (!demoActive) {
  void preloadCoreWasmModule();
}

const rootEl = document.getElementById('root')!;
const boot = getNaraBootConfig();
const initialVersion = boot?.version ?? 'dev';
const runtimeVersion = boot?.runtimeVersion ?? 'dev';

// 2. Establish the persistent Thin Shell host before initializing runtime singletons or mounting UI.
const shell = createNaraShellHost({
  runtimeVersion,
  initialVersion,
  initialUiHash: boot?.uiVersion ?? null,
  rootEl,
});
shell.host.singletons.browserRuntime = browserRuntime;
shell.host.singletons.draftCloudSocket = draftCloudSocket;
shell.host.singletons.newThreadDraftStore = newThreadDraftStore;
shell.host.singletons.threadDraftSync = threadDraftSync;
shell.host.singletons.diagnosticsReporter = diagnosticsReporter;
shell.host.singletons.sentMediaPreviewCache = sentMediaPreviewCache;
shell.host.singletons.remoteMediaCache = remoteMediaCache;
shell.host.singletons.remoteVideoCache = remoteVideoCache;
shell.host.singletons.buddyAvatarCache = buddyAvatarCache;
interface ShellRuntimeModuleMap {
  'net/browserRuntime': typeof BrowserRuntimeModule;
  'net/avatarCache': typeof AvatarCacheModule;
  'net/browserMedia': typeof BrowserMediaModule;
  draftCloudSocket: typeof DraftCloudSocketModule;
  newThreadDraftStore: typeof NewThreadDraftStoreModule;
  draftSync: typeof DraftSyncModule;
  diagnosticsReporter: typeof DiagnosticsReporterModule;
  richAnswerStore: typeof RichAnswerStoreModule;
  modelNameCache: typeof ModelNameCacheModule;
}

type ShellRuntimeModuleContract = {
  [K in ShellRuntimeModuleKey]: {
    [E in (typeof SHELL_RUNTIME_MODULE_EXPORTS)[K][number]]: E extends keyof ShellRuntimeModuleMap[K]
      ? ShellRuntimeModuleMap[K][E]
      : never;
  };
};

// Expose the exact runtime module contract consumed by hot-swapped UI bundles so the
// production UI build can proxy these modules without bundling a second copy of the runtime.
// Typed via `ShellRuntimeModuleContract` so any drift between `shellRuntimeExports.ts` and
// `shell.ts` fails `tsc --noEmit` immediately.
const runtimeModules: ShellRuntimeModuleContract = {
  'net/browserRuntime': {
    browserRuntime,
    extractVisibleWorkdirs,
    normalizeThreadModelSwitchIntent,
    resolveSessionPatchModelSwitchIntent,
    shouldAcceptInputProjection,
  },
  'net/avatarCache': {
    MANAGED_BLOB_AVATAR_RE,
    buddyAvatarCache,
  },
  'net/browserMedia': {
    MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
    MEDIA_EXCEEDS_MAX_BYTES_CODE,
    buildRemoteThumbCacheKey,
    buildRemoteVideoCacheKey,
    formatMediaUploadError,
    isMediaPreflightUnsupportedError,
    isTransientAgentNetMediaError,
    parseMediaExceedsMaxBytesError,
    remoteMediaCache,
    remoteVideoCache,
    sentMediaPreviewCache,
  },
  draftCloudSocket: {
    draftCloudSocket,
  },
  newThreadDraftStore: {
    hasMeaningfulNewThreadDraft,
    isUploadedRefReusable,
    makeDraftBlobId,
    newThreadDraftStore,
  },
  draftSync: {
    deserializeStashedDrafts,
    serializeStashedDrafts,
    threadDraftSync,
  },
  diagnosticsReporter: {
    classifySyncErrorCode,
    diagnosticsReporter,
    extractErrorMessageAndStack,
  },
  richAnswerStore: {
    adoptRichAnswerReceipt,
    claimRichAnswerSendId,
    clearRichAnswerViewState,
    mergeRichAnswerViewState,
    releaseRichAnswerSendId,
    richAnswerCallReceipts,
    richAnswerCalls,
    richAnswerMemory,
    richAnswerStillSignedIn,
    richAnswerSubmissions,
  },
  modelNameCache: {
    clearScopedModelNameCache,
    installModelNameCatalog,
    modelNameCacheStorageKey,
    readModelNameInvalidationGenerations,
    recordResolvedModelDisplay,
    recordRunnerMetaModelNames,
    resolveCachedModelDisplay,
    subscribeModelNameCache,
  },
};
shell.host.modules = runtimeModules;
setNaraShellHost(shell.host);

// 3. Install passive `x-nara-version` header observer + stale-chunk self-healing once per tab.
installVersionHeaderObserver();
const moduleRecovery = installModuleLoadRecovery({ shellHost: shell.host });

// 4. Wire diagnostics & cross-browser draft auth + global listeners once in the persistent Shell.
diagnosticsReporter.setAuthProvider((opts) => api.getCloudAuthContext(opts));
diagnosticsReporter.installGlobalListeners();
newThreadDraftStore.setAuthProvider((opts) => api.getCloudAuthContext(opts));
if (!demoActive) {
  draftCloudSocket.setAuthProvider((opts) => api.getCloudAuthContext(opts));
  draftCloudSocket.start();
}

// 5. Start the runtime now instead of after React mounts, so IndexedDB hydration, tab leader
// election and the Agent-Net connection overlap with the UI bundle download and parse.
// `bootstrap()` shares one in-flight promise, so the UI's own call joins this run and reports
// its outcome; a failure here is left for that call to surface.
if (!demoActive) {
  void browserRuntime.bootstrap().catch(() => undefined);
}

// 6. Load and mount the initial UI bundle (HMR module in dev; preloaded hashed bundle in prod).
async function bootInitialUi(): Promise<void> {
  if (import.meta.env.DEV) {
    // Indirection keeps Rollup from statically bundling ui-entry.tsx into the Thin Shell build,
    // while Vite dev server transforms & HMR-tracks `/src/ui-entry.tsx` natively.
    const devEntry = '/src/ui-entry.tsx';
    const devUi = (await import(/* @vite-ignore */ devEntry)) as NaraUiModule;
    shell.mountInitial(devUi);
    return;
  }
  const uiManifest = boot?.ui;
  if (!isSafeUiBundleManifest(uiManifest)) {
    throw new Error('Missing or invalid __NARA_BOOT__.ui manifest');
  }
  const prodUi = (await import(/* @vite-ignore */ uiManifest.entry)) as NaraUiModule;
  shell.mountInitial(prodUi);
}

void bootInitialUi().catch((error) => {
  console.error('[nara-shell] Failed to mount initial UI bundle:', error);
  void moduleRecovery.handleFailure(error);
});
