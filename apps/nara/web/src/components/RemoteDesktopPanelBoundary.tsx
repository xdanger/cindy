import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { Monitor, RotateCw } from 'lucide-react';
import { diagnosticsReporter, extractErrorMessageAndStack } from '../diagnosticsReporter';
import { useI18n } from '../i18n';
import { swapToLiveUiBundleWhileWanted } from '../lazyView';
import { isModuleLoadError } from '../moduleLoadRecovery';

export interface RemoteDesktopPanelBoundaryProps {
  resetKey: string;
  active?: boolean;
  onPreloadRetry?: () => Promise<void>;
  isChunkLoaded?: () => boolean;
  onSwapUiBundle?: (options: {
    isCancelled: () => boolean;
    shouldCommit: () => boolean;
  }) => Promise<boolean>;
  children: ReactNode;
}

interface RemoteDesktopPanelBoundaryState {
  failed: boolean;
  isChunkError: boolean;
  retrying: boolean;
  retrySeq: number;
}

function RemoteDesktopPanelFallback({
  retrying,
  onRetry,
}: {
  retrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="nara-feature-tab-empty" role="alert">
      <Monitor size={20} aria-hidden="true" />
      <div style={{ fontWeight: 500, color: 'var(--nara-fg)' }}>{t('thread.tab.remoteDesktop')}</div>
      <div style={{ maxWidth: 360, textAlign: 'center', lineHeight: 1.5 }}>
        {t('remoteDesktop.error.loadFailed')}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
        <button
          type="button"
          className="nara-btn-primary"
          disabled={retrying}
          onClick={onRetry}
          style={{
            height: 32,
            padding: '0 12px',
            fontSize: 13,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <RotateCw size={14} className={retrying ? 'nara-spin' : undefined} aria-hidden="true" />
          <span>{t('remoteDesktop.retry')}</span>
        </button>
      </div>
    </div>
  );
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export class RemoteDesktopPanelBoundary extends Component<
  RemoteDesktopPanelBoundaryProps,
  RemoteDesktopPanelBoundaryState
> {
  state: RemoteDesktopPanelBoundaryState = {
    failed: false,
    isChunkError: false,
    retrying: false,
    retrySeq: 0,
  };

  private unmounted = false;
  private retryAttemptGen = 0;

  static getDerivedStateFromError(error: Error): Partial<RemoteDesktopPanelBoundaryState> {
    return {
      failed: true,
      isChunkError: isModuleLoadError(error),
      retrying: false,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const extracted = extractErrorMessageAndStack(error);
    const componentStack = info?.componentStack?.trim();
    const combinedStack = [extracted.stack, componentStack ? `ComponentStack:\n${componentStack}` : '']
      .filter(Boolean)
      .join('\n\n');
    const chunkErr = isModuleLoadError(error);
    diagnosticsReporter.record({
      level: 'warn',
      category: 'react-error',
      code: chunkErr
        ? 'REMOTE_DESKTOP_CHUNK_ERROR'
        : (extracted.code ?? 'REMOTE_DESKTOP_RENDER_ERROR'),
      message: extracted.message,
      stack: combinedStack || undefined,
    });
  }

  private handleVisibilityChange = (): void => {
    if (!isDocumentVisible()) {
      this.retryAttemptGen += 1;
      if (this.state.retrying) {
        this.setState({ retrying: false });
      }
    }
  };

  componentDidMount(): void {
    this.unmounted = false;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  componentDidUpdate(prevProps: RemoteDesktopPanelBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey) {
      this.retryAttemptGen += 1;
      if (this.state.failed || this.state.retrying) {
        this.setState({ failed: false, isChunkError: false, retrying: false });
      }
      return;
    }
    if (prevProps.active !== this.props.active && this.props.active === false) {
      this.retryAttemptGen += 1;
      if (this.state.retrying) {
        this.setState({ retrying: false });
      }
    }
  }

  componentWillUnmount(): void {
    this.unmounted = true;
    this.retryAttemptGen += 1;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private handleRetry = (): void => {
    if (this.state.retrying || this.props.active === false || !isDocumentVisible()) return;
    if (!this.state.isChunkError || !this.props.onPreloadRetry) {
      this.setState((prev) => ({
        failed: false,
        isChunkError: false,
        retrying: false,
        retrySeq: prev.retrySeq + 1,
      }));
      return;
    }
    const attemptGen = ++this.retryAttemptGen;
    const isStale = () =>
      this.unmounted ||
      attemptGen !== this.retryAttemptGen ||
      this.props.active === false ||
      !isDocumentVisible();
    this.setState({ retrying: true });
    void this.props
      .onPreloadRetry()
      .catch(() => undefined)
      .then(async () => {
        if (isStale()) return;
        if (this.props.isChunkLoaded && !this.props.isChunkLoaded()) {
          const isWanted = () => !isStale();
          const swapOptions = {
            isCancelled: isStale,
            shouldCommit: isWanted,
          };
          const swapped = await (
            this.props.onSwapUiBundle
              ? this.props.onSwapUiBundle(swapOptions)
              : swapToLiveUiBundleWhileWanted(isWanted)
          ).catch(() => false);
          if (isStale() || swapped) return;
          this.setState({ retrying: false });
          return;
        }
        this.setState((prev) => ({
          failed: false,
          isChunkError: false,
          retrying: false,
          retrySeq: prev.retrySeq + 1,
        }));
      });
  };

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <RemoteDesktopPanelFallback
          retrying={this.state.retrying}
          onRetry={this.handleRetry}
        />
      );
    }
    return <Fragment key={this.state.retrySeq}>{this.props.children}</Fragment>;
  }
}
