/**
 * Who sent a `role: 'user'` row when it was not the person at the keyboard: an agent in the
 * same collaboration (Lead / Worker) or another task. Read from host-stamped fields only, the
 * same ones Desktop labels from (`docs/product-rules/message-source.md`).
 */
import {
  forwardedRequestDisplayText,
  orcaAutoBridgeBatchCount,
  parseSourceSessionTarget,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePlugin,
} from '@cindy/maker-shared/message-source';

export type TranscriptMessageSender =
  | { kind: 'lead'; sessionId?: string; deviceId?: string }
  | {
      kind: 'worker';
      /** The Worker's role as the host resolved it; absent when it only knew "Worker". */
      role?: string;
      sessionId?: string;
      deviceId?: string;
      /** The host forwarded the Worker's result itself, instead of the Worker reporting. */
      auto?: boolean;
    }
  /** Several Workers' automatic reports merged into one row, which no single Worker sent. */
  | { kind: 'workers'; count: number }
  | { kind: 'task'; title?: string; buddyName?: string; sessionId?: string; deviceId?: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The sender's task; a `device::task` id means it runs on another device. */
function readSenderTarget(origin: Record<string, unknown>): { sessionId?: string; deviceId?: string } {
  const target = parseSourceSessionTarget(readText(origin.senderSessionId));
  if (!target) return {};
  return { sessionId: target.sessionId, ...(target.deviceId ? { deviceId: target.deviceId } : {}) };
}

/**
 * @param parsedContent the row's content after JSON parsing; collaboration rows are saved as
 * `{ orcaSource, content }`.
 */
export function readMessageSender(
  parsedContent: unknown,
  agentMeta: unknown,
): TranscriptMessageSender | null {
  const meta = asRecord(agentMeta);
  const origin = asRecord(meta?.origin);
  const envelope = asRecord(parsedContent);
  const orcaSource =
    envelope && typeof envelope.content === 'string' &&
    (envelope.orcaSource === 'lead' || envelope.orcaSource === 'worker')
      ? envelope.orcaSource
      : undefined;
  const orcaOrigin = origin?.kind === 'orca' ? origin : null;

  if (orcaSource || orcaOrigin) {
    const batchCount = orcaAutoBridgeBatchCount(orcaOrigin);
    if (batchCount !== undefined) return { kind: 'workers', count: batchCount };
    const label = readText(orcaOrigin?.senderLabel);
    const target = orcaOrigin ? readSenderTarget(orcaOrigin) : {};
    if ((orcaSource ?? (label?.toLowerCase() === 'lead' ? 'lead' : 'worker')) === 'lead') {
      return { kind: 'lead', ...target };
    }
    return {
      kind: 'worker',
      // The host falls back to "Worker" / "Lead" when it cannot find the role.
      ...(label && !/^(lead|worker)$/i.test(label) ? { role: label } : {}),
      ...target,
      ...(orcaOrigin?.autoBridge === true ? { auto: true } : {}),
    };
  }

  // A plugin that dispatches from a task is the sender; the task is only where it ran.
  if (!origin || origin.kind !== 'session' || readMessageSourcePlugin(meta)) return null;
  // Words a person said in a group chat reach the task this way too; no agent sent them.
  if (readMessageSourceGroupRequest(origin) || readMessageSourceGroupThread(origin)) return null;
  const title = readText(origin.senderSessionTitle);
  const buddyName = readText(origin.senderBotName);
  return {
    kind: 'task',
    ...(title ? { title } : {}),
    ...(buddyName ? { buddyName } : {}),
    ...readSenderTarget(origin),
  };
}

export function sameMessageSender(
  a: TranscriptMessageSender | undefined,
  b: TranscriptMessageSender | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ['sessionId', 'deviceId', 'role', 'auto', 'count', 'title', 'buddyName'].every(
    (field) => ra[field] === rb[field],
  );
}

/** Desktop's `ORCA_AUTO_BRIDGE_FAILURE_HEADER`: the Worker's turn ended in an error. */
const AUTO_REPORT_FAILED_MARKER = '[Auto-bridged: worker 异常终止]';
const AUTO_REPORT_MARKER = /^\[Auto-bridged: [^\]\n]*\]\n+/;

export type AutoReportOutcome = 'done' | 'failed';

/**
 * What to show for a row an agent sent. The host opens a result it forwarded itself with a
 * bracketed line written for the Lead's model: take it off the visible text and keep what it
 * said as an outcome. A row without that line stays whole.
 */
export function messageSenderDisplay(
  sender: TranscriptMessageSender,
  text: string,
): { text: string; autoReport?: AutoReportOutcome } {
  if (sender.kind !== 'worker' || !sender.auto) return { text: forwardedRequestDisplayText(text) };
  const marker = AUTO_REPORT_MARKER.exec(text)?.[0];
  if (!marker) return { text, autoReport: 'done' };
  const body = text.slice(marker.length);
  return {
    text: body.trim() ? body : text,
    autoReport: marker.trimEnd() === AUTO_REPORT_FAILED_MARKER ? 'failed' : 'done',
  };
}
