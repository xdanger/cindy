/**
 * Non-React persistent state store for `cindy-ui` rich answers in Nara.
 *
 * Lives in the persistent Thin Shell (proxied to hot-swapped UI bundles via `shell.host.modules`)
 * so sign-out / account-switch clearing in `BrowserNaraRuntime` operates on the exact live memory
 * and in-flight submissions/calls survive UI-only hot swaps.
 */
import {
  RichCallController,
  RichInteractionMemory,
  RichSubmissionController,
  type RichValues,
} from '@cindy/maker-shared/rich-answer';
import { getOrCreateShellSingleton } from './shellHost';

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

const serializeViewState = (entries: ViewStateEntries): string =>
  JSON.stringify({ version: 1, entries: [...entries] });

const isFields = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Other tabs of this browser save to the same key, and the shared memory always writes its
 * whole snapshot. Writing only the fields this tab changed since it last read or wrote keeps
 * a tab from putting its older copy over what another tab saved, down to two tabs filling in
 * different fields of the same form. Returns null when this tab has nothing of its own to save.
 */
export function mergeRichAnswerViewState(
  stored: string | null,
  lastSeen: string | null,
  next: string,
): string | null {
  const seen = parseViewState(lastSeen);
  const merged = parseViewState(stored);
  let changed = false;
  for (const [key, value] of parseViewState(next)) {
    if (!isFields(value)) continue;
    const before = seen.get(key);
    const seenFields = isFields(before) ? before : {};
    const own = Object.entries(value).filter(
      ([field, v]) => JSON.stringify(seenFields[field]) !== JSON.stringify(v),
    );
    if (!own.length) continue;
    const current = merged.get(key);
    // Re-inserting moves the entry to the newest end, which is the order the bounds evict in.
    merged.delete(key);
    merged.set(key, { ...(isFields(current) ? current : {}), ...Object.fromEntries(own) });
    changed = true;
  }
  if (!changed) return null;
  while (
    merged.size > MAX_VIEW_STATE_ENTRIES ||
    serializeViewState(merged).length > MAX_VIEW_STATE_CHARS
  ) {
    merged.delete(merged.keys().next().value!);
  }
  return serializeViewState(merged);
}

interface RichAnswerStoreState {
  lastSeenViewState: string | null;
  viewStateEpoch: number;
  memory: RichInteractionMemory;
  submissions: RichSubmissionController;
  calls: RichCallController;
  callReceipts: RichCallController;
}

function createRichAnswerStoreState(): RichAnswerStoreState {
  const state: RichAnswerStoreState = {
    lastSeenViewState: null,
    viewStateEpoch: 0,
    memory: null as unknown as RichInteractionMemory,
    submissions: null as unknown as RichSubmissionController,
    calls: null as unknown as RichCallController,
    callReceipts: null as unknown as RichCallController,
  };

  const readViewState = (): string | null => {
    try {
      state.lastSeenViewState = localStorage.getItem(VIEW_STATE_STORAGE_KEY);
    } catch {
      state.lastSeenViewState = null;
    }
    return state.lastSeenViewState;
  };

  const writeViewState = (serialized: string): void => {
    try {
      const merged = mergeRichAnswerViewState(
        localStorage.getItem(VIEW_STATE_STORAGE_KEY),
        state.lastSeenViewState,
        serialized,
      );
      if (merged === null) return;
      localStorage.setItem(VIEW_STATE_STORAGE_KEY, merged);
      // What this tab has now saved; entries it has not touched keep counting as unchanged.
      state.lastSeenViewState = serialized;
    } catch {
      // Storage full or unavailable: entries stay in memory for this page.
    }
  };

  state.memory = new RichInteractionMemory({
    async read() {
      return readViewState();
    },
    async write(serialized) {
      writeViewState(serialized);
    },
    writeSync: writeViewState,
  });
  state.submissions = new RichSubmissionController(state.memory);
  state.calls = new RichCallController(state.memory);
  state.callReceipts = new RichCallController(state.memory);
  return state;
}

const storeState = getOrCreateShellSingleton('richAnswerStore', createRichAnswerStoreState);

/** Entries the viewer typed or picked. They stay in this browser and never enter model context. */
export const richAnswerMemory = storeState.memory;
export const richAnswerSubmissions = storeState.submissions;
export const richAnswerCalls = storeState.calls;
/**
 * Reads saved call receipts only. `richAnswerCalls` lets a failure this tab saw outrank a
 * receipt saved later, by another tab's successful call from the same button; this one makes
 * no calls, so it has no failures and answers from what is saved.
 */
export const richAnswerCallReceipts = storeState.callReceipts;

/** Sign-out and account switches drop every saved entry, like the thread drafts beside them. */
export function clearRichAnswerViewState(): void {
  storeState.viewStateEpoch += 1;
  storeState.memory.clear();
  storeState.lastSeenViewState = null;
  try {
    localStorage.removeItem(VIEW_STATE_STORAGE_KEY);
  } catch {
    // Nothing persisted to remove.
  }
}

/**
 * A send or a call that was already on its way at sign-out still finishes afterwards. Its
 * receipt holds what the previous account wrote, so it must not be saved once the entries
 * have been dropped: the returned check is false from then on.
 */
export function richAnswerStillSignedIn(): () => boolean {
  const epoch = storeState.viewStateEpoch;
  return () => epoch === storeState.viewStateEpoch;
}

function textDigest(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = (Math.imul(hash, 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return `${text.length}:${hash.toString(36)}`;
}

/**
 * Delivery id for a button's send. A retry of the same text reuses the id of the attempt
 * before it, so a send whose outcome was uncertain is accepted by the device at most once.
 * The id is kept with the button's receipt, so it outlives leaving the thread and a reload.
 */
export function claimRichAnswerSendId(
  receiptKey: string,
  text: string,
  createId: () => string,
): string {
  const saved = storeState.memory.get(receiptKey);
  const digest = textDigest(text);
  if (saved.attemptText === digest && typeof saved.attemptId === 'string' && saved.attemptId) {
    return saved.attemptId;
  }
  const id = createId();
  storeState.memory.set(receiptKey, { attemptText: digest, attemptId: id });
  // Saved at once, so another tab pressing the same button finds this attempt.
  storeState.memory.flushSync();
  return id;
}

/**
 * Another tab of this browser may have pressed the same button since this tab read its state.
 * Taking over what is saved for the button right before acting lets this tab see that the
 * message was already sent, or reuse the attempt's id, instead of sending a second copy.
 */
export function adoptRichAnswerReceipt(receiptKey: string): void {
  let stored: unknown;
  try {
    stored = parseViewState(localStorage.getItem(VIEW_STATE_STORAGE_KEY)).get(receiptKey);
  } catch {
    return;
  }
  if (!isFields(stored)) return;
  const current = storeState.memory.get(receiptKey);
  const newer = Object.entries(stored).filter(
    ([field, value]) => JSON.stringify(current[field]) !== JSON.stringify(value),
  );
  if (newer.length) storeState.memory.set(receiptKey, Object.fromEntries(newer) as RichValues);
}

/** The device accepted the send: the next send from this button is a new message. */
export function releaseRichAnswerSendId(receiptKey: string): void {
  storeState.memory.set(receiptKey, { attemptText: '', attemptId: '' });
}
