import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import './themes.css';
import { api } from './api';
import { diagnosticsReporter } from './diagnosticsReporter';
import { newThreadDraftStore } from './newThreadDraftStore';
import { draftCloudSocket } from './draftCloudSocket';
import { preloadCoreWasmModule } from './net/browserController';
import { parseDemoScenario } from './dev/demoRuntime';
import { installVersionHeaderObserver } from './versionUpdate';
import { I18nProvider, ensureInitialLocaleReady } from './i18n';
import { ErrorBoundary } from './components/ErrorBoundary';
import { App } from './App';

// Pre-fetch and streaming-compile Agent-Net core.wasm in parallel with boot & auth refresh.
if (!(import.meta.env.DEV && typeof window !== 'undefined' && parseDemoScenario(window.location.search))) {
  void preloadCoreWasmModule();
}
installVersionHeaderObserver();

// Wire diagnostics & cross-browser draft auth + global listeners outside <App /> so
// first-render crashes and early hydrations can authenticate from a persisted session.
diagnosticsReporter.setAuthProvider((opts) => api.getDiagnosticsAuthContext(opts));
diagnosticsReporter.installGlobalListeners();
newThreadDraftStore.setAuthProvider((opts) => api.getDiagnosticsAuthContext(opts));
draftCloudSocket.setAuthProvider((opts) => api.getDiagnosticsAuthContext(opts));
draftCloudSocket.start();

const rootEl = document.getElementById('root')!;

void ensureInitialLocaleReady()
  .catch(() => undefined)
  .finally(() => {
    createRoot(rootEl).render(
      <StrictMode>
        <I18nProvider>
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
        </I18nProvider>
      </StrictMode>,
    );
  });
