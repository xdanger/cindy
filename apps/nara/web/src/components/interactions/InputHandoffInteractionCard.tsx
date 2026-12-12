import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import {
  AlertTriangle,
  AppWindow,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Image as ImageIcon,
  Lock,
  Monitor,
  QrCode,
  RefreshCw,
  SquareTerminal,
} from 'lucide-react';
import {
  INPUT_HANDOFF_ACTION_ID,
  INPUT_HANDOFF_GHOST_ID,
  INPUT_HANDOFF_PICTURE_TEXT_ID,
  INPUT_HANDOFF_TOTAL_VALUE_MAX_CHARS,
  INPUT_HANDOFF_VALUE_MAX_CHARS,
  inputHandoffHeldElsewhere,
  inputHandoffPresentation,
  inputHandoffQrLink,
  inputHandoffStepKey,
  isInputHandoffDeviceCode,
  parseInputHandoffSubmission,
  type InputHandoffAction,
  type InputHandoffControl,
  type InputHandoffFailure,
  type InputHandoffOriginWarning,
  type InputHandoffPicture,
  type InputHandoffSnapshot,
  type InputHandoffSubmission,
  type InputHandoffValues,
} from '@cindy/device-link';
import { api } from '../../api';
import { useI18n, type MessageKey } from '../../i18n';
import {
  openWebPluginOauthSession,
  runWebPluginAuthorization,
  type WebPluginAuthIdentity,
} from '../../net/pluginOauthClient';
import type { InteractionRequest } from '../../types';
import { CardShell, DesktopOnlyCard } from './CardShell';
import type { InteractionQueueMeta } from './helpers';

type HandoffTextControl = Extract<InputHandoffControl, { kind: 'text' }>;
type HandoffDecisionAction = 'done' | 'cancel' | 'stay' | 'refresh' | 'claim' | 'picture';

const VALID_PHASES = new Set([
  'reading',
  'ready',
  'working',
  'finishing',
  'succeeded',
  'cancelled',
  'failed',
  'expired',
]);

const FAILURE_KEYS: Record<InputHandoffFailure, MessageKey> = {
  permission: 'thread.interaction.handoff.failure.permission',
  target_gone: 'thread.interaction.handoff.failure.target_gone',
  unreadable: 'thread.interaction.handoff.failure.unreadable',
  action_failed: 'thread.interaction.handoff.failure.action_failed',
  timeout: 'thread.interaction.handoff.failure.timeout',
  unsupported: 'thread.interaction.handoff.failure.unsupported',
  origin_changed: 'thread.interaction.handoff.failure.origin_changed',
  picture_unavailable: 'thread.interaction.handoff.failure.picture_unavailable',
  nothing_to_fill: 'thread.interaction.handoff.failure.nothing_to_fill',
  screen_locked: 'thread.interaction.handoff.failure.screen_locked',
};

const WARNING_KEYS: Record<InputHandoffOriginWarning, MessageKey> = {
  insecure: 'thread.interaction.handoff.warning.insecure',
  'ip-address': 'thread.interaction.handoff.warning.ipAddress',
  'local-host': 'thread.interaction.handoff.warning.localHost',
  'local-file': 'thread.interaction.handoff.warning.localFile',
  punycode: 'thread.interaction.handoff.warning.punycode',
  'embedded-frame': 'thread.interaction.handoff.warning.embeddedFrame',
};

export function parseInputHandoffSnapshot(req: InteractionRequest): InputHandoffSnapshot | null {
  const source = req.source;
  if (
    req.kind !== 'input_handoff' ||
    typeof req.requestId !== 'string' ||
    !req.requestId ||
    !Number.isSafeInteger(req.revision) ||
    !VALID_PHASES.has(String(req.phase)) ||
    typeof req.purpose !== 'string' ||
    !Array.isArray(req.controls) ||
    !source ||
    typeof source.app !== 'string'
  ) {
    return null;
  }
  return req as unknown as InputHandoffSnapshot;
}

function inputHandoffPlace(source: InputHandoffSnapshot['source']): { label: string; secure: boolean } {
  const origin = source.origin;
  if (!origin) return { label: source.app, secure: false };
  if (origin.startsWith('https://') && !source.warning) {
    return { label: origin.slice('https://'.length), secure: true };
  }
  return { label: origin, secure: false };
}

function inputTypeFor(control: HandoffTextControl, revealed: boolean): string {
  if (control.contentType === 'password') return revealed ? 'text' : 'password';
  if (control.contentType === 'email') return 'email';
  if (control.contentType === 'tel') return 'tel';
  if (control.contentType === 'url') return 'url';
  if (control.contentType === 'search') return 'search';
  return 'text';
}

function autoCompleteFor(control: HandoffTextControl): string {
  switch (control.contentType) {
    case 'password':
      return 'current-password';
    case 'one-time-code':
      return 'one-time-code';
    case 'username':
      return 'username';
    case 'email':
      return 'email';
    case 'tel':
      return 'tel';
    case 'url':
      return 'url';
    default:
      return 'off';
  }
}

function inputModeFor(
  control: HandoffTextControl,
): 'numeric' | 'email' | 'tel' | 'url' | 'text' {
  switch (control.contentType) {
    case 'number':
      return 'numeric';
    case 'email':
      return 'email';
    case 'tel':
      return 'tel';
    case 'url':
      return 'url';
    default:
      return 'text';
  }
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

function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}

function FinishingCountdown({ until }: { until?: number }) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [until]);
  const seconds = until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
  return (
    <span>
      {until
        ? t('thread.interaction.handoff.phase.finishing', { count: seconds })
        : t('thread.interaction.handoff.phase.finishingNow')}
    </span>
  );
}

