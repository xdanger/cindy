import { randomUuid } from './net/browserCrypto';

export type McpTransport = 'http' | 'sse';

export type DeviceManageCommand =
  | { operation: 'list'; section: 'mcp'; offset?: number }
  | { operation: 'run'; actionId: string; operationId: string; values: Record<string, string> }
  | { operation: 'status'; operationId: string };

export interface DeviceManageField {
  name: string;
  value?: string;
  maxLength?: number;
  options?: Array<{ value: string }>;
}

export interface DeviceManageAction {
  id: string;
  label: string;
  confirmation?: string;
  fields: DeviceManageField[];
}

export interface DeviceManageItem {
  id: string;
  label: string;
  actions: DeviceManageAction[];
}

export type DeviceManagePhase =
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'unknown';

export type DeviceManageResult =
  | { kind: 'page'; items: DeviceManageItem[]; nextOffset?: number }
  | { kind: 'operation'; operationId: string; phase: DeviceManagePhase; code?: string };

export type DeviceManage = (
  deviceId: string,
  command: DeviceManageCommand,
) => Promise<DeviceManageResult>;

export const DEVICE_MANAGE_UNSUPPORTED = 'DEVICE_MANAGE_UNSUPPORTED';
export const DEVICE_MANAGE_OUTDATED = 'DEVICE_MANAGE_OUTDATED';
export const DEVICE_MANAGE_INSECURE = 'DEVICE_MANAGE_INSECURE';
export const DEVICE_MANAGE_INVALID = 'DEVICE_MANAGE_INVALID';
export const MCP_OPERATION_UNCONFIRMED = 'MCP_OPERATION_UNCONFIRMED';
export const MCP_SERVER_CHANGED = 'MCP_SERVER_CHANGED';
export const MCP_CLEAR_CREDENTIALS_FIRST = 'MANAGEMENT_MCP_CLEAR_CREDENTIALS_FIRST';
export const MCP_ENDPOINT_CHANGE_CONFIRMATION = 'management.mcpEndpointChange';
export const MCP_CONFIRMATION_REQUIRED = 'MANAGEMENT_CONFIRMATION_REQUIRED';
export const MCP_URL_MAX_LENGTH = 512;

const PHASES: readonly DeviceManagePhase[] = [
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
  'unknown',
];

const UNSUPPORTED_REPLY_CODES = new Set(['MANAGEMENT_UNAVAILABLE', 'UNSUPPORTED_CAPABILITY']);

export function deviceManageError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

