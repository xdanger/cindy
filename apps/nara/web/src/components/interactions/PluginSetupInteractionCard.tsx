import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Circle,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Monitor,
  Puzzle,
} from 'lucide-react';
import {
  normalizePluginConnectionHost,
  parsePluginConnectionInput,
  parsePluginConnectionPresentation,
  parsePluginOauthAction,
  parsePluginSecretPresentation,
  type PluginConnectionPresentation,
  type PluginOauthAction,
  type PluginSecretPresentation,
} from '@cindy/device-link';
import {
  buildPluginSetupCancelDecision,
  buildRemotePluginSetupPresentation,
  remoteInteractionHandling,
  type InteractionRequestLike,
  type RemotePluginSetupErrorCode,
  type RemotePluginSetupPhase,
} from '@cindy/maker-shared/interaction';
import { api } from '../../api';
import { useI18n, type MessageKey } from '../../i18n';
import {
  openWebPluginOauthSession,
  runWebPluginAuthorization,
  type WebPluginAuthIdentity,
  type WebPluginOauthAuthorizationOffer,
} from '../../net/pluginOauthClient';
import type { InteractionRequest } from '../../types';
import { CardShell } from './CardShell';
import { isSafeImageDataUrl, type InteractionQueueMeta } from './helpers';

interface RemotePluginStepAction {
  action: PluginOauthAction;
  ghostId: string;
  stepId: string;
  title: string;
  kind: 'oauth' | 'secret' | 'connection';
  secret?: PluginSecretPresentation;
  secretPlaceholder?: string;
  connection?: PluginConnectionPresentation;
}

interface ActiveOauthPrompt extends WebPluginOauthAuthorizationOffer {
  stepId: string;
  opened: boolean;
  onConfirmOpen: () => void;
}

const PHASE_KEYS: Record<RemotePluginSetupPhase, MessageKey> = {
  pending: 'thread.interaction.plugin.phase.pending',
  action_running: 'thread.interaction.plugin.phase.action_running',
  waiting_external: 'thread.interaction.plugin.phase.waiting_external',
  verifying: 'thread.interaction.plugin.phase.verifying',
  satisfied: 'thread.interaction.plugin.phase.satisfied',
  failed: 'thread.interaction.plugin.phase.failed',
  cancelled: 'thread.interaction.plugin.phase.cancelled',
};

const ERROR_KEYS: Record<RemotePluginSetupErrorCode, MessageKey> = {
  ACTION_FAILED: 'thread.interaction.plugin.error.ACTION_FAILED',
  ACTION_STALE: 'thread.interaction.plugin.error.ACTION_STALE',
  AUTH_CANCELLED: 'thread.interaction.plugin.error.AUTH_CANCELLED',
  AUTH_FAILED: 'thread.interaction.plugin.error.AUTH_FAILED',
  AUTH_NETWORK: 'thread.interaction.plugin.error.AUTH_NETWORK',
  AUTH_SERVICE_UNAVAILABLE: 'thread.interaction.plugin.error.AUTH_SERVICE_UNAVAILABLE',
  INLINE_INVALID: 'thread.interaction.plugin.error.INLINE_INVALID',
  INLINE_UNAVAILABLE: 'thread.interaction.plugin.error.INLINE_UNAVAILABLE',
  SAVE_FAILED: 'thread.interaction.plugin.error.SAVE_FAILED',
  WINDOW_CLOSED: 'thread.interaction.plugin.error.WINDOW_CLOSED',
  TARGET_UNAVAILABLE: 'thread.interaction.plugin.error.TARGET_UNAVAILABLE',
  ASSESSMENT_FAILED: 'thread.interaction.plugin.error.ASSESSMENT_FAILED',
  TIMEOUT: 'thread.interaction.plugin.error.TIMEOUT',
};

