import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, ChevronRight, KeyRound, Monitor, Plug, Plus, Trash2, X } from 'lucide-react';
import { AsyncScope, SingleFlight } from '../asyncPrimitives';
import { useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from '../ime';
import {
  DEVICE_MANAGE_INSECURE,
  DEVICE_MANAGE_OUTDATED,
  DEVICE_MANAGE_UNSUPPORTED,
  MCP_CLEAR_CREDENTIALS_FIRST,
  MCP_CONFIRMATION_REQUIRED,
  MCP_ENDPOINT_CHANGE_CONFIRMATION,
  MCP_OPERATION_UNCONFIRMED,
  MCP_SERVER_CHANGED,
  createMcpSettingsClient,
  deviceManageErrorCode,
  isMcpHeaderName,
  isMcpHeaderValue,
  normalizeMcpUrl,
  type DeviceManage,
  type McpServer,
  type McpServerUpdatePatch,
  type McpSettingsClient,
  type McpTransport,
} from '../mcpSettings';
import type { RunnerDevice } from '../types';

const RETRY_UNREACHABLE_MS = 10_000;
const KEEP_TICKETS_FRESH_MS = 4 * 60_000;
const TRANSPORTS: readonly McpTransport[] = ['http', 'sse'];
const TRANSPORT_LABELS: Readonly<Record<McpTransport, string>> = { http: 'HTTP', sse: 'SSE' };

type DeviceState =
  | { status: 'loading' | 'unsupported' | 'outdated' | 'unreachable' | 'insecure' }
  | { status: 'ready'; servers: McpServer[]; createTicket: string | null };

type ActOutcome = { saved: boolean; servers: McpServer[] | null };

const ACTION_ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  [MCP_SERVER_CHANGED]: 'settings.mcp.changed',
  [DEVICE_MANAGE_INSECURE]: 'settings.mcp.insecure',
  [MCP_OPERATION_UNCONFIRMED]: 'settings.mcp.unconfirmed',
  [MCP_CLEAR_CREDENTIALS_FIRST]: 'settings.mcp.clearCredentialsFirst',
  [MCP_CONFIRMATION_REQUIRED]: 'settings.mcp.changed',
};

function unmanageableStatus(err: unknown): 'unsupported' | 'outdated' | null {
  const code = deviceManageErrorCode(err);
  if (code === DEVICE_MANAGE_UNSUPPORTED) return 'unsupported';
  if (code === DEVICE_MANAGE_OUTDATED) return 'outdated';
  return null;
}

export function McpSettings({
  runners,
  manage,
}: {
  runners: readonly RunnerDevice[];
  manage: DeviceManage;
}) {
  const { t } = useI18n();
  const client = useMemo(() => createMcpSettingsClient(manage), [manage]);
  const devices = runners.filter((runner) => runner.online && runner.remoteControlEnabled);
  if (devices.length === 0) {
    return (
      <div className="nara-settings-stack">
        <section className="nara-settings-card">
          <div className="nara-mcp-note">{t('settings.mcp.noDevice')}</div>
        </section>
      </div>
    );
  }
  return (
    <div className="nara-settings-stack">
      {devices.map((device) => (
        <McpDeviceCard key={device.deviceId} device={device} client={client} />
      ))}
    </div>
  );
}

