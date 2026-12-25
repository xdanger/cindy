import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import {
  answeredAsyncQuestionRequestId,
  classifyAskUserCard,
  codexImportUserContentForDisplay,
  formatAsyncQuestionReplyDisplay,
  normalizeAskQuestionResponder,
  normalizeAskQuestions,
  normalizeAskSkippedKeys,
  parseAsyncQuestionReplyWireText,
  placeAnsweredAsyncQuestionsAtReplies,
  type AskQuestion,
  type AsyncQuestionPlacementRole,
} from '@cindy/maker-shared/interaction';
import { parseMcpAppHistory } from '@cindy/maker-shared/mcp-apps';
import { normalizeAgentTaskTerminalStatus } from '@cindy/maker-shared/agent-task';
import {
  messageContentToPreview,
  readExplicitToolResultIsError,
} from '@cindy/maker-shared/message-normalize';
import { readMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';
import {
  cloneAutoResumeInfo,
  readAutoResumeFromAgentMeta,
} from '../autoResume';
import { parseHistoryWorkMessage } from '../historyView';
import { parseMessageTimestamp } from '../messageOrder';
import {
  pluginNameKey,
  readPluginCall,
  readPluginInfo,
  readPluginInfoRequest,
  type PluginCallInput,
  type PluginNames,
} from '../pluginCalls';
import { asRecord } from '../record';
import { parseRouteDivider, readFallbackDispatchRoute, type FallbackDispatchRoute } from '../routeDivider';
import { extractMessageAutomationOrigin } from '../schedules';
import { parseTaskMoveDivider } from '../taskMove';
import { readSharedAuthor, type SharedAuthor } from '../sharedAuthor';
import type { MessageAutomationOriginInfo, RawMessage } from '../types';
import { describeToolCall } from './activitySummary';
import {
  basenameOf,
  extractToolOutputText,
  formatJsonOrText,
  parseContent,
  readPositiveNumber,
  readString,
  readStringRecord,
} from './contentParsing';
import {
  extractInlineBase64Image,
  parseTranscriptUserFiles,
  parseTranscriptUserImages,
} from './media';
import { parseSystemCardMessage } from './systemCards';
import { readSyntheticInputHandoffRecord } from './turnUsage';
import {
  readHookSource,
  splitUserGhostDirective,
  type TranscriptGhostDirective,
  type TranscriptHookSource,
} from './userOrigins';
import type {
  ActivityStep,
  FlatEvent,
  LiveStreamingTool,
  TranscriptPlanReviewStatus,
  TranscriptUserFile,
  TranscriptUserImage,
} from './types';

interface UserOriginFields {
  automationOrigin?: MessageAutomationOriginInfo;
  sender?: MessageSender;
  sharedAuthor?: SharedAuthor;
  followUpEvent?: true;
  fallbackRoute?: FallbackDispatchRoute;
  hookSource?: TranscriptHookSource;
  ghostDirective?: TranscriptGhostDirective;
}

function readSlashCommandRanges(raw: unknown): Array<{ start: number; end: number }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as unknown[])
    .map((entry) => asRecord(entry))
    .filter(
      (entry): entry is { start: number; end: number } =>
        entry !== null &&
        typeof entry.start === 'number' &&
        typeof entry.end === 'number' &&
        Number.isInteger(entry.start) &&
        Number.isInteger(entry.end),
    );
}

function readThinkingTiming(obj: Record<string, unknown> | null): {
  finishedAtMs?: number;
  durationMs?: number;
} {
  const finishedAtMs = parseMessageTimestamp(obj?.finishedAt) ?? undefined;
  const durationMs = readPositiveNumber(obj?.durationMs);
  return {
    ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function flattenUserArray(
  key: string,
  items: readonly unknown[],
  originField: UserOriginFields,
): FlatEvent[] {
  const recognized: string[] = [];
  const unrecognized: string[] = [];
  const images: TranscriptUserImage[] = [];
  const files: TranscriptUserFile[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.trim()) recognized.push(item);
      continue;
    }
    const obj = asRecord(item);
    if (obj?.type === 'image') {
      const url = readString(obj.url) ?? readString(obj.path);
      if (url) {
        const mimeType = readString(obj.mimeType);
        images.push({
          url,
          name: readString(obj.originalName) ?? readString(obj.name) ?? basenameOf(url),
          ...(mimeType ? { mimeType } : {}),
        });
        continue;
      }
      const inlineImg = extractInlineBase64Image(obj, images.length);
      if (inlineImg) {
        images.push(inlineImg);
        continue;
      }
    }
    if (obj?.type === 'file') {
      const path = readString(obj.path) ?? readString(obj.url) ?? '';
      const name = readString(obj.originalName) ?? readString(obj.name) ?? (path ? basenameOf(path) : null);
      if (name) {
        files.push({ name, path });
        continue;
      }
    }
    const text = readString(obj?.text) ?? readString(obj?.content);
    if (text) {
      recognized.push(text);
    } else {
      const fallback = formatJsonOrText(item);
      if (fallback) unrecognized.push(fallback);
    }
  }
  if (recognized.length === 0 && images.length === 0 && files.length === 0 && items.length > 0) {
    const fallback = formatJsonOrText(items);
    return fallback ? [{ kind: 'user', key, text: fallback, ...originField }] : [];
  }
  const text = [...recognized, ...unrecognized].join('\n\n');
  if (!text && images.length === 0 && files.length === 0) return [];
  return [
    {
      kind: 'user',
      key,
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...originField,
    },
  ];
}

