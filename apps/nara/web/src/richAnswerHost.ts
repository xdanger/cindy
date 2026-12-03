/**
 * Host side of `cindy-ui` answers in Nara: where a viewer's entries are kept, and how an
 * answer reaches the open thread. The protocol itself lives in `@cindy/maker-shared/rich-answer`.
 */
import { createContext, useContext } from 'react';
import {
  RichCallController,
  RichInteractionMemory,
  RichSubmissionController,
  type RichPluginCaller,
} from '@cindy/maker-shared/rich-answer';

const VIEW_STATE_STORAGE_KEY = 'nara_rich_answer_view_state_v1';

/** Same bounds the shared memory enforces when it loads a snapshot. */
const MAX_VIEW_STATE_ENTRIES = 256;
const MAX_VIEW_STATE_CHARS = 524288;

type ViewStateEntries = Map<string, unknown>;

function parseViewState(serialized: string | null): ViewStateEntries {
  const entries: ViewStateEntries = new Map();
  if (!serialized) return entries;
  try {
    const parsed = JSON.parse(serialized) as { version?: unknown; entries?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return entries;
    for (const pair of parsed.entries) {
      if (Array.isArray(pair) && typeof pair[0] === 'string') entries.set(pair[0], pair[1]);
    }
  } catch {
    // An unreadable snapshot counts as empty.
  }
  return entries;
}

const serializeViewState = (entries: ViewStateEntries): string => JSON.stringify({ version: 1, entries: [...entries] });

/**
 * Other tabs of this browser save to the same key, and the shared memory always writes its
 * whole snapshot. Writing only what this tab changed since it last read or wrote keeps a tab
 * that changed nothing from putting its older copy over another tab's newer entries.
 * Returns null when this tab has nothing of its own to save.
 */
export function mergeRichAnswerViewState(stored: string | null, lastSeen: string | null, next: string): string | null {
  const seen = parseViewState(lastSeen);
  const merged = parseViewState(stored);
  let changed = false;
  for (const [key, value] of parseViewState(next)) {
    if (JSON.stringify(seen.get(key)) === JSON.stringify(value)) continue;
    // Re-inserting moves the entry to the newest end, which is the order the bounds evict in.
    merged.delete(key);
    merged.set(key, value);
    changed = true;
  }
  if (!changed) return null;
  while (merged.size > MAX_VIEW_STATE_ENTRIES || serializeViewState(merged).length > MAX_VIEW_STATE_CHARS)
    merged.delete(merged.keys().next().value!);
  return serializeViewState(merged);
}

let lastSeenViewState: string | null = null;

function readViewState(): string | null {
  try {
    lastSeenViewState = localStorage.getItem(VIEW_STATE_STORAGE_KEY);
  } catch {
    lastSeenViewState = null;
  }
  return lastSeenViewState;
}

function writeViewState(serialized: string): void {
  try {
    const merged = mergeRichAnswerViewState(localStorage.getItem(VIEW_STATE_STORAGE_KEY), lastSeenViewState, serialized);
    if (merged === null) return;
    localStorage.setItem(VIEW_STATE_STORAGE_KEY, merged);
    // What this tab has now saved; entries it has not touched keep counting as unchanged.
    lastSeenViewState = serialized;
  } catch {
    // Storage full or unavailable: entries stay in memory for this page.
  }
}

/** Entries the viewer typed or picked. They stay in this browser and never enter model context. */
export const richAnswerMemory = new RichInteractionMemory({
  async read() {
    return readViewState();
  },
  async write(serialized) {
    writeViewState(serialized);
  },
  writeSync: writeViewState,
});
export const richAnswerSubmissions = new RichSubmissionController(richAnswerMemory);
export const richAnswerCalls = new RichCallController(richAnswerMemory);

/** Sign-out and account switches drop every saved entry, like the thread drafts beside them. */
export function clearRichAnswerViewState(): void {
  richAnswerMemory.clear();
  lastSeenViewState = null;
  try {
    localStorage.removeItem(VIEW_STATE_STORAGE_KEY);
  } catch {
    // Nothing persisted to remove.
  }
}

export interface RichAnswerHost {
  /** Account, device and thread the entries belong to. */
  stateScope: string;
  /**
   * Sends literal text as the user in the open thread; null where the thread cannot take it.
   * `receiptKey` names the button, so its retries can be told apart from another button's send.
   */
  send: ((text: string, receiptKey: string) => Promise<boolean>) | null;
  /** Runs a plugin tool on the device that owns the thread; null where unsupported. */
  callPlugin: RichPluginCaller | null;
}

const DETACHED_HOST: RichAnswerHost = { stateScope: '', send: null, callPlugin: null };
const RichAnswerHostContext = createContext<RichAnswerHost>(DETACHED_HOST);

export const RichAnswerHostProvider = RichAnswerHostContext.Provider;
export function useRichAnswerHost(): RichAnswerHost {
  return useContext(RichAnswerHostContext);
}
