import type { AskUserCardClassification } from '@cindy/maker-shared/interaction';
import type { McpAppHistory } from '@cindy/maker-shared/mcp-apps';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import type { InputHandoffEndRecord } from '@cindy/maker-shared/synthetic-trigger';
import type { UsageCostMoney } from '@cindy/maker-shared/usage-cost-details';
import type { ActivityCategory, ActivityStep, ActivityVerbKey } from '../activityTypes';
import type { AutoResumeCardInfo } from '../autoResume';
import type { HistoryWorkSummary } from '../historyView';
import type { PluginNames } from '../pluginCalls';
import type { FallbackDispatchRoute, RouteDivider } from '../routeDivider';
import type { SharedAuthor } from '../sharedAuthor';
import type { TaskMoveDivider } from '../taskMove';
import type { MessageAutomationOriginInfo } from '../types';
import type { TranscriptSystemCard } from './systemCards';
import type { TranscriptGhostDirective, TranscriptHookSource } from './userOrigins';

export type { ActivityCategory, ActivityStep, ActivityVerbKey };

export type TranscriptPlanReviewStatus = 'pending' | 'approved' | 'revised' | 'cancelled' | 'expired';

export const MAX_LIVE_ACTIVITY_STEPS = 3;

export interface TranscriptUserImage {
  url: string;
  name: string;
  mimeType?: string;
  size?: number;
  sha256?: string;
}

export interface TranscriptUserFile {
  name: string;
  path: string;
  size?: number;
  sha256?: string;
}

export interface TranscriptToolMedia {
  kind: 'image' | 'video' | 'audio' | 'file';
  url: string;
  name?: string;
  ghostCardId?: string;
  toolUseId?: string;
}

export interface TranscriptTurnUsage {
  money?: UsageCostMoney;
  isEstimate?: boolean;
  isUserTurnTotal?: boolean;
  aggregated?: boolean;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  rawDetails?: Record<string, unknown>;
}

export type TranscriptItem =
  | {
      kind: 'user';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      delivery?: string;
      queuedBatchHeadClientId?: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
      automationOrigin?: MessageAutomationOriginInfo;
      sender?: MessageSender;
      sharedAuthor?: SharedAuthor;
      followUpEvent?: true;
      fallbackRoute?: FallbackDispatchRoute;
      hookSource?: TranscriptHookSource;
      ghostDirective?: TranscriptGhostDirective;
    }
  | {
      kind: 'assistant';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      text: string;
      isLive?: boolean;
      stateKey?: string;
      usage?: TranscriptTurnUsage;
      carriesToolMedia?: boolean;
      failedAttempt?: boolean;
      turnCompleted?: boolean;
    }
  | {
      kind: 'auto_resume';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      pending?: true;
      info: AutoResumeCardInfo;
    }
  | { kind: 'error'; key: string; text: string; reason?: string }
  | { kind: 'task_move'; key: string; divider: TaskMoveDivider }
  | {
      kind: 'route_divider';
      key: string;
      clientId?: string;
      collapsedClientIds?: readonly string[];
      divider: RouteDivider;
    }
  | {
      kind: 'mcp_app';
      key: string;
      clientId?: string;
      app: McpAppHistory;
    }
  | {
      kind: 'ghost_card';
      key: string;
      callId: string;
      placement: 'inline' | 'turn-end';
      anchorOnly?: boolean;
      toolUseId?: string;
      toolName?: string;
      rawInput?: unknown;
      pluginId?: string;
      pluginNamespace?: string | null;
      pluginName?: string;
      step?: ActivityStep;
      fallbackMedia?: readonly TranscriptToolMedia[];
      anchoredMedia?: readonly TranscriptToolMedia[];
      assistantRenderedMediaUrls?: readonly string[];
      anchoredCallIds?: readonly string[];
    }
  | {
      kind: 'ask_user';
      key: string;
      requestId?: string;
      answerClientId?: string;
      answerText?: string;
      images?: TranscriptUserImage[];
      classification: AskUserCardClassification;
    }
  | {
      kind: 'plan_review';
      key: string;
      requestId?: string;
      status: TranscriptPlanReviewStatus;
      plan: string;
      planFilePath?: string;
      feedback?: string;
    }
  | {
      kind: 'input_handoff_record';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      record: InputHandoffEndRecord;
    }
  | {
      kind: 'system_card';
      key: string;
      clientId?: string;
      createdAtMs?: number;
      delivery?: string;
      queuedBatchHeadClientId?: string;
      isUserTurnBoundary?: boolean;
      card: TranscriptSystemCard;
    }
  | {
      kind: 'activity';
      key: string;
      steps: ActivityStep[];
      media?: TranscriptToolMedia[];
      replyMediaUrls?: readonly string[];
      running: boolean;
      hasRunningTools?: boolean;
      startedAtMs?: number;
      durationMs?: number;
      deferredWork?: {
        key: string;
        summary: HistoryWorkSummary;
        pluginNames?: PluginNames;
      };
    };

