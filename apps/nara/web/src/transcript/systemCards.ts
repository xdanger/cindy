import {
  readBotCollaborationMeta,
  type BotCollaborationMeta,
} from '@cindy/maker-shared/botCollaboration';
import {
  readBotDirectMessageMeta,
  type BotDirectMessageMeta,
} from '@cindy/maker-shared/botDirectMessage';
import {
  hasVoiceCallContent,
  readVoiceCallRecord,
  type VoiceCallRecord,
} from '@cindy/maker-shared/voice-call-record';
import { asRecord } from '../record';
import type { RawMessage } from '../types';
import { formatJsonOrText, readString } from './contentParsing';

export type TranscriptSystemCardType =
  | 'help'
  | 'cost'
  | 'context'
  | 'pwd'
  | 'status'
  | 'compact'
  | 'cmd'
  | 'goal-complete'
  | 'goal-resumed'
  | 'orca-team-enable'
  | 'plugin-model-route'
  | 'session-import'
  | 'learn'
  | 'review'
  | 'voice-call'
  | 'voice-call-task'
  | 'bot-session-task'
  | 'bot-session-task-message'
  | 'bot-session-task-result'
  | 'bot-direct-message'
  | 'bot-authorization'
  | 'cindy-make'
  | 'cindy-make-doctor'
  | 'cindy-make-complete'
  | 'generic';

export interface TranscriptSystemCard {
  cardType: TranscriptSystemCardType;
  rawType?: string;
  data: Record<string, unknown>;
  fallbackText?: string;
}

const KNOWN_SYSTEM_CARD_TYPES = new Set<TranscriptSystemCardType>([
  'help',
  'cost',
  'context',
  'pwd',
  'status',
  'compact',
  'cmd',
  'goal-complete',
  'goal-resumed',
  'orca-team-enable',
  'plugin-model-route',
  'session-import',
  'learn',
  'review',
  'voice-call',
  'voice-call-task',
  'bot-session-task',
  'bot-session-task-message',
  'bot-session-task-result',
  'bot-direct-message',
  'bot-authorization',
  'cindy-make',
  'cindy-make-doctor',
  'cindy-make-complete',
]);

const HANDLED_ELSEWHERE_TYPES = new Set<string>([
  'auto-resume',
  'auto-resume-pending',
  'agent-switch',
  'context-rebuild',
  'task-move',
  'mcp-app',
  'input-handoff',
]);

function readFallbackText(msg: RawMessage, parsed: unknown): string | undefined {
  if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
  const obj = asRecord(parsed);
  const direct =
    readString(obj?.text) ??
    readString(obj?.message) ??
    readString(obj?.content) ??
    readString(obj?.summary);
  if (direct) return direct;
  if (typeof msg.content === 'string' && msg.content.trim() && !msg.content.trim().startsWith('{')) {
    return msg.content.trim();
  }
  return undefined;
}

function classifyBotCollaborationCard(meta: BotCollaborationMeta): TranscriptSystemCardType | null {
  if (meta.role === 'delegation-request') return 'bot-session-task';
  if (meta.role === 'delegation-result') return 'bot-session-task-result';
  if (meta.role === 'interjection') return 'bot-session-task-message';
  return null;
}

function parseExplicitCardType(rawType: string): {
  cardType: TranscriptSystemCardType;
  rawType?: string;
} | null {
  const normalized = rawType.trim();
  if (!normalized || HANDLED_ELSEWHERE_TYPES.has(normalized)) return null;
  if (KNOWN_SYSTEM_CARD_TYPES.has(normalized as TranscriptSystemCardType)) {
    return { cardType: normalized as TranscriptSystemCardType };
  }
  return { cardType: 'generic', rawType: normalized };
}

function normalizeCindyMakeData(raw: Record<string, unknown>): Record<string, unknown> {
  const report = asRecord(raw.report);
  if (!report) return raw;
  const merged: Record<string, unknown> = {
    ...raw,
    ...report,
  };
  const reportTask = asRecord(report.task);
  if (reportTask) {
    merged.task = reportTask;
  }
  if (Array.isArray(report.checks)) {
    merged.checks = report.checks;
  }
  return merged;
}

