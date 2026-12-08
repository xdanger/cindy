import { remoteSubagentStopFailureKind } from '@cindy/maker-shared/agent-task';
import type { MessageKey } from './i18n/en';
import { parseMessageTimestamp } from './messageOrder';
import { parseContent } from './transcriptModel';
import type { RawMessage } from './types';

export const BACKGROUND_COMMANDS_POLL_MS = 15_000;
export const BACKGROUND_COMMANDS_PUSH_DEBOUNCE_MS = 400;
export const BACKGROUND_COMMANDS_STALE_AFTER_FAILURES = 2;
export const BACKGROUND_COMMAND_OUTPUT_POLL_MS = 4_000;
export const BACKGROUND_COMMAND_OUTPUT_MAX_LINES = 40;

export interface BackgroundCommand {
  taskId: string;
  title?: string;
  service: boolean;
  toolUseId?: string;
}

export type BackgroundCommandOutput =
  | { ok: true; text: string; ageMs: number; receivedAtMs: number }
  | { ok: false; reason: 'cleaned' | 'unavailable' | 'outdated' };

export interface BackgroundCommandSource {
  command?: string;
  startedAtMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function normalizeBackgroundCommands(raw: unknown): BackgroundCommand[] {
  const tasks = isRecord(raw) && Array.isArray(raw.tasks) ? raw.tasks : [];
  const out = new Map<string, BackgroundCommand>();
  for (const task of tasks) {
    if (!isRecord(task)) continue;
    const taskId = nonEmptyString(task.taskId);
    if (!taskId || out.has(taskId)) continue;
    if (task.taskType !== 'local_bash' || task.provider === 'pi') continue;
    const title = nonEmptyString(task.title)?.replace(/\s+/g, ' ').trim();
    const toolUseId = nonEmptyString(task.toolUseId);
    out.set(taskId, {
      taskId,
      ...(title ? { title } : {}),
      service: task.backgroundCommandKind === 'service',
      ...(toolUseId ? { toolUseId } : {}),
    });
  }
  return [...out.values()];
}

export function sameBackgroundCommands(
  a: readonly BackgroundCommand[],
  b: readonly BackgroundCommand[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (cmd, i) =>
        cmd.taskId === b[i]!.taskId &&
        cmd.title === b[i]!.title &&
        cmd.service === b[i]!.service &&
        cmd.toolUseId === b[i]!.toolUseId,
    )
  );
}

export function normalizeBackgroundCommandOutput(
  raw: unknown,
  receivedAtMs: number,
): BackgroundCommandOutput {
  if (isRecord(raw) && raw.ok === true && typeof raw.text === 'string') {
    const ageMs = typeof raw.ageMs === 'number' && Number.isFinite(raw.ageMs) ? Math.max(0, raw.ageMs) : 0;
    return { ok: true, text: raw.text, ageMs, receivedAtMs };
  }
  if (isRecord(raw) && raw.reason === 'not_found') return { ok: false, reason: 'cleaned' };
  return { ok: false, reason: 'unavailable' };
}

export function outputTailLines(text: string, maxLines: number = BACKGROUND_COMMAND_OUTPUT_MAX_LINES): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.slice(-maxLines);
}

export function lastOutputLine(text: string): string | undefined {
  const lines = outputTailLines(text);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line) return line;
  }
  return undefined;
}

function findToolCall(
  msg: RawMessage,
  toolUseId: string,
): Record<string, unknown> | null {
  const parsed = parseContent(msg.content);
  if (msg.role === 'tool_use') {
    const obj = isRecord(parsed) ? parsed : null;
    const id = nonEmptyString(msg.toolUseId) ?? nonEmptyString(obj?.toolUseId) ?? nonEmptyString(obj?.id);
    return id === toolUseId ? (obj ?? {}) : null;
  }
  if (msg.role !== 'assistant') return null;
  if (isRecord(parsed) && !Array.isArray(parsed) && parsed.type !== 'tool_use') {
    const named = nonEmptyString(parsed.toolName) ?? nonEmptyString(parsed.name);
    const id = nonEmptyString(msg.toolUseId) ?? nonEmptyString(parsed.toolUseId) ?? nonEmptyString(parsed.id);
    return named && id === toolUseId ? parsed : null;
  }
  const blocks = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'tool_use') continue;
    if ((nonEmptyString(block.id) ?? nonEmptyString(block.toolUseId)) === toolUseId) return block;
  }
  return null;
}

export function resolveBackgroundCommandSource(
  messages: readonly RawMessage[],
  toolUseId: string | undefined,
): BackgroundCommandSource {
  if (!toolUseId) return {};
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    const call = findToolCall(msg, toolUseId);
    if (!call) continue;
    const input = call.input ?? call.arguments ?? call.args;
    const command = isRecord(input) ? nonEmptyString(input.command)?.trim() : undefined;
    const startedAtMs = parseMessageTimestamp(msg.createdAt) ?? undefined;
    return {
      ...(command ? { command } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    };
  }
  return {};
}

