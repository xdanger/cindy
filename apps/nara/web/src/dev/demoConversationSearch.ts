import {
  conversationSearchTitle,
  emptyConversationSearchResponse,
  filterResultsByRequestFilters,
  matchExplicitConversationSearchText,
  mergeConversationSearchFanout,
  parseConversationSearchQuery,
  type ConversationSearchAgentKind,
  type ConversationSearchContentHit,
  type ConversationSearchMessageRole,
  type ConversationSearchRequest,
  type ConversationSearchResponse,
  type ConversationSearchResultItem,
} from '@cindy/maker-shared/conversation-search';
import { findTermMatchIndices } from '../conversationSearch';
import type { RawMessage } from '../types';
import type { DemoThreadRecord } from './demoSeed';

function extractSearchableMessageText(msg: RawMessage): string {
  const raw = msg.content;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { content?: unknown; text?: unknown };
        if (typeof parsed.content === 'string') return parsed.content;
        if (typeof parsed.text === 'string') return parsed.text;
        return '';
      } catch {
        return raw;
      }
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const obj = part as { text?: unknown; content?: unknown };
          if (typeof obj.text === 'string') return obj.text;
          if (typeof obj.content === 'string') return obj.content;
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function toSearchAgentKind(agentKind: DemoThreadRecord['thread']['agentKind']): ConversationSearchAgentKind {
  if (agentKind === 'codex') return 'codex';
  if (agentKind === 'pi') return 'pi';
  if (agentKind === 'acp') return 'acp';
  return 'cc';
}

function toSearchRole(role: string): ConversationSearchMessageRole | null {
  if (
    role === 'user' ||
    role === 'assistant' ||
    role === 'tool_use' ||
    role === 'tool_result' ||
    role === 'ask_user' ||
    role === 'plan_review' ||
    role === 'thinking'
  ) {
    return role;
  }
  return null;
}

function buildMarkedSnippet(text: string, indices: readonly number[]): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const firstIdx = indices[0] ?? 0;
  const start = Math.max(0, firstIdx - 36);
  const end = Math.min(clean.length, start + 140);
  const slice = clean.slice(start, end);
  const indexSet = new Set(indices);
  let out = start > 0 ? '…' : '';
  let inMark = false;
  for (let i = start; i < end; i += 1) {
    const matched = indexSet.has(i);
    if (matched && !inMark) {
      out += '<mark>';
      inMark = true;
    } else if (!matched && inMark) {
      out += '</mark>';
      inMark = false;
    }
    out += slice[i - start] ?? '';
  }
  if (inMark) out += '</mark>';
  if (end < clean.length) out += '…';
  return out;
}

function matchTextForDemo(
  text: string,
  parsed: ReturnType<typeof parseConversationSearchQuery>,
): { score: number; indices: number[] } | null {
  if (!text) return null;
  if (parsed.explicit) {
    return matchExplicitConversationSearchText(text, parsed);
  }
  const lower = text.toLowerCase();
  const terms = parsed.terms.map((term) => term.text.toLowerCase());
  const matchedTerms = terms.filter((term) => lower.includes(term));
  if (matchedTerms.length === 0 || (parsed.all && matchedTerms.length !== terms.length)) {
    return null;
  }
  return {
    score: matchedTerms.length,
    indices: findTermMatchIndices(text, matchedTerms),
  };
}

export function searchDemoConversations(
  deviceId: string,
  records: ReadonlyMap<string, DemoThreadRecord>,
  rawRequest: ConversationSearchRequest | undefined,
): ConversationSearchResponse {
  const request: ConversationSearchRequest = rawRequest ?? { query: '' };
  const query = request.query?.trim() ?? '';
  if (!query) return emptyConversationSearchResponse('');
  const parsed = parseConversationSearchQuery(query);
  if (parsed.terms.length === 0) return emptyConversationSearchResponse(query);

  const results: ConversationSearchResultItem[] = [];

  for (const rec of records.values()) {
    const th = rec.thread;
    if (
      th.executorId !== deviceId ||
      (th.orcaRole === 'worker' && th.status !== 'archived') ||
      th.isBuddyThread
    ) {
      continue;
    }

    const displayTitle = conversationSearchTitle(th.title ?? '', request.unnamedLabel);
    const titleMatch = matchTextForDemo(displayTitle, parsed);
    const contentHits: ConversationSearchContentHit[] = [];

    for (let i = rec.messages.length - 1; i >= 0; i -= 1) {
      const msg = rec.messages[i]!;
      const role = toSearchRole(msg.role);
      if (!role) continue;
      const text = extractSearchableMessageText(msg).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const hitMatch = matchTextForDemo(text, parsed);
      if (!hitMatch) continue;
      const messageClientId = msg.clientId || msg.id || `m-${i}`;
      contentHits.push({
        messageId: msg.id || messageClientId,
        messageClientId,
        role,
        createdAt:
          typeof msg.createdAt === 'number'
            ? new Date(msg.createdAt).toISOString()
            : (msg.createdAt ?? new Date(th.updatedAt).toISOString()),
        snippet: buildMarkedSnippet(text, hitMatch.indices),
        preview: text.slice(0, 180),
        score: hitMatch.score * 5,
        ftsRank: -hitMatch.score,
        vectorRank: null,
      });
      if (contentHits.length >= 6) break;
    }

    if (!titleMatch && contentHits.length === 0) continue;

    const matchKind = titleMatch && contentHits.length > 0 ? 'both' : titleMatch ? 'title' : 'content';
    const titleScore = titleMatch ? titleMatch.score * 10 : null;
    const rankScore = (titleScore ?? 0) + (contentHits[0]?.score ?? 0);

    results.push({
      session: {
        id: th.sessionId,
        title: th.title ?? '',
        workingDir: th.workingDir ?? null,
        projectDir: th.projectDir ?? null,
        workspaceKind: th.workspaceKind === 'dialogue' ? 'dialogue' : 'project',
        agentKind: toSearchAgentKind(th.agentKind),
        status: th.status,
        source: th.source ?? null,
        orcaRole: th.orcaRole === 'lead' || th.orcaRole === 'worker' ? th.orcaRole : null,
        parentSessionId: null,
        tags: th.tags,
        userSendAt: th.userSendAt ? new Date(th.userSendAt).toISOString() : null,
        updatedAt: new Date(th.updatedAt).toISOString(),
        createdAt: new Date(th.createdAt).toISOString(),
        _count: { messages: rec.messages.length },
        deviceLinkDeviceId: th.executorId,
        deviceLinkDeviceName: th.executorName,
      },
      matchKind,
      titleMatchIndices: titleMatch?.indices ?? [],
      titleScore,
      contentHit: contentHits[0] ?? null,
      contentHits,
      rankScore,
    });
  }

  const filtered = filterResultsByRequestFilters(
    {
      querySyntaxVersion: 1,
      query,
      results,
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    },
    request,
  );
  return mergeConversationSearchFanout(
    [filtered],
    request.limit ?? 24,
    request.sortBy ?? 'relevance',
  );
}