export function isVoiceCallTaskMessage(
  clientId: string | undefined,
  sessionId: string | undefined,
  text: string,
  receipt: unknown,
): boolean {
  if (!clientId || !receipt || typeof receipt !== 'object') return false;
  const candidate = receipt as Record<string, unknown>;
  const source = candidate.kind === 'agent-request' ? asRecord(candidate.request) : null;
  if (
    !source ||
    typeof source.clientId !== 'string' ||
    !source.clientId ||
    typeof source.sessionId !== 'string' ||
    !source.sessionId ||
    (sessionId && source.sessionId !== sessionId) ||
    source.userText !== text
  ) {
    return false;
  }
  const prefix = 'voice-task:';
  const suffix = `:${source.clientId}`;
  return (
    clientId.startsWith(prefix) &&
    clientId.endsWith(suffix) &&
    clientId.length > prefix.length + suffix.length
  );
}

export function parseSystemCardMessage(
  msg: RawMessage,
  parsed: unknown,
  sessionId?: string,
): TranscriptSystemCard | null {
  const meta = asRecord(msg.agentMeta);
  const obj = asRecord(parsed);
  const role = msg.role;
  const fallbackText = readFallbackText(msg, parsed);

  if (role === 'assistant' && meta) {
    const voiceCall = readVoiceCallRecord(meta.voiceCall);
    if (voiceCall && hasVoiceCallContent(voiceCall)) {
      return {
        cardType: 'voice-call',
        data: { record: voiceCall },
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const cindyMakeCompletion = asRecord(meta.cindyMakeCompletion);
    if (cindyMakeCompletion) {
      return {
        cardType: 'cindy-make-complete',
        data: cindyMakeCompletion,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const goalCompletion = asRecord(meta.goalCompletion);
    if (goalCompletion) {
      return {
        cardType: 'goal-complete',
        data: goalCompletion,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    if (typeof meta.goalNotice === 'string' && meta.goalNotice.trim()) {
      return {
        cardType: 'goal-resumed',
        data: { kind: meta.goalNotice.trim() },
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const pluginModelRoute = asRecord(meta.pluginModelRoute);
    if (pluginModelRoute && readString(pluginModelRoute.pluginName) && readString(pluginModelRoute.modelName)) {
      return {
        cardType: 'plugin-model-route',
        data: pluginModelRoute,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const sessionImport = asRecord(meta.sessionImport);
    if (sessionImport) {
      return {
        cardType: 'session-import',
        data: sessionImport,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const reviewRun = asRecord(meta.reviewRun);
    if (reviewRun) {
      const resultText = typeof msg.content === 'string' ? msg.content : (fallbackText ?? '');
      return {
        cardType: 'review',
        data: {
          ...reviewRun,
          ...(resultText ? { result: resultText } : {}),
        },
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const botCollab = readBotCollaborationMeta(meta.botCollaboration);
    const botCollabCardType = botCollab ? classifyBotCollaborationCard(botCollab) : null;
    if (botCollab && botCollabCardType) {
      return {
        cardType: botCollabCardType,
        data: botCollab as unknown as Record<string, unknown>,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const botDm = readBotDirectMessageMeta(meta.botDirectMessage);
    if (botDm) {
      return {
        cardType: 'bot-direct-message',
        data: botDm as unknown as Record<string, unknown>,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const botAuth = asRecord(meta.botAuthorization);
    if (botAuth) {
      return {
        cardType: 'bot-authorization',
        data: botAuth,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const compactBoundary = asRecord(meta.compactBoundary) ?? asRecord(meta.compact);
    if (compactBoundary) {
      return {
        cardType: 'compact',
        data: compactBoundary,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const learnRun = asRecord(meta.learnRun);
    if (learnRun) {
      return {
        cardType: 'learn',
        data: learnRun,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    const orcaEnable = asRecord(meta.orcaTeamEnable);
    if (orcaEnable || meta.orcaTeamEnable === true) {
      return {
        cardType: 'orca-team-enable',
        data: orcaEnable ?? {},
        ...(fallbackText ? { fallbackText } : {}),
      };
    }
  }

  if (role === 'assistant' && obj) {
    const cindyMakeCard = asRecord(obj.__cindyMakeCard);
    if (cindyMakeCard) {
      const rawKind = readString(cindyMakeCard.type) ?? '';
      const rawCardData = asRecord(cindyMakeCard.data) ?? cindyMakeCard;
      const cardData = normalizeCindyMakeData(rawCardData);
      const cardType: TranscriptSystemCardType =
        rawKind === 'doctor' || rawKind === 'cindy-make-doctor'
          ? 'cindy-make-doctor'
          : rawKind === 'complete' || rawKind === 'cindy-make-complete'
            ? 'cindy-make-complete'
            : 'cindy-make';
      return {
        cardType,
        data: cardData,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }
  }

  if (role === 'user' && meta) {
    const exactUserText =
      typeof parsed === 'string'
        ? parsed
        : typeof obj?.text === 'string'
          ? obj.text
          : typeof obj?.content === 'string'
            ? obj.content
            : '';
    const effectiveSessionId = sessionId ?? msg.sessionId;
    if (
      isVoiceCallTaskMessage(
        msg.clientId,
        effectiveSessionId,
        exactUserText,
        meta.autoReviewUserText,
      )
    ) {
      return {
        cardType: 'voice-call-task',
        data: { text: exactUserText },
        ...(exactUserText.trim() ? { fallbackText: exactUserText.trim() } : {}),
      };
    }
    const voiceCallTask = asRecord(meta.voiceCallTask);
    if (voiceCallTask || meta.voiceCallTask === true || meta.systemCardType === 'voice-call-task') {
      const taskText =
        readString(voiceCallTask?.text) ??
        readString(asRecord(meta.systemCardData)?.text) ??
        fallbackText ??
        '';
      return {
        cardType: 'voice-call-task',
        data: {
          ...(voiceCallTask ?? {}),
          ...(asRecord(meta.systemCardData) ?? {}),
          text: taskText,
        },
        ...(taskText ? { fallbackText: taskText } : {}),
      };
    }
  }

  const explicitType =
    readString(meta?.systemCardType) ??
    (role !== 'user' ? readString(obj?.systemCardType) : null) ??
    (role === 'system_card' ? (readString(obj?.cardType) ?? readString(obj?.type) ?? 'generic') : null);

  if (explicitType) {
    const resolved = parseExplicitCardType(explicitType);
    if (!resolved) return null;
    const rawData =
      asRecord(meta?.systemCardData) ??
      asRecord(obj?.systemCardData) ??
      asRecord(obj?.data) ??
      (obj ? Object.fromEntries(Object.entries(obj).filter(([k]) => k !== 'systemCardType' && k !== 'cardType')) : {});
    if (resolved.cardType === 'voice-call') {
      const rec = readVoiceCallRecord(rawData.record ?? rawData);
      if (rec) {
        return {
          cardType: 'voice-call',
          data: { record: rec },
          ...(fallbackText ? { fallbackText } : {}),
        };
      }
    }
    if (resolved.cardType === 'voice-call-task') {
      const text = readString(rawData.text) ?? fallbackText ?? '';
      return {
        cardType: 'voice-call-task',
        data: { ...rawData, text },
        ...(text ? { fallbackText: text } : {}),
      };
    }
    const normalizedData =
      resolved.cardType === 'cindy-make' ||
      resolved.cardType === 'cindy-make-doctor' ||
      resolved.cardType === 'cindy-make-complete'
        ? normalizeCindyMakeData(rawData)
        : rawData;
    const textBackup =
      fallbackText ??
      (Object.keys(normalizedData).length === 0 ? (formatJsonOrText(parsed) ?? undefined) : undefined);
    return {
      cardType: resolved.cardType,
      ...(resolved.rawType ? { rawType: resolved.rawType } : {}),
      data: normalizedData,
      ...(textBackup ? { fallbackText: textBackup } : {}),
    };
  }

  return null;
}

export function sameTranscriptSystemCard(
  a: TranscriptSystemCard,
  b: TranscriptSystemCard,
): boolean {
  if (a === b) return true;
  if (a.cardType !== b.cardType || a.rawType !== b.rawType || a.fallbackText !== b.fallbackText) {
    return false;
  }
  return JSON.stringify(a.data) === JSON.stringify(b.data);
}

export function formatContextTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(Math.round(n));
}

export function formatSystemDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function readVoiceCallFromCardData(data: Record<string, unknown>): VoiceCallRecord | null {
  return readVoiceCallRecord(data.record ?? data);
}

export function readBotCollaborationFromCardData(
  data: Record<string, unknown>,
): BotCollaborationMeta | null {
  return readBotCollaborationMeta(data);
}

export function readBotDirectMessageFromCardData(
  data: Record<string, unknown>,
): BotDirectMessageMeta | null {
  return readBotDirectMessageMeta(data);
}