function flattenUserObject(
  key: string,
  obj: Record<string, unknown>,
  originField: UserOriginFields,
): FlatEvent[] {
  const images = parseTranscriptUserImages(obj.images);
  const files = parseTranscriptUserFiles(obj.files);
  const slashRanges = readSlashCommandRanges(obj.slashCommandRanges);
  const rawText = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : null;
  const projectedRawText =
    rawText !== null && slashRanges && slashRanges.length > 0
      ? projectSlashCommandsInText(rawText, slashRanges)
      : rawText;
  if (images.length > 0 || files.length > 0) {
    return [
      {
        kind: 'user',
        key,
        text: projectedRawText?.trim() ? projectedRawText : '',
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...originField,
      },
    ];
  }
  const text =
    (projectedRawText && projectedRawText.trim() ? projectedRawText.trim() : null) ??
    readString(obj.text) ??
    readString(obj.content) ??
    formatJsonOrText(obj);
  return text ? [{ kind: 'user', key, text, ...originField }] : [];
}

function normalizeUserDisplayContent(
  clientId: string | undefined,
  rawContent: unknown,
  parsed: unknown,
): unknown {
  const normalized = codexImportUserContentForDisplay(clientId ?? '', rawContent);
  if (normalized === rawContent) return parsed;
  if (typeof rawContent === 'string') {
    const record = asRecord(normalized);
    if (record && typeof record.text === 'string') return record.text;
  }
  return parseContent(normalized);
}

function applyGhostDirectiveToUserEvents(
  events: FlatEvent[],
  skipGhostDirective: boolean,
): FlatEvent[] {
  if (skipGhostDirective) return events;
  return events.map((ev) => {
    if (ev.kind !== 'user' || !ev.text) return ev;
    const split = splitUserGhostDirective(ev.text);
    if (!split) return ev;
    return {
      ...ev,
      text: split.body,
      ghostDirective: split.directive,
    };
  });
}

function flattenUserMessage(
  key: string,
  parsed: unknown,
  msg: RawMessage,
  sessionId?: string,
): FlatEvent[] {
  const autoResumeInfo = readAutoResumeFromAgentMeta(msg.agentMeta);
  if (autoResumeInfo) {
    return [{ kind: 'auto_resume', key, info: autoResumeInfo }];
  }
  const obj = asRecord(parsed);
  const handoffRecord = readSyntheticInputHandoffRecord(msg, parsed);
  if (handoffRecord) {
    return [{ kind: 'input_handoff_record', key, record: handoffRecord }];
  }
  const userSystemCard = parseSystemCardMessage(msg, parsed, sessionId);
  if (userSystemCard) {
    return [{ kind: 'system_card', key, card: userSystemCard }];
  }
  const automationOrigin = extractMessageAutomationOrigin(msg.agentMeta);
  const sender = readMessageSender(parsed, msg.agentMeta);
  const sharedAuthor = readSharedAuthor(msg.agentMeta);
  const metaOrigin = asRecord(asRecord(msg.agentMeta)?.origin);
  const followUpEvent =
    metaOrigin?.kind === 'orca' && metaOrigin.followUpEvent === true ? true : undefined;
  const fallbackRoute = readFallbackDispatchRoute(msg.agentMeta);
  const rawTextForHook =
    typeof parsed === 'string'
      ? parsed
      : typeof obj?.text === 'string'
        ? obj.text
        : typeof obj?.content === 'string'
          ? obj.content
          : undefined;
  const pastedTextRanges = readSlashCommandRanges(obj?.pastedTextRanges);
  const hookSource =
    !sender && !automationOrigin
      ? readHookSource(msg.agentMeta, rawTextForHook, pastedTextRanges)
      : null;
  const originField: UserOriginFields = {
    ...(automationOrigin ? { automationOrigin } : {}),
    ...(sender ? { sender } : {}),
    ...(sharedAuthor ? { sharedAuthor } : {}),
    ...(followUpEvent ? { followUpEvent: true } : {}),
    ...(fallbackRoute ? { fallbackRoute } : {}),
    ...(hookSource ? { hookSource } : {}),
  };
  const skipGhostDirective = Boolean(sender || automationOrigin || hookSource);
  const applyPluginSplitText = (events: FlatEvent[]): FlatEvent[] => {
    if (!hookSource?.pluginId || typeof hookSource.userText !== 'string') return events;
    return events.map((ev) => (ev.kind === 'user' ? { ...ev, text: hookSource.userText! } : ev));
  };
  if (typeof parsed === 'string') {
    const events: FlatEvent[] = parsed.trim()
      ? [{ kind: 'user', key, text: parsed, ...originField }]
      : [];
    return applyPluginSplitText(applyGhostDirectiveToUserEvents(events, skipGhostDirective));
  }
  if (Array.isArray(parsed)) {
    return applyPluginSplitText(
      applyGhostDirectiveToUserEvents(flattenUserArray(key, parsed, originField), skipGhostDirective),
    );
  }
  if (obj) {
    return applyPluginSplitText(
      applyGhostDirectiveToUserEvents(flattenUserObject(key, obj, originField), skipGhostDirective),
    );
  }
  const text = formatJsonOrText(parsed);
  return applyPluginSplitText(
    applyGhostDirectiveToUserEvents(
      text ? [{ kind: 'user', key, text, ...originField }] : [],
      skipGhostDirective,
    ),
  );
}

