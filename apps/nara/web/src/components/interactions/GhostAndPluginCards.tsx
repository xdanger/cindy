import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, Circle, File, Folder, FolderLock, MessageSquare, Puzzle } from 'lucide-react';
import {
  buildPluginSetupCancelDecision,
  buildRemotePluginSetupPresentation,
  remoteInteractionHandling,
  type InteractionRequestLike,
} from '@cindy/maker-shared/interaction';
import { useI18n, type MessageKey } from '../../i18n';
import type { GhostGrantFileItem, InteractionRequest } from '../../types';
import { Spinner } from '../Spinner';
import { CardShell, DesktopOnlyCard } from './CardShell';
import {
  formatByteSize,
  ghostGrantLaneKey,
  isSafeImageDataUrl,
  type InteractionQueueMeta,
} from './helpers';

export function GhostGrantInteractionCard({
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
  const [allowDirs, setAllowDirs] = useState(false);

  useEffect(() => {
    setAllowDirs(false);
  }, [req.requestId]);

  const items: GhostGrantFileItem[] = Array.isArray(req.items) ? req.items : [];
  const canConfirmRemotely = req.remoteConfirmSupported === true && items.length > 0;

  if (!canConfirmRemotely) {
    return (
      <DesktopOnlyCard
        icon={<FolderLock size={14} />}
        title={t('thread.interaction.ghostGrantDesktopTitle')}
        body={t('thread.interaction.desktopOnlyBody')}
        badge={t('thread.interaction.desktopOnlyBadge')}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        busy={submitting}
        error={error}
      />
    );
  }

  const ghostName = req.ghostName?.trim() || req.ghostId?.trim() || 'Plugin';
  const titleKey: MessageKey =
    req.lane === 'reveal_path'
      ? 'thread.interaction.ghostGrantRevealTitle'
      : 'thread.interaction.ghostGrantTitle';
  const countBadge =
    items.length === 1
      ? t('thread.interaction.ghostGrantItemSingle')
      : t('thread.interaction.ghostGrantItemCount', { count: items.length });

  return (
    <CardShell
      tone="caution"
      icon={<FolderLock size={14} />}
      title={t(titleKey, { name: ghostName })}
      badge={countBadge}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
      footer={
        <>
          <button
            type="button"
            className="nara-icard-btn is-ghost-danger"
            disabled={submitting}
            onClick={() => void onSubmit({ kind: 'ghost_grant_confirm', confirmed: false })}
          >
            {t('thread.interaction.deny')}
          </button>
          <button
            type="button"
            className="nara-icard-btn is-primary"
            disabled={submitting}
            onClick={() =>
              void onSubmit({
                kind: 'ghost_grant_confirm',
                confirmed: true,
                ...(allowDirs ? { allowDirs: true } : {}),
              })
            }
          >
            {submitting && <Spinner size={13} />}
            <span>{t('thread.interaction.allow')}</span>
          </button>
        </>
      }
    >
      <p className="nara-icard-desc">{t(ghostGrantLaneKey(req.lane))}</p>

      <div className="nara-icard-file-list">
        {items.map((item, idx) => {
          const sizeLabel = formatByteSize(item.size);
          const metaParts = [
            item.isDirectory && typeof item.fileCount === 'number'
              ? t('thread.interaction.fileCount', { count: item.fileCount })
              : null,
            sizeLabel || null,
          ].filter(Boolean);
          return (
            <div key={`${item.absPath}-${idx}`} className="nara-icard-file-row">
              {isSafeImageDataUrl(item.previewDataUrl) ? (
                <img
                  src={item.previewDataUrl}
                  alt={item.name}
                  className="nara-icard-file-thumb"
                />
              ) : (
                <span className="nara-icard-file-icon" aria-hidden="true">
                  {item.isDirectory ? <Folder size={14} /> : <File size={14} />}
                </span>
              )}
              <div className="nara-icard-file-info">
                <div className="nara-icard-file-top">
                  <span className="nara-icard-file-name">{item.name}</span>
                  {metaParts.length > 0 && (
                    <span className="nara-icard-file-meta">{metaParts.join(' · ')}</span>
                  )}
                </div>
                <div className="nara-icard-file-path" title={item.absPath}>
                  {item.absPath}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {req.lane === 'attachments' && (
        <label className="nara-icard-checkbox-row">
          <input
            type="checkbox"
            checked={allowDirs}
            disabled={submitting}
            onChange={(e) => setAllowDirs(e.target.checked)}
          />
          <span>{t('thread.interaction.ghostGrantAllowDirs')}</span>
        </label>
      )}
    </CardShell>
  );
}

export function IssueConfirmInteractionCard({
  submitting,
  error,
  queueMeta,
  onCollapse,
}: {
  req: InteractionRequest;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  return (
    <DesktopOnlyCard
      icon={<MessageSquare size={14} />}
      title={t('thread.interaction.issueDesktopTitle')}
      body={t('thread.interaction.desktopOnlyBody')}
      badge={t('thread.interaction.desktopOnlyBadge')}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
    />
  );
}

export function PluginSetupInteractionCard({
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
  const sharedReq = req as unknown as InteractionRequestLike;
  const presentation = useMemo(() => buildRemotePluginSetupPresentation(sharedReq), [sharedReq]);
  const cancelDecision = useMemo(
    () =>
      remoteInteractionHandling({ request: sharedReq }) === 'cancel-only'
        ? buildPluginSetupCancelDecision(sharedReq)
        : null,
    [sharedReq],
  );
  const title = presentation.ghostName
    ? t('thread.interaction.pluginSetupTitle', { name: presentation.ghostName })
    : t('thread.interaction.pluginSetupFallbackTitle');
  const allSteps = presentation.groups.flatMap((group) => group.steps);

  return (
    <CardShell
      tone="desktop"
      icon={<Puzzle size={14} />}
      title={title}
      badge={t('thread.interaction.desktopOnlyBadge')}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
      footer={
        cancelDecision ? (
          <button
            type="button"
            className="nara-icard-btn is-secondary"
            disabled={submitting}
            onClick={() => void onSubmit(cancelDecision)}
          >
            {submitting && <Spinner size={13} />}
            <span>{t('thread.interaction.cancelRequest')}</span>
          </button>
        ) : undefined
      }
    >
      <p className="nara-icard-desc">
        {presentation.intro || t('thread.interaction.pluginSetupHint')}
      </p>
      {allSteps.length > 0 && (
        <div className="nara-icard-steps">
          {allSteps.map((step) => {
            const done = step.phase === 'satisfied';
            const running = step.phase === 'action_running' || step.phase === 'waiting_external';
            const failed = step.phase === 'failed';
            return (
              <div key={step.id} className={`nara-icard-step ${done ? 'is-done' : ''}`}>
                <span className="nara-icard-step-icon" aria-hidden="true">
                  {done ? (
                    <Check size={12} />
                  ) : running ? (
                    <Spinner size={12} />
                  ) : failed ? (
                    <AlertCircle size={12} />
                  ) : (
                    <Circle size={10} />
                  )}
                </span>
                <span className="nara-icard-step-title">{step.title}</span>
              </div>
            );
          })}
        </div>
      )}
    </CardShell>
  );
}
