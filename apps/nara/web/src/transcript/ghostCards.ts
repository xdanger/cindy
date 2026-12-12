import {
  extractPayloadToolCardIds,
  extractPayloadTurnEndCardIds,
  parseToolResultPayload,
} from '@cindy/maker-shared/payload-summary';
import { pluginDisplayName, prettifyPluginId, readPluginCall, type PluginNames } from '../pluginCalls';

export interface ExtractedGhostCardRef {
  callId: string;
  turnEnd: boolean;
  anchorOnly: boolean;
}

export interface GhostCardPluginMeta {
  pluginId?: string;
  pluginNamespace?: string | null;
  pluginName?: string;
}

const MAX_CARD_ID_LENGTH = 128;
const MCP_SERVER_TOOL = /^(?:mcp__([^_][^]*?)__|mcp:([^:]+):)(.+)$/;

function validCardId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CARD_ID_LENGTH ? value : null;
}

function collectCandidateTexts(input: {
  rawResult?: unknown;
  outputText?: string;
  resultPreview?: string;
}): string[] {
  const candidates: string[] = [];
  const push = (text: string | undefined) => {
    if (!text) return;
    if (!text.includes('xdt_card_id') && !text.includes('xdt_anchor_card_id') && !text.includes('\\u')) return;
    if (!candidates.includes(text)) candidates.push(text);
  };
  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 4) return;
    if (typeof value === 'string') {
      push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      if (typeof obj.text === 'string') push(obj.text);
      if ('content' in obj) visit(obj.content, depth + 1);
      if ('result' in obj) visit(obj.result, depth + 1);
      if ('output' in obj) visit(obj.output, depth + 1);
      if (depth === 0) {
        try {
          push(JSON.stringify(obj));
        } catch {
        }
      }
    }
  };
  push(input.outputText);
  push(input.resultPreview);
  visit(input.rawResult, 0);
  return candidates;
}

export function extractToolResultGhostCards(input: {
  rawResult?: unknown;
  outputText?: string;
  resultPreview?: string;
}): ExtractedGhostCardRef[] {
  const candidates = collectCandidateTexts(input);
  if (candidates.length === 0) return [];
  const refs = new Map<string, ExtractedGhostCardRef>();
  for (const text of candidates) {
    const ids = extractPayloadToolCardIds(text);
    const turnEndIds = new Set(extractPayloadTurnEndCardIds(text));
    const parsed = parseToolResultPayload(text);
    const primaryId = validCardId(parsed?.xdt_card_id);
    const anchorId = validCardId(parsed?.xdt_anchor_card_id);
    for (const id of ids) {
      const turnEnd = turnEndIds.has(id);
      const anchorOnly = anchorId === id && primaryId !== id;
      const prev = refs.get(id);
      if (!prev) {
        refs.set(id, { callId: id, turnEnd, anchorOnly });
      } else {
        refs.set(id, {
          callId: id,
          turnEnd: prev.turnEnd || turnEnd,
          anchorOnly: prev.anchorOnly && anchorOnly,
        });
      }
    }
  }
  return [...refs.values()];
}

export function resolveGhostCardPluginMeta(
  rawToolName?: string,
  mcpToolName?: string,
  rawInput?: unknown,
  pluginNames?: PluginNames,
): GhostCardPluginMeta {
  const primaryName = mcpToolName ?? rawToolName ?? '';
  const pluginCall = primaryName ? readPluginCall(primaryName, rawInput) : null;
  if (pluginCall) {
    return {
      pluginId: pluginCall.id,
      ...(pluginCall.namespace !== undefined ? { pluginNamespace: pluginCall.namespace } : {}),
      pluginName: pluginDisplayName(pluginCall, pluginNames),
    };
  }
  const match = primaryName ? MCP_SERVER_TOOL.exec(primaryName) : null;
  const server = match?.[1] ?? match?.[2];
  if (server && server !== 'cindy' && server !== 'cindy_ghosts') {
    const stripped = server.startsWith('cindy_') ? server.slice('cindy_'.length) : server;
    if (stripped) {
      return {
        pluginId: stripped,
        pluginName: prettifyPluginId(stripped),
      };
    }
  }
  return {};
}
