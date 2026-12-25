import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRightLeft, ArrowUpRight, Check, ChevronRight, CircleSlash, Clock, RefreshCw, X } from 'lucide-react';
import { sameMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import {
  collectAutoResumeErrorDetails,
  formatAutoResumeLabel,
  sameAutoResumeInfo,
  type AutoResumeCardInfo,
} from '../../autoResume';
import { isTurnPermissionPolicyUnsupportedReason, localizeCodedError } from '../../codedError';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../../filePreview';
import {
  filterGhostCardActivitySteps,
  filterGhostCardToolMedia,
  useGhostCardDisplayRecords,
} from '../../ghostCards/ghostCardRegistry';
import type { HistoryWorkReference } from '../../historyView';
import { useI18n } from '../../i18n';
import type { MessageSenderHome } from '../../orca';
import { pluginNamesSignature } from '../../pluginCalls';
import { sameRouteDivider } from '../../routeDivider';
import { otherMemberName } from '../../sharedAuthor';
import { ViewerAccountContext } from '../../viewerAccount';
import type { StartedTask } from '../../startedTaskReceipt';
import { startedTasksEqual } from '../../startedTasks';
import { makeThreadKey } from '../../threadKey';
import { InlineStepMediaContext, withoutInlineStepMedia } from '../../stepMedia';
import { sameToolStepInput } from '../../toolStepInput';
import {
  sameGhostDirective,
  sameHookSource,
  sameTranscriptSystemCard,
  type TranscriptItem,
  type TranscriptUserImage,
} from '../../transcriptModel';
import { workMemoryKey } from '../../turnFold';
import type { RawMessage } from '../../types';
import { ActivityGroup, type ActivityFileLinks } from '../ActivityGroup';
import { AgentMessage } from '../AgentMessage';
import { AssistantBody, assistantPlainText } from '../AssistantBody';
import { UserMessageAttachments, type LightboxImageTarget } from '../ComposerAttachments';
import { ToolMediaStrip } from '../DesktopMediaViews';
import { GhostSummonCard } from '../GhostSummonCard';
import { HookTaskCard } from '../HookTaskCard';
import {
  TranscriptAskUserCard,
  TranscriptInputHandoffRecordRow,
  TranscriptPlanReviewCard,
} from '../InteractionCard';
import { MarkdownResizedContext, UserMessageMarkdown, linkifyBareUrls } from '../MarkdownProse';
import { GhostToolCard } from '../ghostCards/GhostToolCard';
import { McpAppCard } from '../McpAppCard';
import { EditableUserMessage } from '../../messageTools/MessageEditor';
import { MessageActionBar } from '../MessageActionBar';
import { FallbackRouteNotice, RouteDividerRow } from '../RouteDivider';
import { Spinner } from '../Spinner';
import { StartedTaskLinks } from '../StartedTaskLinks';
import { SystemCardRow } from '../SystemCardRow';
import type { WorkReveal } from '../TurnFold';
import { TaskMoveDividerRow } from './TaskMoveDividerRow';

function answerStateKey(item: Extract<TranscriptItem, { kind: 'assistant' }>): string {
  return item.stateKey ?? (item.isLive ? `live:${item.createdAtMs ?? ''}` : item.key);
}

const SENDER_HOME_FIELDS = [
  'executorId',
  'executorOnline',
  'workingDir',
  'projectDir',
  'sessionId',
  'remoteHostId',
] as const;

function sameTranscriptImages(
  a: readonly TranscriptUserImage[] | undefined,
  b: readonly TranscriptUserImage[] | undefined,
): boolean {
  const imgsA = a ?? [];
  const imgsB = b ?? [];
  if (imgsA.length !== imgsB.length) return false;
  return imgsA.every((ia, i) => {
    const ib = imgsB[i]!;
    return (
      ia.url === ib.url &&
      ia.name === ib.name &&
      ia.mimeType === ib.mimeType &&
      ia.size === ib.size &&
      ia.sha256 === ib.sha256
    );
  });
}

function sameSenderHome(
  a: MessageSenderHome | undefined,
  b: MessageSenderHome | undefined,
): boolean {
  return a === b || (!!a && !!b && SENDER_HOME_FIELDS.every((field) => a[field] === b[field]));
}

export interface TranscriptItemRowProps {
  item: TranscriptItem;
  cacheScope?: string;
  executorId: string;
  executorOnline: boolean;
  accountScope?: string;
  workingDir?: string | null;
  projectDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  visible: boolean;
  interactiveVisible?: boolean;
  surfaceCovered?: boolean;
  hasPendingInteraction?: boolean;
  inFold?: boolean;
  headless?: boolean;
  runningToolsOnly?: boolean;
  reveal?: WorkReveal;
  streaming?: boolean;
  showActionBar?: boolean;
  alwaysShowActionBar?: boolean;
  canFork?: boolean;
  canDelete?: boolean;
  deleteBlocked?: boolean;
  forking?: boolean;
  copyLinkText?: string;
  onFork?: (messageClientId: string, draftText?: string) => void;
  onDelete?: (messageClientId: string) => void;
  onCopiedLink?: (ok: boolean) => void;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  onOpenSettingsLink?: (target: SettingsNavigationTarget) => Promise<boolean | void>;
  onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
  onOpenSender?: (sender: MessageSender) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  senderHome?: MessageSenderHome;
  startedTasks?: readonly StartedTask[];
  canEnableOrcaTeam?: boolean;
  orcaTeamActive?: boolean;
  onEnableOrcaTeam?: () => void;
  onLoadWorkDetails?: (
    ref: HistoryWorkReference & { revision?: string; contentRevision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
  workDetailsInvalidationRev?: number;
  onChooseAnotherModel?: () => void;
  switchingModel?: boolean;
}

function areTranscriptItemRowPropsEqual(
  prev: TranscriptItemRowProps,
  next: TranscriptItemRowProps,
): boolean {
  if (
    prev.cacheScope !== next.cacheScope ||
    prev.executorId !== next.executorId ||
    prev.executorOnline !== next.executorOnline ||
    prev.accountScope !== next.accountScope ||
    prev.workingDir !== next.workingDir ||
    prev.projectDir !== next.projectDir ||
    prev.sessionId !== next.sessionId ||
    prev.remoteHostId !== next.remoteHostId ||
    prev.visible !== next.visible ||
    prev.interactiveVisible !== next.interactiveVisible ||
    ((prev.item.kind === 'mcp_app' || next.item.kind === 'mcp_app') &&
      (prev.surfaceCovered !== next.surfaceCovered ||
        prev.hasPendingInteraction !== next.hasPendingInteraction)) ||
    prev.inFold !== next.inFold ||
    prev.headless !== next.headless ||
    prev.runningToolsOnly !== next.runningToolsOnly ||
    prev.reveal?.nonce !== next.reveal?.nonce ||
    prev.streaming !== next.streaming ||
    prev.showActionBar !== next.showActionBar ||
    prev.alwaysShowActionBar !== next.alwaysShowActionBar ||
    prev.canFork !== next.canFork ||
    prev.canDelete !== next.canDelete ||
    prev.deleteBlocked !== next.deleteBlocked ||
    prev.forking !== next.forking ||
    prev.copyLinkText !== next.copyLinkText ||
    prev.onFork !== next.onFork ||
    prev.onDelete !== next.onDelete ||
    prev.onCopiedLink !== next.onCopiedLink ||
    prev.onPreviewImage !== next.onPreviewImage ||
    prev.onOpenFile !== next.onOpenFile ||
    prev.onOpenSettingsLink !== next.onOpenSettingsLink ||
    prev.onOpenAutomationById !== next.onOpenAutomationById ||
    prev.onOpenSender !== next.onOpenSender ||
    prev.onToast !== next.onToast ||
    !sameSenderHome(prev.senderHome, next.senderHome) ||
    !startedTasksEqual(prev.startedTasks, next.startedTasks) ||
    (((prev.item.kind === 'system_card' && prev.item.card.cardType === 'orca-team-enable') ||
      (next.item.kind === 'system_card' && next.item.card.cardType === 'orca-team-enable')) &&
      (prev.canEnableOrcaTeam !== next.canEnableOrcaTeam ||
        prev.orcaTeamActive !== next.orcaTeamActive ||
        prev.onEnableOrcaTeam !== next.onEnableOrcaTeam)) ||
    ((prev.item.kind === 'error' || next.item.kind === 'error') &&
      (prev.onChooseAnotherModel !== next.onChooseAnotherModel ||
        prev.switchingModel !== next.switchingModel)) ||
    prev.onLoadWorkDetails !== next.onLoadWorkDetails ||
    prev.workDetailsInvalidationRev !== next.workDetailsInvalidationRev
  ) {
    return false;
  }
  const a = prev.item;
  const b = next.item;
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === 'assistant' && b.kind === 'assistant') {
    return (
      a.text === b.text &&
      a.clientId === b.clientId &&
      a.createdAtMs === b.createdAtMs &&
      a.isLive === b.isLive &&
      a.failedAttempt === b.failedAttempt &&
      a.stateKey === b.stateKey &&
      a.usage?.money?.amount === b.usage?.money?.amount &&
      a.usage?.money?.currency === b.usage?.money?.currency &&
      a.usage?.money?.kind === b.usage?.money?.kind &&
      a.usage?.isEstimate === b.usage?.isEstimate &&
      a.usage?.isUserTurnTotal === b.usage?.isUserTurnTotal &&
      a.usage?.aggregated === b.usage?.aggregated &&
      a.usage?.totalTokens === b.usage?.totalTokens &&
      a.usage?.inputTokens === b.usage?.inputTokens &&
      a.usage?.outputTokens === b.usage?.outputTokens &&
      a.usage?.cacheReadTokens === b.usage?.cacheReadTokens &&
      a.usage?.cacheCreateTokens === b.usage?.cacheCreateTokens &&
      a.usage?.rawDetails === b.usage?.rawDetails
    );
  }
  if (a.kind === 'auto_resume' && b.kind === 'auto_resume') {
    return (
      a.clientId === b.clientId &&
      a.createdAtMs === b.createdAtMs &&
      a.pending === b.pending &&
      sameAutoResumeInfo(a.info, b.info)
    );
  }
  if (a.kind === 'error' && b.kind === 'error') return a.text === b.text && a.reason === b.reason;
  if (a.kind === 'mcp_app' && b.kind === 'mcp_app') {
    return a.clientId === b.clientId && JSON.stringify(a.app) === JSON.stringify(b.app);
  }
  if (a.kind === 'ghost_card' && b.kind === 'ghost_card') {
    const sameRawInput =
      a.rawInput === b.rawInput || JSON.stringify(a.rawInput) === JSON.stringify(b.rawInput);
    const sameAnchoredMedia =
      a.anchoredMedia === b.anchoredMedia ||
      (a.anchoredMedia?.map((m) => `${m.kind}:${m.url}`).join('\0') ?? '') ===
        (b.anchoredMedia?.map((m) => `${m.kind}:${m.url}`).join('\0') ?? '');
    return (
      a.callId === b.callId &&
      a.placement === b.placement &&
      a.anchorOnly === b.anchorOnly &&
      a.toolUseId === b.toolUseId &&
      a.toolName === b.toolName &&
      a.pluginId === b.pluginId &&
      a.pluginNamespace === b.pluginNamespace &&
      a.pluginName === b.pluginName &&
      sameRawInput &&
      sameAnchoredMedia &&
      a.assistantRenderedMediaUrls?.join('\0') === b.assistantRenderedMediaUrls?.join('\0') &&
      a.anchoredCallIds?.join('\0') === b.anchoredCallIds?.join('\0')
    );
  }
  if (a.kind === 'route_divider' && b.kind === 'route_divider') {
    return (
      a.clientId === b.clientId &&
      a.collapsedClientIds?.join('\n') === b.collapsedClientIds?.join('\n') &&
      sameRouteDivider(a.divider, b.divider)
    );
  }
  if (a.kind === 'task_move' && b.kind === 'task_move') {
    return (
      a.divider.from === b.divider.from &&
      a.divider.to === b.divider.to &&
      a.divider.model?.from === b.divider.model?.from &&
      a.divider.model?.to === b.divider.model?.to
    );
  }
  if (a.kind === 'plan_review' && b.kind === 'plan_review') {
    return (
      a.requestId === b.requestId &&
      a.status === b.status &&
      a.plan === b.plan &&
      a.planFilePath === b.planFilePath &&
      a.feedback === b.feedback
    );
  }
  if (a.kind === 'input_handoff_record' && b.kind === 'input_handoff_record') {
    return (
      a.clientId === b.clientId &&
      a.createdAtMs === b.createdAtMs &&
      a.record.status === b.record.status &&
      a.record.nothingToFill === b.record.nothingToFill &&
      a.record.steps === b.record.steps &&
      a.record.origin === b.record.origin &&
      a.record.app === b.record.app &&
      JSON.stringify(a.record.answeredOn ?? null) === JSON.stringify(b.record.answeredOn ?? null)
    );
  }
  if (a.kind === 'system_card' && b.kind === 'system_card') {
    return (
      a.clientId === b.clientId &&
      a.createdAtMs === b.createdAtMs &&
      sameTranscriptSystemCard(a.card, b.card)
    );
  }
  if (a.kind === 'ask_user' && b.kind === 'ask_user') {
    if (
      a.requestId !== b.requestId ||
      a.answerClientId !== b.answerClientId ||
      !sameTranscriptImages(a.images, b.images) ||
      a.classification.kind !== b.classification.kind ||
      a.classification.withdrawalReason !== b.classification.withdrawalReason ||
      a.classification.items.length !== b.classification.items.length
    ) {
      return false;
    }
    for (let i = 0; i < a.classification.items.length; i += 1) {
      const ia = a.classification.items[i]!;
      const ib = b.classification.items[i]!;
      if (
        ia.key !== ib.key ||
        ia.status !== ib.status ||
        ia.question.question !== ib.question.question ||
        ia.answerItems.length !== ib.answerItems.length ||
        ia.answerItems.some((ans, j) => ans !== ib.answerItems[j])
      ) {
        return false;
      }
    }
    return true;
  }
  if (a.kind === 'user' && b.kind === 'user') {
    if (a.text !== b.text || a.clientId !== b.clientId || a.createdAtMs !== b.createdAtMs) {
      return false;
    }
    if (a.followUpEvent !== b.followUpEvent) return false;
    if (!sameMessageSender(a.sender, b.sender)) return false;
    if (
      a.sharedAuthor?.accountId !== b.sharedAuthor?.accountId ||
      a.sharedAuthor?.name !== b.sharedAuthor?.name
    ) {
      return false;
    }
    if (!sameHookSource(a.hookSource, b.hookSource)) return false;
    if (!sameGhostDirective(a.ghostDirective, b.ghostDirective)) return false;
    if (JSON.stringify(a.fallbackRoute ?? null) !== JSON.stringify(b.fallbackRoute ?? null)) {
      return false;
    }
    if (
      Boolean(a.automationOrigin) !== Boolean(b.automationOrigin) ||
      a.automationOrigin?.scheduleId !== b.automationOrigin?.scheduleId ||
      a.automationOrigin?.scheduleName !== b.automationOrigin?.scheduleName
    ) {
      return false;
    }
    if (!sameTranscriptImages(a.images, b.images)) return false;
    const filesA = a.files ?? [];
    const filesB = b.files ?? [];
    if (filesA.length !== filesB.length) return false;
    for (let i = 0; i < filesA.length; i += 1) {
      const fa = filesA[i]!;
      const fb = filesB[i]!;
      if (
        fa.path !== fb.path ||
        fa.name !== fb.name ||
        fa.size !== fb.size ||
        fa.sha256 !== fb.sha256
      ) {
        return false;
      }
    }
    return true;
  }
  if (a.kind === 'activity' && b.kind === 'activity') {
    if (
      a.running !== b.running ||
      a.hasRunningTools !== b.hasRunningTools ||
      a.startedAtMs !== b.startedAtMs ||
      a.durationMs !== b.durationMs ||
      a.deferredWork?.key !== b.deferredWork?.key ||
      a.deferredWork?.summary.revision !== b.deferredWork?.summary.revision ||
      a.deferredWork?.summary.contentRevision !== b.deferredWork?.summary.contentRevision ||
      a.deferredWork?.summary.toolCount !== b.deferredWork?.summary.toolCount ||
      a.deferredWork?.summary.hasRunningTools !== b.deferredWork?.summary.hasRunningTools ||
      a.deferredWork?.summary.preview?.revision !== b.deferredWork?.summary.preview?.revision ||
      a.deferredWork?.summary.preview?.contentRevision !== b.deferredWork?.summary.preview?.contentRevision ||
      pluginNamesSignature(a.deferredWork?.pluginNames) !==
        pluginNamesSignature(b.deferredWork?.pluginNames) ||
      a.steps.length !== b.steps.length
    ) {
      return false;
    }
    for (let i = 0; i < a.steps.length; i += 1) {
      const sa = a.steps[i]!;
      const sb = b.steps[i]!;
      if (
        sa.id !== sb.id ||
        sa.category !== sb.category ||
        sa.verb !== sb.verb ||
        sa.verbKey !== sb.verbKey ||
        sa.target !== sb.target ||
        sa.monoTarget !== sb.monoTarget ||
        sa.filePath !== sb.filePath ||
        sa.toolUseId !== sb.toolUseId ||
        sa.running !== sb.running ||
        sa.inputText !== sb.inputText ||
        !sameToolStepInput(sa.toolInput, sb.toolInput) ||
        sa.outputText !== sb.outputText ||
        sa.isError !== sb.isError ||
        sa.backgroundFailure?.exitCode !== sb.backgroundFailure?.exitCode ||
        sa.ghostCardIds?.join('\0') !== sb.ghostCardIds?.join('\0')
      ) {
        return false;
      }
    }
    if (a.replyMediaUrls?.join('\0') !== b.replyMediaUrls?.join('\0')) return false;
    const mediaA = a.media ?? [];
    const mediaB = b.media ?? [];
    if (mediaA.length !== mediaB.length) return false;
    for (let i = 0; i < mediaA.length; i += 1) {
      const ma = mediaA[i]!;
      const mb = mediaB[i]!;
      if (ma.kind !== mb.kind || ma.url !== mb.url || ma.name !== mb.name || ma.ghostCardId !== mb.ghostCardId || ma.toolUseId !== mb.toolUseId) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function ScheduledAutomationRow({
  itemKey,
  clientId,
  label,
  title,
  text,
  fallbackNotice,
  attachments,
  actionBar,
  openLabel,
  onOpenAutomation,
}: {
  itemKey: string;
  clientId?: string;
  label: string;
  title: string;
  text: string;
  fallbackNotice: ReactNode;
  attachments: ReactNode;
  actionBar: ReactNode;
  openLabel: string;
  onOpenAutomation?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const railRef = useRef<HTMLDivElement>(null);
  const hasText = Boolean(text.trim());
  const canExpand = hasText || Boolean(actionBar);
  const hasExtras = Boolean(fallbackNotice || attachments);

  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    if (expanded) {
      rail.removeAttribute('hidden');
    } else {
      rail.setAttribute('hidden', 'until-found');
    }
  }, [expanded, hasText]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const onBeforeMatch = () => setExpanded(true);
    rail.addEventListener('beforematch', onBeforeMatch);
    return () => rail.removeEventListener('beforematch', onBeforeMatch);
  }, [hasText]);

  return (
    <div
      className="nara-msg-automation"
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
      data-message-origin="scheduler"
      data-automation-summary={!expanded && !hasExtras ? '' : undefined}
    >
      <div className="nara-msg-automation-head">
        {canExpand ? (
          <button
            type="button"
            className="nara-msg-automation-toggle"
            aria-expanded={expanded}
            aria-controls={hasText ? bodyId : undefined}
            title={title}
            onClick={() => setExpanded((value) => !value)}
          >
            <Clock size={12} strokeWidth={1.85} className="nara-msg-automation-icon" aria-hidden="true" />
            <span className="nara-msg-automation-label">{label}</span>
            <ChevronRight
              size={12}
              strokeWidth={1.9}
              className={`nara-msg-automation-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="nara-msg-automation-toggle is-static" title={title}>
            <Clock size={12} strokeWidth={1.85} className="nara-msg-automation-icon" aria-hidden="true" />
            <span className="nara-msg-automation-label">{label}</span>
          </span>
        )}
        {onOpenAutomation && (
          <button
            type="button"
            className="nara-msg-automation-open"
            title={openLabel}
            aria-label={openLabel}
            onClick={onOpenAutomation}
          >
            <ArrowUpRight size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
        )}
      </div>
      {hasText && (
        <div ref={railRef} id={bodyId} className="nara-msg-automation-rail" hidden={!expanded}>
          <div className="nara-msg-automation-body nara-msg-user-text">
            <UserMessageMarkdown text={text} />
          </div>
        </div>
      )}
      {hasExtras && (
        <div className="nara-msg-automation-extras">
          {fallbackNotice}
          {attachments}
        </div>
      )}
      {expanded && actionBar}
    </div>
  );
}

function AutoResumeRow({
  itemKey,
  clientId,
  pending,
  info,
}: {
  itemKey: string;
  clientId?: string;
  pending: boolean;
  info: AutoResumeCardInfo;
}) {
  const { t, tp } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const railRef = useRef<HTMLDivElement>(null);
  const details = useMemo(() => collectAutoResumeErrorDetails(info), [info]);
  const { label, accessibleLabel, showAttemptDetail, showSessionTotal } = formatAutoResumeLabel(info, pending, t);
  const hasMeta = showAttemptDetail || showSessionTotal;
  const canExpand = details.length > 0 || hasMeta;
  const icon = pending ? (
    <Spinner size={12} strokeWidth={1.9} className="nara-msg-automation-icon" />
  ) : info.outcome === 'succeeded' ? (
    <Check size={12} strokeWidth={1.9} className="nara-msg-automation-icon" aria-hidden="true" />
  ) : info.outcome === 'failed' ? (
    <X size={12} strokeWidth={1.9} className="nara-msg-automation-icon" aria-hidden="true" />
  ) : (
    <RefreshCw size={12} strokeWidth={1.85} className="nara-msg-automation-icon" aria-hidden="true" />
  );

  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    if (expanded) {
      rail.removeAttribute('hidden');
    } else {
      rail.setAttribute('hidden', 'until-found');
    }
  }, [expanded, canExpand]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const onBeforeMatch = () => setExpanded(true);
    rail.addEventListener('beforematch', onBeforeMatch);
    return () => rail.removeEventListener('beforematch', onBeforeMatch);
  }, [canExpand]);

  return (
    <div
      className="nara-msg-automation nara-msg-auto-resume"
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
      data-message-origin="auto-resume"
    >
      <div className="nara-msg-automation-head">
        {canExpand ? (
          <button
            type="button"
            className="nara-msg-automation-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            aria-label={accessibleLabel !== label ? accessibleLabel : undefined}
            title={accessibleLabel}
            onClick={() => setExpanded((value) => !value)}
          >
            {icon}
            <span
              className="nara-msg-automation-label nara-msg-auto-resume-label"
              aria-live={pending ? 'polite' : undefined}
              aria-atomic={pending ? 'true' : undefined}
            >
              {label}
            </span>
            <ChevronRight
              size={12}
              strokeWidth={1.9}
              className={`nara-msg-automation-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span
            className="nara-msg-automation-toggle is-static"
            role={pending || accessibleLabel !== label ? 'status' : undefined}
            aria-live={pending ? 'polite' : undefined}
            aria-atomic={pending ? 'true' : undefined}
            aria-label={accessibleLabel !== label ? accessibleLabel : undefined}
            title={accessibleLabel}
          >
            {icon}
            <span className="nara-msg-automation-label nara-msg-auto-resume-label">{label}</span>
          </span>
        )}
      </div>
      {canExpand && (
        <div ref={railRef} id={bodyId} className="nara-msg-automation-rail" hidden={!expanded}>
          <div className="nara-msg-auto-resume-details">
            {details.map((entry, idx) => (
              <pre key={idx} className="nara-msg-auto-resume-error">
                {linkifyBareUrls(entry, `${bodyId}-${idx}`)}
              </pre>
            ))}
            {hasMeta && (
              <div className="nara-msg-auto-resume-meta">
                {showAttemptDetail && (
                  <span>
                    {t('thread.autoResume.detailAttempt', {
                      attempt: info.attempt!,
                      total: info.maxAttempts!,
                    })}
                  </span>
                )}
                {showSessionTotal && (
                  <span>
                    {tp(
                      info.sessionTotal!,
                      'thread.autoResume.detailSessionTotalOne',
                      'thread.autoResume.detailSessionTotal',
                    )}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export const TranscriptItemRow = memo(function TranscriptItemRow({
  item,
  cacheScope,
  executorId,
  executorOnline,
  accountScope,
  workingDir,
  projectDir,
  sessionId,
  remoteHostId,
  visible,
  interactiveVisible,
  surfaceCovered = false,
  hasPendingInteraction = false,
  inFold = false,
  headless = false,
  runningToolsOnly = false,
  reveal,
  streaming = false,
  showActionBar = false,
  alwaysShowActionBar = false,
  canFork = false,
  canDelete = false,
  deleteBlocked = false,
  forking = false,
  copyLinkText,
  onFork,
  onDelete,
  onCopiedLink,
  onPreviewImage,
  onOpenFile,
  onOpenSettingsLink,
  onOpenAutomationById,
  onOpenSender,
  onToast,
  senderHome,
  startedTasks,
  canEnableOrcaTeam,
  orcaTeamActive,
  onEnableOrcaTeam,
  onLoadWorkDetails,
  workDetailsInvalidationRev,
  onChooseAnotherModel,
  switchingModel = false,
}: TranscriptItemRowProps) {
  const { locale, t } = useI18n();
  const viewerAccountId = useContext(ViewerAccountContext);
  const activityGhostCardIds = useMemo(() => {
    if (item.kind !== 'activity') return [] as string[];
    const ids = new Set<string>();
    for (const step of item.steps) {
      if (step.ghostCardIds) {
        for (const id of step.ghostCardIds) ids.add(id);
      }
    }
    if (item.media) {
      for (const m of item.media) {
        if (m.ghostCardId) ids.add(m.ghostCardId);
      }
    }
    return [...ids];
  }, [item]);
  const [activityWorkExpanded, setActivityWorkExpanded] = useState(
    () => item.kind === 'activity' && item.running,
  );
  const ghostCardRecords = useGhostCardDisplayRecords(activityGhostCardIds);
  const [inlineMediaUrls, setInlineMediaUrls] = useState<readonly string[]>([]);
  const reportInlineToFold = useContext(InlineStepMediaContext);
  const itemKey = item.key;
  const reportInlineMedia = useCallback(
    (urls: readonly string[]) => {
      if (inFold && reportInlineToFold) reportInlineToFold(itemKey, urls);
      else setInlineMediaUrls(urls);
    },
    [inFold, itemKey, reportInlineToFold],
  );
  const onReplyResized = useContext(MarkdownResizedContext);
  const onReplyResizedRef = useRef(onReplyResized);
  onReplyResizedRef.current = onReplyResized;
  const activityWrapRef = useRef<HTMLDivElement | null>(null);
  const activityHeightRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (item.kind !== 'activity' || activityGhostCardIds.length === 0) return;
    const node = activityWrapRef.current;
    if (!node) return;
    const height = node.offsetHeight;
    const prev = activityHeightRef.current;
    activityHeightRef.current = height;
    if (prev !== null && height !== prev) {
      const anchor =
        height > 0
          ? node
          : ((node.nextElementSibling ?? node.previousElementSibling) as HTMLElement | null);
      if (anchor) onReplyResizedRef.current?.(anchor, height - prev);
    }
  });
  const fileLinks = useMemo<ActivityFileLinks | undefined>(
    () =>
      onOpenFile && executorId
        ? {
            resolve: (filePath) =>
              resolveFilePreviewTarget(filePath, {
                executorId,
                executorOnline,
                workingDir,
                projectDir,
                sessionId,
                remoteHostId,
              }),
            online: executorOnline,
            open: onOpenFile,
          }
        : undefined,
    [onOpenFile, executorId, executorOnline, workingDir, projectDir, sessionId, remoteHostId],
  );
  if (item.kind === 'user') {
    const hasAttachments = Boolean(item.images?.length || item.files?.length);
    const origin = item.automationOrigin;
    const clientId = item.clientId;
    const attachments = hasAttachments ? (
      <UserMessageAttachments
        images={item.images}
        files={item.files}
        executorId={executorId}
        executorOnline={executorOnline}
        workingDir={workingDir}
        projectDir={projectDir}
        sessionId={sessionId}
        remoteHostId={remoteHostId}
        cacheScope={item.key}
        visible={visible}
        onPreviewImage={onPreviewImage}
        onPreviewFile={onOpenFile}
      />
    ) : null;
    const sender = item.sender;
    const fallbackNotice = item.fallbackRoute ? (
      <FallbackRouteNotice route={item.fallbackRoute} />
    ) : null;
    const actionBar = showActionBar ? (
      <MessageActionBar
        align={sender || origin || item.hookSource ? 'left' : 'right'}
        copyText={item.hookSource?.userText || item.text}
        copyLinkText={copyLinkText}
        createdAtMs={item.createdAtMs}
        executorOnline={executorOnline}
        deleteBlocked={deleteBlocked}
        forking={forking}
        onFork={
          canFork && clientId && onFork
            ? () => onFork(clientId, sender ? undefined : (item.hookSource?.userText || item.text) || undefined)
            : undefined
        }
        onDelete={canDelete && clientId && onDelete ? () => onDelete(clientId) : undefined}
        onCopiedLink={onCopiedLink}
        subject={{
          clientId,
          author: sender || origin || item.hookSource || item.ghostDirective ? 'other-user' : 'user',
          hasAttachments,
          queuedBatchHeadClientId: item.queuedBatchHeadClientId,
        }}
      />
    ) : null;
    if (sender) {
      return (
        <AgentMessage
          itemKey={item.key}
          clientId={clientId}
          sender={sender}
          text={item.text}
          followUpEvent={item.followUpEvent}
          mediaContext={{
            executorId: senderHome?.executorId ?? executorId,
            executorOnline: senderHome ? senderHome.executorOnline : executorOnline,
            workingDir: senderHome ? senderHome.workingDir : workingDir,
            projectDir: senderHome ? senderHome.projectDir : projectDir,
            sessionId: senderHome ? senderHome.sessionId : sessionId,
            remoteHostId: senderHome ? senderHome.remoteHostId : remoteHostId,
            visible,
            cacheScope: item.key,
            onPreviewImage,
            onPreviewFile: !senderHome || senderHome.executorId === executorId ? onOpenFile : undefined,
            onOpenSettingsLink,
          }}
          attachments={
            fallbackNotice ? (
              <>
                {fallbackNotice}
                {attachments}
              </>
            ) : (
              attachments
            )
          }
          onOpen={
            onOpenSender && sender.kind !== 'workers' && sender.sessionId
              ? () => onOpenSender(sender)
              : undefined
          }
        >
          {actionBar}
        </AgentMessage>
      );
    }
    if (origin) {
      const scheduleId = origin.scheduleId?.trim() || undefined;
      const scheduleName = origin.scheduleName?.trim() || undefined;
      const originLabel = scheduleName
        ? t('automations.thread.originNamed', { name: scheduleName })
        : t('automations.thread.originLabel');
      const originTitle = scheduleId ? `${originLabel} · ${scheduleId}` : originLabel;
      return (
        <ScheduledAutomationRow
          key={item.key}
          itemKey={item.key}
          clientId={clientId}
          label={originLabel}
          title={originTitle}
          text={item.text}
          fallbackNotice={fallbackNotice}
          attachments={attachments}
          actionBar={actionBar}
          openLabel={t('automations.action.openDetail')}
          onOpenAutomation={
            scheduleId && onOpenAutomationById
              ? () => onOpenAutomationById(executorId, scheduleId)
              : undefined
          }
        />
      );
    }
    if (item.hookSource) {
      return (
        <HookTaskCard
          itemKey={item.key}
          clientId={clientId}
          source={item.hookSource}
          text={item.text}
          fallbackNotice={fallbackNotice}
          attachments={attachments}
          actionBar={actionBar}
        />
      );
    }
    const memberName = otherMemberName(item.sharedAuthor, viewerAccountId);
    return (
      <div
        className="nara-msg-user-row"
        data-transcript-key={item.key}
        data-message-client-id={clientId}
      >
        {memberName && (
          <span className="nara-msg-member" title={memberName}>
            {memberName}
          </span>
        )}
        {fallbackNotice}
        {item.ghostDirective && <GhostSummonCard directive={item.ghostDirective} />}
        <EditableUserMessage clientId={clientId} text={item.text}>
          {(item.text || hasAttachments) && (
            <div className={`nara-msg-user-bubble ${hasAttachments ? 'has-attachments' : ''}`}>
              {attachments}
              {item.text && (
                <div className="nara-msg-user-text">
                  <UserMessageMarkdown text={item.text} />
                </div>
              )}
            </div>
          )}
          {actionBar}
        </EditableUserMessage>
      </div>
    );
  }
  if (item.kind === 'activity') {
    const visibleSteps =
      activityGhostCardIds.length > 0
        ? filterGhostCardActivitySteps(item.steps, ghostCardRecords)
        : item.steps;
    const visibleMedia =
      item.media && activityGhostCardIds.length > 0
        ? filterGhostCardToolMedia(item.media, ghostCardRecords)
        : item.media;
    const stripMedia = visibleMedia && withoutInlineStepMedia(visibleMedia, inlineMediaUrls);
    const hasVisibleActivity =
      visibleSteps.length > 0 || Boolean(item.deferredWork) || Boolean(visibleMedia && visibleMedia.length > 0);
    if (!hasVisibleActivity && activityGhostCardIds.length === 0) {
      return null;
    }
    const mediaContext = {
      executorId,
      executorOnline,
      workingDir,
      projectDir,
      sessionId,
      remoteHostId,
    };
    if (runningToolsOnly) {
      if (visibleSteps.length === 0 && !item.deferredWork) return null;
      return (
        <ActivityGroup
          steps={visibleSteps}
          running={false}
          hasRunningTools={item.hasRunningTools}
          runningToolsOnly
          visible={visible}
          deferredWork={item.deferredWork}
          onLoadWorkDetails={onLoadWorkDetails}
          detailsInvalidationRev={workDetailsInvalidationRev}
          online={executorOnline}
          refreshVisible={interactiveVisible ?? visible}
          fileLinks={fileLinks}
        />
      );
    }
    return (
      <div
        ref={activityGhostCardIds.length > 0 ? activityWrapRef : undefined}
        className={activityGhostCardIds.length > 0 ? 'nara-activity-ghost-wrap' : undefined}
        data-transcript-key={item.key}
        data-work-row={!inFold && (visibleSteps.length > 0 || Boolean(item.deferredWork)) ? '' : undefined}
        data-work-expanded={
          !inFold && (visibleSteps.length > 0 || Boolean(item.deferredWork)) && activityWorkExpanded
            ? 'true'
            : undefined
        }
      >
        {(visibleSteps.length > 0 || item.deferredWork) && (
          <ActivityGroup
            steps={visibleSteps}
            running={item.running}
            hasRunningTools={item.hasRunningTools}
            startedAtMs={item.startedAtMs}
            durationMs={item.durationMs}
            visible={visible}
            deferredWork={item.deferredWork}
            onLoadWorkDetails={onLoadWorkDetails}
            detailsInvalidationRev={workDetailsInvalidationRev}
            online={executorOnline}
            refreshVisible={interactiveVisible ?? visible}
            onWorkExpandedChange={!inFold ? setActivityWorkExpanded : undefined}
            media={visibleMedia}
            mediaScope={item.key}
            replyMediaUrls={item.replyMediaUrls}
            onInlineMediaChange={reportInlineMedia}
            renderHydratedMedia={(hydratedMedia, cacheScope) => (
              <ToolMediaStrip
                media={hydratedMedia}
                mediaContext={mediaContext}
                visible={visible}
                cacheScope={cacheScope}
                onPreviewImage={onPreviewImage}
                onPreviewFile={onOpenFile}
              />
            )}
            headless={headless}
            fileLinks={fileLinks}
            rhythmKey={workMemoryKey(makeThreadKey(executorId, sessionId ?? ''), item.key)}
            reveal={reveal}
          />
        )}
        {!inFold && stripMedia && stripMedia.length > 0 && (
          <ToolMediaStrip
            media={stripMedia}
            mediaContext={mediaContext}
            visible={visible}
            cacheScope={item.key}
            onPreviewImage={onPreviewImage}
            onPreviewFile={onOpenFile}
          />
        )}
      </div>
    );
  }
  if (item.kind === 'auto_resume') {
    return (
      <AutoResumeRow
        itemKey={item.key}
        clientId={item.clientId}
        pending={item.pending === true}
        info={item.info}
      />
    );
  }
  if (item.kind === 'error') {
    const text = localizeCodedError(item.text, t, { locale, reason: item.reason });
    if (!isTurnPermissionPolicyUnsupportedReason(item.reason) || !onChooseAnotherModel) {
      return (
        <div className="nara-msg-error" data-transcript-key={item.key}>
          {text}
        </div>
      );
    }
    return (
      <div
        className="nara-msg-error nara-transcript-error-bar has-pill-action"
        data-transcript-key={item.key}
      >
        <span className="nara-input-error-text">{text}</span>
        <span className="nara-input-error-actions">
          <button
            type="button"
            className={`nara-input-error-pill${switchingModel ? ' is-busy' : ''}`}
            disabled={switchingModel}
            onClick={onChooseAnotherModel}
          >
            <ArrowRightLeft size={12} aria-hidden="true" />
            <span>{t('thread.chooseAnotherModel')}</span>
          </button>
        </span>
      </div>
    );
  }
  if (item.kind === 'ask_user') {
    return (
      <div
        className="nara-tcard-anchor"
        data-transcript-key={item.key}
        data-message-client-id={item.answerClientId}
      >
        <TranscriptAskUserCard
          classification={item.classification}
          mediaContext={{
            executorId,
            executorOnline,
            workingDir,
            projectDir,
            sessionId,
            remoteHostId,
            visible,
            cacheScope: item.key,
            onPreviewImage,
            onPreviewFile: onOpenFile,
            onOpenSettingsLink,
          }}
          attachments={
            item.images && (
              <UserMessageAttachments
                images={item.images}
                executorId={executorId}
                executorOnline={executorOnline}
                workingDir={workingDir}
                projectDir={projectDir}
                sessionId={sessionId}
                remoteHostId={remoteHostId}
                cacheScope={item.key}
                visible={visible}
                onPreviewImage={onPreviewImage}
                onPreviewFile={onOpenFile}
              />
            )
          }
        />
      </div>
    );
  }
  if (item.kind === 'task_move') {
    return <TaskMoveDividerRow item={item} />;
  }
  if (item.kind === 'route_divider') {
    return (
      <RouteDividerRow
        itemKey={item.key}
        clientId={item.clientId}
        collapsedClientIds={item.collapsedClientIds}
        divider={item.divider}
      />
    );
  }
  if (item.kind === 'plan_review') {
    return (
      <div data-transcript-key={item.key}>
        <TranscriptPlanReviewCard
          status={item.status}
          plan={item.plan}
          planFilePath={item.planFilePath}
          feedback={item.feedback}
        />
      </div>
    );
  }
  if (item.kind === 'input_handoff_record') {
    return (
      <div
        className="nara-tcard-anchor"
        data-transcript-key={item.key}
        data-message-client-id={item.clientId}
      >
        <TranscriptInputHandoffRecordRow
          record={item.record}
          createdAtMs={item.createdAtMs}
        />
      </div>
    );
  }
  if (item.kind === 'system_card') {
    return (
      <SystemCardRow
        itemKey={item.key}
        clientId={item.clientId}
        card={item.card}
        executorId={executorId}
        executorOnline={executorOnline}
        workingDir={workingDir}
        projectDir={projectDir}
        sessionId={sessionId}
        remoteHostId={remoteHostId}
        visible={visible}
        canEnableOrcaTeam={canEnableOrcaTeam}
        orcaTeamActive={orcaTeamActive}
        onEnableOrcaTeam={onEnableOrcaTeam}
        onOpenFile={onOpenFile}
        mediaContext={{
          executorId,
          executorOnline,
          workingDir,
          projectDir,
          sessionId,
          remoteHostId,
          visible,
          cacheScope: cacheScope ?? item.key,
          onPreviewImage,
          onPreviewFile: onOpenFile,
          onOpenSettingsLink,
        }}
      />
    );
  }
  if (item.kind === 'mcp_app') {
    return (
      <div
        className="nara-tcard-anchor"
        data-transcript-key={item.key}
        data-message-client-id={item.clientId}
      >
        <McpAppCard
          app={item.app}
          executorId={executorId}
          executorOnline={executorOnline}
          sessionId={sessionId}
          clientId={item.clientId}
          visible={visible}
          surfaceCovered={surfaceCovered}
          hasPendingInteraction={hasPendingInteraction}
          onOpenSettingsLink={onOpenSettingsLink}
        />
      </div>
    );
  }
  if (item.kind === 'ghost_card') {
    return (
      <GhostToolCard
        item={item}
        executorId={executorId}
        executorOnline={executorOnline}
        sessionId={sessionId}
        accountScope={accountScope}
        visible={visible}
        interactiveVisible={interactiveVisible ?? visible}
        mediaContext={{
          executorId,
          executorOnline,
          workingDir,
          projectDir,
          sessionId,
          remoteHostId,
          visible,
          cacheScope: cacheScope ?? item.key,
          onPreviewImage,
          onPreviewFile: onOpenFile,
          onOpenSettingsLink,
        }}
        onPreviewImage={onPreviewImage}
        onToast={onToast}
      />
    );
  }
  const clientId = item.clientId;
  return (
    <div
      className={`nara-msg-assistant ${item.failedAttempt ? 'is-failed-attempt' : ''}`}
      data-transcript-key={item.key}
      data-message-client-id={clientId}
    >
      {item.failedAttempt && (
        <div className="nara-msg-failed-attempt">
          <CircleSlash size={12} aria-hidden="true" />
          <span>{t('thread.activity.verb.failedAttempt')}</span>
        </div>
      )}
      <AssistantBody
        text={item.text}
        streaming={streaming || Boolean(item.isLive)}
        messageKey={answerStateKey(item)}
        mediaContext={{
          executorId,
          executorOnline,
          workingDir,
          projectDir,
          sessionId,
          remoteHostId,
          visible,
          cacheScope: cacheScope ?? item.key,
          onPreviewImage,
          onPreviewFile: onOpenFile,
          onOpenSettingsLink,
        }}
      />
      {startedTasks && <StartedTaskLinks tasks={startedTasks} executorId={executorId} />}
      {showActionBar && (
        <MessageActionBar
          align="left"
          copyText={assistantPlainText(item.text)}
          copyLinkText={copyLinkText}
          createdAtMs={item.createdAtMs}
          usage={item.usage}
          alwaysVisible={alwaysShowActionBar}
          executorOnline={executorOnline}
          deleteBlocked={deleteBlocked}
          forking={forking}
          onFork={canFork && clientId && onFork ? () => onFork(clientId) : undefined}
          onDelete={canDelete && clientId && onDelete ? () => onDelete(clientId) : undefined}
          onCopiedLink={onCopiedLink}
          subject={{ clientId, author: 'agent' }}
        />
      )}
    </div>
  );
}, areTranscriptItemRowPropsEqual);