function flattenThinkingMessage(key: string, parsed: unknown, clientId?: string): FlatEvent[] {
  const obj = asRecord(parsed);
  const text =
    typeof parsed === 'string'
      ? parsed.trim()
      : obj
        ? (readString(obj.thinking) ?? readString(obj.text) ?? '')
        : (formatJsonOrText(parsed) ?? '');
  if (!text) return [];
  return [
    {
      kind: 'thinking',
      key,
      ...(clientId ? { sourceKey: clientId } : {}),
      text,
      ...readThinkingTiming(obj),
    },
  ];
}

function isSnapshotOnlyToolUse(
  toolName: string,
  obj: Record<string, unknown> | null,
  agentMeta?: unknown,
): boolean {
  return (
    toolName === 'update_plan' ||
    readString(obj?.runtimeActivity) === 'snapshot' ||
    readString(asRecord(agentMeta)?.runtimeActivity) === 'snapshot'
  );
}

const BACKGROUND_TASK_ID_RE = /^[\w-]{1,128}$/;
const BACKGROUND_EXIT_CODE_RE = /^exit code (-?\d{1,4})$/;

function readBackgroundFailure(
  toolName: string,
  input: unknown,
  agentMeta: unknown,
): ActivityStep['backgroundFailure'] {
  const meta = asRecord(agentMeta);
  if (toolName !== 'Bash' || asRecord(input)?.run_in_background !== true) return undefined;
  if (normalizeAgentTaskTerminalStatus(meta?.agentTaskStatus) !== 'failed') return undefined;
  const result = asRecord(meta?.backgroundBashResult);
  if (!BACKGROUND_TASK_ID_RE.test(readString(result?.taskId) ?? '')) return undefined;
  const exitCode = BACKGROUND_EXIT_CODE_RE.exec(readString(result?.summary) ?? '')?.[1];
  return exitCode ? { exitCode } : {};
}

function flattenToolUseMessage(
  key: string,
  parsed: unknown,
  msgToolUseId: string | undefined,
  clientId?: string,
  agentMeta?: unknown,
): FlatEvent[] {
  const obj = asRecord(parsed);
  const toolUseId = msgToolUseId ?? readString(obj?.toolUseId) ?? readString(obj?.id) ?? undefined;
  const toolName =
    readString(obj?.toolName) ??
    readString(obj?.name) ??
    (typeof parsed === 'string' ? parsed.trim() : null) ??
    'Tool';
  const acpKind = readString(obj?.acpKind) ?? undefined;
  const mcpToolName = readString(obj?.mcpToolName) ?? undefined;
  const input = obj ? (obj.input ?? obj.arguments ?? obj.args ?? null) : null;
  const snapshotOnly = isSnapshotOnlyToolUse(toolName, obj, agentMeta);
  const backgroundFailure = readBackgroundFailure(toolName, input, agentMeta);
  return [
    {
      kind: 'tool_use',
      key,
      step: {
        ...describeToolCall({ id: key, toolName, input, acpKind, toolUseId, mcpToolName }),
        ...(clientId ? { sourceKey: clientId } : {}),
        ...(backgroundFailure ? { isError: true, outputText: '', backgroundFailure } : {}),
      },
      rawToolName: toolName,
      ...(acpKind ? { acpKind } : {}),
      rawInput: input,
      ...(mcpToolName ? { mcpToolName } : {}),
      ...(snapshotOnly ? { snapshotOnly: true as const } : {}),
    },
  ];
}

function flattenToolResultMessage(
  key: string,
  parsed: unknown,
  msgToolUseId: string | undefined,
  rawContent: unknown,
  agentMeta: unknown,
): FlatEvent[] {
  const obj = asRecord(parsed);
  const toolUseId = msgToolUseId ?? readString(obj?.toolUseId) ?? readString(obj?.tool_use_id) ?? undefined;
  const { text, isError } = extractToolOutputText(parsed);
  const explicitIsError = readExplicitToolResultIsError(agentMeta);
  return [
    {
      kind: 'tool_result',
      key,
      toolUseId,
      outputText: text,
      isError: explicitIsError ?? isError,
      ...(explicitIsError !== undefined ? { explicitIsError } : {}),
      rawResult: parsed,
      resultPreview: messageContentToPreview(rawContent),
    },
  ];
}

function shouldSuppressPendingInteraction(
  rawStatus: string | null,
  requestId: string | undefined,
  pendingInteractionIds?: ReadonlySet<string>,
): boolean {
  return (
    rawStatus === 'pending' &&
    (pendingInteractionIds === undefined || !requestId || pendingInteractionIds.has(requestId))
  );
}