const RUNNING_PHASES = new Set<RemotePluginSetupPhase>([
  'action_running',
  'waiting_external',
  'verifying',
]);

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function extractRemotePluginSetupState(req: InteractionRequest): {
  actions: RemotePluginStepAction[];
  remoteCapableStepIds: ReadonlySet<string>;
} {
  const ghost = asRecord(req.ghost);
  const remoteCapableStepIds = new Set<string>();
  if (
    req.kind !== 'plugin_setup' ||
    req.terminal === true ||
    typeof ghost.id !== 'string' ||
    typeof ghost.name !== 'string' ||
    !Array.isArray(req.steps)
  ) {
    return { actions: [], remoteCapableStepIds };
  }
  const out: RemotePluginStepAction[] = [];
  req.steps.forEach((rawStep, index) => {
    const step = asRecord(rawStep);
    const rawAction = asRecord(step.action);
    const parsedAction = parsePluginOauthAction({
      requestId: req.requestId,
      expectedRevision: req.revision,
      actionId: rawAction.id,
    });
    if (
      !parsedAction ||
      typeof step.title !== 'string' ||
      typeof step.description !== 'string'
    ) {
      return;
    }
    const stepId =
      typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `step-${index}`;
    const startable = step.phase === 'pending' || step.phase === 'failed';
    const base = {
      action: parsedAction,
      ghostId: ghost.id as string,
      stepId,
      title: step.title,
    };
    try {
      if (rawAction.kind === 'oauth_connect' && req.remoteOauth === true) {
        remoteCapableStepIds.add(stepId);
        if (startable) out.push({ ...base, kind: 'oauth' });
        return;
      }
      if (rawAction.kind === 'inline_form' && req.remoteSecret === true) {
        const fields = asRecord(rawAction.form).fields;
        if (!Array.isArray(fields) || fields.length !== 1) return;
        const field = asRecord(fields[0]);
        const secret = parsePluginSecretPresentation({
          ghostName: ghost.name,
          title: step.title,
          description: step.description,
          intro: req.intro ?? '',
          fieldLabel: field.label,
          fieldDescription: field.description ?? '',
          maxLength: field.maxLength,
        });
        remoteCapableStepIds.add(stepId);
        if (startable) {
          const secretPlaceholder =
            typeof field.placeholder === 'string' && field.placeholder.trim()
              ? field.placeholder.trim()
              : undefined;
          out.push({ ...base, kind: 'secret', secret, secretPlaceholder });
        }
        return;
      }
      if (
        rawAction.kind === 'manage_connection' &&
        req.remoteConnection === true &&
        parsedAction.actionId.startsWith('manage_connection:connection:')
      ) {
        const connection = parsePluginConnectionPresentation({
          ghostName: ghost.name,
          title: step.title,
          description: step.description,
          intro: req.intro ?? '',
          connectionKey: parsedAction.actionId.slice('manage_connection:connection:'.length),
        });
        remoteCapableStepIds.add(stepId);
        if (startable) out.push({ ...base, kind: 'connection', connection });
      }
    } catch {
      return;
    }
  });
  return { actions: out, remoteCapableStepIds };
}

export function extractRemotePluginSetupActions(req: InteractionRequest): RemotePluginStepAction[] {
  return extractRemotePluginSetupState(req).actions;
}

function openExternalSafely(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (win) win.opener = null;
    return true;
  } catch {
    return false;
  }
}

function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}