export function deviceManageErrorCode(err: unknown): string | null {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseField(raw: unknown): DeviceManageField | null {
  const field = record(raw);
  if (!field || typeof field.name !== 'string') return null;
  const options = Array.isArray(field.options)
    ? field.options.flatMap((option) => {
        const value = record(option)?.value;
        return typeof value === 'string' ? [{ value }] : [];
      })
    : undefined;
  const maxLength =
    typeof field.maxLength === 'number' && Number.isInteger(field.maxLength) && field.maxLength > 0
      ? field.maxLength
      : undefined;
  return {
    name: field.name,
    ...(typeof field.value === 'string' ? { value: field.value } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(options ? { options } : {}),
  };
}

function parseItem(raw: unknown): DeviceManageItem | null {
  const item = record(raw);
  if (!item || typeof item.id !== 'string' || typeof item.label !== 'string') return null;
  if (!Array.isArray(item.actions)) return null;
  const actions: DeviceManageAction[] = [];
  for (const rawAction of item.actions) {
    const action = record(rawAction);
    if (!action || typeof action.id !== 'string' || typeof action.label !== 'string') return null;
    const fields = Array.isArray(action.fields) ? action.fields.map(parseField) : [];
    if (fields.some((field) => field === null)) return null;
    actions.push({
      id: action.id,
      label: action.label,
      ...(typeof action.confirmation === 'string' ? { confirmation: action.confirmation } : {}),
      fields: fields as DeviceManageField[],
    });
  }
  return { id: item.id, label: item.label, actions };
}

export function parseDeviceManageReply(raw: unknown): DeviceManageResult {
  const reply = record(raw);
  if (!reply) throw deviceManageError(DEVICE_MANAGE_INVALID);
  if (reply.ok !== true) {
    const code = typeof reply.code === 'string' ? reply.code : DEVICE_MANAGE_INVALID;
    throw deviceManageError(UNSUPPORTED_REPLY_CODES.has(code) ? DEVICE_MANAGE_UNSUPPORTED : code);
  }
  const management = record(reply.management);
  if (management?.kind === 'page' && Array.isArray(management.items)) {
    const items = management.items.map(parseItem);
    if (items.some((item) => item === null)) throw deviceManageError(DEVICE_MANAGE_INVALID);
    return {
      kind: 'page',
      items: items as DeviceManageItem[],
      ...(typeof management.nextOffset === 'number' ? { nextOffset: management.nextOffset } : {}),
    };
  }
  if (
    management?.kind === 'operation' &&
    typeof management.operationId === 'string' &&
    PHASES.includes(management.phase as DeviceManagePhase)
  ) {
    return {
      kind: 'operation',
      operationId: management.operationId,
      phase: management.phase as DeviceManagePhase,
      ...(typeof management.code === 'string' ? { code: management.code } : {}),
    };
  }
  throw deviceManageError(DEVICE_MANAGE_INVALID);
}

export interface McpServer {
  id: string;
  name: string;
  url: string | null;
  urlMaxLength: number;
  transport: McpTransport;
  hasToken: boolean;
  headerNames: string[];
  tickets: Readonly<Record<string, string>>;
  confirmations: Readonly<Record<string, string>>;
}

export interface McpServerUpdatePatch {
  name?: string;
  transport?: McpTransport;
  url?: string;
  confirmation?: typeof MCP_ENDPOINT_CHANGE_CONFIRMATION;
}

export interface McpListing {
  servers: McpServer[];
  createTicket: string | null;
}

const CREATE_ITEM_ID = 'mcp:create';
const ACTION = {
  create: 'management.actions.create',
  edit: 'management.actions.edit',
  setToken: 'management.setToken',
  removeToken: 'management.removeToken',
  setHeader: 'management.setHeader',
  removeHeader: 'management.removeHeader',
  delete: 'management.actions.delete',
} as const;

function fieldOf(item: DeviceManageItem, label: string, name: string): DeviceManageField | undefined {
  return item.actions
    .find((action) => action.label === label)
    ?.fields.find((field) => field.name === name);
}

export function mcpListingFromItems(items: readonly DeviceManageItem[]): McpListing {
  return {
    createTicket:
      items
        .find((item) => item.id === CREATE_ITEM_ID)
        ?.actions.find((action) => action.label === ACTION.create)?.id ?? null,
    servers: items
      .filter((item) => item.id !== CREATE_ITEM_ID)
      .map((item) => ({
        id: item.id,
        name: item.label,
        url: fieldOf(item, ACTION.edit, 'url')?.value || null,
        urlMaxLength: fieldOf(item, ACTION.edit, 'url')?.maxLength ?? MCP_URL_MAX_LENGTH,
        transport: fieldOf(item, ACTION.edit, 'transport')?.value === 'sse' ? 'sse' : 'http',
        hasToken: item.actions.some((action) => action.label === ACTION.removeToken),
        headerNames: (fieldOf(item, ACTION.removeHeader, 'headerName')?.options ?? []).map(
          (option) => option.value,
        ),
        tickets: Object.fromEntries(item.actions.map((action) => [action.label, action.id])),
        confirmations: Object.fromEntries(
          item.actions
            .filter(
              (action): action is DeviceManageAction & { confirmation: string } =>
                typeof action.confirmation === 'string' && action.confirmation.length > 0,
            )
            .map((action) => [action.label, action.confirmation]),
        ),
      })),
  };
}

export function normalizeMcpUrl(input: string, maxLength = MCP_URL_MAX_LENGTH): string | null {
  const text = input.trim();
  if (!text) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    return null;
  }
  if (!hasScheme && !url.hostname.includes('.') && url.hostname !== 'localhost') return null;
  if (url.href.length > maxLength) return null;
  return url.href;
}

const GENERIC_HOST_LABELS = new Set(['mcp', 'api', 'www', 'app']);
const MCP_NAME_MAX = 60;

export function mcpNameFromUrl(href: string): string {
  const host = new URL(href).hostname;
  if (/^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')) return host.slice(0, MCP_NAME_MAX);
  const labels = host.split('.').slice(0, -1);
  const meaningful = labels.filter((label) => !GENERIC_HOST_LABELS.has(label));
  const label = meaningful[meaningful.length - 1] ?? labels[labels.length - 1] ?? host;
  return (label.charAt(0).toUpperCase() + label.slice(1)).slice(0, MCP_NAME_MAX);
}

export function mcpTransportFromUrl(href: string): McpTransport {
  return /\/sse\/?$/i.test(new URL(href).pathname) ? 'sse' : 'http';
}

const POLL_INTERVAL_MS = 350;
const POLL_BUDGET_MS = 60_000;
const RECONCILE_ATTEMPTS = 4;
const MAX_PAGES = 256;

export interface McpSettingsClientOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  newId?: () => string;
}

function isDeviceRefusal(err: unknown): boolean {
  const code = deviceManageErrorCode(err);
  return code !== null && code !== DEVICE_MANAGE_INVALID && /^(?:MANAGEMENT_|DEVICE_MANAGE_|INVALID_PARAMS$)/.test(code);
}

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,512}$/;
const HTTP_HEADER_VALUE_RE = /^[\x20-\x7e]{1,8192}$/;
const RESERVED_HEADER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export function isMcpHeaderName(name: string): boolean {
  const trimmed = name.trim();
  return HTTP_HEADER_NAME_RE.test(trimmed) && !RESERVED_HEADER_NAMES.has(trimmed);
}

