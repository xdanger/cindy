const GHOST_CALL_TOOL = /^(?:mcp__cindy(?:_ghosts)?__|mcp:cindy(?:_ghosts)?:)ghost_call$/;
const GHOST_INFO_TOOL = /^(?:mcp__cindy(?:_ghosts)?__|mcp:cindy(?:_ghosts)?:)ghost_info$/;
const IDENTITY_FIELDS = new Set(['ghost_id', 'namespace', 'tool']);
const INSTANCE_PREFIX = /^(?:_ns__[a-z0-9][a-z0-9-]*__|_root__|_ns\/[a-z0-9][a-z0-9-]*\/)/;
const NAME_MAX = 256;
const INFO_PREFIX =
  /^\s*\{\s*"ok"\s*:\s*true\s*,\s*"ghost"\s*:\s*\{\s*"id"\s*:\s*("(?:[^"\\]|\\.)*")\s*,(?:\s*"namespace"\s*:\s*(null|"(?:[^"\\]|\\.)*")\s*,)?\s*"name"\s*:\s*("(?:[^"\\]|\\.)*")/;

export interface PluginCallInput {
  id: string;
  namespace?: string | null;
  tool: string;
  args?: unknown;
  details?: unknown;
}

export type PluginNames = ReadonlyMap<string, string>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readNamespace(value: unknown): string | null | undefined {
  return value === null ? null : typeof value === 'string' && value.length <= 128 ? value : undefined;
}

function unwrapGateway(toolName: string, input: unknown): { toolName: string; input: unknown } {
  if (toolName !== 'cindy_mcp_call_tool') return { toolName, input };
  const gateway = asRecord(input);
  const server = typeof gateway?.server === 'string' ? gateway.server.trim() : '';
  const tool = typeof gateway?.tool === 'string' ? gateway.tool.trim() : '';
  const args = gateway?.args;
  if (!server || !tool || (args !== undefined && !asRecord(args))) return { toolName, input };
  return { toolName: `mcp:${server}:${tool}`, input: args ?? {} };
}

function readPluginInput(pattern: RegExp, rawToolName: string, rawInput: unknown): PluginCallInput | null {
  const { toolName, input } = unwrapGateway(rawToolName, rawInput);
  if (!pattern.test(toolName)) return null;
  const inp = asRecord(input);
  const id = typeof inp?.ghost_id === 'string' ? inp.ghost_id.trim() : '';
  if (!id || inp?.grant_only === true) return null;
  const namespace = readNamespace(inp?.namespace);
  const rest = Object.entries(inp ?? {}).filter(([key]) => !IDENTITY_FIELDS.has(key));
  const details = rest.length === 1 && rest[0]![0] === 'args' ? rest[0]![1] : Object.fromEntries(rest);
  return {
    id,
    ...(namespace !== undefined ? { namespace } : {}),
    tool: typeof inp?.tool === 'string' ? inp.tool.trim() : '',
    ...(inp && 'args' in inp ? { args: inp.args } : {}),
    details,
  };
}

export function readPluginCall(toolName: string, input: unknown): PluginCallInput | null {
  return readPluginInput(GHOST_CALL_TOOL, toolName, input);
}

export function readPluginInfoRequest(toolName: string, input: unknown): PluginCallInput | null {
  return readPluginInput(GHOST_INFO_TOOL, toolName, input);
}

const QUALIFIED_ID = /^(?:_ns__([a-z0-9][a-z0-9-]*)__|_ns\/([a-z0-9][a-z0-9-]*)\/|(_root__))(.+)$/;

export function pluginNameKey(call: Pick<PluginCallInput, 'id' | 'namespace'>): string {
  const qualified = call.namespace === undefined ? QUALIFIED_ID.exec(call.id) : null;
  if (qualified) return JSON.stringify([qualified[4], qualified[3] ? null : (qualified[1] ?? qualified[2])]);
  return JSON.stringify([call.id, call.namespace === undefined ? false : call.namespace]);
}

function readName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= NAME_MAX ? value.trim() : undefined;
}

function sameInstallation(ghostId: unknown, namespace: unknown, requestedId: string): boolean {
  if (typeof ghostId !== 'string') return false;
  if (ghostId === requestedId) return true;
  if (namespace === null) return `_root__${ghostId}` === requestedId;
  return (
    typeof namespace === 'string' &&
    (`_ns__${namespace}__${ghostId}` === requestedId || `_ns/${namespace}/${ghostId}` === requestedId)
  );
}

export function isPluginCallToolName(toolName: string): boolean {
  return GHOST_CALL_TOOL.test(toolName);
}

export interface PluginInfo {
  name: string;
  id: string;
  namespace?: string | null;
}

function readInfo(ghostId: unknown, namespace: unknown, name: unknown, requestedId: string): PluginInfo | undefined {
  const readable = readName(name);
  if (!readable || typeof ghostId !== 'string' || !sameInstallation(ghostId, namespace, requestedId)) return undefined;
  const ns = readNamespace(namespace);
  return { name: readable, id: ghostId, ...(ns !== undefined ? { namespace: ns } : {}) };
}

export function readPluginInfo(result: unknown, id: string, depth = 0): PluginInfo | undefined {
  if (depth > 4) return undefined;
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
    try {
      return readPluginInfo(JSON.parse(trimmed), id, depth + 1);
    } catch {
      const prefix = INFO_PREFIX.exec(trimmed);
      if (!prefix) return undefined;
      try {
        const namespace: unknown = prefix[2] === undefined ? undefined : JSON.parse(prefix[2]);
        return readInfo(JSON.parse(prefix[1]!), namespace, JSON.parse(prefix[3]!), id);
      } catch {
        return undefined;
      }
    }
  }
  if (Array.isArray(result)) {
    return result.length === 1 ? readPluginInfo(result[0], id, depth + 1) : undefined;
  }
  const obj = asRecord(result);
  if (!obj) return undefined;
  const ghost = asRecord(obj.ghost);
  if (obj.ok === true && ghost) return readInfo(ghost.id, ghost.namespace, ghost.name, id);
  if (obj.type === 'text') return readPluginInfo(obj.text, id, depth + 1);
  if ('content' in obj) return readPluginInfo(obj.content, id, depth + 1);
  return undefined;
}

export function readPluginInfoName(result: unknown, id: string): string | undefined {
  return readPluginInfo(result, id)?.name;
}

export function prettifyPluginId(id: string): string {
  const words = id
    .replace(INSTANCE_PREFIX, '')
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.length > 0 ? words.join(' ') : id;
}

export function pluginNamesSignature(names?: PluginNames): string {
  return names && names.size > 0 ? JSON.stringify([...names].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : '';
}

export function pluginDisplayName(call: Pick<PluginCallInput, 'id' | 'namespace'>, names?: PluginNames): string {
  return names?.get(pluginNameKey(call)) ?? prettifyPluginId(call.id);
}

