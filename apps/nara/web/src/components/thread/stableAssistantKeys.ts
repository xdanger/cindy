import type { RelayFoldRow } from '../../relayFold';
import type { TranscriptItem } from '../../transcriptModel';
import { isTurnBoundary } from '../../turnFold';
import type { TimelineRow } from '../../unsentInputs';

type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;

interface LiveAssistantEntry {
  renderKey: string;
  rawKey: string;
  persistId?: string;
  text: string;
  precedingKey: string | null;
  turnKey: string | null;
}

interface FlattenedAssistantEntry {
  item: AssistantItem;
  precedingKey: string | null;
  turnKey: string | null;
}

export interface AssistantKeyTracker {
  threadId: string;
  aliases: Map<string, string>;
  prevLive: LiveAssistantEntry[];
  prevPersistedCanonicals: Set<string>;
}

export function createAssistantKeyTracker(threadId = ''): AssistantKeyTracker {
  return {
    threadId,
    aliases: new Map(),
    prevLive: [],
    prevPersistedCanonicals: new Set(),
  };
}

function canonicalAssistantKey(item: AssistantItem): string {
  return item.stateKey ? `assistant:${item.stateKey}` : item.key;
}

function sameOrExtendedAssistantText(liveText: string, persistedText: string): boolean {
  const liveTrimmed = liveText.trim();
  const persistedTrimmed = persistedText.trim();
  if (!liveTrimmed || !persistedTrimmed) return false;
  return (
    liveTrimmed === persistedTrimmed ||
    persistedTrimmed.startsWith(liveTrimmed) ||
    liveTrimmed.startsWith(persistedTrimmed)
  );
}

function timelineRowPrecedingId(row: TimelineRow): string {
  if (row.kind === 'unsent' || row.kind === 'work') return row.key;
  if (row.item.kind === 'assistant') return canonicalAssistantKey(row.item);
  return row.item.key;
}

function collectAssistantEntriesFromTimelineRows(
  rows: readonly TimelineRow[],
  out: FlattenedAssistantEntry[],
  scopePrefix: string,
): void {
  let precedingKey: string | null = scopePrefix ? `${scopePrefix}:start` : null;
  let turnKey: string | null = precedingKey;
  for (const row of rows) {
    if (row.kind === 'work') {
      let childPreceding: string | null = `work:${row.key}:start`;
      for (const child of row.children) {
        if (child.item.kind === 'assistant') {
          out.push({ item: child.item, precedingKey: childPreceding, turnKey });
          if (!child.item.isLive) {
            childPreceding = `work:${row.key}:${canonicalAssistantKey(child.item)}`;
          }
        } else {
          childPreceding = `work:${row.key}:${child.item.key}`;
        }
      }
      precedingKey = row.key;
      continue;
    }
    if (row.kind === 'item') {
      if (isTurnBoundary(row.item) || row.item.kind === 'auto_resume') {
        turnKey = row.item.key;
      }
      if (row.item.kind === 'assistant') {
        out.push({ item: row.item, precedingKey, turnKey });
        if (!row.item.isLive) {
          precedingKey = timelineRowPrecedingId(row);
        }
        continue;
      }
    }
    precedingKey = timelineRowPrecedingId(row);
  }
}

function collectAssistantEntries(
  displayRows: readonly (TimelineRow | RelayFoldRow)[],
): FlattenedAssistantEntry[] {
  const out: FlattenedAssistantEntry[] = [];
  let topPrecedingKey: string | null = null;
  let topTurnKey: string | null = null;
  for (const row of displayRows) {
    if (row.kind === 'relay') {
      row.rounds.forEach((roundRows, roundIdx) => {
        collectAssistantEntriesFromTimelineRows(
          roundRows,
          out,
          `relay:${row.key}:${row.turnKeys[roundIdx] ?? roundIdx}`,
        );
      });
      topPrecedingKey = `relay:${row.key}`;
      topTurnKey = `relay:${row.key}`;
      continue;
    }
    if (row.kind === 'work') {
      let childPreceding: string | null = `work:${row.key}:start`;
      for (const child of row.children) {
        if (child.item.kind === 'assistant') {
          out.push({ item: child.item, precedingKey: childPreceding, turnKey: topTurnKey });
          if (!child.item.isLive) {
            childPreceding = `work:${row.key}:${canonicalAssistantKey(child.item)}`;
          }
        } else {
          childPreceding = `work:${row.key}:${child.item.key}`;
        }
      }
      topPrecedingKey = row.key;
      continue;
    }
    if (row.kind === 'item') {
      if (isTurnBoundary(row.item) || row.item.kind === 'auto_resume') {
        topTurnKey = row.item.key;
      }
      if (row.item.kind === 'assistant') {
        out.push({ item: row.item, precedingKey: topPrecedingKey, turnKey: topTurnKey });
        if (!row.item.isLive) {
          topPrecedingKey = timelineRowPrecedingId(row);
        }
        continue;
      }
    }
    topPrecedingKey = timelineRowPrecedingId(row);
  }
  return out;
}