function stripEmptyAttachmentAnswerKeys(
  answers: Record<string, string> | undefined,
  questions: readonly AskQuestion[],
  legacyQuestion: string | undefined,
  skippedKeys: readonly string[] | undefined,
): Record<string, string> | undefined {
  if (!answers || skippedKeys !== undefined) return answers;
  const lastQuestion =
    questions.length > 0
      ? questions[questions.length - 1]
      : legacyQuestion?.trim()
        ? { question: legacyQuestion.trim() }
        : undefined;
  if (!lastQuestion) return answers;
  let stripped: Record<string, string> | undefined;
  for (const candidateKey of [lastQuestion.id, lastQuestion.question]) {
    if (!candidateKey || !Object.prototype.hasOwnProperty.call(answers, candidateKey)) continue;
    if (answers[candidateKey]?.trim()) continue;
    if (!stripped) stripped = { ...answers };
    delete stripped[candidateKey];
  }
  return stripped ?? answers;
}

function flattenAskUserMessage(
  key: string,
  parsed: unknown,
  pendingInteractionIds?: ReadonlySet<string>,
): FlatEvent[] {
  const obj = asRecord(parsed);
  if (!obj) return [];
  const requestId = readString(obj.requestId) ?? undefined;
  const rawStatus = readString(obj.status);
  if (shouldSuppressPendingInteraction(rawStatus, requestId, pendingInteractionIds)) {
    return [];
  }
  const questions = normalizeAskQuestions(obj.questions);
  const answers = readStringRecord(obj.answers);
  const skippedKeys = normalizeAskSkippedKeys(obj.skippedKeys);
  const answeredBy = normalizeAskQuestionResponder(obj.answeredBy);
  const withdrawalReason = rawStatus === 'cancelled' ? (readString(obj.withdrawalReason) ?? undefined) : undefined;
  const legacyQuestion = readString(obj.question) ?? undefined;
  const legacyReply = readString(obj.reply);
  const images = rawStatus === 'answered' ? parseTranscriptUserImages(obj.images) : [];
  const hasLegacyReply = typeof legacyReply === 'string' && legacyReply.trim().length > 0;
  const hasAnswerOrSkip = Boolean(
    (answers && Object.keys(answers).length > 0) ||
      (skippedKeys && skippedKeys.length > 0) ||
      images.length > 0 ||
      hasLegacyReply,
  );
  const effectiveStatus = rawStatus === 'answered' && hasAnswerOrSkip ? 'answered' : 'expired';
  const classificationAnswers =
    effectiveStatus === 'answered' && images.length > 0
      ? stripEmptyAttachmentAnswerKeys(answers, questions, legacyQuestion, skippedKeys)
      : answers;
  const classification = classifyAskUserCard({
    status: effectiveStatus,
    questions,
    legacyQuestion,
    legacyReply,
    answers: classificationAnswers,
    skippedKeys,
    withdrawalReason,
    answeredBy,
  });
  if (classification.items.length === 0) return [];
  const retainedImages = effectiveStatus === 'answered' ? images : [];
  return [
    {
      kind: 'ask_user',
      key,
      ...(requestId ? { requestId } : {}),
      ...(retainedImages.length > 0 ? { images: retainedImages } : {}),
      classification,
    },
  ];
}

function flattenPlanReviewMessage(
  key: string,
  parsed: unknown,
  pendingInteractionIds?: ReadonlySet<string>,
): FlatEvent[] {
  const obj = asRecord(parsed);
  if (!obj) return [];
  const requestId = readString(obj.requestId) ?? undefined;
  const rawStatus = readString(obj.status);
  if (shouldSuppressPendingInteraction(rawStatus, requestId, pendingInteractionIds)) {
    return [];
  }
  const status: TranscriptPlanReviewStatus =
    rawStatus === 'approved' || rawStatus === 'revised' || rawStatus === 'cancelled'
      ? rawStatus
      : 'expired';
  const plan = readString(obj.plan) ?? '';
  const planFilePath = readString(obj.planFilePath) ?? undefined;
  const feedback = readString(obj.feedback) ?? undefined;
  if (!plan && !feedback) return [];
  return [
    {
      kind: 'plan_review',
      key,
      ...(requestId ? { requestId } : {}),
      status,
      plan,
      ...(planFilePath ? { planFilePath } : {}),
      ...(feedback ? { feedback } : {}),
    },
  ];
}

function flattenErrorMessage(key: string, parsed: unknown): FlatEvent[] {
  const obj = asRecord(parsed);
  const reason = readString(obj?.reason) ?? undefined;
  const text =
    typeof parsed === 'string'
      ? parsed.trim()
      : (readString(obj?.message) ?? readString(obj?.text) ?? formatJsonOrText(parsed) ?? '');
  if (!text) return [];
  const diagnosticOnly = obj?.diagnosticOnly === true;
  return [
    {
      kind: 'error',
      key,
      text,
      ...(reason ? { reason } : {}),
      ...(diagnosticOnly ? { diagnosticOnly: true } : {}),
    },
  ];
}