export function isMcpHeaderValue(value: string): boolean {
  return HTTP_HEADER_VALUE_RE.test(value) && value.trim() !== '';
}

export function createMcpSettingsClient(manage: DeviceManage, options: McpSettingsClientOptions = {}) {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUuid;

  async function listItems(deviceId: string): Promise<DeviceManageItem[]> {
    const items: DeviceManageItem[] = [];
    let offset: number | undefined = 0;
    for (let page = 0; offset !== undefined; page++) {
      if (page >= MAX_PAGES) throw deviceManageError(DEVICE_MANAGE_INVALID);
      const result: DeviceManageResult = await manage(deviceId, { operation: 'list', section: 'mcp', offset });
      if (result.kind !== 'page') throw deviceManageError(DEVICE_MANAGE_INVALID);
      if (result.nextOffset !== undefined && result.nextOffset <= offset) {
        throw deviceManageError(DEVICE_MANAGE_INVALID);
      }
      items.push(...result.items);
      offset = result.nextOffset;
    }
    return items;
  }

  async function settleOperation(
    deviceId: string,
    operationId: string,
    start: () => Promise<DeviceManageResult>,
  ): Promise<void> {
    const deadline = now() + POLL_BUDGET_MS;
    let lostReplies = 0;
    let request = start;
    for (;;) {
      let result: DeviceManageResult;
      try {
        result = await request();
      } catch (err) {
        if (isDeviceRefusal(err)) throw err;
        if (++lostReplies >= RECONCILE_ATTEMPTS || now() >= deadline) {
          throw deviceManageError(MCP_OPERATION_UNCONFIRMED);
        }
        await sleep(POLL_INTERVAL_MS);
        request = () => manage(deviceId, { operation: 'status', operationId });
        continue;
      }
      if (result.kind !== 'operation' || result.operationId !== operationId) {
        if (++lostReplies >= RECONCILE_ATTEMPTS || now() >= deadline) {
          throw deviceManageError(MCP_OPERATION_UNCONFIRMED);
        }
        await sleep(POLL_INTERVAL_MS);
        request = () => manage(deviceId, { operation: 'status', operationId });
        continue;
      }
      if (result.phase === 'succeeded') return;
      if (result.phase === 'failed' && result.code === MCP_CLEAR_CREDENTIALS_FIRST) {
        throw deviceManageError(MCP_CLEAR_CREDENTIALS_FIRST);
      }
      if (result.phase !== 'running' && result.phase !== 'waiting') {
        throw deviceManageError(MCP_OPERATION_UNCONFIRMED);
      }
      if (now() >= deadline) throw deviceManageError(MCP_OPERATION_UNCONFIRMED);
      await sleep(POLL_INTERVAL_MS);
      request = () => manage(deviceId, { operation: 'status', operationId });
    }
  }

  async function run(
    deviceId: string,
    reviewedTicket: string | null | undefined,
    values: Record<string, string>,
  ): Promise<void> {
    if (!reviewedTicket) throw deviceManageError(MCP_SERVER_CHANGED);
    const operationId = newId();
    try {
      await settleOperation(deviceId, operationId, () =>
        manage(deviceId, { operation: 'run', actionId: reviewedTicket, operationId, values }),
      );
    } catch (err) {
      const code = deviceManageErrorCode(err);
      if (code === 'MANAGEMENT_ACTION_EXPIRED' || code === 'MANAGEMENT_CHANGED') {
        throw deviceManageError(MCP_SERVER_CHANGED);
      }
      throw err;
    }
  }

  return {
    list: async (deviceId: string) => mcpListingFromItems(await listItems(deviceId)),
    add: (deviceId: string, createTicket: string | null, url: string) =>
      run(deviceId, createTicket, {
        name: mcpNameFromUrl(url),
        url,
        transport: mcpTransportFromUrl(url),
      }),
    update: (deviceId: string, server: McpServer, patch: McpServerUpdatePatch) => {
      const name = (patch.name ?? server.name).trim();
      if (!name || name.length > MCP_NAME_MAX) {
        return Promise.reject(deviceManageError('MANAGEMENT_INVALID_INPUT'));
      }
      const values: Record<string, string> = {
        name,
        transport: patch.transport ?? server.transport,
      };
      if (patch.url !== undefined) {
        const rawUrl = patch.url.trim();
        if (!rawUrl) {
          return Promise.reject(deviceManageError('MANAGEMENT_INVALID_INPUT'));
        }
        const normalized = normalizeMcpUrl(rawUrl, server.urlMaxLength);
        if (!normalized) {
          return Promise.reject(deviceManageError('MANAGEMENT_INVALID_INPUT'));
        }
        const urlChanging =
          server.url === null || (rawUrl !== server.url && normalized !== server.url);
        if (urlChanging) {
          if (server.hasToken || server.headerNames.length > 0) {
            return Promise.reject(deviceManageError(MCP_CLEAR_CREDENTIALS_FIRST));
          }
          const requiredConfirmation =
            server.confirmations[ACTION.edit] ?? MCP_ENDPOINT_CHANGE_CONFIRMATION;
          if (patch.confirmation !== requiredConfirmation) {
            return Promise.reject(deviceManageError(MCP_CONFIRMATION_REQUIRED));
          }
          values.url = normalized;
        }
      }
      return run(deviceId, server.tickets[ACTION.edit], values);
    },
    setToken: (deviceId: string, server: McpServer, bearerToken: string) =>
      run(deviceId, server.tickets[ACTION.setToken], { bearerToken }),
    removeToken: (deviceId: string, server: McpServer) => run(deviceId, server.tickets[ACTION.removeToken], {}),
    setHeader: (deviceId: string, server: McpServer, headerName: string, headerValue: string) =>
      run(deviceId, server.tickets[ACTION.setHeader], { headerName: headerName.trim(), headerValue }),
    removeHeader: (deviceId: string, server: McpServer, headerName: string) =>
      run(deviceId, server.tickets[ACTION.removeHeader], { headerName }),
    remove: (deviceId: string, server: McpServer) => run(deviceId, server.tickets[ACTION.delete], {}),
  };
}

export type McpSettingsClient = ReturnType<typeof createMcpSettingsClient>;
