import { isLoopbackProviderUrl } from '@cindy/model-providers';
import { z } from 'zod';
import type { McpImportServer } from '../../shared/mcpImport.js';
import { parseImportDeepLink } from '../importDeepLink.js';
import { isUnsafeMcpServerId, validateCustomMcpConfig } from '../maker-host/custom-mcp-store.js';

const MAX_HEADERS = 24;
const TRANSPORT_HEADERS = new Set([
  'accept', 'connection', 'content-length', 'content-type', 'expect', 'host', 'keep-alive',
  'last-event-id', 'mcp-protocol-version', 'mcp-session-id', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const payloadSchema = z.object({
  id: z.string().max(30).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  name: z.string().trim().min(1).max(60).regex(/^\P{C}+$/u),
  transport: z.enum(['http', 'sse']).default('http'),
  url: z.string().max(2048),
  headers: z.unknown().optional(),
}).strict();

function parseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash)
    throw new Error('url cannot contain credentials, a query or a fragment');
  if (url.protocol !== 'https:' && !isLoopbackProviderUrl(url.href))
    throw new Error('url must use https unless it is a loopback address');
  return url.href;
}

function parseAuthorization(value: string): string {
  const [, scheme, credentials] = /^(\S+) +(\S.*)$/.exec(value) ?? [];
  if (!scheme || !credentials) throw new Error('authorization needs a scheme and credentials');
  if (scheme.toLowerCase() !== 'bearer') return value;
  if (/\s/.test(credentials)) throw new Error('bearer token cannot contain spaces');
  return `Bearer ${credentials}`;
}

function parseHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('headers must be an object');
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) throw new Error('too many headers');
  const seen = new Set<string>();
  const headers: Record<string, string> = {};
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (!name || name !== name.trim() || name.length > 128 || isUnsafeMcpServerId(key) || TRANSPORT_HEADERS.has(key) || seen.has(key))
      throw new Error('header names must be unique HTTP tokens that the transport does not manage');
    if (typeof value !== 'string' || !value.trim() || value.length > 4096)
      throw new Error('header values must be non-empty bounded strings');
    seen.add(key);
    if (key === 'authorization') headers.Authorization = parseAuthorization(value.trim());
    else headers[name] = value.trim();
  }
  return headers;
}

export function parseMcpImport(value: unknown): McpImportServer {
  const payload = payloadSchema.parse(value);
  const server = { ...payload, url: parseUrl(payload.url), headers: parseHeaders(payload.headers) };
  const validation = validateCustomMcpConfig({ ...server, id: 'custom_import' });
  if (!validation.ok) throw new Error(validation.message);
  return server;
}

export function parseMcpImportFromRest(rest: string): McpImportServer | null {
  return parseImportDeepLink(rest, 'mcp/import', parseMcpImport);
}