function flattenAssistantArray(
  key: string,
  items: readonly unknown[],
  agentMeta?: unknown,
): FlatEvent[] {
  const events: FlatEvent[] = [];
  const unrecognizedItems: Array<{ key: string; item: unknown }> = [];
  items.forEach((item, bIdx) => {
    const bKey = `${key}-${bIdx}`;
    if (typeof item === 'string') {
      if (item.trim()) events.push({ kind: 'assistant', key: bKey, text: item });
      return;
    }
    const obj = asRecord(item);
    if (!obj) {
      unrecognizedItems.push({ key: bKey, item });
      return;
    }
    if (obj.type === 'text' && typeof obj.text === 'string') {
      if (obj.text.trim()) events.push({ kind: 'assistant', key: bKey, text: obj.text });
    } else if (obj.type === 'thinking') {
      const body = readString(obj.thinking) ?? readString(obj.text);
      if (body) {
        events.push({
          kind: 'thinking',
          key: bKey,
          text: body,
          ...readThinkingTiming(obj),
        });
      }
    } else if (obj.type === 'tool_use') {
      const toolUseId = readString(obj.id) ?? readString(obj.toolUseId) ?? undefined;
      const toolName = readString(obj.name) ?? readString(obj.toolName) ?? 'Tool';
      const acpKind = readString(obj.acpKind) ?? undefined;
      const mcpToolName = readString(obj.mcpToolName) ?? undefined;
      const snapshotOnly = isSnapshotOnlyToolUse(toolName, obj, agentMeta);
      events.push({
        kind: 'tool_use',
        key: bKey,
        step: describeToolCall({ id: bKey, toolName, input: obj.input ?? null, acpKind, toolUseId, mcpToolName }),
        rawToolName: toolName,
        ...(acpKind ? { acpKind } : {}),
        rawInput: obj.input ?? null,
        ...(mcpToolName ? { mcpToolName } : {}),
        ...(snapshotOnly ? { snapshotOnly: true as const } : {}),
      });
    } else if (obj.type === 'tool_result') {
      const toolUseId = readString(obj.tool_use_id) ?? readString(obj.toolUseId) ?? undefined;
      const { text, isError } = extractToolOutputText(obj);
      events.push({
        kind: 'tool_result',
        key: bKey,
        toolUseId,
        outputText: text,
        isError,
        rawResult: obj,
        resultPreview: messageContentToPreview(obj),
      });
    } else {
      unrecognizedItems.push({ key: bKey, item: obj });
    }
  });
  if (events.length === 0 && items.length > 0) {
    const fallback = formatJsonOrText(items);
    if (fallback) {
      return [{ kind: 'assistant', key, text: `\`\`\`json\n${fallback}\n\`\`\`` }];
    }
  } else if (unrecognizedItems.length > 0) {
    for (const entry of unrecognizedItems) {
      const fallback = formatJsonOrText(entry.item);
      if (fallback) {
        events.push({ kind: 'assistant', key: entry.key, text: `\`\`\`json\n${fallback}\n\`\`\`` });
      }
    }
  }
  return events;
}

function flattenAssistantObject(
  key: string,
  obj: Record<string, unknown>,
  msgToolUseId: string | undefined,
  agentMeta?: unknown,
): FlatEvent[] {
  if (obj.toolName || (obj.name && obj.input !== undefined)) {
    const toolUseId = msgToolUseId ?? readString(obj.toolUseId) ?? readString(obj.id) ?? undefined;
    const toolName = readString(obj.toolName) ?? readString(obj.name) ?? 'Tool';
    const acpKind = readString(obj.acpKind) ?? undefined;
    const mcpToolName = readString(obj.mcpToolName) ?? undefined;
    const snapshotOnly = isSnapshotOnlyToolUse(toolName, obj, agentMeta);
    return [
      {
        kind: 'tool_use',
        key,
        step: describeToolCall({ id: key, toolName, input: obj.input ?? null, acpKind, toolUseId, mcpToolName }),
        rawToolName: toolName,
        ...(acpKind ? { acpKind } : {}),
        rawInput: obj.input ?? null,
        ...(mcpToolName ? { mcpToolName } : {}),
        ...(snapshotOnly ? { snapshotOnly: true as const } : {}),
      },
    ];
  }
  const textCandidate = readString(obj.text) ?? readString(obj.message) ?? readString(obj.content);
  if (textCandidate) {
    return [{ kind: 'assistant', key, text: textCandidate }];
  }
  const fallbackJson = formatJsonOrText(obj);
  if (fallbackJson) {
    return [{ kind: 'assistant', key, text: `\`\`\`json\n${fallbackJson}\n\`\`\`` }];
  }
  return [];
}

interface CachedFlattenEntry {
  key: string;
  role: RawMessage['role'];
  content: RawMessage['content'];
  agentMeta: RawMessage['agentMeta'];
  agentKind: RawMessage['agentKind'];
  toolUseId: RawMessage['toolUseId'];
  clientId: RawMessage['clientId'];
  sessionId: string | undefined;
  events: readonly FlatEvent[];
}

