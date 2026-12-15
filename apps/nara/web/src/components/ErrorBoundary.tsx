import { Component, type ErrorInfo, type ReactNode } from 'react';
import { diagnosticsReporter, extractErrorMessageAndStack } from '../diagnosticsReporter';
import { useI18n } from '../i18n';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

function ErrorBoundaryFallback() {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        background: 'var(--nara-shell, #090e14)',
        color: 'var(--nara-fg, #d2d4d6)',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      <div
        style={{
          maxWidth: 420,
          width: '100%',
          padding: 24,
          borderRadius: 12,
          border: '1px solid var(--nara-border, rgba(157,159,166,0.12))',
          background: 'var(--nara-surface, #0f161e)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div style={{ fontSize: 16, fontWeight: 600 }}>{t('errorBoundary.title')}</div>
        <div style={{ fontSize: 13, opacity: 0.78, lineHeight: 1.5 }}>{t('errorBoundary.desc')}</div>
        <div>
          <button
            type="button"
            className="nara-btn-primary"
            style={{ height: 34, padding: '0 14px', fontSize: 13 }}
            onClick={() => window.location.reload()}
          >
            {t('errorBoundary.reload')}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Top-level React ErrorBoundary that records uncaught render crashes into the opt-in
 * diagnostics pipeline and offers a localized one-click reload recovery screen.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const extracted = extractErrorMessageAndStack(error);
    const componentStack = info?.componentStack?.trim();
    const combinedStack = [extracted.stack, componentStack ? `ComponentStack:\n${componentStack}` : '']
      .filter(Boolean)
      .join('\n\n');

    diagnosticsReporter.record({
      level: 'error',
      category: 'react-error',
      code: extracted.code ?? 'REACT_RENDER_ERROR',
      message: extracted.message,
      stack: combinedStack || undefined,
    });
    void diagnosticsReporter.flush({ keepalive: true, force: true });
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return <ErrorBoundaryFallback />;
  }
}