export function resolveStableAssistantKeys(
  tracker: AssistantKeyTracker,
  threadId: string,
  displayRows: readonly (TimelineRow | RelayFoldRow)[],
): Map<string, string> {
  if (tracker.threadId !== threadId) {
    tracker.threadId = threadId;
    tracker.aliases.clear();
    tracker.prevLive = [];
    tracker.prevPersistedCanonicals.clear();
  }

  const entries = collectAssistantEntries(displayRows);
  const currentLiveRawKeys = new Set<string>();
  for (const { item } of entries) {
    if (item.isLive) currentLiveRawKeys.add(item.key);
  }

  const consumedPrevLive = new Set<number>();
  const usedRenderKeys = new Set<string>();
  const resolvedByItemKey = new Map<string, string>();
  const nextLive: LiveAssistantEntry[] = [];
  const nextPersistedCanonicals = new Set<string>();

  for (const { item, precedingKey, turnKey } of entries) {
    const canonical = canonicalAssistantKey(item);
    let renderKey = tracker.aliases.get(canonical);

    if (!renderKey && item.isLive) {
      const sameRawIdx = tracker.prevLive.findIndex(
        (prev, idx) =>
          !consumedPrevLive.has(idx) &&
          prev.rawKey === item.key &&
          (prev.precedingKey === precedingKey || prev.turnKey === turnKey),
      );
      if (sameRawIdx >= 0) {
        const matched = tracker.prevLive[sameRawIdx]!;
        consumedPrevLive.add(sameRawIdx);
        renderKey = matched.renderKey;
        if (renderKey !== canonical) {
          tracker.aliases.set(canonical, renderKey);
        }
      }
    }

    if (!renderKey && !item.isLive && !tracker.prevPersistedCanonicals.has(canonical)) {
      const matchesPrev = (prev: LiveAssistantEntry, requireExactPreceding: boolean): boolean => {
        if (currentLiveRawKeys.has(prev.rawKey)) return false;
        if (requireExactPreceding) {
          if (prev.precedingKey !== precedingKey) return false;
        } else if (prev.turnKey !== turnKey) {
          return false;
        }
        if (prev.persistId) {
          return (
            prev.persistId === item.stateKey ||
            prev.persistId === item.clientId ||
            prev.persistId === item.key
          );
        }
        return sameOrExtendedAssistantText(prev.text, item.text);
      };
      let matchedIdx = tracker.prevLive.findIndex(
        (prev, idx) => !consumedPrevLive.has(idx) && matchesPrev(prev, true),
      );
      if (matchedIdx < 0) {
        matchedIdx = tracker.prevLive.findIndex(
          (prev, idx) => !consumedPrevLive.has(idx) && matchesPrev(prev, false),
        );
      }
      if (matchedIdx >= 0) {
        const matched = tracker.prevLive[matchedIdx]!;
        consumedPrevLive.add(matchedIdx);
        renderKey = matched.renderKey;
        if (renderKey !== canonical) {
          tracker.aliases.set(canonical, renderKey);
        }
      }
    }

    renderKey ??= canonical;
    if (usedRenderKeys.has(renderKey)) {
      renderKey = usedRenderKeys.has(item.key) ? `${item.key}#${usedRenderKeys.size}` : item.key;
    }
    usedRenderKeys.add(renderKey);
    resolvedByItemKey.set(item.key, renderKey);

    if (item.isLive) {
      nextLive.push({
        renderKey,
        rawKey: item.key,
        ...(item.stateKey ? { persistId: item.stateKey } : {}),
        text: item.text,
        precedingKey,
        turnKey,
      });
    } else {
      nextPersistedCanonicals.add(canonical);
    }
  }

  tracker.prevLive = nextLive;
  tracker.prevPersistedCanonicals = nextPersistedCanonicals;
  return resolvedByItemKey;
}
