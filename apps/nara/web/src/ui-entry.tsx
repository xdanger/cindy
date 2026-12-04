/**
 * Hot-swappable React UI bundle entry for Nara.
 *
 * Loaded dynamically by `shell.ts` on initial boot and on UI-only version updates so
 * WebSockets, Agent-Net WASM sessions, WebRTC connections, and in-memory caches owned by
 * the Thin Shell remain connected across updates.
 */
import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import './modelNameCatalog';
import './styles.css';
import './themes.css';
import {
  I18nProvider,
  ensureInitialLocaleReady,
  isLocaleLoaded,
  resolveEffectiveLocale,
} from './i18n';
import { ErrorBoundary } from './components/ErrorBoundary';
import { App } from './App';
import { closeFallbackNotifications } from './pwa';
import {
  getNaraShellHost,
  restoreUiHandover,
  type NaraUiMountHandle,
  type UiHandoverSnapshot,
} from './shellHost';

/**
 * Preloads the active locale catalog while the previous UI tree remains visible so hot-swaps
 * render synchronously on commit without any blank gap on non-English tabs.
 */
export async function prepare(): Promise<void> {
  await ensureInitialLocaleReady().catch(() => undefined);
}

export function mount(
  rootEl: HTMLElement,
  options?: { handover?: UiHandoverSnapshot | null },
): NaraUiMountHandle {
  let disposed = false;
  let root: Root | null = null;
  let handoverRaf1: number | null = null;
  let handoverRaf2: number | null = null;

  const cancelHandoverRestore = () => {
    if (handoverRaf1 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(handoverRaf1);
      handoverRaf1 = null;
    }
    if (handoverRaf2 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(handoverRaf2);
      handoverRaf2 = null;
    }
  };

  const renderApp = () => {
    if (disposed) return;
    root = createRoot(rootEl);
    root.render(
      <StrictMode>
        <I18nProvider>
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
        </I18nProvider>
      </StrictMode>,
    );

    const handover = options?.handover ?? getNaraShellHost()?.pendingHandover ?? null;
    if (handover && typeof requestAnimationFrame === 'function') {
      handoverRaf1 = requestAnimationFrame(() => {
        handoverRaf1 = null;
        if (disposed) return;
        const done = restoreUiHandover(document, handover);
        if (done) {
          const host = getNaraShellHost();
          if (host && host.pendingHandover === handover) {
            host.pendingHandover = null;
          }
          return;
        }
        // Second frame handles immediate sidebar/layout pass; remaining keys (such as an
        // async-hydrating transcript scroller) stay on `host.pendingHandover` for App.tsx
        // to restore once messages render (bounded by HANDOVER_MAX_AGE_MS).
        handoverRaf2 = requestAnimationFrame(() => {
          handoverRaf2 = null;
          if (disposed) return;
          if (restoreUiHandover(document, handover)) {
            const host = getNaraShellHost();
            if (host && host.pendingHandover === handover) {
              host.pendingHandover = null;
            }
          }
        });
      });
    }
  };

  if (isLocaleLoaded(resolveEffectiveLocale())) {
    renderApp();
  } else {
    void ensureInitialLocaleReady()
      .catch(() => undefined)
      .finally(renderApp);
  }

  return {
    unmount() {
      disposed = true;
      cancelHandoverRestore();
      closeFallbackNotifications();
      if (root) {
        root.unmount();
        root = null;
      }
    },
  };
}