function CountdownBadge({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mm = Math.floor(seconds / 60);
  const ss = String(seconds % 60).padStart(2, '0');
  return <span className="nara-icard-step-counter">{mm}:{ss}</span>;
}

export function PluginSetupInteractionCard({
  req,
  executorId,
  executorOnline = true,
  active = true,
  authIdentity,
  pluginOauthInvoke,
  onOpenRemoteDesktop,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  executorId?: string;
  executorOnline?: boolean;
  active?: boolean;
  authIdentity?: WebPluginAuthIdentity | null;
  pluginOauthInvoke?: (deviceId: string, raw: unknown) => Promise<unknown>;
  onOpenRemoteDesktop?: () => void;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const fieldPrefix = useId();
  const sharedReq = req as unknown as InteractionRequestLike;
  const presentation = useMemo(() => buildRemotePluginSetupPresentation(sharedReq), [sharedReq]);
  const { actions: remoteActions, remoteCapableStepIds } = useMemo(
    () => extractRemotePluginSetupState(req),
    [req],
  );
  const remoteActionByStepId = useMemo(
    () => new Map(remoteActions.map((item) => [item.stepId, item])),
    [remoteActions],
  );
  const cancelDecision = useMemo(
    () =>
      remoteInteractionHandling({ request: sharedReq }) === 'cancel-only'
        ? buildPluginSetupCancelDecision(sharedReq)
        : null,
    [sharedReq],
  );

  const invokeChannel = pluginOauthInvoke ?? api.pluginOauthRequest;
  const opGenRef = useRef(0);
  const aliveRef = useRef(true);
  const onlineRef = useRef(executorOnline);
  const authRef = useRef(authIdentity);
  onlineRef.current = executorOnline;
  authRef.current = authIdentity;

  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      setDocVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);
  const surfaceVisible = active && docVisible;
  const surfaceVisibleRef = useRef(surfaceVisible);
  surfaceVisibleRef.current = surfaceVisible;
  const resumePollWaiterRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (surfaceVisible && resumePollWaiterRef.current) {
      const wake = resumePollWaiterRef.current;
      resumePollWaiterRef.current = null;
      wake();
    }
  }, [surfaceVisible]);

  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [hostValues, setHostValues] = useState<Record<string, string>>({});
  const [tokenValues, setTokenValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [validationError, setValidationError] = useState<Record<string, string>>({});
  const [runningStepId, setRunningStepId] = useState<string | null>(null);
  const [activeOauth, setActiveOauth] = useState<ActiveOauthPrompt | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [loopbackFallbackActionId, setLoopbackFallbackActionId] = useState<string | null>(null);
  const runningRef = useRef(false);

  const activeLoopbackActionId = useMemo(() => {
    if (presentation.terminal || !loopbackFallbackActionId || !Array.isArray(req.steps)) {
      return null;
    }
    const stillPending = req.steps.some((rawStep) => {
      const step = asRecord(rawStep);
      return (
        asRecord(step.action).id === loopbackFallbackActionId && step.phase !== 'satisfied'
      );
    });
    return stillPending ? loopbackFallbackActionId : null;
  }, [loopbackFallbackActionId, presentation.terminal, req.steps]);
  const loopbackFallback = activeLoopbackActionId !== null;

  const oauthOpenRejectRef = useRef<((err: Error) => void) | null>(null);
  const oauthExpiryTimerRef = useRef<number | null>(null);

  const clearOauthExpiryTimer = useCallback(() => {
    if (oauthExpiryTimerRef.current !== null) {
      window.clearTimeout(oauthExpiryTimerRef.current);
      oauthExpiryTimerRef.current = null;
    }
  }, []);

  const cancelLocalAction = useCallback(() => {
    opGenRef.current += 1;
    runningRef.current = false;
    clearOauthExpiryTimer();
    if (resumePollWaiterRef.current) {
      const wake = resumePollWaiterRef.current;
      resumePollWaiterRef.current = null;
      wake();
    }
    if (oauthOpenRejectRef.current) {
      oauthOpenRejectRef.current(new Error('OAUTH_CANCELLED'));
      oauthOpenRejectRef.current = null;
    }
    setActiveOauth(null);
    setRunningStepId(null);
  }, [clearOauthExpiryTimer]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      cancelLocalAction();
    };
  }, [cancelLocalAction]);

  useEffect(() => {
    cancelLocalAction();
    setSecretValues({});
    setHostValues({});
    setTokenValues({});
    setRevealed({});
    setValidationError({});
    setLocalError(null);
    setLoopbackFallbackActionId(null);
    setCopiedCode(false);
  }, [cancelLocalAction, req.requestId]);

  useEffect(() => {
    if (req.terminal === true) {
      cancelLocalAction();
      setLoopbackFallbackActionId(null);
      return;
    }
    if (!runningRef.current) {
      setValidationError({});
      if (activeLoopbackActionId === null) {
        setLoopbackFallbackActionId(null);
        setLocalError(null);
      }
    }
  }, [activeLoopbackActionId, cancelLocalAction, req.revision, req.terminal]);

  useEffect(() => {
    if (!executorOnline && runningStepId) {
      cancelLocalAction();
      setLocalError(t('thread.interaction.plugin.error.offline'));
    }
  }, [cancelLocalAction, executorOnline, runningStepId, t]);

  const canRunRemote = Boolean(executorId && authIdentity && executorOnline);
  const hasRemoteSteps = remoteCapableStepIds.size > 0;
  const allSteps = presentation.groups.flatMap((group) => group.steps);
  const hasDesktopOnlySteps =
    !presentation.terminal &&
    allSteps.some(
      (step) => step.phase !== 'satisfied' && !remoteCapableStepIds.has(step.id),
    );
  const hasHostRunningStep =
    !presentation.terminal &&
    allSteps.some((step) => step.phase !== null && RUNNING_PHASES.has(step.phase));
  const cardBusy = submitting || runningStepId !== null || hasHostRunningStep;

  const runRemoteStep = async (stepAction: RemotePluginStepAction) => {
    const targetDeviceId = executorId?.trim();
    const identity = authRef.current;
    if (!targetDeviceId || !identity || !onlineRef.current || presentation.terminal) {
      setLocalError(
        onlineRef.current
          ? t('thread.interaction.plugin.error.actionFailed')
          : t('thread.interaction.plugin.error.offline'),
      );
      return;
    }

    let secretInput: string | undefined;
    let connectionInput: { host: string; token: string } | undefined;

    if (stepAction.kind === 'secret' && stepAction.secret) {
      const raw = secretValues[stepAction.stepId] ?? '';
      if (!raw.trim()) {
        setValidationError((prev) => ({
          ...prev,
          [stepAction.stepId]: t('thread.interaction.plugin.form.required', {
            label: stepAction.secret!.fieldLabel,
          }),
        }));
        return;
      }
      if (raw.length > stepAction.secret.maxLength) {
        setValidationError((prev) => ({
          ...prev,
          [stepAction.stepId]: t('thread.interaction.plugin.form.tooLong', {
            maxLength: stepAction.secret!.maxLength,
          }),
        }));
        return;
      }
      secretInput = raw;
    }

    if (stepAction.kind === 'connection') {
      const rawHost = hostValues[stepAction.stepId] ?? '';
      const rawToken = tokenValues[stepAction.stepId] ?? '';
      try {
        normalizePluginConnectionHost(rawHost);
      } catch {
        setValidationError((prev) => ({
          ...prev,
          [stepAction.stepId]: t('thread.interaction.plugin.connection.hostInvalid'),
        }));
        return;
      }
      try {
        connectionInput = parsePluginConnectionInput({ host: rawHost, token: rawToken });
      } catch {
        setValidationError((prev) => ({
          ...prev,
          [stepAction.stepId]: t('thread.interaction.plugin.connection.tokenInvalid'),
        }));
        return;
      }
    }

    cancelLocalAction();
    const generation = ++opGenRef.current;
    runningRef.current = true;
    const expectedScope = `${identity.region}:${identity.userId}:${identity.deviceId}`;
    setValidationError((prev) => {
      const next = { ...prev };
      delete next[stepAction.stepId];
      return next;
    });
    setLocalError(null);
    setLoopbackFallbackActionId((prev) =>
      prev === stepAction.action.actionId ? null : prev,
    );
    setRunningStepId(stepAction.stepId);

    const assertCurrent = () => {
      const cur = authRef.current;
      if (
        !aliveRef.current ||
        generation !== opGenRef.current ||
        !onlineRef.current ||
        !cur ||
        `${cur.region}:${cur.userId}:${cur.deviceId}` !== expectedScope
      ) {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
    };

    const invoke = (raw: unknown, cleanup = false) => {
      if (!cleanup) assertCurrent();
      return invokeChannel(targetDeviceId, raw);
    };

    let session: Awaited<ReturnType<typeof openWebPluginOauthSession>> | undefined;
    try {
      session = await openWebPluginOauthSession({
        deviceId: targetDeviceId,
        authIdentity: identity,
        ghostId: stepAction.ghostId,
        action: stepAction.action,
        invoke,
        assertCurrent,
      });
      await runWebPluginAuthorization({
        invoke: session.request,
        action: stepAction.action,
        kind: stepAction.kind,
        secretPresentation: stepAction.secret,
        connectionPresentation: stepAction.connection,
        ...(secretInput !== undefined ? { inputSecret: secretInput } : {}),
        ...(connectionInput !== undefined ? { inputConnection: connectionInput } : {}),
        clearInput: () => {
          if (!aliveRef.current || generation !== opGenRef.current) return;
          setSecretValues((prev) => {
            const next = { ...prev };
            delete next[stepAction.stepId];
            return next;
          });
          setHostValues((prev) => {
            const next = { ...prev };
            delete next[stepAction.stepId];
            return next;
          });
          setTokenValues((prev) => {
            const next = { ...prev };
            delete next[stepAction.stepId];
            return next;
          });
        },
        assertCurrent,
        ...(stepAction.kind === 'oauth'
          ? {
              pause: async () => {
                assertCurrent();
                if (!surfaceVisibleRef.current) {
                  await new Promise<void>((resolve) => {
                    resumePollWaiterRef.current = resolve;
                  });
                  assertCurrent();
                  return;
                }
                await new Promise<void>((resolve) => {
                  const wake = () => {
                    window.clearTimeout(timer);
                    if (resumePollWaiterRef.current === wake) resumePollWaiterRef.current = null;
                    resolve();
                  };
                  const timer = window.setTimeout(() => {
                    if (resumePollWaiterRef.current === wake) resumePollWaiterRef.current = null;
                    resolve();
                  }, 500);
                  resumePollWaiterRef.current = wake;
                });
                assertCurrent();
                if (!surfaceVisibleRef.current) {
                  await new Promise<void>((resolve) => {
                    resumePollWaiterRef.current = resolve;
                  });
                  assertCurrent();
                }
              },
            }
          : {}),
        onAuthorizationOffer: async (offer) => {
          assertCurrent();
          await new Promise<void>((resolve, reject) => {
            clearOauthExpiryTimer();
            const remainingMs = offer.expiresAt - Date.now();
            if (remainingMs <= 0) {
              reject(new Error('OAUTH_EXPIRED'));
              return;
            }
            oauthOpenRejectRef.current = reject;
            oauthExpiryTimerRef.current = window.setTimeout(() => {
              oauthExpiryTimerRef.current = null;
              if (oauthOpenRejectRef.current === reject) {
                oauthOpenRejectRef.current = null;
                reject(new Error('OAUTH_EXPIRED'));
              }
            }, remainingMs);
            setActiveOauth({
              ...offer,
              stepId: stepAction.stepId,
              opened: false,
              onConfirmOpen: () => {
                clearOauthExpiryTimer();
                oauthOpenRejectRef.current = null;
                openExternalSafely(offer.url);
                setActiveOauth((cur) => (cur ? { ...cur, opened: true } : cur));
                resolve();
              },
            });
          });
          assertCurrent();
        },
      });
    } catch (err) {
      if (!aliveRef.current || generation !== opGenRef.current) return;
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'OAUTH_CANCELLED') return;
      if (msg === 'OAUTH_EXPIRED') {
        setLocalError(t('thread.interaction.plugin.error.TIMEOUT'));
      } else if (msg === 'PLUGIN_AUTHORIZATION_IDENTITY_CHANGED') {
        setLocalError(t('thread.interaction.plugin.error.identityChanged'));
      } else if (msg === 'PLUGIN_OAUTH_COMPUTER_CALLBACK') {
        setLoopbackFallbackActionId(stepAction.action.actionId);
        setLocalError(t('thread.interaction.plugin.error.computerCallback'));
      } else if (!onlineRef.current) {
        setLocalError(t('thread.interaction.plugin.error.offline'));
      } else {
        setLocalError(t('thread.interaction.plugin.error.actionFailed'));
      }
    } finally {
      session?.dispose();
      if (generation === opGenRef.current) {
        clearOauthExpiryTimer();
        oauthOpenRejectRef.current = null;
        runningRef.current = false;
        if (aliveRef.current) {
          setRunningStepId(null);
          setActiveOauth(null);
        }
      }
    }
  };

  const title = presentation.ghostName
    ? t('thread.interaction.pluginSetupTitle', { name: presentation.ghostName })
    : t('thread.interaction.pluginSetupFallbackTitle');

  const headerIcon = isSafeImageDataUrl(presentation.iconDataUrl ?? undefined) ? (
    <img src={presentation.iconDataUrl!} alt="" className="nara-icard-plugin-icon" />
  ) : (
    <Puzzle size={14} />
  );

  const badge =
    presentation.terminal
      ? undefined
      : hasRemoteSteps && presentation.stepCount > 1
        ? `${presentation.satisfiedCount}/${presentation.stepCount}`
        : hasRemoteSteps
          ? undefined
          : t('thread.interaction.desktopOnlyBadge');

  const combinedError = localError || error;

  return (
    <CardShell
      tone={hasRemoteSteps || presentation.terminal ? 'neutral' : 'desktop'}
      icon={headerIcon}
      title={title}
      badge={badge}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={cardBusy}
      error={combinedError}
      footer={
        !presentation.terminal && (cancelDecision || (onOpenRemoteDesktop && (hasDesktopOnlySteps || loopbackFallback))) ? (
          <>
            {onOpenRemoteDesktop && (hasDesktopOnlySteps || loopbackFallback) ? (
              <button
                type="button"
                className="nara-icard-quiet-link"
                disabled={submitting || !executorOnline}
                onClick={onOpenRemoteDesktop}
              >
                <Monitor size={12} aria-hidden="true" />
                <span>{t('thread.interaction.plugin.openRemoteDesktop')}</span>
              </button>
            ) : (
              <span />
            )}
            <div className="nara-icard-footer-actions">
              {cancelDecision && (
                <button
                  type="button"
                  className="nara-icard-btn is-secondary"
                  disabled={submitting}
                  onClick={() => {
                    cancelLocalAction();
                    void onSubmit(cancelDecision);
                  }}
                >
                  {submitting && <span className="nara-icard-breathe-dot" aria-hidden="true" />}
                  <span>{t('thread.interaction.cancelRequest')}</span>
                </button>
              )}
            </div>
          </>
        ) : undefined
      }
    >
      {(presentation.intro || (!hasRemoteSteps && !presentation.terminal)) && (
        <p className="nara-icard-desc">
          {presentation.intro || t('thread.interaction.pluginSetupHint')}
        </p>
      )}

      {presentation.groups.length > 0 && (
        <div className="nara-icard-steps">
          {presentation.groups.map((group) => (
            <div key={group.id} className="nara-icard-step-group">
              {group.anyOf && !presentation.terminal && (
                <span className="nara-icard-hint">{t('thread.interaction.plugin.chooseOne')}</span>
              )}
              {group.steps.map((step) => {
                const done = step.phase === 'satisfied';
                const running =
                  runningStepId === step.id ||
                  (step.phase !== null && RUNNING_PHASES.has(step.phase));
                const failed = step.phase === 'failed';
                const remoteAction = remoteActionByStepId.get(step.id);
                const stepErrorText = step.errorCode ? t(ERROR_KEYS[step.errorCode]) : null;
                const phaseText = step.phase ? t(PHASE_KEYS[step.phase]) : null;
                const fieldErr = validationError[step.id];
                const stepOauth = activeOauth?.stepId === step.id ? activeOauth : null;

                return (
                  <div
                    key={step.id}
                    className={`nara-icard-step-card ${done ? 'is-done' : ''} ${failed ? 'is-failed' : ''}`}
                  >
                    <div className="nara-icard-step">
                      <span className="nara-icard-step-icon" aria-hidden="true">
                        {done ? (
                          <Check size={12} />
                        ) : running ? (
                          <span className="nara-icard-live-dot" />
                        ) : failed ? (
                          <AlertCircle size={12} />
                        ) : (
                          <Circle size={10} />
                        )}
                      </span>
                      <span className="nara-icard-step-title">{step.title}</span>
                      {phaseText && <span className="nara-icard-step-phase">{phaseText}</span>}
                    </div>

                    {step.description && !presentation.terminal && (
                      <p className="nara-icard-step-desc">{step.description}</p>
                    )}

                    {stepErrorText && (
                      <p className="nara-icard-field-error" role="alert">
                        {stepErrorText}
                      </p>
                    )}

                    {!presentation.terminal && !done && remoteAction?.kind === 'secret' && remoteAction.secret && (
                      <form
                        className="nara-icard-step-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void runRemoteStep(remoteAction);
                        }}
                      >
                        <label
                          htmlFor={`${fieldPrefix}-secret-${step.id}`}
                          className="nara-icard-label"
                        >
                          {remoteAction.secret.fieldLabel}
                        </label>
                        <div className="nara-icard-inline-row">
                          <div className="nara-icard-input-wrap">
                            <input
                              id={`${fieldPrefix}-secret-${step.id}`}
                              type={revealed[step.id] ? 'text' : 'password'}
                              autoComplete="new-password"
                              spellCheck={false}
                              className={`nara-icard-input ${fieldErr ? 'is-invalid' : ''}`}
                              value={secretValues[step.id] ?? ''}
                              maxLength={remoteAction.secret.maxLength}
                              disabled={cardBusy || !canRunRemote}
                              placeholder={
                                remoteAction.secretPlaceholder ||
                                remoteAction.secret.fieldLabel
                              }
                              onChange={(e) => {
                                const val = e.target.value;
                                setSecretValues((prev) => ({ ...prev, [step.id]: val }));
                              }}
                            />
                            <button
                              type="button"
                              className="nara-icard-input-eye"
                              disabled={cardBusy || !canRunRemote}
                              aria-pressed={revealed[step.id] === true}
                              aria-label={t(
                                revealed[step.id]
                                  ? 'thread.interaction.handoff.hidePassword'
                                  : 'thread.interaction.handoff.showPassword',
                              )}
                              title={t(
                                revealed[step.id]
                                  ? 'thread.interaction.handoff.hidePassword'
                                  : 'thread.interaction.handoff.showPassword',
                              )}
                              onClick={() =>
                                setRevealed((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                              }
                            >
                              {revealed[step.id] ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          </div>
                          <button
                            type="submit"
                            className="nara-icard-btn is-primary"
                            disabled={
                              cardBusy ||
                              !canRunRemote ||
                              !(secretValues[step.id] ?? '').trim()
                            }
                          >
                            {runningStepId === step.id && (
                              <span className="nara-icard-breathe-dot is-on-cta" aria-hidden="true" />
                            )}
                            <span>{t('thread.interaction.plugin.save')}</span>
                          </button>
                        </div>
                        {remoteAction.secret.fieldDescription && !fieldErr && (
                          <span className="nara-icard-hint">
                            {remoteAction.secret.fieldDescription}
                          </span>
                        )}
                        {fieldErr && (
                          <p className="nara-icard-field-error" role="alert">
                            {fieldErr}
                          </p>
                        )}
                      </form>
                    )}

                    {!presentation.terminal && !done && remoteAction?.kind === 'connection' && (
                      <form
                        className="nara-icard-step-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void runRemoteStep(remoteAction);
                        }}
                      >
                        <div className="nara-icard-field">
                          <label
                            htmlFor={`${fieldPrefix}-host-${step.id}`}
                            className="nara-icard-label"
                          >
                            {t('thread.interaction.plugin.connection.hostLabel')}
                          </label>
                          <input
                            id={`${fieldPrefix}-host-${step.id}`}
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            className="nara-icard-input"
                            maxLength={512}
                            value={hostValues[step.id] ?? ''}
                            placeholder={t('thread.interaction.plugin.connection.hostPlaceholder')}
                            disabled={cardBusy || !canRunRemote}
                            onChange={(e) => {
                              const val = e.target.value;
                              setHostValues((prev) => ({ ...prev, [step.id]: val }));
                            }}
                          />
                        </div>
                        <div className="nara-icard-field">
                          <label
                            htmlFor={`${fieldPrefix}-token-${step.id}`}
                            className="nara-icard-label"
                          >
                            {t('thread.interaction.plugin.connection.tokenLabel')}
                          </label>
                          <div className="nara-icard-input-wrap">
                            <input
                              id={`${fieldPrefix}-token-${step.id}`}
                              type={revealed[step.id] ? 'text' : 'password'}
                              autoComplete="new-password"
                              spellCheck={false}
                              className="nara-icard-input"
                              maxLength={4096}
                              value={tokenValues[step.id] ?? ''}
                              disabled={cardBusy || !canRunRemote}
                              onChange={(e) => {
                                const val = e.target.value;
                                setTokenValues((prev) => ({ ...prev, [step.id]: val }));
                              }}
                            />
                            <button
                              type="button"
                              className="nara-icard-input-eye"
                              disabled={cardBusy || !canRunRemote}
                              aria-pressed={revealed[step.id] === true}
                              aria-label={t(
                                revealed[step.id]
                                  ? 'thread.interaction.handoff.hidePassword'
                                  : 'thread.interaction.handoff.showPassword',
                              )}
                              title={t(
                                revealed[step.id]
                                  ? 'thread.interaction.handoff.hidePassword'
                                  : 'thread.interaction.handoff.showPassword',
                              )}
                              onClick={() =>
                                setRevealed((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                              }
                            >
                              {revealed[step.id] ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          </div>
                        </div>
                        {fieldErr && (
                          <p className="nara-icard-field-error" role="alert">
                            {fieldErr}
                          </p>
                        )}
                        <div className="nara-icard-inline-row">
                          <button
                            type="submit"
                            className="nara-icard-btn is-primary"
                            disabled={
                              cardBusy ||
                              !canRunRemote ||
                              !(hostValues[step.id] ?? '').trim() ||
                              !(tokenValues[step.id] ?? '').trim()
                            }
                          >
                            {runningStepId === step.id && (
                              <span className="nara-icard-breathe-dot is-on-cta" aria-hidden="true" />
                            )}
                            <span>{t('thread.interaction.plugin.save')}</span>
                          </button>
                        </div>
                      </form>
                    )}

                    {!presentation.terminal && !done && (stepOauth !== null || remoteAction?.kind === 'oauth') && (
                      <div className="nara-icard-step-form">
                        {stepOauth ? (
                          <div className="nara-icard-code-box">
                            <div className="nara-icard-code-header">
                              <span className="nara-icard-hint">
                                {stepOauth.userCode
                                  ? t('thread.interaction.plugin.oauth.codeHint', {
                                      host: stepOauth.verificationHost,
                                    })
                                  : stepOauth.verificationHost}
                              </span>
                              <CountdownBadge expiresAt={stepOauth.expiresAt} />
                            </div>
                            {stepOauth.userCode && (
                              <div className="nara-icard-code-row">
                                <code className="nara-icard-device-code">{stepOauth.userCode}</code>
                                <button
                                  type="button"
                                  className="nara-icard-icon-btn"
                                  title={
                                    copiedCode
                                      ? t('thread.interaction.handoff.copied')
                                      : t('thread.interaction.plugin.oauth.copyCode')
                                  }
                                  aria-label={t('thread.interaction.plugin.oauth.copyCode')}
                                  onClick={() => {
                                    void copyText(stepOauth.userCode!).then((ok) => {
                                      if (ok) {
                                        setCopiedCode(true);
                                        setTimeout(() => setCopiedCode(false), 1600);
                                      }
                                    });
                                  }}
                                >
                                  {copiedCode ? <Check size={13} /> : <Copy size={13} />}
                                </button>
                              </div>
                            )}
                            <div className="nara-icard-inline-row">
                              {!stepOauth.opened ? (
                                <button
                                  type="button"
                                  className="nara-icard-btn is-primary"
                                  onClick={stepOauth.onConfirmOpen}
                                >
                                  <ExternalLink size={12} aria-hidden="true" />
                                  <span>{t('thread.interaction.plugin.oauth.openPage')}</span>
                                </button>
                              ) : (
                                <>
                                  <span className="nara-icard-status-row">
                                    <span className="nara-icard-live-dot" aria-hidden="true" />
                                    <span className="nara-icard-hint">
                                      {t('thread.interaction.plugin.oauth.waiting')}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    className="nara-icard-btn is-secondary"
                                    onClick={() => openExternalSafely(stepOauth.url)}
                                  >
                                    <ExternalLink size={12} aria-hidden="true" />
                                    <span>{t('thread.interaction.plugin.oauth.reopen')}</span>
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        ) : remoteAction?.kind === 'oauth' ? (
                          <div className="nara-icard-inline-row">
                            <button
                              type="button"
                              className="nara-icard-btn is-primary"
                              disabled={cardBusy || !canRunRemote}
                              onClick={() => void runRemoteStep(remoteAction)}
                            >
                              {runningStepId === step.id && (
                                <span className="nara-icard-breathe-dot is-on-cta" aria-hidden="true" />
                              )}
                              <span>
                                {failed
                                  ? t('thread.interaction.plugin.retry')
                                  : t('thread.interaction.plugin.oauth.connect')}
                              </span>
                            </button>
                          </div>
                        ) : null}
                      </div>
                    )}

                    {!presentation.terminal &&
                      !done &&
                      !remoteCapableStepIds.has(step.id) &&
                      !stepOauth &&
                      step.actionKind && (
                      <p className="nara-icard-hint">
                        {t('thread.interaction.plugin.desktopStepHint')}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </CardShell>
  );
}
