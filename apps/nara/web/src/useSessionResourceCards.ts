import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  isSharedTaskPeer,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  resolveRemoteText,
} from '@cindy/device-link';
import { api } from './api';
import { useInternalLinkNavigator } from './components/NaraLink';
import { useI18n } from './i18n';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  sessionDeepLinkHref,
} from './messageLinks';
import {
  extractErrorCode,
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
} from './net/channelErrors';
import { readRemotePush } from './net/remoteEvents';
import { resolveInternalNaraLink } from './router';
import {
  parseSessionResource,
  sameSessionResourceAction,
  sessionResourceClient,
  sessionResourceCollections,
  sessionResourceInputBlocked,
  type SessionResource,
  type SessionResourceAction,
  type SessionResourceCollection,
  type SessionResourceSessionLink,
} from './sessionResources';

interface Snapshot {
  binding: string;
  scope: object | undefined;
  resources: SessionResource[];
  supported: boolean;
  known: boolean;
  failed: boolean;
  stale?: boolean;
}

export interface PendingSessionResourceConfirm {
  binding: string;
  resource: SessionResource;
  action: SessionResourceAction;
}

export interface SessionResourceCardsState {
  resources: SessionResource[];
  supported: boolean;
  handlesSession: boolean;
  fresh: boolean;
  readOnly: boolean;
  connected: boolean;
  pending: string | null;
  pendingConfirm: PendingSessionResourceConfirm | null;
  failed: boolean;
  blocked: boolean;
  act: (resource: SessionResource, actionId: string) => Promise<void>;
  confirmPendingAction: () => Promise<void>;
  cancelPendingAction: () => void;
  openLink: (resource: SessionResource, link: SessionResourceSessionLink) => void;
}

function isChannelNotAllowed(error: unknown): boolean {
  const code = extractErrorCode(error);
  return (
    code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' ||
    code === 'CHANNEL_NOT_ALLOWED' ||
    isDeviceMissingChannelError(error) ||
    isExplicitUnsupportedChannelError(error)
  );
}

