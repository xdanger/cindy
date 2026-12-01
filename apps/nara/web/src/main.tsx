import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import './themes.css';
import { api } from './api';
import { diagnosticsReporter } from './diagnosticsReporter';
import { I18nProvider } from './i18n';
import { ErrorBoundary } from './components/ErrorBoundary';
import { App } from './App';

// Wire diagnostics auth + global listeners outside <App /> so first-render crashes caught by
// <ErrorBoundary> can still authenticate from a persisted session and flush immediately.
diagnosticsReporter.setAuthProvider((opts) => api.getDiagnosticsAuthContext(opts));
diagnosticsReporter.installGlobalListeners();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </I18nProvider>
  </StrictMode>,
);
