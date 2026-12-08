import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, ChevronRight, KeyRound, Monitor, Plug, Plus, Trash2, X } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from './ComposerPickers';
import {
  DEVICE_MANAGE_INSECURE,
  DEVICE_MANAGE_OUTDATED,
  DEVICE_MANAGE_UNSUPPORTED,
  MCP_OPERATION_UNCONFIRMED,
  MCP_SERVER_CHANGED,
  createMcpSettingsClient,
  deviceManageErrorCode,
  isMcpHeaderName,
  normalizeMcpUrl,
  type DeviceManage,
  type McpServer,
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

const ACTION_ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  [MCP_SERVER_CHANGED]: 'settings.mcp.changed',
  [DEVICE_MANAGE_INSECURE]: 'settings.mcp.insecure',
  [MCP_OPERATION_UNCONFIRMED]: 'settings.mcp.unconfirmed',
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
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [addUrl, setAddUrl] = useState('');
  const busyRef = useRef(false);
  const aliveRef = useRef(true);
  const readGenerationRef = useRef(0);
  const readInFlightRef = useRef<Promise<McpServer[] | null> | null>(null);

  const load = useCallback(
    (force = false): Promise<McpServer[] | null> => {
      if (!force && readInFlightRef.current) return readInFlightRef.current;
      const generation = ++readGenerationRef.current;
      const current = () => aliveRef.current && generation === readGenerationRef.current;
      const read = (async (): Promise<McpServer[] | null> => {
        try {
          const listing = await client.list(deviceId);
          if (!current()) return null;
          setState({ status: 'ready', ...listing });
          setReconnecting(false);
          return listing.servers;
        } catch (err) {
          if (!current()) return null;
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
      })();
      readInFlightRef.current = read;
      void read.finally(() => {
        if (readInFlightRef.current === read) readInFlightRef.current = null;
      });
      return read;
    },
    [client, deviceId],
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
    async (id: string, run: () => Promise<void>): Promise<McpServer[] | null> => {
      if (busyRef.current) return null;
      busyRef.current = true;
      readGenerationRef.current += 1;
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
      busyRef.current = false;
      if (aliveRef.current) setBusyId(null);
      return saved ? (servers ?? []) : null;
    },
    [load],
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
    const next = await act('add', () => client.add(deviceId, createTicket, url));
    if (!next) return;
    setAddUrl('');
    const added = next.filter((server) => !known.has(server.id));
    const matching = added.length === 1 ? added : added.filter((server) => server.url === url);
    setExpandedId(matching.length === 1 ? matching[0]!.id : null);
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
          {servers.map((server) => (
            <McpServerRow
              key={server.id}
              server={server}
              expanded={expandedId === server.id}
              busy={busyId === server.id}
              disabled={busyId !== null}
              onToggle={() => setExpandedId((current) => (current === server.id ? null : server.id))}
              onUpdate={(patch) => void act(server.id, () => client.update(deviceId, server, patch))}
              onSetToken={(reviewed, token) => act(server.id, () => client.setToken(deviceId, reviewed, token))}
              onRemoveToken={(reviewed) => void act(server.id, () => client.removeToken(deviceId, reviewed))}
              onSetHeader={(reviewed, name, value) =>
                act(server.id, () => client.setHeader(deviceId, reviewed, name, value))
              }
              onRemoveHeader={(name) => void act(server.id, () => client.removeHeader(deviceId, server, name))}
              onDelete={(reviewed) => void act(server.id, () => client.remove(deviceId, reviewed))}
            />
          ))}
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
  onUpdate: (patch: { name?: string; transport?: McpTransport }) => void;
  onSetToken: (reviewed: McpServer, token: string) => Promise<unknown>;
  onRemoveToken: (reviewed: McpServer) => void;
  onSetHeader: (reviewed: McpServer, name: string, value: string) => Promise<unknown>;
  onRemoveHeader: (name: string) => void;
  onDelete: (reviewed: McpServer) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(server.name);
  const [token, setToken] = useState('');
  const [headerName, setHeaderName] = useState('');
  const [headerValue, setHeaderValue] = useState('');
  const hasCredentials = server.hasToken || server.headerNames.length > 0;

  useEffect(() => setName(server.name), [server.name]);

  const commitName = () => {
    const next = name.trim();
    if (!next) setName(server.name);
    else if (next !== server.name) onUpdate({ name: next });
  };

  const tokenReviewedRef = useRef<McpServer | null>(null);
  const headerReviewedRef = useRef<McpServer | null>(null);

  const editToken = (next: string) => {
    if (!token) tokenReviewedRef.current = server;
    setToken(next);
  };

  const editHeader = (nextName: string, nextValue: string) => {
    if (!headerName && !headerValue) headerReviewedRef.current = server;
    setHeaderName(nextName);
    setHeaderValue(nextValue);
  };

  const submitToken = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    const reviewed = tokenReviewedRef.current ?? server;
    tokenReviewedRef.current = null;
    setToken('');
    await onSetToken(reviewed, token);
  };

  const submitHeader = async (event: FormEvent) => {
    event.preventDefault();
    if (!isMcpHeaderName(headerName) || !headerValue) return;
    const reviewed = headerReviewedRef.current ?? server;
    headerReviewedRef.current = null;
    setHeaderName('');
    setHeaderValue('');
    await onSetHeader(reviewed, headerName, headerValue);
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
          <div className="nara-mcp-field">
            <span className="nara-mcp-field-label">{t('settings.mcp.transport')}</span>
            <div className="nara-appearance-segmented" role="radiogroup" aria-label={t('settings.mcp.transport')}>
              {TRANSPORTS.map((transport) => (
                <button
                  key={transport}
                  type="button"
                  role="radio"
                  aria-checked={server.transport === transport}
                  className={`nara-appearance-segment-btn ${server.transport === transport ? 'active' : ''}`}
                  disabled={disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const renamed = name.trim();
                    const patch = {
                      ...(server.transport !== transport ? { transport } : {}),
                      ...(renamed && renamed !== server.name ? { name: renamed } : {}),
                    };
                    if (Object.keys(patch).length > 0) onUpdate(patch);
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
                disabled={disabled}
                onChange={(event) => editToken(event.target.value)}
              />
              {token ? (
                <button
                  type="submit"
                  className="nara-icon-btn"
                  title={t('settings.mcp.save')}
                  aria-label={t('settings.mcp.save')}
                  disabled={disabled}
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
                  disabled={disabled}
                  onChange={(event) => editHeader(event.target.value, headerValue)}
                />
                <input
                  className="nara-input nara-mcp-input"
                  type="password"
                  autoComplete="off"
                  placeholder={t('settings.mcp.headerValue')}
                  aria-label={t('settings.mcp.headerValue')}
                  value={headerValue}
                  disabled={disabled}
                  onChange={(event) => editHeader(headerName, event.target.value)}
                />
                <button
                  type="submit"
                  className="nara-icon-btn"
                  title={t('settings.mcp.save')}
                  aria-label={t('settings.mcp.save')}
                  disabled={disabled || !isMcpHeaderName(headerName) || !headerValue}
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