const flattenMessageCache = new WeakMap<RawMessage, CachedFlattenEntry>();

function cloneFlatEvents(events: readonly FlatEvent[]): FlatEvent[] {
  return events.map((ev) =>
    ev.kind === 'tool_use'
      ? { ...ev, step: { ...ev.step } }
      : ev.kind === 'auto_resume'
        ? { ...ev, info: cloneAutoResumeInfo(ev.info) }
        : { ...ev },
  );
}

function flattenMessageUncached(
  msg: RawMessage,
  key: string,
  pendingInteractionIds?: ReadonlySet<string>,
  sessionId?: string,
): FlatEvent[] {
  const deferredWork = parseHistoryWorkMessage(msg);
  if (deferredWork) {
    return [
      {
        kind: 'history_work',
        key: deferredWork.key,
        workKey: deferredWork.key,
        summary: deferredWork.summary,
      },
    ];
  }
  const role = msg.role;
  const taskMoveDivider = role === 'assistant' ? parseTaskMoveDivider(msg.agentMeta) : null;
  if (taskMoveDivider) return [{ kind: 'task_move', key, divider: taskMoveDivider }];
  const parsed = parseContent(msg.content);
  const routeDivider = parseRouteDivider(role, parsed, msg.agentMeta, msg.agentKind);
  if (routeDivider) return [{ kind: 'route_divider', key, divider: routeDivider }];
  const msgToolUseId = readString(msg.toolUseId) ?? undefined;

  switch (role) {
    case 'user':
      return flattenUserMessage(
        key,
        normalizeUserDisplayContent(msg.clientId, msg.content, parsed),
        msg,
        sessionId,
      );
    case 'thinking':
      return flattenThinkingMessage(key, parsed, msg.clientId);
    case 'tool_use':
      return flattenToolUseMessage(key, parsed, msgToolUseId, msg.clientId, msg.agentMeta);
    case 'tool_result':
      return flattenToolResultMessage(key, parsed, msgToolUseId, msg.content, msg.agentMeta);
    case 'ask_user':
      return flattenAskUserMessage(key, parsed, pendingInteractionIds);
    case 'plan_review':
      return flattenPlanReviewMessage(key, parsed, pendingInteractionIds);
    case 'error':
      return flattenErrorMessage(key, parsed);
    default:
      break;
  }

  if (role === 'assistant' && asRecord(msg.agentMeta)?.mcpApp === true) {
    const app = parseMcpAppHistory(parsed);
    if (app) return [{ kind: 'mcp_app', key, app }];
  }
  const systemCard = parseSystemCardMessage(msg, parsed, sessionId);
  if (systemCard) {
    return [{ kind: 'system_card', key, card: systemCard }];
  }
  if (typeof parsed === 'string') {
    return parsed.trim() ? [{ kind: 'assistant', key, text: parsed }] : [];
  }
  if (Array.isArray(parsed)) {
    return flattenAssistantArray(key, parsed, msg.agentMeta);
  }
  const obj = asRecord(parsed);
  return obj ? flattenAssistantObject(key, obj, msgToolUseId, msg.agentMeta) : [];
}

export function flattenMessage(
  msg: RawMessage,
  idx: number,
  pendingInteractionIds?: ReadonlySet<string>,
  sessionId?: string,
): FlatEvent[] {
  const key = msg.id || msg.clientId || `msg-${idx}`;
  const effectiveSessionId = sessionId ?? msg.sessionId;
  if (msg.role === 'ask_user' || msg.role === 'plan_review') {
    return flattenMessageUncached(msg, key, pendingInteractionIds, effectiveSessionId);
  }
  const cached = flattenMessageCache.get(msg);
  if (
    cached &&
    cached.key === key &&
    cached.role === msg.role &&
    cached.content === msg.content &&
    cached.agentMeta === msg.agentMeta &&
    cached.agentKind === msg.agentKind &&
    cached.toolUseId === msg.toolUseId &&
    cached.clientId === msg.clientId &&
    cached.sessionId === effectiveSessionId
  ) {
    return cloneFlatEvents(cached.events);
  }
  const events = flattenMessageUncached(msg, key, undefined, effectiveSessionId);
  flattenMessageCache.set(msg, {
    key,
    role: msg.role,
    content: msg.content,
    agentMeta: msg.agentMeta,
    agentKind: msg.agentKind,
    toolUseId: msg.toolUseId,
    clientId: msg.clientId,
    sessionId: effectiveSessionId,
    events,
  });
  return cloneFlatEvents(events);
}

function isAskUserCardFullyShown(
  card: Extract<FlatEvent, { kind: 'ask_user' }>,
  content: Record<string, unknown>,
): boolean {
  if (card.classification.unansweredCount === 0) return true;
  const rawAnswers = readStringRecord(content.answers);
  const rawAnswerCount = rawAnswers
    ? Object.values(rawAnswers).filter((value) => value.trim().length > 0).length
    : 0;
  const legacyReply = readString(content.reply);
  const totalRawTextAnswers = rawAnswerCount + (legacyReply ? 1 : 0);
  if (totalRawTextAnswers > card.classification.answeredCount) return false;
  const last = card.classification.items[card.classification.items.length - 1];
  return Boolean(
    card.images?.length &&
      card.classification.unansweredCount === 1 &&
      last?.status === 'unanswered',
  );
}

