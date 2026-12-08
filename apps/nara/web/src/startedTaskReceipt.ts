import { allDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';

const SESSION_LINK_PREFIXES = allDeepLinkSchemes().map((scheme) => `${scheme}://session/`);
const ORCA_TOOL_PREFIX = /^(?:mcp__cindy_orca__|mcp:cindy_orca:)/;

export interface StartedTask {
  sessionId: string;
  deviceId: string | null;
  taskLink: string | null;
  title: string | null;
  created: boolean;
}

function isSendToSession(toolName: string, input: unknown): boolean {
  if (/send_to_session$/.test(toolName)) return true;
  if (!/call_tool$/.test(toolName)) return false;
  let parsed = input;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return false;
    }
  }
  return Boolean(parsed && typeof parsed === 'object' && (parsed as { name?: unknown }).name === 'send_to_session');
}

function readReceipt(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return readReceipt(JSON.parse(trimmed));
    } catch {
      if (!trimmed.includes('\n')) return null;
      for (const line of trimmed.split('\n')) {
        const candidate = line.trim();
        if (!candidate.startsWith('{')) continue;
        try {
          const found = readReceipt(JSON.parse(candidate));
          if (found) return found;
        } catch {
          continue;
        }
      }
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      const found = readReceipt((part as { text?: unknown } | null)?.text ?? part);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.ok === true && typeof record.target_session_id === 'string' && record.target_session_id.trim()) {
      return record;
    }
  }
  return null;
}

function readTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function startedTaskFromTool(
  rawToolName: string | undefined,
  rawInput: unknown,
  results: readonly unknown[],
): StartedTask | null {
  if (!rawToolName || ORCA_TOOL_PREFIX.test(rawToolName)) return null;
  const { toolName, input } = parseMessageToolUse({
    role: 'tool_use',
    content: { toolName: rawToolName, input: rawInput },
  });
  const projected = toolName.endsWith('call_tool') && input == null;
  if (!projected && !isSendToSession(toolName, input)) return null;
  let receipt: Record<string, unknown> | null = null;
  for (const result of results) {
    receipt = readReceipt(result);
    if (receipt) break;
  }
  if (!receipt || receipt.worker_id !== undefined || (projected && typeof receipt.wake_kind !== 'string')) {
    return null;
  }
  const deviceId = readTrimmed(receipt.target_device_id);
  const taskLink = [receipt.task_link, receipt.sessionUrl, receipt.target_session_id]
    .map(readTrimmed)
    .find((link) => link && SESSION_LINK_PREFIXES.some((prefix) => link.startsWith(prefix)));
  return {
    sessionId: (receipt.target_session_id as string).trim(),
    deviceId: deviceId && deviceId !== 'local' ? deviceId : null,
    taskLink: taskLink ?? null,
    title: readTrimmed(receipt.target_title),
    created: receipt.wake_kind === 'created' || receipt.wake_kind === 'provisioning',
  };
}