export function backgroundCommandsEngineEligible(
  agentKind: string | null | undefined,
  remoteExecution = false,
): boolean {
  return remoteExecution || (agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp');
}

export function backgroundCommandsIndicatorVisible(input: {
  supported: boolean;
  executorOnline: boolean;
  commands: readonly BackgroundCommand[];
}): boolean {
  return input.supported && input.executorOnline && input.commands.length > 0;
}

export function isBackgroundCommandChannelMissing(err: unknown): boolean {
  const code = isRecord(err) || err instanceof Error ? (err as { code?: unknown }).code : undefined;
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]|\[NOT_FOUND\] no local IPC handler\b/.test(message);
}

function readsUnsupportedCapability(err: unknown): boolean {
  const code = isRecord(err) || err instanceof Error ? (err as { code?: unknown }).code : undefined;
  if (code === 'UNSUPPORTED_CAPABILITY') return true;
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /\[UNSUPPORTED_CAPABILITY\]/.test(message);
}

const UNCERTAIN_DELIVERY_CODES = new Set(['LEADER_CHANGED', 'RPC_TIMEOUT']);

export function backgroundCommandStopErrorKey(err: unknown): MessageKey {
  if (isBackgroundCommandChannelMissing(err)) return 'thread.bgCommands.stopOutdated';
  const record = isRecord(err) || err instanceof Error ? (err as { code?: unknown; uncertainDelivery?: unknown }) : null;
  if (record?.uncertainDelivery === true || (typeof record?.code === 'string' && UNCERTAIN_DELIVERY_CODES.has(record.code))) {
    return 'thread.bgCommands.stopUnreachable';
  }
  if (readsUnsupportedCapability(err)) return 'thread.bgCommands.stopUnsupported';
  const kind = remoteSubagentStopFailureKind(err);
  if (kind === 'unsupported') return 'thread.bgCommands.stopOutdated';
  if (kind === 'unreachable') return 'thread.bgCommands.stopUnreachable';
  return 'thread.bgCommands.stopFailed';
}

export function backgroundCommandOutputMessageKey(
  output: Extract<BackgroundCommandOutput, { ok: false }>,
): MessageKey {
  if (output.reason === 'cleaned') return 'thread.bgCommands.outputCleaned';
  if (output.reason === 'outdated') return 'thread.bgCommands.outputOutdated';
  return 'thread.bgCommands.outputUnavailable';
}

export interface BackgroundCommandsTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

const DEFAULT_TIMERS: BackgroundCommandsTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface BackgroundCommandsSyncOptions {
  load: () => Promise<unknown>;
  onCommands: (commands: BackgroundCommand[]) => void;
  onUnsupported: () => void;
  intervalMs?: number;
  debounceMs?: number;
  timers?: BackgroundCommandsTimers;
}

export class BackgroundCommandsSync {
  private readonly opts: BackgroundCommandsSyncOptions;
  private readonly timers: BackgroundCommandsTimers;
  private active = false;
  private unsupported = false;
  private interval: unknown = null;
  private debounce: unknown = null;
  private inFlight = false;
  private rerun = false;
  private generation = 0;
  private failures = 0;

  constructor(opts: BackgroundCommandsSyncOptions) {
    this.opts = opts;
    this.timers = opts.timers ?? DEFAULT_TIMERS;
  }

  setActive(active: boolean): void {
    if (this.unsupported || active === this.active) return;
    this.active = active;
    if (active) {
      this.interval = this.timers.setInterval(
        () => void this.refresh(),
        this.opts.intervalMs ?? BACKGROUND_COMMANDS_POLL_MS,
      );
      void this.refresh();
    } else {
      this.halt();
    }
  }

  notifyChanged(): void {
    if (!this.active) return;
    if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
    this.debounce = this.timers.setTimeout(() => {
      this.debounce = null;
      void this.refresh();
    }, this.opts.debounceMs ?? BACKGROUND_COMMANDS_PUSH_DEBOUNCE_MS);
  }

  discardPending(): void {
    if (!this.active) return;
    this.generation += 1;
    if (this.inFlight) this.rerun = true;
    this.notifyChanged();
  }

  async refresh(): Promise<void> {
    if (!this.active) return;
    if (this.inFlight) {
      this.rerun = true;
      return;
    }
    this.inFlight = true;
    const generation = this.generation;
    try {
      const raw = await this.opts.load();
      if (generation !== this.generation || !this.active) return;
      this.failures = 0;
      this.opts.onCommands(normalizeBackgroundCommands(raw));
    } catch (err) {
      if (generation !== this.generation || !this.active) return;
      if (isBackgroundCommandChannelMissing(err)) {
        this.unsupported = true;
        this.active = false;
        this.halt();
        this.opts.onUnsupported();
        return;
      }
      this.failures += 1;
      if (this.failures === BACKGROUND_COMMANDS_STALE_AFTER_FAILURES) this.opts.onCommands([]);
    } finally {
      this.inFlight = false;
      const again = this.rerun && this.active;
      this.rerun = false;
      if (again) void this.refresh();
    }
  }

  dispose(): void {
    this.active = false;
    this.halt();
  }

  private halt(): void {
    this.generation += 1;
    if (this.interval !== null) this.timers.clearInterval(this.interval);
    if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
    this.interval = null;
    this.debounce = null;
  }
}