function McpDeviceCard({ device, client }: { device: RunnerDevice; client: McpSettingsClient }) {
  const { t } = useI18n();
  const deviceId = device.deviceId;
  const [state, setState] = useState<DeviceState>({ status: 'loading' });
  const [reconnecting, setReconnecting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<McpServer | null>(null);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [addUrl, setAddUrl] = useState('');
  const busyRef = useRef(false);
  const aliveRef = useRef(true);
  const expandedNeedsRefreshRef = useRef(false);
  const [reads] = useState(() => ({
    scope: new AsyncScope(),
    flight: new SingleFlight<string, McpServer[] | null>(),
  }));

  const load = useCallback(
    (force = false): Promise<McpServer[] | null> =>
      reads.flight.run(
        'list',
        async () => {
          const token = reads.scope.enter();
          try {
            const listing = await client.list(deviceId);
            if (!aliveRef.current || !token.isCurrent()) return null;
            setState({ status: 'ready', ...listing });
            if (expandedNeedsRefreshRef.current) {
              expandedNeedsRefreshRef.current = false;
              setExpanded((open) =>
                open ? (listing.servers.find((server) => server.id === open.id) ?? null) : null,
              );
            }
            setReconnecting(false);
            return listing.servers;
          } catch (err) {
            if (!aliveRef.current || !token.isCurrent()) return null;
            const unmanageable = unmanageableStatus(err);
            if (unmanageable) {
              setState({ status: unmanageable });
              setReconnecting(false);
            } else if (deviceManageErrorCode(err) === DEVICE_MANAGE_INSECURE) {
              setState({ status: 'insecure' });
              setReconnecting(true);
            } else {
              setState((previous) => (previous.status === 'ready' ? previous : { status: 'unreachable' }));
              setReconnecting(true);
            }
            return null;
          }
        },
        { mode: force ? 'replace' : 'join' },
      ),
    [client, deviceId, reads],
  );

  useEffect(() => {
    aliveRef.current = true;
    void load();
    const onReturn = () => {
      if (!busyRef.current && document.visibilityState === 'visible') void load();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      aliveRef.current = false;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [load]);

  const managed = state.status === 'ready' || state.status === 'unreachable' || state.status === 'insecure';
  useEffect(() => {
    if (!managed) return;
    const timer = window.setInterval(
      () => {
        if (!busyRef.current && document.visibilityState === 'visible') void load();
      },
      reconnecting ? RETRY_UNREACHABLE_MS : KEEP_TICKETS_FRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [managed, reconnecting, load]);

  const act = useCallback(
    async (id: string, run: () => Promise<void>): Promise<ActOutcome> => {
      if (busyRef.current) return { saved: false, servers: null };
      busyRef.current = true;
      reads.scope.reset();
      setBusyId(id);
      setErrorKey(null);
      let saved = false;
      try {
        await run();
        saved = true;
      } catch (err) {
        if (aliveRef.current && !unmanageableStatus(err)) {
          setErrorKey(ACTION_ERROR_KEYS[deviceManageErrorCode(err) ?? ''] ?? 'settings.mcp.failed');
        }
      }
      const servers = aliveRef.current ? await load(true) : null;
      if (aliveRef.current) {
        if (servers) {
          expandedNeedsRefreshRef.current = false;
          setExpanded((open) => (open ? (servers.find((server) => server.id === open.id) ?? null) : null));
        } else {
          expandedNeedsRefreshRef.current = true;
        }
      }
      busyRef.current = false;
      if (aliveRef.current) setBusyId(null);
      return { saved, servers };
    },
    [load, reads],
  );

  const servers = state.status === 'ready' ? state.servers : [];
  const createTicket = state.status === 'ready' ? state.createTicket : null;

  const submitAdd = async (event: FormEvent) => {
    event.preventDefault();
    const url = normalizeMcpUrl(addUrl);
    if (!url) {
      setErrorKey('settings.mcp.invalidUrl');
      return;
    }
    const known = new Set(servers.map((server) => server.id));
    const outcome = await act('add', () => client.add(deviceId, createTicket, url));
    if (!outcome.saved) return;
    setAddUrl('');
    const next = outcome.servers ?? [];
    const added = next.filter((server) => !known.has(server.id));
    const matching = added.length === 1 ? added : added.filter((server) => server.url === url);
    setExpanded(matching.length === 1 ? matching[0]! : null);
  };

  return (
    <section className="nara-settings-card" data-testid={`nara-mcp-device-${deviceId}`}>
      <div className="nara-settings-card-head nara-mcp-device-head">
        <Monitor size={13} />
        <span>{device.name}</span>
      </div>
      {state.status === 'loading' && (
        <div className="nara-mcp-note" role="status" aria-label={t('settings.mcp.loading')}>
          <span className="nara-mcp-busy-dot" />
        </div>
      )}
      {state.status === 'unsupported' && <div className="nara-mcp-note">{t('settings.mcp.unsupported')}</div>}
      {state.status === 'outdated' && <div className="nara-mcp-note">{t('settings.mcp.outdated')}</div>}
      {state.status === 'ready' && (
        <>
          {servers.map((listed) => {
            const server = expanded?.id === listed.id ? expanded : listed;
            return (
              <McpServerRow
                key={server.id}
                server={server}
                expanded={expanded?.id === server.id}
                busy={busyId === server.id}
                disabled={busyId !== null}
                onToggle={() => {
                  setErrorKey(null);
                  setExpanded((open) => (open?.id === listed.id ? null : listed));
                }}
                onClose={() => {
                  setExpanded((open) => (open?.id === server.id ? null : open));
                }}
                onError={setErrorKey}
                onClearError={() => setErrorKey(null)}
                onUpdate={(patch) => act(server.id, () => client.update(deviceId, server, patch))}
                onSetToken={(token) => act(server.id, () => client.setToken(deviceId, server, token))}
                onRemoveToken={() => void act(server.id, () => client.removeToken(deviceId, server))}
                onSetHeader={(name, value) => act(server.id, () => client.setHeader(deviceId, server, name, value))}
                onRemoveHeader={(name) => void act(server.id, () => client.removeHeader(deviceId, server, name))}
                onDelete={() => void act(server.id, () => client.remove(deviceId, server))}
              />
            );
          })}
          {createTicket && (
            <form className="nara-mcp-add" onSubmit={(event) => void submitAdd(event)}>
              <input
                className="nara-input nara-mcp-input"
                type="text"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder={t('settings.mcp.addPlaceholder')}
                aria-label={t('settings.mcp.addPlaceholder')}
                value={addUrl}
                disabled={busyId !== null}
                onChange={(event) => {
                  setAddUrl(event.target.value);
                  setErrorKey(null);
                }}
              />
              {busyId === 'add' ? (
                <span className="nara-mcp-busy-dot" role="status" aria-label={t('settings.mcp.loading')} />
              ) : (
                <button
                  type="submit"
                  className="nara-icon-btn"
                  title={t('settings.mcp.add')}
                  aria-label={t('settings.mcp.add')}
                  disabled={busyId !== null || !addUrl.trim()}
                >
                  <Plus size={15} />
                </button>
              )}
            </form>
          )}
          {errorKey && (
            <div className="nara-mcp-error" role="alert">
              {t(errorKey)}
            </div>
          )}
        </>
      )}
      {reconnecting && (
        <div className="nara-mcp-note" role="status">
          <span className="nara-mcp-busy-dot" />
          <span>{t(state.status === 'insecure' ? 'settings.mcp.insecure' : 'settings.mcp.unreachable')}</span>
        </div>
      )}
    </section>
  );
}

function ConfirmIconButton<T>({
  icon,
  label,
  confirmLabel,
  target,
  disabled,
  onConfirm,
}: {
  icon: ReactNode;
  label: string;
  confirmLabel: string;
  target: T;
  disabled: boolean;
  onConfirm: (reviewed: T) => void;
}) {
  const [reviewed, setReviewed] = useState<{ target: T } | null>(null);
  if (!reviewed) {
    return (
      <button
        type="button"
        className="nara-icon-btn"
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={() => setReviewed({ target })}
      >
        {icon}
      </button>
    );
  }
  return (
    <button
      type="button"
      className="nara-btn nara-btn-ghost nara-mcp-confirm"
      disabled={disabled}
      autoFocus
      onBlur={() => setReviewed(null)}
      onClick={() => {
        setReviewed(null);
        onConfirm(reviewed.target);
      }}
    >
      {icon}
      <span>{confirmLabel}</span>
    </button>
  );
}

function McpServerRow({
  server,
  expanded,
  busy,
  disabled,
  onToggle,
  onClose,
  onError,
  onClearError,
  onUpdate,
  onSetToken,
  onRemoveToken,
  onSetHeader,
  onRemoveHeader,
  onDelete,
}: {
  server: McpServer;
  expanded: boolean;
  busy: boolean;
  disabled: boolean;
  onToggle: () => void;
  onClose: () => void;
  onError: (key: MessageKey) => void;
  onClearError: () => void;
  onUpdate: (patch: McpServerUpdatePatch) => Promise<ActOutcome>;
  onSetToken: (token: string) => Promise<unknown>;
  onRemoveToken: () => void;
  onSetHeader: (name: string, value: string) => Promise<unknown>;
  onRemoveHeader: (name: string) => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(server.name);
  const [url, setUrl] = useState(server.url ?? '');
  const [confirmingUrl, setConfirmingUrl] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const [headerName, setHeaderName] = useState('');
  const [headerValue, setHeaderValue] = useState('');
  const mountedRef = useRef(true);
  const hasCredentials = server.hasToken || server.headerNames.length > 0;
  const editTicket = server.tickets['management.actions.edit'] ?? '';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => setName(server.name), [server.name]);
  useEffect(() => {
    setUrl(server.url ?? '');
    setConfirmingUrl(null);
    setToken('');
    setHeaderName('');
    setHeaderValue('');
  }, [server.url]);
  useEffect(() => {
    setConfirmingUrl(null);
  }, [editTicket, server.hasToken, server.headerNames.length]);
  useEffect(() => {
    if (expanded) return;
    setName(server.name);
    setUrl(server.url ?? '');
    setConfirmingUrl(null);
    setToken('');
    setHeaderName('');
    setHeaderValue('');
  }, [expanded, server.name, server.url]);

  const commitName = () => {
    const next = name.trim();
    if (!next) setName(server.name);
    else if (next !== server.name) onUpdate({ name: next });
  };

  const trimmedUrl = url.trim();
  const normalizedUrl = trimmedUrl ? normalizeMcpUrl(trimmedUrl, server.urlMaxLength) : null;
  const urlDirty =
    server.url === null
      ? trimmedUrl.length > 0
      : trimmedUrl !== server.url && normalizedUrl !== server.url;
  const urlInvalid = urlDirty && normalizedUrl === null;
  const credentialsBlockedByUrl = urlDirty || confirmingUrl !== null;

  const submitUrl = (event: FormEvent) => {
    event.preventDefault();
    if (disabled || !urlDirty || confirmingUrl !== null) return;
    if (!normalizedUrl) {
      onError('settings.mcp.invalidUrl');
      return;
    }
    if (hasCredentials) {
      onError('settings.mcp.clearCredentialsFirst');
      return;
    }
    onClearError();
    setConfirmingUrl(normalizedUrl);
  };

  const confirmUrlChange = async () => {
    const nextUrl = confirmingUrl;
    setConfirmingUrl(null);
    if (!nextUrl || disabled) return;
    if (hasCredentials) {
      onError('settings.mcp.clearCredentialsFirst');
      return;
    }
    const renamed = name.trim();
    const outcome = await onUpdate({
      ...(renamed && renamed !== server.name ? { name: renamed } : {}),
      url: nextUrl,
      confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
    });
    if (mountedRef.current && outcome.saved) {
      setToken('');
      setHeaderName('');
      setHeaderValue('');
      if (outcome.servers) {
        const updated = outcome.servers.find((entry) => entry.id === server.id);
        setUrl(updated?.url ?? '');
      } else {
        onClose();
      }
    }
  };

  const headerReady = isMcpHeaderName(headerName) && isMcpHeaderValue(headerValue);

  const submitToken = async (event: FormEvent) => {
    event.preventDefault();
    if (!token || credentialsBlockedByUrl) return;
    setToken('');
    await onSetToken(token);
  };

  const submitHeader = async (event: FormEvent) => {
    event.preventDefault();
    if (!headerReady || credentialsBlockedByUrl) return;
    setHeaderName('');
    setHeaderValue('');
    await onSetHeader(headerName, headerValue);
  };

  const applyUpdate = (transport: McpTransport) => {
    const renamed = name.trim();
    const patch = {
      ...(server.transport !== transport ? { transport } : {}),
      ...(renamed && renamed !== server.name ? { name: renamed } : {}),
    };
    if (Object.keys(patch).length > 0) onUpdate(patch);
  };

  return (
    <div className={`nara-mcp-server ${expanded ? 'expanded' : ''}`} data-testid={`nara-mcp-server-${server.id}`}>
      <button type="button" className="nara-mcp-server-head" aria-expanded={expanded} onClick={onToggle}>
        <Plug size={14} className="nara-mcp-server-icon" />
        <span className="nara-mcp-server-text">
          <span className="nara-shortcut-label">{server.name}</span>
          <span className="nara-shortcut-desc nara-mcp-server-url">{server.url ?? t('settings.mcp.privateUrl')}</span>
        </span>
        {hasCredentials && (
          <span className="nara-mcp-server-key" title={t('settings.mcp.credentialsSaved')}>
            <KeyRound size={13} aria-label={t('settings.mcp.credentialsSaved')} />
          </span>
        )}
        {busy ? (
          <span className="nara-mcp-busy-dot" role="status" aria-label={t('settings.mcp.loading')} />
        ) : (
          <ChevronRight size={14} className="nara-mcp-server-chevron" />
        )}
      </button>
      {expanded && (
        <div className="nara-mcp-editor">
          <label className="nara-mcp-field">
            <span className="nara-mcp-field-label">{t('settings.mcp.name')}</span>
            <input
              className="nara-input nara-mcp-input"
              value={name}
              maxLength={60}
              disabled={disabled}
              onChange={(event) => setName(event.target.value)}
              onBlur={commitName}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isImeComposing(event)) event.currentTarget.blur();
              }}
            />
          </label>
          <form className="nara-mcp-field" onSubmit={submitUrl}>
            <span className="nara-mcp-field-label">{t('settings.mcp.url')}</span>
            <span className="nara-mcp-field-controls">
              <input
                className="nara-input nara-mcp-input"
                type="text"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                aria-label={t('settings.mcp.url')}
                aria-invalid={urlInvalid}
                placeholder={
                  server.url === null ? t('settings.mcp.privateUrl') : t('settings.mcp.addPlaceholder')
                }
                value={url}
                disabled={disabled}
                onChange={(event) => {
                  setUrl(event.target.value);
                  setConfirmingUrl(null);
                  onClearError();
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && confirmingUrl !== null) {
                    event.stopPropagation();
                    setConfirmingUrl(null);
                  }
                }}
              />
              <button
                type="submit"
                className="nara-icon-btn"
                title={t('settings.mcp.save')}
                aria-label={t('settings.mcp.save')}
                disabled={disabled || !urlDirty || confirmingUrl !== null}
              >
                <Check size={15} />
              </button>
            </span>
          </form>
          {confirmingUrl !== null && (
            <div className="nara-mcp-endpoint-confirm" role="region" aria-label={t('settings.mcp.confirmEndpointChange')}>
              <span className="nara-mcp-endpoint-confirm-text">
                {t('settings.mcp.endpointChangeHint')}
              </span>
              <span className="nara-mcp-endpoint-confirm-actions">
                <button
                  type="button"
                  className="nara-btn nara-btn-ghost nara-mcp-confirm"
                  disabled={disabled}
                  onClick={() => void confirmUrlChange()}
                >
                  <Check size={14} />
                  <span>{t('settings.mcp.confirmEndpointChange')}</span>
                </button>
                <button
                  type="button"
                  className="nara-icon-btn"
                  title={t('common.cancel')}
                  aria-label={t('common.cancel')}
                  disabled={disabled}
                  onClick={() => setConfirmingUrl(null)}
                >
                  <X size={14} />
                </button>
              </span>
            </div>
          )}
          <div className="nara-mcp-field">
            <span className="nara-mcp-field-label">{t('settings.mcp.transport')}</span>
            <div className="nara-appearance-segmented" role="radiogroup" aria-label={t('settings.mcp.transport')}>
              {TRANSPORTS.map((transport, index) => (
                <button
                  key={transport}
                  type="button"
                  role="radio"
                  aria-checked={server.transport === transport}
                  tabIndex={server.transport === transport ? 0 : -1}
                  className={`nara-appearance-segment-btn ${server.transport === transport ? 'active' : ''}`}
                  disabled={disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => applyUpdate(transport)}
                  onKeyDown={(event) => {
                    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
                    event.preventDefault();
                    applyUpdate(TRANSPORTS[(index + 1) % TRANSPORTS.length]!);
                  }}
                >
                  {TRANSPORT_LABELS[transport]}
                </button>
              ))}
            </div>
          </div>
          <form className="nara-mcp-field" onSubmit={(event) => void submitToken(event)}>
            <span className="nara-mcp-field-label">{t('settings.mcp.token')}</span>
            <span className="nara-mcp-field-controls">
              <input
                className="nara-input nara-mcp-input"
                type="password"
                autoComplete="off"
                aria-label={t('settings.mcp.token')}
                placeholder={server.hasToken ? '••••••••' : ''}
                value={token}
                disabled={disabled || (credentialsBlockedByUrl && !token)}
                onChange={(event) => setToken(event.target.value)}
              />
              {token ? (
                <button
                  type="submit"
                  className="nara-icon-btn"
                  title={t('settings.mcp.save')}
                  aria-label={t('settings.mcp.save')}
                  disabled={disabled || credentialsBlockedByUrl}
                >
                  <Check size={15} />
                </button>
              ) : (
                server.hasToken && (
                  <ConfirmIconButton
                    icon={<X size={15} />}
                    label={t('settings.mcp.removeToken')}
                    confirmLabel={t('settings.mcp.removeToken')}
                    target={server}
                    disabled={disabled}
                    onConfirm={onRemoveToken}
                  />
                )
              )}
            </span>
          </form>
          <form className="nara-mcp-field" onSubmit={(event) => void submitHeader(event)}>
            <span className="nara-mcp-field-label">{t('settings.mcp.headers')}</span>
            <span className="nara-mcp-field-controls nara-mcp-headers">
              {server.headerNames.map((header) => (
                <span key={header} className="nara-settings-pill nara-mcp-header-pill">
                  <span>{header}</span>
                  <button
                    type="button"
                    title={t('settings.mcp.removeHeader', { name: header })}
                    aria-label={t('settings.mcp.removeHeader', { name: header })}
                    disabled={disabled}
                    onClick={() => onRemoveHeader(header)}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
              <span className="nara-mcp-header-add">
                <input
                  className="nara-input nara-mcp-input"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t('settings.mcp.headerName')}
                  aria-label={t('settings.mcp.headerName')}
                  aria-invalid={headerName.trim() !== '' && !isMcpHeaderName(headerName)}
                  value={headerName}
                  disabled={disabled || (credentialsBlockedByUrl && !headerName && !headerValue)}
                  onChange={(event) => setHeaderName(event.target.value)}
                />
                <input
                  className="nara-input nara-mcp-input"
                  type="password"
                  autoComplete="off"
                  placeholder={t('settings.mcp.headerValue')}
                  aria-label={t('settings.mcp.headerValue')}
                  aria-invalid={headerValue !== '' && !isMcpHeaderValue(headerValue)}
                  value={headerValue}
                  disabled={disabled || (credentialsBlockedByUrl && !headerName && !headerValue)}
                  onChange={(event) => setHeaderValue(event.target.value)}
                />
                <button
                  type="submit"
                  className="nara-icon-btn"
                  title={t('settings.mcp.save')}
                  aria-label={t('settings.mcp.save')}
                  disabled={disabled || !headerReady || credentialsBlockedByUrl}
                >
                  <Check size={15} />
                </button>
              </span>
            </span>
          </form>
          <div className="nara-mcp-editor-foot">
            <ConfirmIconButton
              icon={<Trash2 size={14} />}
              label={t('settings.mcp.delete')}
              confirmLabel={t('settings.mcp.confirmDelete')}
              target={server}
              disabled={disabled}
              onConfirm={onDelete}
            />
          </div>
        </div>
      )}
    </div>
  );
}