export interface LiveStreamingTool {
  name: string;
  input?: unknown;
  acpKind?: string;
  mcpToolName?: string;
  detail?: string;
  toolUseId?: string;
  agentMeta?: Record<string, unknown> | null;
}

export type LiveStreamingEntry =
  | { kind: 'thinking'; key: string; text: string; blockId?: string | null; atMs?: number }
  | { kind: 'tool_use'; key: string; tool: LiveStreamingTool; atMs?: number; updatedLive?: boolean }
  | {
      kind: 'text';
      key: string;
      text: string;
      persistId?: string | null;
      atMs?: number;
      reconciled?: boolean;
    };

export interface LiveStreamingInput {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
  timeline?: readonly LiveStreamingEntry[];
  persistId?: string | null;
  startedAtMs?: number | null;
  textStartedAtMs?: number | null;
  thinkingAtTail?: boolean;
}

export interface ActivityGroupView {
  canToggle: boolean;
  effectiveExpanded: boolean;
  isLivePreview: boolean;
  visibleSteps: readonly ActivityStep[];
  hiddenCount: number;
}

export interface ParsedTurnCostPush {
  sessionId: string;
  clientId: string;
  patch: Record<string, unknown>;
}

export interface BuildTranscriptOptions {
  pendingInteractionIds?: ReadonlySet<string>;
  pluginNames?: PluginNames;
  autoResumePending?: AutoResumeCardInfo | null;
  sessionId?: string;
}

export type TimestampClock = 'host' | 'local';

export type FlatEvent =
  | {
      kind: 'history_work';
      key: string;
      workKey: string;
      summary: HistoryWorkSummary;
      timestampMs?: number;
      clock?: TimestampClock;
      localAtMs?: number;
    }
  | {
      kind: 'user';
      key: string;
      clientId?: string;
      delivery?: string;
      queuedBatchHeadClientId?: string;
      text: string;
      images?: TranscriptUserImage[];
      files?: TranscriptUserFile[];
      automationOrigin?: MessageAutomationOriginInfo;
      sender?: MessageSender;
      sharedAuthor?: SharedAuthor;
      followUpEvent?: true;
      fallbackRoute?: FallbackDispatchRoute;
      hookSource?: TranscriptHookSource;
      ghostDirective?: TranscriptGhostDirective;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'assistant';
      key: string;
      clientId?: string;
      text: string;
      isLive?: boolean;
      stateKey?: string;
      usage?: TranscriptTurnUsage;
      turnCompleted?: boolean;
      failedAttempt?: boolean;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'auto_resume';
      key: string;
      clientId?: string;
      pending?: true;
      info: AutoResumeCardInfo;
      closingTimestampMs?: number;
      closingClock?: TimestampClock;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'error';
      key: string;
      text: string;
      reason?: string;
      diagnosticOnly?: true;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'mcp_app';
      key: string;
      clientId?: string;
      app: McpAppHistory;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | { kind: 'task_move'; key: string; divider: TaskMoveDivider; timestampMs?: number; clock?: TimestampClock }
  | {
      kind: 'route_divider';
      key: string;
      clientId?: string;
      divider: RouteDivider;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | { kind: 'answer_reply'; key: string; timestampMs?: number; clock?: TimestampClock }
  | {
      kind: 'ask_user';
      key: string;
      requestId?: string;
      answerClientId?: string;
      answerText?: string;
      images?: TranscriptUserImage[];
      classification: AskUserCardClassification;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'plan_review';
      key: string;
      requestId?: string;
      status: TranscriptPlanReviewStatus;
      plan: string;
      planFilePath?: string;
      feedback?: string;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'input_handoff_record';
      key: string;
      clientId?: string;
      record: InputHandoffEndRecord;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'system_card';
      key: string;
      clientId?: string;
      delivery?: string;
      queuedBatchHeadClientId?: string;
      isUserTurnBoundary?: boolean;
      card: TranscriptSystemCard;
      timestampMs?: number;
      clock?: TimestampClock;
    }
  | {
      kind: 'thinking';
      key: string;
      sourceKey?: string;
      text: string;
      running?: boolean;
      timestampMs?: number;
      clock?: TimestampClock;
      localAtMs?: number;
      finishedAtMs?: number;
      durationMs?: number;
    }
  | {
      kind: 'tool_use';
      key: string;
      step: ActivityStep;
      rawToolName?: string;
      acpKind?: string;
      mcpToolName?: string;
      rawInput?: unknown;
      ephemeralLive?: true;
      snapshotOnly?: true;
      timestampMs?: number;
      clock?: TimestampClock;
      localAtMs?: number;
    }
  | {
      kind: 'tool_result';
      key: string;
      toolUseId?: string;
      outputText: string;
      isError: boolean;
      explicitIsError?: boolean;
      rawResult?: unknown;
      resultPreview?: string;
      timestampMs?: number;
      clock?: TimestampClock;
    };
