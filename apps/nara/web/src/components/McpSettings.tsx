import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronRight, KeyRound, Monitor, Plug, Plus, Trash2, X } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import {
  DEVICE_MANAGE_UNSUPPORTED,
  createMcpSettingsClient,
  deviceManageErrorCode,
  normalizeMcpUrl,
  type DeviceManage,
  type McpServer,
  type McpSettingsClient,
  type McpTransport,
} from '../mcpSettings';
import type { RunnerDevice } from '../types';

const RETRY_UNREACHABLE_MS = 10_000;
const TRANSPORTS: readonly McpTransport[] = ['http', 'sse'];
const TRANSPORT_LABELS: Readonly<Record<McpTransport, string>> = { http: 'HTTP', sse: 'SSE' };

type DeviceState =
  | { status: 'loading' | 'unsupported' | 'unreachable' }
  | { status: 'ready'; servers: McpServer[] };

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
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [addUrl, setAddUrl] = useState('');
  const busyRef = useRef(false);
  const aliveRef = useRef(true);

  const settle = useCallback((err: unknown) => {
    setState({
      status: deviceManageErrorCode(err) === DEVICE_MANAGE_UNSUPPORTED ? 'unsupported' : 'unreachable',
    });
  }, []);

  const load = useCallback(async () => {
    if (busyRef.current) return;
    try {
      const servers = await client.list(deviceId);
      if (aliveRef.current && !busyRef.current) setState({ status: 'ready', servers });
    } catch (err) {
      if (aliveRef.current && !busyRef.current) settle(err);
    }
  }, [client, deviceId, settle]);

  useEffect(() => {
    aliveRef.current = true;
    void load();
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => {
      aliveRef.current = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [load]);

  useEffect(() => {
    if (state.status !== 'unreachable') return;
    const timer = window.setInterval(() => void load(), RETRY_UNREACHABLE_MS);
    return () => window.clearInterval(timer);
  }, [state.status, load]);

  const act = useCallback(
    async (id: string, run: () => Promise<McpServer[]>): Promise<McpServer[] | null> => {
      if (busyRef.current) return null;
      busyRef.current = true;
      setBusyId(id);
      setErrorKey(null);
      try {
        const servers = await run();
        if (aliveRef.current) setState({ status: 'ready', servers });
        return servers;
      } catch (err) {
        if (!aliveRef.current) return null;
        if (deviceManageErrorCode(err) === DEVICE_MANAGE_UNSUPPORTED) settle(err);
        else setErrorKey('settings.mcp.failed');
        return null;
      } finally {
        busyRef.current = false;
        if (aliveRef.current) {
          setBusyId(null);
          void load();
        }
      }
    },
    [load, settle],
  );

  const servers = state.status === 'ready' ? state.servers : [];

  const submitAdd = async (event: FormEvent) => {
    event.preventDefault();
    const url = normalizeMcpUrl(addUrl);
    if (!url) {
      setErrorKey('settings.mcp.invalidUrl');
      return;
    }
    const known = new Set(servers.map((server) => server.id));
    const next = await act('add', () => client.add(deviceId, url));
    if (!next) return;
    setAddUrl('');
    setExpandedId(next.find((server) => !known.has(server.id))?.id ?? null);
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
      {state.status === 'unreachable' && (
        <div className="nara-mcp-note">
          <span className="nara-mcp-busy-dot" />
          <span>{t('settings.mcp.unreachable')}</span>
        </div>
      )}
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
              onSetToken={(token) => act(server.id, () => client.setToken(deviceId, server.id, token))}
              onRemoveToken={() => void act(server.id, () => client.removeToken(deviceId, server.id))}
              onSetHeader={(name, value) => act(server.id, () => client.setHeader(deviceId, server.id, name, value))}
              onRemoveHeader={(name) => void act(server.id, () => client.removeHeader(deviceId, server.id, name))}
              onDelete={() => void act(server.id, () => client.remove(deviceId, server.id))}
            />
          ))}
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
          {errorKey && (
            <div className="nara-mcp-error" role="alert">
              {t(errorKey)}
            </div>
          )}
        </>
      )}
    </section>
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
  onSetToken: (token: string) => Promise<unknown>;
  onRemoveToken: () => void;
  onSetHeader: (name: string, value: string) => Promise<unknown>;
  onRemoveHeader: (name: string) => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(server.name);
  const [token, setToken] = useState('');
  const [headerName, setHeaderName] = useState('');
  const [headerValue, setHeaderValue] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const hasCredentials = server.hasToken || server.headerNames.length > 0;

  useEffect(() => setName(server.name), [server.name]);
  useEffect(() => {
    if (!expanded) setConfirmingDelete(false);
  }, [expanded]);

  const commitName = () => {
    const next = name.trim();
    if (!next) setName(server.name);
    else if (next !== server.name) onUpdate({ name: next });
  };

  const submitToken = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    if (await onSetToken(token)) setToken('');
  };

  const submitHeader = async (event: FormEvent) => {
    event.preventDefault();
    if (!headerName.trim() || !headerValue) return;
    if (await onSetHeader(headerName, headerValue)) {
      setHeaderName('');
      setHeaderValue('');
    }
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
                if (event.key === 'Enter') event.currentTarget.blur();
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
                  onClick={() => {
                    if (server.transport !== transport) onUpdate({ transport });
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
                onChange={(event) => setToken(event.target.value)}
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
                  <button
                    type="button"
                    className="nara-icon-btn"
                    title={t('settings.mcp.removeToken')}
                    aria-label={t('settings.mcp.removeToken')}
                    disabled={disabled}
                    onClick={onRemoveToken}
                  >
                    <X size={15} />
                  </button>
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
                  value={headerName}
                  disabled={disabled}
                  onChange={(event) => setHeaderName(event.target.value)}
                />
                <input
                  className="nara-input nara-mcp-input"
                  type="password"
                  autoComplete="off"
                  placeholder={t('settings.mcp.headerValue')}
                  aria-label={t('settings.mcp.headerValue')}
                  value={headerValue}
                  disabled={disabled}
                  onChange={(event) => setHeaderValue(event.target.value)}
                />
                <button
                  type="submit"
                  className="nara-icon-btn"
                  title={t('settings.mcp.save')}
                  aria-label={t('settings.mcp.save')}
                  disabled={disabled || !headerName.trim() || !headerValue}
                >
                  <Check size={15} />
                </button>
              </span>
            </span>
          </form>
          <div className="nara-mcp-editor-foot">
            {confirmingDelete ? (
              <button
                type="button"
                className="nara-btn nara-btn-ghost nara-mcp-delete-confirm"
                disabled={disabled}
                onClick={onDelete}
                onBlur={() => setConfirmingDelete(false)}
                autoFocus
              >
                <Trash2 size={13} />
                <span>{t('settings.mcp.confirmDelete')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="nara-icon-btn"
                title={t('settings.mcp.delete')}
                aria-label={t('settings.mcp.delete')}
                disabled={disabled}
                onClick={() => setConfirmingDelete(true)}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