export function useSessionResourceCards({
  deviceId,
  sessionId,
  source,
  connected,
  active = true,
  readOnly = false,
  running: _running = false,
  onToast,
}: {
  deviceId?: string;
  sessionId?: string;
  source?: string | null;
  connected: boolean;
  active?: boolean;
  readOnly?: boolean;
  running?: boolean;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}): SessionResourceCardsState {
  const { locale } = useI18n();
  const navigateInternal = useInternalLinkNavigator();
  const isArchived = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);

  const normalizedSource = source?.trim() || undefined;
  const requiresControls = normalizedSource === 'cindy-make';
  const enabled = Boolean(deviceId && !isSharedTaskPeer(deviceId) && sessionId && normalizedSource);
  const binding = JSON.stringify([deviceId ?? '', sessionId ?? '', normalizedSource ?? '', locale]);
  const scope = useMemo(
    () => ({ binding, connected, active, readOnly }),
    [binding, connected, active, readOnly],
  );
  const current = useRef(scope);
  current.current = scope;

  const [state, setState] = useState<Snapshot>();
  const [pending, setPending] = useState<{ binding: string; id: string }>();
  const [pendingConfirm, setPendingConfirm] = useState<PendingSessionResourceConfirm | null>(null);
  const [actionError, setActionError] = useState<string>();
  const request = useRef<{ binding: string } | null>(null);
  const refresh = useRef<() => void>(() => undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const ready = useRef(false);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const navigateToSessionId = useCallback(
    (targetSessionId: string) => {
      if (!deviceId || !targetSessionId) return;
      const href = sessionDeepLinkHref(
        { sessionId: targetSessionId, deviceId, messageClientId: null },
        deviceId,
        isArchived,
        undefined,
        buddies,
      );
      if (!href) return;
      const target = resolveInternalNaraLink(href);
      if (target && navigateInternal) {
        navigateInternal(target);
      }
    },
    [deviceId, isArchived, buddies, navigateInternal],
  );
  const navigateToSessionIdRef = useRef(navigateToSessionId);
  navigateToSessionIdRef.current = navigateToSessionId;

  useEffect(() => {
    setPendingConfirm((prev) => (prev && prev.binding !== binding ? null : prev));
  }, [binding]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    ready.current = false;
    if (!enabled || !connected || !active) {
      setPendingConfirm((prev) => (prev && prev.binding === binding ? null : prev));
      return () => controller.abort();
    }

    const client = sessionResourceClient(locale);
    let collections: SessionResourceCollection[] | undefined;
    let reading = false;
    let dirty = false;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const valid = () =>
      !controller.signal.aborted &&
      current.current === scope &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden');

    const load = async () => {
      if (!valid() || reading) return;
      reading = true;
      dirty = false;
      const expected = generation;
      try {
        if (!collections) {
          try {
            const raw = await api.remoteResourceManifest(deviceId!, { client });
            if (!valid()) return;
            collections = sessionResourceCollections(raw, normalizedSource!);
            if (collections.length > 0 && generation === expected) {
              setState((previous) =>
                previous?.binding === binding && previous.known
                  ? previous
                  : {
                      binding,
                      scope: undefined,
                      supported: true,
                      known: true,
                      failed: false,
                      resources: previous?.binding === binding ? previous.resources : [],
                    },
              );
            }
          } catch (error) {
            if (isChannelNotAllowed(error)) {
              collections = [];
            } else {
              throw error;
            }
          }
        }
        if (!valid()) return;
        const results = await Promise.allSettled(
          collections.map(async (item) => {
            const ref = { collectionId: item.id, kind: item.resourceKind, id: sessionId! };
            const rawResource = await api.remoteResourceGet(deviceId!, { client, ref });
            return parseSessionResource(rawResource, ref);
          }),
        );
        const fulfilled = results.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value] : [],
        );
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') {
          if (valid() && generation === expected) {
            ready.current = false;
            setPendingConfirm((prev) => (prev && prev.binding === binding ? null : prev));
            setState((previous) => ({
              binding,
              scope,
              supported: true,
              known: true,
              failed: true,
              resources:
                fulfilled.length > 0
                  ? fulfilled
                  : previous?.binding === binding
                    ? previous.resources
                    : [],
            }));
          }
          return;
        }
        if (valid() && generation === expected) {
          ready.current = true;
          setActionError(undefined);
          setPendingConfirm((prev) => {
            if (!prev || prev.binding !== binding) return prev;
            const matched = fulfilled.find(
              (item) =>
                item.ref.collectionId === prev.resource.ref.collectionId &&
                item.ref.kind === prev.resource.ref.kind &&
                item.ref.id === prev.resource.ref.id,
            );
            if (!matched || matched.revision !== prev.resource.revision) return null;
            const matchedAction = matched.actions.find(
              (item) => item.id === prev.action.id && !item.disabled,
            );
            if (!matchedAction || !sameSessionResourceAction(matchedAction, prev.action)) {
              return null;
            }
            return prev;
          });
          setState({
            binding,
            scope,
            supported: collections.length > 0,
            known: collections.length > 0,
            failed: false,
            resources: fulfilled,
          });
        }
      } catch {
        if (valid() && generation === expected) {
          ready.current = false;
          setPendingConfirm((prev) => (prev && prev.binding === binding ? null : prev));
          setState((previous) => {
            const wasKnown = previous?.binding === binding && previous.known;
            const isKnown = Boolean(collections?.length) || wasKnown || requiresControls;
            return {
              binding,
              scope,
              supported: isKnown,
              known: isKnown,
              failed: isKnown,
              resources: previous?.binding === binding ? previous.resources : [],
            };
          });
        }
      } finally {
        reading = false;
        if (valid() && dirty) schedule(false);
      }
    };

    const schedule = (invalidate = true, blockInput = false) => {
      if (!valid()) return;
      if (invalidate) {
        generation += 1;
        ready.current = false;
        setState((previous) =>
          previous?.binding === binding
            ? {
                ...previous,
                stale: true,
                scope: blockInput ? undefined : previous.scope,
              }
            : previous,
        );
      }
      if (reading) {
        if (invalidate) dirty = true;
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 150);
    };

    refresh.current = () => schedule(true, true);

    const off = api.subscribeEvents((event) => {
      if (!valid() || event.type !== 'remote-push') return;
      const push = readRemotePush(event.data);
      if (
        !push ||
        push.kind !== 'remote-resources-changed' ||
        push.deviceId !== deviceId ||
        push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL
      ) {
        return;
      }
      const collectionId = push.collectionId;
      if (!collectionId) return;
      const collectionMatches =
        !collections || collections.some((item) => item.id === collectionId);
      const refs = push.resourceRefs;
      const refMatches =
        !refs?.length ||
        refs.some(
          (ref) =>
            ref.id === sessionId &&
            (!collections ||
              collections.some(
                (item) => item.id === ref.collectionId && item.resourceKind === ref.kind,
              )),
        );
      if (collectionMatches && refMatches) {
        schedule();
      }
    });

    const onVisibilityChange = () => {
      generation += 1;
      ready.current = false;
      if (document.visibilityState !== 'hidden') {
        schedule();
      } else {
        setPendingConfirm((prev) => (prev && prev.binding === binding ? null : prev));
        setState((previous) =>
          previous?.binding === binding ? { ...previous, stale: true } : previous,
        );
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    void load();
    const poll = setInterval(() => {
      if (collections === undefined || collections.length > 0) schedule(false);
    }, 5_000);

    return () => {
      controller.abort();
      ready.current = false;
      refresh.current = () => undefined;
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      off();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [
    enabled,
    requiresControls,
    scope,
    binding,
    connected,
    active,
    deviceId,
    sessionId,
    normalizedSource,
    locale,
  ]);

  const visible = enabled && state?.binding === binding ? state : undefined;
  const fresh = Boolean(
    visible &&
      visible.scope === scope &&
      !visible.failed &&
      !visible.stale &&
      connected &&
      active,
  );
  const latest = useRef({ visible, fresh });
  latest.current = { visible, fresh };
  const pendingId = pending?.binding === binding ? pending.id : null;
  const activePendingConfirm = useMemo(() => {
    if (!pendingConfirm || pendingConfirm.binding !== binding || !fresh) return null;
    const currentResource = visible?.resources.find(
      (item) =>
        item.ref.collectionId === pendingConfirm.resource.ref.collectionId &&
        item.ref.kind === pendingConfirm.resource.ref.kind &&
        item.ref.id === pendingConfirm.resource.ref.id,
    );
    const currentAction = currentResource?.actions.find(
      (item) => item.id === pendingConfirm.action.id && !item.disabled,
    );
    if (
      !currentResource ||
      currentResource.revision !== pendingConfirm.resource.revision ||
      !currentAction ||
      !sameSessionResourceAction(currentAction, pendingConfirm.action)
    ) {
      return null;
    }
    return { binding, resource: currentResource, action: currentAction };
  }, [pendingConfirm, binding, fresh, visible]);

  const executeAction = useCallback(
    async (resource: SessionResource, action: SessionResourceAction) => {
      const signal = lifetime.current?.signal;
      const valid = () =>
        !signal?.aborted &&
        current.current === scope &&
        (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
        ready.current &&
        latest.current.fresh;
      if (
        !signal ||
        !enabled ||
        readOnly ||
        !valid() ||
        request.current?.binding === binding
      ) {
        return;
      }
      const currentResource = latest.current.visible?.resources.find(
        (item) =>
          item.ref.collectionId === resource.ref.collectionId &&
          item.ref.kind === resource.ref.kind &&
          item.ref.id === resource.ref.id,
      );
      const currentAction = currentResource?.actions.find(
        (item) => item.id === action.id && !item.disabled,
      );
      if (
        !currentResource ||
        currentResource.revision !== resource.revision ||
        !currentAction ||
        !sameSessionResourceAction(currentAction, action)
      ) {
        return;
      }

      const token = { binding };
      request.current = token;
      setPendingConfirm(null);
      setPending({ binding, id: action.id });
      setActionError(undefined);
      let invoked = false;
      try {
        invoked = true;
        const response = await api.remoteResourceInvoke(deviceId!, {
          client: sessionResourceClient(locale),
          collectionId: currentResource.ref.collectionId,
          resourceRef: currentResource.ref,
          actionId: action.id,
        });
        if (!signal.aborted && current.current === scope && Array.isArray(response?.effects)) {
          for (const effect of response.effects) {
            if (effect.kind === 'toast' && effect.message) {
              const msg = resolveRemoteText(effect.message, locale);
              if (msg) onToastRef.current?.(msg, 'info');
            } else if (effect.kind === 'navigate' && effect.target.kind === 'session') {
              navigateToSessionIdRef.current(effect.target.sessionId);
            }
          }
        }
      } catch {
        if (!signal.aborted && current.current === scope) {
          setActionError(binding);
        }
      } finally {
        if (request.current === token) {
          request.current = null;
          setPending(undefined);
        }
        if (invoked && !signal.aborted && current.current === scope) {
          refresh.current();
        }
      }
    },
    [binding, deviceId, enabled, locale, readOnly, scope],
  );

  const act = useCallback(
    async (resource: SessionResource, actionId: string) => {
      const action = resource.actions.find((item) => item.id === actionId && !item.disabled);
      if (
        !enabled ||
        readOnly ||
        !latest.current.fresh ||
        request.current?.binding === binding ||
        !action ||
        !latest.current.visible?.resources.includes(resource)
      ) {
        return;
      }
      if (action.confirmation) {
        setPendingConfirm({ binding, resource, action });
        return;
      }
      await executeAction(resource, action);
    },
    [binding, enabled, executeAction, readOnly],
  );

  const confirmPendingAction = useCallback(async () => {
    if (!activePendingConfirm) {
      setPendingConfirm(null);
      return;
    }
    await executeAction(activePendingConfirm.resource, activePendingConfirm.action);
  }, [activePendingConfirm, executeAction]);

  const cancelPendingAction = useCallback(() => {
    setPendingConfirm(null);
  }, []);

  const openLink = useCallback(
    (resource: SessionResource, link: SessionResourceSessionLink) => {
      if (!latest.current.fresh) return;
      if (!latest.current.visible?.resources.includes(resource)) return;
      if (link.target.kind === 'session') {
        navigateToSessionId(link.target.sessionId);
      }
    },
    [navigateToSessionId],
  );

  const controlsActive = enabled && (visible ? visible.known : requiresControls);

  return {
    resources: visible?.resources ?? [],
    supported: visible?.supported === true,
    handlesSession: controlsActive,
    fresh,
    readOnly,
    connected,
    pending: pendingId,
    pendingConfirm: activePendingConfirm,
    failed: (controlsActive && visible?.failed === true) || actionError === binding,
    blocked:
      controlsActive &&
      (!visible ||
        visible.scope !== scope ||
        !connected ||
        visible.failed ||
        sessionResourceInputBlocked(visible.resources) ||
        Boolean(pendingId)),
    act,
    confirmPendingAction,
    cancelPendingAction,
    openLink,
  };
}