function expectedAttachmentReplyDisplays(content: Record<string, unknown>): string[] {
  const rawQuestions = normalizeAskQuestions(content.questions);
  const legacyQuestion = readString(content.question);
  const questions: AskQuestion[] =
    rawQuestions.length > 0
      ? rawQuestions
      : legacyQuestion
        ? [{ question: legacyQuestion }]
        : [];
  if (questions.length === 0) return [];
  const answers = readStringRecord(content.answers) ?? {};
  const displays = new Set<string>();
  const primary = formatAsyncQuestionReplyDisplay(questions, answers, {
    hasAttachments: true,
  }).trim();
  if (primary) displays.add(primary);
  const last = questions[questions.length - 1];
  if (last && primary) {
    const quotedLast = last.question
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    if (!primary.includes(quotedLast)) {
      displays.add(`${primary}\n\n${quotedLast}`.trim());
    }
  }
  return [...displays];
}

function isAttachmentReplyCoveredByCard(
  replyMsg: RawMessage,
  expectedDisplays: readonly string[],
  hasTextAnswers: boolean,
): boolean {
  const rawText = flattenMessage(replyMsg, 0)
    .filter((ev): ev is Extract<FlatEvent, { kind: 'user' }> => ev.kind === 'user')
    .map((ev) => ev.text.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
  if (!rawText) return true;
  if (expectedDisplays.includes(rawText)) return true;
  const parsedWire = parseAsyncQuestionReplyWireText(rawText);
  if (!parsedWire) return false;
  if (!hasTextAnswers && parsedWire.isNativeFormat) {
    return !parsedWire.hasAuthoredAnswer;
  }
  return expectedDisplays.includes(parsedWire.displayText.trim());
}

export function placeAnsweredQuestionsAtReplies(messages: readonly RawMessage[]): {
  ordered: readonly RawMessage[];
  pairedReplies: ReadonlySet<RawMessage>;
  replyClientIdByRequestId: ReadonlyMap<string, string>;
  unpairedReplyImageKeysByRequestId: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const fullyShownByRequestId = new Map<
    string,
    {
      usesAttachmentCompletion: boolean;
      hasTextAnswers: boolean;
      expectedDisplays: readonly string[];
    }
  >();
  const replies: Array<{ msg: RawMessage; requestId: string }> = [];
  const roles = new Map<RawMessage, AsyncQuestionPlacementRole>();
  for (const msg of messages) {
    let role: AsyncQuestionPlacementRole = null;
    if (msg.role === 'ask_user') {
      const content = asRecord(parseContent(msg.content));
      const requestId = readString(content?.requestId);
      if (content?.status === 'answered' && requestId) {
        role = { kind: 'answered-ask', requestId };
        const card = flattenMessage(msg, 0).find((ev) => ev.kind === 'ask_user');
        if (card?.kind === 'ask_user' && isAskUserCardFullyShown(card, content)) {
          const usesAttachmentCompletion = card.classification.unansweredCount > 0;
          const hasTextAnswers = card.classification.answeredCount > 0;
          fullyShownByRequestId.set(requestId, {
            usesAttachmentCompletion,
            hasTextAnswers,
            expectedDisplays: usesAttachmentCompletion
              ? expectedAttachmentReplyDisplays(content)
              : [],
          });
        }
      }
    } else if (msg.role === 'user') {
      const requestId = answeredAsyncQuestionRequestId(msg.clientId);
      if (requestId) {
        role = { kind: 'answer-reply', requestId };
        replies.push({ msg, requestId });
      }
    }
    if (role) roles.set(msg, role);
  }
  const pairedReplies = new Set<RawMessage>();
  const replyClientIdByRequestId = new Map<string, string>();
  const unpairedReplyImageKeysByRequestId = new Map<string, Set<string>>();
  for (const { msg, requestId } of replies) {
    const shown = fullyShownByRequestId.get(requestId);
    const paired = Boolean(
      shown &&
        (!shown.usesAttachmentCompletion ||
          isAttachmentReplyCoveredByCard(msg, shown.expectedDisplays, shown.hasTextAnswers)),
    );
    if (!paired) {
      for (const ev of flattenMessage(msg, 0)) {
        if (ev.kind !== 'user' || !ev.images?.length) continue;
        let keys = unpairedReplyImageKeysByRequestId.get(requestId);
        if (!keys) {
          keys = new Set<string>();
          unpairedReplyImageKeysByRequestId.set(requestId, keys);
        }
        for (const img of ev.images) {
          if (img.url) keys.add(img.url);
          if (img.sha256) keys.add(`sha256:${img.sha256}`);
        }
      }
      continue;
    }
    pairedReplies.add(msg);
    if (typeof msg.clientId === 'string' && !replyClientIdByRequestId.has(requestId)) {
      replyClientIdByRequestId.set(requestId, msg.clientId);
    }
  }
  const ordered = placeAnsweredAsyncQuestionsAtReplies(
    messages,
    (msg) => roles.get(msg) ?? null,
    (ask, reply) => (reply?.createdAt !== undefined ? { ...ask, createdAt: reply.createdAt } : ask),
  );
  return { ordered, pairedReplies, replyClientIdByRequestId, unpairedReplyImageKeysByRequestId };
}

export function collectPluginNames(
  flat: readonly FlatEvent[],
  known?: PluginNames,
  onCall?: (ev: Extract<FlatEvent, { kind: 'tool_use' }>, call: PluginCallInput, names: PluginNames) => void,
  onHistoryWork?: (ev: Extract<FlatEvent, { kind: 'history_work' }>, names: PluginNames) => void,
  firstNames?: Map<string, string>,
): Map<string, string> {
  const requests = new Map<string, PluginCallInput>();
  const names = new Map<string, string>(known);
  let previous: FlatEvent | undefined;
  for (const ev of flat) {
    const before = previous;
    previous = ev;
    if (ev.kind === 'history_work') {
      onHistoryWork?.(ev, names);
    } else if (ev.kind === 'tool_use') {
      const toolName = ev.mcpToolName ?? ev.rawToolName;
      if (!toolName) continue;
      const request = readPluginInfoRequest(toolName, ev.rawInput);
      if (request && ev.step.toolUseId) requests.set(ev.step.toolUseId, request);
      const call = onCall ? readPluginCall(toolName, ev.rawInput) : null;
      if (call) onCall!(ev, call, names);
    } else if (ev.kind === 'tool_result') {
      const request = ev.toolUseId
        ? requests.get(ev.toolUseId)
        : before?.kind === 'tool_use' && (before.mcpToolName ?? before.rawToolName)
          ? readPluginInfoRequest((before.mcpToolName ?? before.rawToolName)!, before.rawInput)
          : null;
      if (!request) continue;
      const info =
        readPluginInfo(ev.rawResult, request.id) ??
        (ev.resultPreview ? readPluginInfo(ev.resultPreview, request.id) : undefined);
      if (!info) continue;
      const keys = [pluginNameKey(request), ...(info.namespace !== undefined ? [pluginNameKey(info)] : [])];
      for (const key of keys) {
        names.set(key, info.name);
        if (!firstNames?.has(key)) firstNames?.set(key, info.name);
      }
    }
  }
  return names;
}

export function isSavedPluginCall(ev: Extract<FlatEvent, { kind: 'tool_use' }>): boolean {
  return readPluginCall(ev.mcpToolName ?? ev.rawToolName ?? '', ev.rawInput) !== null;
}

export function adoptLivePluginCall(
  persisted: Extract<FlatEvent, { kind: 'tool_use' }>,
  live: ActivityStep,
  tool: LiveStreamingTool,
  input: unknown,
  liveUpdated = false,
): boolean {
  const liveName = tool.mcpToolName ?? tool.name;
  const liveInfo = readPluginInfoRequest(liveName, input);
  if (liveInfo) {
    const savedInfo = readPluginInfoRequest(persisted.mcpToolName ?? persisted.rawToolName ?? '', persisted.rawInput);
    if (!savedInfo || (liveUpdated && pluginNameKey(savedInfo) !== pluginNameKey(liveInfo))) {
      persisted.rawInput = input;
      if (tool.mcpToolName) persisted.mcpToolName = tool.mcpToolName;
    }
    return false;
  }
  const liveCall = readPluginCall(liveName, input);
  if (!liveCall) return false;
  const saved = readPluginCall(persisted.mcpToolName ?? persisted.rawToolName ?? '', persisted.rawInput);
  const corrected =
    liveUpdated &&
    saved &&
    (saved.id !== liveCall.id ||
      saved.namespace !== liveCall.namespace ||
      saved.tool !== liveCall.tool ||
      JSON.stringify(saved.details) !== JSON.stringify(liveCall.details));
  if (saved?.tool && !corrected) return true;
  persisted.rawToolName = liveName;
  persisted.rawInput = input;
  if (tool.mcpToolName) persisted.mcpToolName = tool.mcpToolName;
  const step = persisted.step;
  step.category = live.category;
  step.verb = live.verb;
  delete step.verbKey;
  step.target = live.target;
  step.monoTarget = live.monoTarget;
  step.inputText = live.inputText;
  delete step.toolInput;
  delete step.filePath;
  delete step.changedFiles;
  return true;
}

export function applyPluginNames(
  flat: readonly FlatEvent[],
  finalNames: PluginNames,
  known?: PluginNames,
): Map<string, PluginNames> {
  const byWork = new Map<string, PluginNames>();
  if (finalNames.size === 0) return byWork;
  const firstNames = new Map<string, string>(known);
  collectPluginNames(flat, known, undefined, undefined, firstNames);
  collectPluginNames(
    flat,
    known,
    (ev, call, namesSoFar) => {
      const key = pluginNameKey(call);
      ev.step.verb = namesSoFar.get(key) ?? firstNames.get(key) ?? ev.step.verb;
    },
    (ev, namesSoFar) => {
      byWork.set(ev.workKey, new Map([...firstNames, ...namesSoFar]));
    },
  );
  return byWork;
}