export function InputHandoffInteractionCard({
  req,
  executorId,
  executorOnline = true,
  active = true,
  authIdentity,
  pluginOauthInvoke,
  onOpenHandoffLiveView,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onBackgroundAction,
  onSubmit,
}: {
  req: InteractionRequest;
  executorId?: string;
  executorOnline?: boolean;
  active?: boolean;
  authIdentity?: WebPluginAuthIdentity | null;
  pluginOauthInvoke?: (deviceId: string, raw: unknown) => Promise<unknown>;
  onOpenHandoffLiveView?: (requestId: string, title?: string) => void;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onBackgroundAction?: (decision: unknown) => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const fieldIdPrefix = useId();
  const snapshot = useMemo(() => parseInputHandoffSnapshot(req), [req]);

  const invokeChannel = pluginOauthInvoke ?? api.pluginOauthRequest;
  const opGenRef = useRef(0);
  const aliveRef = useRef(true);
  const startedRef = useRef(false);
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

  const [draft, setDraft] = useState<InputHandoffValues>({});
  const [revealedFields, setRevealedFields] = useState<Record<string, boolean>>({});
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const pictureInFlightRef = useRef(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [acceptedStep, setAcceptedStep] = useState<{ key: string; revision: number } | null>(null);
  const [formOverrideFor, setFormOverrideFor] = useState<string | null>(null);
  const [openedPictureFor, setOpenedPictureFor] = useState<string | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<'code' | 'qr' | null>(null);

  const [pictureState, setPictureState] = useState<'idle' | 'loading' | 'shown' | 'sending' | 'failed'>('idle');
  const [picture, setPicture] = useState<InputHandoffPicture | null>(null);
  const [pictureTyped, setPictureTyped] = useState('');
  const [pictureRevealed, setPictureRevealed] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  const pictureResolverRef = useRef<{
    resolve: (submission: InputHandoffSubmission) => void;
    reject: (err: Error) => void;
  } | null>(null);

  const stepKey = snapshot ? inputHandoffStepKey(snapshot) : '';
  const pictureEngageKey = snapshot ? `${executorId ?? ''}:${snapshot.requestId}` : '';
  const pictureRevisionKey =
    snapshot?.picture === true ? `${executorId ?? ''}:${snapshot.requestId}:${snapshot.revision}` : '';
  const pictureRevisionKeyRef = useRef(pictureRevisionKey);
  pictureRevisionKeyRef.current = pictureRevisionKey;
  const snapshotTerminal = snapshot?.terminal === true;

  const abortInFlight = useCallback(() => {
    opGenRef.current += 1;
    sendingRef.current = false;
    pictureInFlightRef.current = false;
    if (pictureResolverRef.current) {
      pictureResolverRef.current.reject(new Error('INPUT_HANDOFF_CLOSED'));
      pictureResolverRef.current = null;
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortInFlight();
    };
  }, [abortInFlight]);

  useEffect(() => {
    abortInFlight();
    setSending(false);
    setAcceptedStep(null);
    setFormOverrideFor(null);
    setOpenedPictureFor(null);
  }, [abortInFlight, pictureEngageKey]);

  useEffect(() => {
    if (snapshotTerminal) {
      abortInFlight();
      setSending(false);
    }
  }, [abortInFlight, snapshotTerminal]);

  useEffect(() => {
    setDraft({});
    setRevealedFields({});
    setLocalError(null);
    setCopiedTarget(null);
    startedRef.current = false;
  }, [stepKey]);

  useEffect(() => {
    setPictureRevealed(false);
    if (sendingRef.current) return;
    if (pictureInFlightRef.current || pictureResolverRef.current) {
      opGenRef.current += 1;
      pictureInFlightRef.current = false;
      if (pictureResolverRef.current) {
        pictureResolverRef.current.reject(new Error('INPUT_HANDOFF_CLOSED'));
        pictureResolverRef.current = null;
      }
    }
    setPicture(null);
    setPictureTyped('');
    setPictureState('idle');
  }, [pictureRevisionKey]);

  useEffect(() => {
    if (
      !surfaceVisible &&
      !sendingRef.current &&
      (pictureInFlightRef.current || pictureResolverRef.current)
    ) {
      abortInFlight();
      setPicture(null);
      setPictureState('idle');
    }
  }, [abortInFlight, surfaceVisible]);

  const wasOfflineRef = useRef(!executorOnline);
  useEffect(() => {
    if (!executorOnline) {
      wasOfflineRef.current = true;
      abortInFlight();
      setSending(false);
      setPicture(null);
      setPictureState((prev) =>
        prev === 'loading' || prev === 'shown' || prev === 'sending' ? 'failed' : prev,
      );
    } else if (wasOfflineRef.current) {
      wasOfflineRef.current = false;
      setLocalError(null);
      setPictureState((prev) => (prev === 'failed' ? 'idle' : prev));
    }
  }, [abortInFlight, executorOnline]);

  const mapRemoteError = useCallback(
    (err: unknown): string => {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'INPUT_HANDOFF_STALE') return t('thread.interaction.handoff.error.stale');
      if (msg === 'OAUTH_EXPIRED') return t('thread.interaction.plugin.error.TIMEOUT');
      if (msg === 'PLUGIN_AUTHORIZATION_IDENTITY_CHANGED') {
        return t('thread.interaction.plugin.error.identityChanged');
      }
      if (!onlineRef.current) return t('thread.interaction.handoff.error.offline');
      return t('thread.interaction.handoff.error.submit');
    },
    [t],
  );

  const runEncryptedHandoff = useCallback(
    async (
      snap: InputHandoffSnapshot,
      mode:
        | { kind: 'submit'; submission: InputHandoffSubmission }
        | {
            kind: 'picture';
            onPicture: (pic: InputHandoffPicture, expiresAt: number) => Promise<InputHandoffSubmission>;
            shouldClearTyped: () => boolean;
          },
    ) => {
      const targetDeviceId = executorId?.trim();
      const identity = authRef.current;
      if (!targetDeviceId || !identity || !onlineRef.current || snap.remoteInput !== true) {
        throw new Error('OAUTH_BRIDGE_UNAVAILABLE');
      }
      const generation = ++opGenRef.current;
      const expectedScope = `${identity.region}:${identity.userId}:${identity.deviceId}`;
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
      const action = {
        requestId: snap.requestId,
        actionId: INPUT_HANDOFF_ACTION_ID,
        expectedRevision: snap.revision,
      };
      const session = await openWebPluginOauthSession({
        deviceId: targetDeviceId,
        authIdentity: identity,
        ghostId: INPUT_HANDOFF_GHOST_ID,
        action,
        invoke,
        assertCurrent,
      });
      try {
        await runWebPluginAuthorization({
          invoke: session.request,
          action,
          kind: 'input',
          inputPresentation: inputHandoffPresentation(snap),
          ...(mode.kind === 'submit'
            ? { inputSubmission: mode.submission }
            : { inputPicture: mode.onPicture }),
          clearInput: () => {
            if (!aliveRef.current || generation !== opGenRef.current) return;
            if (mode.kind === 'submit') {
              setDraft({});
            } else if (mode.shouldClearTyped()) {
              setPictureTyped('');
            }
          },
          assertCurrent,
        });
      } finally {
        session.dispose();
      }
    },
    [executorId, invokeChannel],
  );

  const loadPicture = useCallback(() => {
    if (!snapshot || !snapshot.picture || snapshot.terminal || !surfaceVisibleRef.current) return;
    if (snapshot.remoteInput !== true || !executorId || !authRef.current || !onlineRef.current) {
      setPictureState('failed');
      return;
    }
    abortInFlight();
    pictureInFlightRef.current = true;
    setPictureState('loading');
    setPicture(null);
    setLocalError(null);
    let answered = false;
    const expectedPictureRevisionKey = pictureRevisionKey;
    const loadGen = opGenRef.current + 1;
    void runEncryptedHandoff(snapshot, {
      kind: 'picture',
      shouldClearTyped: () => answered,
      onPicture: (pic) =>
        new Promise<InputHandoffSubmission>((resolve, reject) => {
          if (
            !aliveRef.current ||
            !surfaceVisibleRef.current ||
            opGenRef.current !== loadGen ||
            pictureRevisionKeyRef.current !== expectedPictureRevisionKey
          ) {
            reject(new Error('INPUT_HANDOFF_CLOSED'));
            return;
          }
          pictureResolverRef.current = {
            resolve: (submission) => {
              answered = true;
              pictureInFlightRef.current = false;
              sendingRef.current = true;
              resolve(submission);
            },
            reject,
          };
          setPicture(pic);
          setPictureState('shown');
        }),
    })
      .then(() => {
        if (opGenRef.current === loadGen) {
          pictureInFlightRef.current = false;
          sendingRef.current = false;
        }
        if (!aliveRef.current || opGenRef.current !== loadGen) return;
        setPictureTyped('');
        if (pictureRevisionKeyRef.current !== expectedPictureRevisionKey) {
          setPicture(null);
          setPictureState('idle');
          return;
        }
        setAcceptedStep({ key: stepKey, revision: snapshot.revision });
        setPictureState('sending');
      })
      .catch((err) => {
        if (opGenRef.current === loadGen) {
          pictureInFlightRef.current = false;
          sendingRef.current = false;
        }
        if (!aliveRef.current || opGenRef.current !== loadGen) return;
        pictureResolverRef.current = null;
        if (err instanceof Error && err.message === 'INPUT_HANDOFF_CLOSED') return;
        setPicture(null);
        if (pictureRevisionKeyRef.current !== expectedPictureRevisionKey) {
          setPictureState('idle');
          return;
        }
        if (answered) {
          setLocalError(mapRemoteError(err));
          setPictureState('idle');
        } else {
          setLocalError(mapRemoteError(err));
          setPictureState('failed');
        }
      });
  }, [abortInFlight, executorId, mapRemoteError, pictureRevisionKey, runEncryptedHandoff, snapshot, stepKey]);

  const pictureEngaged = Boolean(snapshot && openedPictureFor === pictureEngageKey);

  const canAutoLoadPicture =
    surfaceVisible &&
    pictureEngaged &&
    Boolean(snapshot?.picture) &&
    snapshot?.phase === 'ready' &&
    !snapshot?.terminal &&
    snapshot?.remoteInput === true &&
    Boolean(executorId) &&
    Boolean(authIdentity) &&
    executorOnline &&
    !inputHandoffHeldElsewhere(snapshot, { deviceId: authIdentity?.deviceId ?? null });

  useEffect(() => {
    if (canAutoLoadPicture && pictureState === 'idle') {
      loadPicture();
    }
  }, [canAutoLoadPicture, loadPicture, pictureState]);

  if (!snapshot) {
    return (
      <DesktopOnlyCard
        icon={<AppWindow size={14} />}
        title={t('thread.interaction.inputHandoffTitle')}
        body={t('thread.interaction.desktopOnlyBody')}
        badge={t('thread.interaction.desktopOnlyBadge')}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        busy={submitting}
        error={error}
      />
    );
  }

  const heldElsewhere = inputHandoffHeldElsewhere(snapshot, {
    deviceId: authIdentity?.deviceId ?? null,
  });
  const textFields = snapshot.controls.filter(
    (c): c is HandoffTextControl => c.kind === 'text',
  );
  const pictureTextField = textFields.find((c) => c.id === INPUT_HANDOFF_PICTURE_TEXT_ID);
  const hasDeviceCode = isInputHandoffDeviceCode(snapshot.deviceCode);
  const qrScan = snapshot.picture === true && snapshot.qr === 'scan';
  const pictureMode = snapshot.picture === true && !qrScan;
  const awaitingNextStep =
    acceptedStep !== null &&
    acceptedStep.key === stepKey &&
    snapshot.revision <= acceptedStep.revision;
  const busy = submitting || sending;
  const liveViewBusy = busy || pictureState === 'sending';
  const remoteInputAvailable =
    snapshot.remoteInput === true && Boolean(executorId) && Boolean(authIdentity) && executorOnline;
  const place = inputHandoffPlace(snapshot.source);
  const kindIcon = snapshot.qr ? (
    <QrCode size={14} />
  ) : snapshot.command ? (
    <SquareTerminal size={14} />
  ) : snapshot.source.origin ? (
    <Globe size={14} />
  ) : (
    <AppWindow size={14} />
  );

  const decide = async (action: HandoffDecisionAction) => {
    setLocalError(null);
    if (action === 'picture' || (action === 'claim' && snapshot.picture === true)) {
      setOpenedPictureFor(pictureEngageKey);
    }
    const decisionPictureKey = pictureRevisionKey;
    const hadPictureSession =
      pictureInFlightRef.current ||
      pictureResolverRef.current !== null ||
      pictureState === 'sending';
    if (action === 'cancel' || action === 'refresh' || action === 'done' || action === 'stay') {
      abortInFlight();
      setSending(false);
      if (hadPictureSession) {
        setPicture(null);
        setPictureState('sending');
      }
    }
    const ok = await onSubmit({
      kind: 'input_handoff',
      action,
      expectedRevision: snapshot.revision,
    });
    if (
      !ok &&
      aliveRef.current &&
      hadPictureSession &&
      pictureRevisionKeyRef.current === decisionPictureKey
    ) {
      setPictureState('idle');
    }
  };

  const openPictureExplicitly = () => {
    setOpenedPictureFor(pictureEngageKey);
    if (!startedRef.current) {
      startedRef.current = true;
      claimQuietly();
    }
    loadPicture();
  };

  const validateSubmission = (
    values: InputHandoffValues,
    action: InputHandoffAction,
  ): InputHandoffSubmission | null => {
    try {
      return parseInputHandoffSubmission({
        expectedRevision: snapshot.revision,
        values,
        action,
      });
    } catch {
      let total = 0;
      for (const val of Object.values(values)) {
        if (val.length > INPUT_HANDOFF_VALUE_MAX_CHARS) {
          setLocalError(
            t('thread.interaction.plugin.form.tooLong', {
              maxLength: INPUT_HANDOFF_VALUE_MAX_CHARS,
            }),
          );
          return null;
        }
        total += val.length;
      }
      if (total > INPUT_HANDOFF_TOTAL_VALUE_MAX_CHARS) {
        setLocalError(
          t('thread.interaction.plugin.form.tooLong', {
            maxLength: INPUT_HANDOFF_TOTAL_VALUE_MAX_CHARS,
          }),
        );
        return null;
      }
      setLocalError(t('thread.interaction.handoff.error.submit'));
      return null;
    }
  };

  const claimQuietly = () => {
    if (snapshot.holder) return;
    const payload = {
      kind: 'input_handoff',
      action: 'claim',
      expectedRevision: snapshot.revision,
    };
    if (onBackgroundAction) {
      onBackgroundAction(payload);
    } else {
      void onSubmit(payload);
    }
  };

  const handleFieldChange = (id: string, value: string) => {
    if (!startedRef.current) {
      startedRef.current = true;
      claimQuietly();
    }
    setDraft((prev) => ({ ...prev, [id]: value }));
  };

  const submitFormValues = async (action: InputHandoffAction) => {
    if (busy || awaitingNextStep || !remoteInputAvailable) return;
    const values: InputHandoffValues = {};
    for (const field of textFields) {
      const value = draft[field.id];
      if (value) values[field.id] = value;
    }
    const validated = validateSubmission(values, action);
    if (!validated) return;
    sendingRef.current = true;
    setSending(true);
    setLocalError(null);
    try {
      await runEncryptedHandoff(snapshot, {
        kind: 'submit',
        submission: validated,
      });
      if (!aliveRef.current) return;
      setAcceptedStep({ key: stepKey, revision: snapshot.revision });
      setDraft({});
    } catch (err) {
      if (!aliveRef.current) return;
      setLocalError(mapRemoteError(err));
    } finally {
      sendingRef.current = false;
      if (aliveRef.current) setSending(false);
    }
  };

  const answerPicture = (action: InputHandoffAction, values: InputHandoffValues = {}) => {
    const resolver = pictureResolverRef.current;
    if (!resolver || busy || pictureState !== 'shown') return;
    const validated = validateSubmission(values, action);
    if (!validated) return;
    pictureResolverRef.current = null;
    setPictureState('sending');
    setLocalError(null);
    resolver.resolve(validated);
  };

  const handleImageTap = (event: MouseEvent<HTMLButtonElement>) => {
    const img = imageRef.current;
    const rect = img?.getBoundingClientRect();
    if (!img || !rect || rect.width <= 0 || rect.height <= 0) return;
    const natW = img.naturalWidth || picture?.width || 0;
    const natH = img.naturalHeight || picture?.height || 0;
    let contentLeft = rect.left;
    let contentTop = rect.top;
    let contentWidth = rect.width;
    let contentHeight = rect.height;
    if (natW > 0 && natH > 0) {
      const boxRatio = rect.width / rect.height;
      const imgRatio = natW / natH;
      if (Math.abs(boxRatio - imgRatio) > 0.01) {
        if (imgRatio > boxRatio) {
          contentHeight = rect.width / imgRatio;
          contentTop = rect.top + (rect.height - contentHeight) / 2;
        } else {
          contentWidth = rect.height * imgRatio;
          contentLeft = rect.left + (rect.width - contentWidth) / 2;
        }
      }
    }
    const rawX = (event.clientX - contentLeft) / contentWidth;
    const rawY = (event.clientY - contentTop) / contentHeight;
    if (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1) return;
    answerPicture({
      kind: 'tap',
      x: rawX,
      y: rawY,
    });
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitFormValues({ kind: 'submit' });
  };

  const openRemoteDesktopAction =
    snapshot.liveView === true && !snapshot.terminal && onOpenHandoffLiveView
      ? () => {
          if (sendingRef.current) return;
          if (pictureInFlightRef.current || pictureResolverRef.current) {
            abortInFlight();
            setPicture(null);
            setPictureState('idle');
          }
          claimQuietly();
          onOpenHandoffLiveView(
            snapshot.requestId,
            snapshot.source.app || snapshot.purpose || undefined,
          );
        }
      : undefined;

  const showDirectSignInGate =
    snapshot.phase === 'ready' &&
    !snapshot.terminal &&
    !heldElsewhere &&
    !awaitingNextStep &&
    snapshot.directSignIn === true &&
    snapshot.preferRemoteForm !== true &&
    Boolean(openRemoteDesktopAction) &&
    formOverrideFor !== snapshot.requestId;

  const canUseFormOrCode = textFields.length > 0 || hasDeviceCode || snapshot.picture === true;
  const canRequestPicture =
    snapshot.phase === 'ready' &&
    !snapshot.terminal &&
    !heldElsewhere &&
    !awaitingNextStep &&
    !snapshot.accountVerification &&
    !snapshot.command &&
    !snapshot.agentPicture &&
    !snapshot.picture;

  const holderName = snapshot.holder?.local
    ? t('thread.interaction.handoff.holder.host')
    : snapshot.holder?.name ||
      t(
        snapshot.holder?.platform === 'mobile'
          ? 'thread.interaction.handoff.holder.phone'
          : 'thread.interaction.handoff.holder.otherDevice',
      );

  const originWarningKey = snapshot.source.warning
    ? WARNING_KEYS[snapshot.source.warning]
    : null;
  const agentWarningKey: MessageKey | null = snapshot.agentPicture
    ? 'thread.interaction.handoff.agentPicture'
    : snapshot.agentControlled
      ? 'thread.interaction.handoff.agentControlled'
      : null;
  const recoverableFailureKey: MessageKey | null =
    !snapshot.terminal &&
    snapshot.phase === 'ready' &&
    snapshot.failure &&
    (hasDeviceCode || textFields.length > 0 || snapshot.picture === true)
      ? FAILURE_KEYS[snapshot.failure]
      : null;
  const combinedError = localError || error;
  const formId = `handoff-form-${fieldIdPrefix}`;

  const qr = picture?.qr ?? null;
  const qrLink = qr ? inputHandoffQrLink(qr) : null;
  const openableQrLink = qrLink?.web ? qrLink : null;

  let bodyContent = null;
  let footerContent = null;

  if (snapshot.terminal) {
    const failureKey =
      (snapshot.phase === 'failed' || snapshot.failure === 'nothing_to_fill') && snapshot.failure
        ? FAILURE_KEYS[snapshot.failure]
        : null;
    const terminalKey: MessageKey =
      failureKey ??
      (snapshot.phase === 'succeeded'
        ? 'thread.interaction.handoff.terminal.succeeded'
        : snapshot.phase === 'cancelled'
          ? 'thread.interaction.handoff.terminal.cancelled'
          : snapshot.phase === 'expired'
            ? 'thread.interaction.handoff.terminal.expired'
            : 'thread.interaction.handoff.terminal.failed');
    bodyContent = <p className="nara-icard-desc">{t(terminalKey)}</p>;
  } else if (awaitingNextStep && snapshot.phase === 'ready') {
    bodyContent = (
      <div className="nara-icard-status-row" role="status">
        <span className="nara-icard-live-dot" aria-hidden="true" />
        <span className="nara-icard-desc">{t('thread.interaction.handoff.phase.working')}</span>
      </div>
    );
    footerContent = (
      <div className="nara-icard-footer-actions">
        <button
          type="button"
          className="nara-icard-btn is-ghost"
          disabled={busy}
          onClick={() => decide('cancel')}
        >
          {t('thread.interaction.handoff.action.skip')}
        </button>
      </div>
    );
  } else if (snapshot.phase === 'reading' || snapshot.phase === 'working') {
    bodyContent = (
      <div className="nara-icard-status-row" role="status">
        <span className="nara-icard-live-dot" aria-hidden="true" />
        <span className="nara-icard-desc">
          {t(
            snapshot.phase === 'working'
              ? 'thread.interaction.handoff.phase.working'
              : 'thread.interaction.handoff.phase.reading',
          )}
        </span>
      </div>
    );
    footerContent = (
      <div className="nara-icard-footer-actions">
        <button
          type="button"
          className="nara-icard-btn is-ghost"
          disabled={busy}
          onClick={() => decide('cancel')}
        >
          {t('thread.interaction.handoff.action.skip')}
        </button>
      </div>
    );
  } else if (snapshot.phase === 'finishing') {
    bodyContent = (
      <div className="nara-icard-status-row" role="status">
        <span className="nara-icard-live-dot" aria-hidden="true" />
        <span className="nara-icard-desc">
          <FinishingCountdown until={snapshot.finishingUntil} />
        </span>
      </div>
    );
    footerContent = (
      <div className="nara-icard-footer-actions">
        <button
          type="button"
          className="nara-icard-btn is-secondary"
          disabled={submitting}
          onClick={() => decide('stay')}
        >
          {t('thread.interaction.handoff.action.stay')}
        </button>
        <button
          type="button"
          className="nara-icard-btn is-primary"
          disabled={submitting}
          onClick={() => decide('done')}
        >
          {t('thread.interaction.handoff.action.done')}
        </button>
      </div>
    );
  } else if (snapshot.phase === 'ready' && heldElsewhere) {
    bodyContent = (
      <p className="nara-icard-desc">
        {t('thread.interaction.handoff.holder.elsewhere', { device: holderName })}
      </p>
    );
    footerContent = (
      <div className="nara-icard-footer-actions">
        <button
          type="button"
          className="nara-icard-btn is-ghost"
          disabled={busy}
          onClick={() => decide('cancel')}
        >
          {t('thread.interaction.handoff.action.skip')}
        </button>
        <button
          type="button"
          className="nara-icard-btn is-primary"
          disabled={busy}
          onClick={() => decide('claim')}
        >
          {t('thread.interaction.handoff.action.claim')}
        </button>
      </div>
    );
  } else if (snapshot.phase === 'ready' && snapshot.qr === 'scanned') {
    bodyContent = (
      <div className="nara-icard-status-row" role="status">
        <span className="nara-icard-live-dot" aria-hidden="true" />
        <span className="nara-icard-desc">{t('thread.interaction.handoff.qr.scanned')}</span>
      </div>
    );
    footerContent = (
      <div className="nara-icard-footer-actions">
        <button
          type="button"
          className="nara-icard-btn is-ghost"
          disabled={busy}
          onClick={() => decide('cancel')}
        >
          {t('thread.interaction.handoff.action.skip')}
        </button>
        <button
          type="button"
          className="nara-icard-btn is-primary"
          disabled={busy}
          onClick={() => decide('done')}
        >
          {t('thread.interaction.handoff.action.done')}
        </button>
      </div>
    );
  } else if (showDirectSignInGate) {
    bodyContent = (
      <div className="nara-icard-handoff-stack">
        <p className="nara-icard-desc">{t('thread.interaction.handoff.directSignInHint')}</p>
        {canUseFormOrCode && (
          <button
            type="button"
            className="nara-icard-quiet-link"
            onClick={() => setFormOverrideFor(snapshot.requestId)}
          >
            {t('thread.interaction.handoff.action.useForm')}
          </button>
        )}
      </div>
    );
    footerContent = (
      <div className="nara-icard-footer-actions">
        <button
          type="button"
          className="nara-icard-btn is-ghost"
          disabled={busy}
          onClick={() => decide('cancel')}
        >
          {t('thread.interaction.handoff.action.skip')}
        </button>
        <button
          type="button"
          className="nara-icard-btn is-primary"
          disabled={busy || !executorOnline}
          onClick={openRemoteDesktopAction}
        >
          <Monitor size={13} aria-hidden="true" />
          <span>{t('thread.interaction.handoff.action.openRemoteDesktop')}</span>
        </button>
      </div>
    );
  } else if (snapshot.phase === 'ready' && qrScan) {
    const qrSrc = picture ? `data:${picture.mime};base64,${picture.data}` : null;
    bodyContent = (
      <div className="nara-icard-qr-wrap">
        {qrSrc && (pictureState === 'shown' || pictureState === 'sending') ? (
          <button
            type="button"
            className="nara-icard-qr-frame"
            disabled={busy || pictureState !== 'shown'}
            aria-label={t('thread.interaction.handoff.qr.alt')}
            onClick={(event) => {
              if (snapshot.accountVerification) {
                if (openableQrLink) openExternalSafely(openableQrLink.url);
              } else if (!snapshot.agentPicture) {
                handleImageTap(event);
              }
            }}
          >
            <img
              ref={imageRef}
              src={qrSrc}
              alt={t('thread.interaction.handoff.qr.alt')}
              draggable={false}
              className="nara-icard-qr-img"
            />
          </button>
        ) : pictureState === 'loading' ? (
          <div className="nara-icard-status-row" role="status">
            <span className="nara-icard-live-dot" aria-hidden="true" />
            <span className="nara-icard-desc">{t('thread.interaction.handoff.qr.loading')}</span>
          </div>
        ) : (
          <div className="nara-icard-inline-row">
            {pictureState === 'failed' ? (
              <span className="nara-icard-desc">
                {remoteInputAvailable
                  ? t('thread.interaction.handoff.qr.failed')
                  : t('thread.interaction.handoff.remoteUnavailable')}
              </span>
            ) : !remoteInputAvailable ? (
              <span className="nara-icard-desc">
                {t('thread.interaction.handoff.remoteUnavailable')}
              </span>
            ) : null}
            {remoteInputAvailable && (
              <button
                type="button"
                className={`nara-icard-btn ${pictureState === 'idle' ? 'is-primary' : 'is-secondary'}`}
                disabled={busy}
                onClick={openPictureExplicitly}
              >
                {pictureState === 'failed' && <RefreshCw size={12} aria-hidden="true" />}
                <span>
                  {t(
                    pictureState === 'failed'
                      ? 'thread.interaction.handoff.action.reload'
                      : 'thread.interaction.handoff.picture.open',
                  )}
                </span>
              </button>
            )}
          </div>
        )}
        <div className="nara-icard-inline-row">
          {openableQrLink && (
            <button
              type="button"
              className="nara-icard-btn is-secondary"
              disabled={busy || pictureState !== 'shown'}
              onClick={() => {
                if (!openExternalSafely(openableQrLink.url)) {
                  setLocalError(t('thread.interaction.handoff.qr.openFailed'));
                }
              }}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>{t('thread.interaction.handoff.qr.open', { site: openableQrLink.site })}</span>
            </button>
          )}
          {qr && !snapshot.accountVerification && (
            <button
              type="button"
              className="nara-icard-btn is-secondary"
              disabled={busy || pictureState !== 'shown'}
              onClick={() => {
                void copyToClipboard(qr.text).then((ok) => {
                  if (ok) {
                    setCopiedTarget('qr');
                    setTimeout(() => setCopiedTarget((cur) => (cur === 'qr' ? null : cur)), 1600);
                  }
                });
              }}
            >
              {copiedTarget === 'qr' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              <span>
                {copiedTarget === 'qr'
                  ? t('thread.interaction.handoff.copied')
                  : t('thread.interaction.handoff.qr.copy')}
              </span>
            </button>
          )}
        </div>
      </div>
    );
    footerContent = (
      <>
        {openRemoteDesktopAction ? (
          <button
            type="button"
            className="nara-icard-quiet-link"
            disabled={liveViewBusy || !executorOnline}
            onClick={openRemoteDesktopAction}
          >
            <Monitor size={12} aria-hidden="true" />
            <span>{t('thread.interaction.handoff.action.liveView')}</span>
          </button>
        ) : (
          <span />
        )}
        <div className="nara-icard-footer-actions">
          <button
            type="button"
            className="nara-icard-btn is-ghost"
            disabled={busy}
            onClick={() => decide('cancel')}
          >
            {t('thread.interaction.handoff.action.skip')}
          </button>
          {snapshot.accountVerification ? (
            <button
              type="button"
              className="nara-icard-btn is-secondary"
              disabled={liveViewBusy}
              onClick={() => decide('refresh')}
            >
              {t('thread.interaction.handoff.action.refresh')}
            </button>
          ) : (
            <button
              type="button"
              className="nara-icard-btn is-primary"
              disabled={liveViewBusy}
              onClick={() => decide('done')}
            >
              {t('thread.interaction.handoff.action.done')}
            </button>
          )}
        </div>
      </>
    );
  } else if (snapshot.phase === 'ready' && pictureMode) {
    const picSrc = picture ? `data:${picture.mime};base64,${picture.data}` : null;
    const picDisabled = busy || !remoteInputAvailable || pictureState !== 'shown';
    bodyContent = (
      <div className="nara-icard-handoff-stack">
        {picSrc && (pictureState === 'shown' || pictureState === 'sending') ? (
          <>
            <p className="nara-icard-hint">{t('thread.interaction.handoff.picture.hint')}</p>
            <div className="nara-icard-picture-box">
              <button
                type="button"
                className="nara-icard-picture-btn"
                disabled={picDisabled}
                aria-label={t('thread.interaction.handoff.picture.alt')}
                onClick={handleImageTap}
              >
                <img
                  ref={imageRef}
                  src={picSrc}
                  alt={t('thread.interaction.handoff.picture.alt')}
                  draggable={false}
                  className="nara-icard-picture-img"
                />
              </button>
            </div>
            {pictureTextField && (
              <form
                className="nara-icard-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  answerPicture(
                    { kind: 'submit' },
                    pictureTyped ? { [pictureTextField.id]: pictureTyped } : {},
                  );
                }}
              >
                <div className="nara-icard-input-wrap">
                  <input
                    type={inputTypeFor(pictureTextField, pictureRevealed)}
                    className="nara-icard-input"
                    value={pictureTyped}
                    maxLength={INPUT_HANDOFF_VALUE_MAX_CHARS}
                    disabled={picDisabled}
                    autoComplete={autoCompleteFor(pictureTextField)}
                    inputMode={inputModeFor(pictureTextField)}
                    placeholder={t('thread.interaction.handoff.picture.typePlaceholder')}
                    aria-label={t('thread.interaction.handoff.picture.typePlaceholder')}
                    onChange={(e) => setPictureTyped(e.target.value)}
                  />
                  {pictureTextField.contentType === 'password' && (
                    <button
                      type="button"
                      className="nara-icard-input-eye"
                      disabled={picDisabled}
                      aria-pressed={pictureRevealed}
                      aria-label={t(
                        pictureRevealed
                          ? 'thread.interaction.handoff.hidePassword'
                          : 'thread.interaction.handoff.showPassword',
                      )}
                      title={t(
                        pictureRevealed
                          ? 'thread.interaction.handoff.hidePassword'
                          : 'thread.interaction.handoff.showPassword',
                      )}
                      onClick={() => setPictureRevealed((v) => !v)}
                    >
                      {pictureRevealed ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  )}
                </div>
                <div className="nara-icard-inline-row">
                  <button
                    type="button"
                    className="nara-icard-btn is-secondary"
                    disabled={picDisabled || !pictureTyped}
                    onClick={() =>
                      answerPicture({ kind: 'fill' }, { [pictureTextField.id]: pictureTyped })
                    }
                  >
                    {t('thread.interaction.handoff.picture.type')}
                  </button>
                  <button type="submit" className="nara-icard-btn is-primary" disabled={picDisabled}>
                    {t('thread.interaction.handoff.picture.typeEnter')}
                  </button>
                </div>
              </form>
            )}
          </>
        ) : pictureState === 'loading' || pictureState === 'sending' ? (
          <div className="nara-icard-status-row" role="status">
            <span className="nara-icard-live-dot" aria-hidden="true" />
            <span className="nara-icard-desc">
              {t(
                pictureState === 'loading'
                  ? 'thread.interaction.handoff.picture.loading'
                  : 'thread.interaction.handoff.phase.working',
              )}
            </span>
          </div>
        ) : (
          <div className="nara-icard-inline-row">
            <span className="nara-icard-desc">
              {!remoteInputAvailable
                ? t('thread.interaction.handoff.remoteUnavailable')
                : pictureState === 'failed'
                  ? t('thread.interaction.handoff.picture.error')
                  : t('thread.interaction.handoff.picture.hint')}
            </span>
            {remoteInputAvailable && (
              <button
                type="button"
                className={`nara-icard-btn ${pictureState === 'idle' ? 'is-primary' : 'is-secondary'}`}
                disabled={busy}
                onClick={openPictureExplicitly}
              >
                {t('thread.interaction.handoff.picture.open')}
              </button>
            )}
          </div>
        )}
      </div>
    );
    footerContent = (
      <>
        <div className="nara-icard-quiet-links">
          <button
            type="button"
            className="nara-icard-quiet-link"
            disabled={liveViewBusy}
            onClick={() => decide('refresh')}
          >
            {t('thread.interaction.handoff.action.backToForm')}
          </button>
          {openRemoteDesktopAction && (
            <button
              type="button"
              className="nara-icard-quiet-link"
              disabled={liveViewBusy || !executorOnline}
              onClick={openRemoteDesktopAction}
            >
              <Monitor size={12} aria-hidden="true" />
              <span>{t('thread.interaction.handoff.action.liveView')}</span>
            </button>
          )}
        </div>
        <div className="nara-icard-footer-actions">
          <button
            type="button"
            className="nara-icard-btn is-ghost"
            disabled={busy}
            onClick={() => decide('cancel')}
          >
            {t('thread.interaction.handoff.action.skip')}
          </button>
          <button
            type="button"
            className="nara-icard-btn is-primary"
            disabled={liveViewBusy}
            onClick={() => decide('done')}
          >
            {t('thread.interaction.handoff.action.done')}
          </button>
        </div>
      </>
    );
  } else if (snapshot.phase === 'ready' && (hasDeviceCode || textFields.length > 0)) {
    bodyContent = (
      <div className="nara-icard-handoff-stack">
        {hasDeviceCode && snapshot.deviceCode && (
          <div className="nara-icard-code-box">
            <div className="nara-icard-code-row">
              <code className="nara-icard-device-code">{snapshot.deviceCode.code}</code>
              <button
                type="button"
                className="nara-icard-icon-btn"
                title={
                  copiedTarget === 'code'
                    ? t('thread.interaction.handoff.copied')
                    : t('thread.interaction.handoff.deviceCode.copy')
                }
                aria-label={t('thread.interaction.handoff.deviceCode.copy')}
                onClick={() => {
                  void copyToClipboard(snapshot.deviceCode!.code).then((ok) => {
                    if (ok) {
                      setCopiedTarget('code');
                      setTimeout(() => setCopiedTarget((cur) => (cur === 'code' ? null : cur)), 1600);
                    }
                  });
                }}
              >
                {copiedTarget === 'code' ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
            <button
              type="button"
              className="nara-icard-btn is-secondary"
              onClick={() => {
                if (!openExternalSafely(snapshot.deviceCode!.url)) {
                  setLocalError(t('thread.interaction.handoff.deviceCode.openFailed'));
                }
              }}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>{t('thread.interaction.handoff.deviceCode.open')}</span>
              <span className="nara-icard-btn-meta">
                {snapshot.deviceCode.origin.replace(/^https:\/\//, '')}
              </span>
            </button>
          </div>
        )}

        {textFields.length > 0 && (
          <form id={formId} className="nara-icard-form" onSubmit={handleFormSubmit} noValidate>
            {snapshot.controls.map((control) => {
              if (control.kind === 'note') {
                return (
                  <p key={control.id} className="nara-icard-field-error" role="alert">
                    {control.text}
                  </p>
                );
              }
              const inputId = `${fieldIdPrefix}-${control.id}`;
              const isPassword = control.contentType === 'password';
              const revealed = revealedFields[control.id] === true;
              const fieldLabel =
                control.label ||
                t(
                  isPassword
                    ? 'thread.interaction.handoff.passwordField'
                    : control.contentType === 'one-time-code'
                      ? 'thread.interaction.handoff.codeField'
                      : 'thread.interaction.handoff.unnamedField',
                );
              const suggestions = control.suggestions ?? [];
              const listId = suggestions.length > 0 ? `${inputId}-opts` : undefined;
              const disabled = busy || !remoteInputAvailable;

              return (
                <div key={control.id} className="nara-icard-field">
                  <label htmlFor={inputId} className="nara-icard-label">
                    {fieldLabel}
                  </label>
                  {control.multiline ? (
                    <textarea
                      id={inputId}
                      data-handoff-field=""
                      className="nara-icard-textarea"
                      rows={3}
                      maxLength={INPUT_HANDOFF_VALUE_MAX_CHARS}
                      value={draft[control.id] ?? ''}
                      placeholder={control.placeholder}
                      disabled={disabled}
                      onChange={(e) => handleFieldChange(control.id, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          e.currentTarget.form?.requestSubmit();
                        }
                      }}
                    />
                  ) : (
                    <div className="nara-icard-input-wrap">
                      <input
                        id={inputId}
                        data-handoff-field=""
                        type={inputTypeFor(control, revealed)}
                        className="nara-icard-input"
                        autoComplete={autoCompleteFor(control)}
                        inputMode={inputModeFor(control)}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoCorrect="off"
                        list={listId}
                        maxLength={INPUT_HANDOFF_VALUE_MAX_CHARS}
                        value={draft[control.id] ?? ''}
                        placeholder={control.placeholder}
                        disabled={disabled}
                        onChange={(e) => handleFieldChange(control.id, e.target.value)}
                        onKeyDown={(e) => {
                          if (
                            e.key !== 'Enter' ||
                            e.nativeEvent.isComposing ||
                            e.shiftKey ||
                            e.ctrlKey ||
                            e.metaKey ||
                            e.altKey
                          ) {
                            return;
                          }
                          const form = e.currentTarget.form;
                          if (!form) return;
                          const fields = Array.from(
                            form.querySelectorAll<HTMLElement>('[data-handoff-field]'),
                          );
                          const idx = fields.indexOf(e.currentTarget);
                          if (idx >= 0 && idx < fields.length - 1) {
                            e.preventDefault();
                            fields[idx + 1]?.focus();
                          }
                        }}
                      />
                      {isPassword && (
                        <button
                          type="button"
                          className="nara-icard-input-eye"
                          disabled={disabled}
                          aria-pressed={revealed}
                          aria-label={t(
                            revealed
                              ? 'thread.interaction.handoff.hidePassword'
                              : 'thread.interaction.handoff.showPassword',
                          )}
                          title={t(
                            revealed
                              ? 'thread.interaction.handoff.hidePassword'
                              : 'thread.interaction.handoff.showPassword',
                          )}
                          onClick={() =>
                            setRevealedFields((prev) => ({
                              ...prev,
                              [control.id]: !prev[control.id],
                            }))
                          }
                        >
                          {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      )}
                      {listId && (
                        <datalist id={listId}>
                          {suggestions.map((opt) => (
                            <option key={opt.id} value={opt.label} />
                          ))}
                        </datalist>
                      )}
                    </div>
                  )}
                  {control.filled && (
                    <span className="nara-icard-hint">
                      {t('thread.interaction.handoff.filledHint')}
                    </span>
                  )}
                </div>
              );
            })}
          </form>
        )}

        {!remoteInputAvailable && textFields.length > 0 && (
          <p className="nara-icard-hint">
            {executorOnline
              ? t('thread.interaction.handoff.remoteUnavailable')
              : t('thread.interaction.handoff.error.offline')}
          </p>
        )}
      </div>
    );

    footerContent = (
      <>
        <div className="nara-icard-quiet-links">
          {canRequestPicture && (
            <button
              type="button"
              className="nara-icard-quiet-link"
              disabled={busy}
              onClick={() => decide('picture')}
            >
              <ImageIcon size={12} aria-hidden="true" />
              <span>{t('thread.interaction.handoff.action.picture')}</span>
            </button>
          )}
          {openRemoteDesktopAction && (
            <button
              type="button"
              className="nara-icard-quiet-link"
              disabled={busy || !executorOnline}
              onClick={openRemoteDesktopAction}
            >
              <Monitor size={12} aria-hidden="true" />
              <span>{t('thread.interaction.handoff.action.liveView')}</span>
            </button>
          )}
        </div>
        <div className="nara-icard-footer-actions">
          <button
            type="button"
            className="nara-icard-btn is-ghost"
            disabled={busy}
            onClick={() => decide('cancel')}
          >
            {t('thread.interaction.handoff.action.skip')}
          </button>
          {textFields.length > 0 ? (
            <button
              type="submit"
              form={formId}
              data-handoff-submit=""
              className="nara-icard-btn is-primary"
              disabled={busy || !remoteInputAvailable}
            >
              {busy && <span className="nara-icard-breathe-dot is-on-cta" aria-hidden="true" />}
              <span>{t('thread.interaction.handoff.action.continue')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="nara-icard-btn is-primary"
              disabled={busy}
              onClick={() => decide('done')}
            >
              {t('thread.interaction.handoff.action.done')}
            </button>
          )}
        </div>
      </>
    );
  } else {
    const emptyFailure = snapshot.failure ? FAILURE_KEYS[snapshot.failure] : null;
    bodyContent = (
      <p className="nara-icard-desc">
        {t(emptyFailure ?? 'thread.interaction.handoff.nothingLeft')}
      </p>
    );
    footerContent = (
      <>
        {openRemoteDesktopAction ? (
          <button
            type="button"
            className="nara-icard-quiet-link"
            disabled={liveViewBusy || !executorOnline}
            onClick={openRemoteDesktopAction}
          >
            <Monitor size={12} aria-hidden="true" />
            <span>{t('thread.interaction.handoff.action.liveView')}</span>
          </button>
        ) : (
          <span />
        )}
        <div className="nara-icard-footer-actions">
          <button
            type="button"
            className="nara-icard-btn is-ghost"
            disabled={busy}
            onClick={() => decide('cancel')}
          >
            {t('thread.interaction.handoff.action.skip')}
          </button>
          <button
            type="button"
            className="nara-icard-btn is-primary"
            disabled={busy}
            onClick={() => decide('done')}
          >
            {t('thread.interaction.handoff.action.done')}
          </button>
        </div>
      </>
    );
  }

  return (
    <CardShell
      tone={originWarningKey || agentWarningKey ? 'caution' : 'neutral'}
      icon={kindIcon}
      title={snapshot.purpose || t('thread.interaction.inputHandoffTitle')}
      badge={
        <span className="nara-icard-place-badge">
          {place.secure && <Lock size={10} aria-hidden="true" />}
          <span>{place.label}</span>
        </span>
      }
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={busy}
      error={combinedError}
      footer={footerContent}
    >
      {snapshot.note && !snapshot.terminal && (
        <p className="nara-icard-hint">{snapshot.note}</p>
      )}
      {snapshot.command && !snapshot.terminal && (
        <pre className="nara-icard-code">{snapshot.command}</pre>
      )}
      {originWarningKey && !snapshot.terminal && (
        <div className="nara-icard-callout is-caution">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{t(originWarningKey)}</span>
        </div>
      )}
      {agentWarningKey && !snapshot.terminal && (
        <div className="nara-icard-callout is-caution">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{t(agentWarningKey)}</span>
        </div>
      )}
      {recoverableFailureKey && (
        <div className="nara-icard-callout is-danger" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{t(recoverableFailureKey)}</span>
        </div>
      )}
      {bodyContent}
    </CardShell>
  );
}
