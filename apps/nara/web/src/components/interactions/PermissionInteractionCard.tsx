import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Shield, ShieldAlert } from 'lucide-react';
import {
  buildPermissionDecision,
  buildPermissionReviewPresentation,
  sessionScopedPermissionSuggestions,
  type InteractionRequestLike,
} from '@cindy/maker-shared/interaction';
import { useI18n } from '../../i18n';
import type { InteractionRequest } from '../../types';
import { Spinner } from '../Spinner';
import { CardShell } from './CardShell';
import { inspectPluginInstallConsent, type InteractionQueueMeta } from './helpers';

export function PermissionInteractionCard({
  req,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const pluginInstall = useMemo(() => inspectPluginInstallConsent(req), [req]);
  const safeReq = pluginInstall.sanitizedRequest;
  const [armedHighRisk, setArmedHighRisk] = useState(false);
  const [showRawDetails, setShowRawDetails] = useState(false);

  useEffect(() => {
    setArmedHighRisk(false);
    setShowRawDetails(false);
  }, [req.requestId]);

  const sharedInput = useMemo<InteractionRequestLike>(
    () => ({
      ...safeReq,
      suggestions: safeReq.suggestions ?? safeReq.permissionSuggestions,
    }),
    [safeReq],
  );
  const presentation = useMemo(() => buildPermissionReviewPresentation(sharedInput), [sharedInput]);
  const sessionSuggestions = useMemo(
    () => sessionScopedPermissionSuggestions(sharedInput.suggestions),
    [sharedInput.suggestions],
  );
  const isHighRisk = Boolean(presentation.riskSummary);
  const canAlwaysAllow =
    !pluginInstall.isPluginInstall && sessionSuggestions.length > 0 && !isHighRisk;
  const canAllow = !pluginInstall.sourceUnverified;
  const toolLabel = safeReq.displayName || safeReq.toolName || 'Tool';
  const verifiedSourceLabel = pluginInstall.verifiedSource
    ? pluginInstall.verifiedSource.kind === 'local'
      ? t('thread.interaction.installSourceLocal')
      : pluginInstall.verifiedSource.ref
        ? `${pluginInstall.verifiedSource.repository} (${pluginInstall.verifiedSource.ref})`
        : pluginInstall.verifiedSource.repository
    : null;
  const rawInputJson = useMemo(() => {
    if (safeReq.input === undefined || safeReq.input === null) return null;
    if (
      typeof safeReq.input === 'object' &&
      Object.keys(safeReq.input as Record<string, unknown>).length === 0
    ) {
      return null;
    }
    try {
      const formatted = JSON.stringify(safeReq.input, null, 2);
      return formatted !== presentation.code ? formatted : null;
    } catch {
      return null;
    }
  }, [safeReq.input, presentation.code]);

  const handleAllow = () => {
    if (!canAllow) return;
    if (isHighRisk && !armedHighRisk) {
      setArmedHighRisk(true);
      return;
    }
    void onSubmit(buildPermissionDecision('allow'));
  };

  return (
    <CardShell
      tone={isHighRisk ? 'danger' : 'caution'}
      icon={isHighRisk ? <ShieldAlert size={14} /> : <Shield size={14} />}
      title={t('thread.interaction.permissionTitle', { tool: toolLabel })}
      badge={isHighRisk ? t('thread.interaction.highRisk') : t('thread.interaction.permissionEyebrow')}
      badgeTone={isHighRisk ? 'danger' : 'muted'}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting || armedHighRisk}
      error={error}
      footer={
        <>
          <button
            type="button"
            className="nara-icard-btn is-ghost-danger"
            disabled={submitting}
            onClick={() =>
              void onSubmit(buildPermissionDecision('deny', { reason: 'Denied from Nara' }))
            }
          >
            {t('thread.interaction.deny')}
          </button>
          {canAllow && (
            <div className="nara-icard-footer-actions">
              {canAlwaysAllow && (
                <button
                  type="button"
                  className="nara-icard-btn is-secondary"
                  disabled={submitting}
                  onClick={() =>
                    void onSubmit(
                      buildPermissionDecision('allow', { permissionUpdates: sessionSuggestions }),
                    )
                  }
                >
                  {t('thread.interaction.alwaysAllow')}
                </button>
              )}
              <button
                type="button"
                className={`nara-icard-btn ${armedHighRisk ? 'is-danger-solid' : 'is-primary'}`}
                disabled={submitting}
                onClick={handleAllow}
              >
                {submitting && <Spinner size={13} />}
                <span>
                  {armedHighRisk
                    ? t('thread.interaction.allowConfirm')
                    : t('thread.interaction.allow')}
                </span>
              </button>
            </div>
          )}
        </>
      }
    >
      {presentation.sourceDescription && (
        <p className="nara-icard-source">{presentation.sourceDescription}</p>
      )}
      {presentation.description && (
        <p className="nara-icard-desc">{presentation.description}</p>
      )}
      {verifiedSourceLabel && (
        <p className="nara-icard-desc">
          {t('thread.interaction.installSourceLabel', { source: verifiedSourceLabel })}
        </p>
      )}
      {pluginInstall.sourceUnverified && (
        <div className="nara-icard-callout is-danger">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{t('thread.interaction.installSourceUnverified')}</span>
        </div>
      )}
      {presentation.autoReviewReason && (
        <p className="nara-icard-desc">{presentation.autoReviewReason}</p>
      )}
      {isHighRisk && (
        <div className="nara-icard-callout is-danger">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{t('thread.interaction.highRiskHint')}</span>
        </div>
      )}
      {presentation.code && <pre className="nara-icard-code">{presentation.code}</pre>}
      {rawInputJson && (
        <div className="nara-icard-disclosure">
          <button
            type="button"
            className="nara-icard-disclosure-trigger"
            aria-expanded={showRawDetails}
            onClick={() => setShowRawDetails((v) => !v)}
          >
            {showRawDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t('thread.interaction.details')}</span>
          </button>
          {showRawDetails && <pre className="nara-icard-code is-secondary">{rawInputJson}</pre>}
        </div>
      )}
    </CardShell>
  );
}
