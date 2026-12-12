import { ArrowUpRight, AlertCircle } from 'lucide-react';
import { resolveRemoteText } from '@cindy/device-link';
import { useI18n } from '../i18n';
import type { SessionResourceCardsState } from '../useSessionResourceCards';

function statusToneClass(tone: string | undefined): string {
  if (tone === 'positive') return 'is-positive';
  if (tone === 'warning') return 'is-warning';
  if (tone === 'critical') return 'is-critical';
  return 'is-neutral';
}

function stripDuplicateTitle(body: string, title: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  if (trimmed === title) return '';
  if (trimmed.startsWith(`${title}\n\n`)) return trimmed.slice(title.length + 2).trim();
  if (trimmed.startsWith(`${title}\n`)) return trimmed.slice(title.length + 1).trim();
  return trimmed;
}

export function SessionResourceCards({ state }: { state: SessionResourceCardsState }) {
  const { locale, t } = useI18n();
  const cards = state.resources.filter(
    (resource) =>
      resource.blocks.length > 0 ||
      resource.actions.length > 0 ||
      resource.links.some((link) => link.rel !== 'conversation' && Boolean(link.label)),
  );
  if (!cards.length && !state.blocked && !state.failed) return null;

  const text = (value: Parameters<typeof resolveRemoteText>[0]) => resolveRemoteText(value, locale);

  return (
    <div className="nara-sres-stack" data-testid="session-resource-cards">
      {!cards.length && state.blocked && !state.failed && (
        <div className="nara-sres-card is-syncing" role="status">
          <span className="nara-breathe-dot" aria-hidden="true" />
          <span className="nara-sres-status-text">
            {state.connected
              ? t('sessionResource.syncing')
              : t('sessionResource.offline')}
          </span>
        </div>
      )}

      {!cards.length && state.failed && (
        <div className="nara-sres-card is-failed" role="status">
          <AlertCircle size={13} className="nara-sres-error-icon" aria-hidden="true" />
          <span className="nara-sres-status-text">
            {state.connected
              ? t('sessionResource.syncFailed')
              : t('sessionResource.offline')}
          </span>
        </div>
      )}

      {cards.map((resource) => {
        const key = `${resource.ref.collectionId}:${resource.ref.kind}:${resource.ref.id}`;
        const title = text(resource.display.title);
        const subtitle = resource.display.subtitle ? text(resource.display.subtitle) : '';
        const statusLabel = resource.display.status ? text(resource.display.status.label) : '';
        const rawBody = resource.blocks
          .map((block) => block.fallbackMarkdown.trim())
          .filter(Boolean)
          .join('\n\n');
        const body = stripDuplicateTitle(rawBody || subtitle, title);
        const busy = resource.blocks.some(
          (block) => block.primitive === 'session-controls' && block.data?.busy === true,
        );
        const sessionLinks = resource.links.filter(
          (link) => link.rel !== 'conversation' && Boolean(link.label) && link.target.kind === 'session',
        );
        const confirmForCard =
          state.pendingConfirm &&
          state.pendingConfirm.resource.ref.collectionId === resource.ref.collectionId &&
          state.pendingConfirm.resource.ref.kind === resource.ref.kind &&
          state.pendingConfirm.resource.ref.id === resource.ref.id
            ? state.pendingConfirm
            : null;

        return (
          <div key={key} className="nara-sres-card" data-resource-id={resource.ref.id}>
            <div className="nara-sres-head">
              <div className="nara-sres-title-wrap">
                {(busy || !state.fresh) && (
                  <span
                    className={`nara-breathe-dot ${busy ? 'is-active' : ''}`}
                    aria-hidden="true"
                  />
                )}
                <span className="nara-sres-title">{title}</span>
              </div>
              {statusLabel && (
                <span className={`nara-sres-badge ${statusToneClass(resource.display.status?.tone)}`}>
                  {statusLabel}
                </span>
              )}
            </div>

            {body && <div className="nara-sres-body">{body}</div>}

            {!state.connected ? (
              <div className="nara-sres-meta" role="status">
                {t('sessionResource.offline')}
              </div>
            ) : state.failed ? (
              <div className="nara-sres-meta is-error" role="status">
                {t('sessionResource.syncFailed')}
              </div>
            ) : !state.fresh ? (
              <div className="nara-sres-meta" role="status">
                {t('sessionResource.syncing')}
              </div>
            ) : null}

            {confirmForCard && (
              <div className="nara-sres-confirm" role="alertdialog" aria-label={text(confirmForCard.action.confirmation!.title)}>
                <div className="nara-sres-confirm-copy">
                  <div className="nara-sres-confirm-title">
                    {text(confirmForCard.action.confirmation!.title)}
                  </div>
                  {confirmForCard.action.confirmation?.body && (
                    <div className="nara-sres-confirm-body">
                      {text(confirmForCard.action.confirmation.body)}
                    </div>
                  )}
                </div>
                <div className="nara-sres-confirm-actions">
                  <button
                    type="button"
                    className="nara-sres-btn"
                    onClick={state.cancelPendingAction}
                  >
                    {t('sessionResource.cancel')}
                  </button>
                  <button
                    type="button"
                    className={`nara-sres-btn ${
                      confirmForCard.action.tone === 'destructive'
                        ? 'is-destructive'
                        : 'is-primary'
                    }`}
                    disabled={state.readOnly || !state.fresh || Boolean(state.pending)}
                    onClick={() => void state.confirmPendingAction()}
                  >
                    {text(
                      confirmForCard.action.confirmation?.confirmLabel ??
                        confirmForCard.action.label,
                    )}
                  </button>
                </div>
              </div>
            )}

            {(sessionLinks.length > 0 || resource.actions.length > 0) && (
              <div className="nara-sres-actions">
                {sessionLinks.map((link) => (
                  <button
                    key={link.rel}
                    type="button"
                    className="nara-sres-link-btn"
                    disabled={!state.fresh}
                    onClick={() => state.openLink(resource, link)}
                  >
                    <span>{text(link.label!)}</span>
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </button>
                ))}
                {resource.actions.map((action) => {
                  const isPending = state.pending === action.id;
                  const toneClass =
                    action.tone === 'primary'
                      ? 'is-primary'
                      : action.tone === 'destructive'
                        ? 'is-destructive'
                        : '';
                  return (
                    <button
                      key={action.id}
                      type="button"
                      className={`nara-sres-btn ${toneClass} ${isPending ? 'is-busy' : ''}`}
                      disabled={
                        state.readOnly ||
                        !state.fresh ||
                        Boolean(state.pending) ||
                        action.disabled === true
                      }
                      aria-busy={isPending || undefined}
                      onClick={() => void state.act(resource, action.id)}
                    >
                      {isPending && <span className="nara-breathe-dot is-inline" aria-hidden="true" />}
                      <span>{text(action.label)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
