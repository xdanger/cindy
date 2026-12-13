// Basis: the executing device clears a thread's unread state only on a controller's read receipt
// (`notification:clear-session-attention`), so Nara must owe one per real viewing and per new
// attention edge — never while hidden, unfocused, or showing stale content, and never in a resend loop.
// Coverage gap: Nara sent no receipt at all, leaving desktop unread counts stuck after reading on the web.
// Minimal failing input: a visible, focused, loaded thread, followed by a new completion while it stays open.
// Tier: unit
import { describe, expect, it } from 'vitest';
import { ReadReceiptGate, type ReadReceiptView } from './readReceipt';

const A = 'dev-a::sess-1';
const B = 'dev-a::sess-2';

function view(overrides: Partial<ReadReceiptView> = {}): ReadReceiptView {
  return {
    threadId: A,
    visible: true,
    focused: true,
    contentReady: true,
    needsAttention: false,
    ...overrides,
  };
}

describe('ReadReceiptGate', () => {
  it('owes one receipt per visit and one per new attention edge', () => {
    const gate = new ReadReceiptGate();

    expect(gate.next(view({ visible: false }))).toBeNull();
    expect(gate.next(view({ focused: false }))).toBeNull();
    expect(gate.next(view({ contentReady: false }))).toBeNull();

    expect(gate.next(view())).toBe(A);
    gate.begin(A);
    expect(gate.next(view())).toBeNull();
    expect(gate.settle(A, true)).toBeNull();
    expect(gate.next(view())).toBeNull();

    // A completion right after an already-read receipt is new unread content.
    expect(gate.observeAttention(A, true)).toBe(true);
    expect(gate.next(view())).toBe(A);
    gate.begin(A);
    gate.settle(A, true);
    // Attention that survives the receipt (a pending question) must not trigger resends.
    expect(gate.observeAttention(A, true)).toBe(false);
    expect(gate.next(view())).toBeNull();
    // Other threads' attention never makes the viewed thread owe anything.
    expect(gate.observeAttention(B, true)).toBe(false);
    expect(gate.next(view())).toBeNull();

    // Leaving and coming back is a new visit.
    expect(gate.next(view({ threadId: null }))).toBeNull();
    expect(gate.next(view())).toBe(A);
  });

  it('re-owes when attention rises while a receipt is in flight', () => {
    const gate = new ReadReceiptGate();
    expect(gate.next(view())).toBe(A);
    gate.begin(A);
    expect(gate.observeAttention(A, true)).toBe(true);
    expect(gate.next(view())).toBeNull();
    expect(gate.settle(A, true)).toBe(0);
    expect(gate.next(view())).toBe(A);
  });

  it('keeps in-flight receipts and retries scoped to their thread', () => {
    const gate = new ReadReceiptGate();
    expect(gate.next(view())).toBe(A);
    gate.begin(A);
    expect(gate.isCurrent(A)).toBe(true);
    expect(gate.next(view({ threadId: B }))).toBe(B);
    // Once the user has left, a receipt still waiting to go out must be dropped.
    expect(gate.isCurrent(A)).toBe(false);
    gate.begin(B);
    // Back on A while its first receipt is still pending: no duplicate write.
    expect(gate.next(view())).toBeNull();
    // B failing after the user left must not schedule a retry or spend A's budget.
    expect(gate.settle(B, false)).toBeNull();
    // A's old receipt cannot vouch for what arrived while the user was away: still owed.
    expect(gate.settle(A, true)).toBe(0);
    expect(gate.next(view())).toBe(A);
  });

  it('treats a new result as unread even when attention never dropped', () => {
    const gate = new ReadReceiptGate();
    expect(gate.next(view({ needsAttention: true }))).toBe(A);
    gate.begin(A);
    gate.settle(A, true);
    expect(gate.observeAttention(A, true)).toBe(false);
    expect(gate.observeResult(A, 'turn-2')).toBe(true);
    expect(gate.observeResult(A, 'turn-2')).toBe(false);
    expect(gate.next(view())).toBe(A);
  });

  it('retries a failed receipt with a bounded backoff that re-evaluation cannot bypass', () => {
    const gate = new ReadReceiptGate();
    let now = 1_000;
    const delays: Array<number | null> = [];
    for (let i = 0; i < 4; i += 1) {
      expect(gate.next(view(), now)).toBe(A);
      gate.begin(A);
      const delay = gate.settle(A, false, now);
      delays.push(delay);
      // Re-evaluating early (drawer toggles, scrolling) must not send ahead of the backoff.
      expect(gate.next(view(), now + 1)).toBeNull();
      // ...but the caller can still learn when to wake up for the retry.
      expect(gate.pendingRetryDelay(now + 1)).toBe(delay === null ? null : delay - 1);
      now += delay ?? 0;
    }
    expect(delays).toEqual([5_000, 15_000, 45_000, null]);
    // Budget spent: nothing more until a fresh user signal.
    expect(gate.next(view(), now + 3_600_000)).toBeNull();

    gate.resetRetries();
    expect(gate.next(view(), now)).toBe(A);
  });

  it('holds manual unread on the current visit across manual pushes and clears on revisit, mark read, or send', () => {
    const gate = new ReadReceiptGate();
    expect(gate.next(view())).toBe(A);
    gate.begin(A);
    expect(gate.settle(A, true)).toBeNull();

    const holdId = gate.holdManualUnread(A);
    expect(holdId).not.toBeNull();
    expect(gate.isManualUnreadHeld(A)).toBe(true);
    expect(gate.next(view())).toBeNull();

    expect(gate.observeAttention(A, false)).toBe(false);
    expect(gate.isManualUnreadHeld(A)).toBe(true);

    expect(gate.observeAttention(A, true)).toBe(false);
    expect(gate.observeResult(A, 'manual:tok-1')).toBe(false);
    expect(gate.confirmManualUnread(A, 'manual:tok-1', holdId!)).toBe(true);
    expect(gate.isManualUnreadHeld(A)).toBe(true);
    expect(gate.next(view())).toBeNull();

    gate.resetRetries();
    expect(gate.next(view())).toBeNull();

    expect(gate.next(view({ threadId: B }))).toBe(B);
    expect(gate.isManualUnreadHeld(A)).toBe(false);
    expect(gate.next(view({ threadId: A, needsAttention: true }))).toBe(A);

    gate.begin(A);
    gate.settle(A, true);
    const secondHold = gate.holdManualUnread(A);
    gate.confirmManualUnread(A, 'manual:tok-2', secondHold!);
    expect(gate.releaseManualUnreadHold(A, { oweIfAttention: true })).toBe(true);
    expect(gate.isManualUnreadHeld(A)).toBe(false);
    expect(gate.next(view())).toBe(A);
  });

  it('cancels an in-flight read receipt when marked unread and releases hold on newer completion or cross-device clear', () => {
    const gate = new ReadReceiptGate();
    expect(gate.next(view({ needsAttention: true }))).toBe(A);
    gate.begin(A);
    expect(gate.isCurrent(A)).toBe(true);

    const holdId = gate.holdManualUnread(A);
    expect(gate.isCurrent(A)).toBe(false);
    expect(gate.settle(A, false)).toBeNull();
    expect(gate.next(view())).toBeNull();

    gate.confirmManualUnread(A, 'manual:tok-3', holdId!);
    expect(gate.observeResult(A, 'epoch:next-turn')).toBe(true);
    expect(gate.isManualUnreadHeld(A)).toBe(false);
    expect(gate.next(view())).toBe(A);

    gate.begin(A);
    gate.settle(A, true);
    const holdA = gate.holdManualUnread(A);
    const holdB = gate.holdManualUnread(A);
    expect(gate.releaseManualUnreadHold(A, { holdId: holdA! })).toBe(false);
    expect(gate.isManualUnreadHeld(A)).toBe(true);
    gate.confirmManualUnread(A, 'manual:tok-4', holdB!);
    expect(gate.observeAttention(A, false)).toBe(false);
    expect(gate.isManualUnreadHeld(A)).toBe(false);
  });

  it('re-owes a receipt when a non-null completion token clears to null while attention remains active without a manual hold', () => {
    const gate = new ReadReceiptGate();
    expect(gate.next(view({ needsAttention: true, completionToken: 'manual:tok-1' }))).toBe(A);
    gate.begin(A);
    gate.settle(A, true);
    expect(gate.next(view({ needsAttention: true, completionToken: 'manual:tok-1' }))).toBeNull();

    expect(gate.next(view({ needsAttention: true, completionToken: null }))).toBe(A);
    gate.begin(A);
    gate.settle(A, true);
    expect(gate.next(view({ needsAttention: true, completionToken: null }))).toBeNull();

    expect(gate.next(view({ needsAttention: true, completionToken: 'manual:tok-2' }))).toBe(A);
    gate.begin(A);
    gate.settle(A, true);
    expect(gate.next(view({ needsAttention: false, completionToken: null }))).toBeNull();

    const holdId = gate.holdManualUnread(A);
    gate.confirmManualUnread(A, 'manual:tok-3', holdId!);
    expect(gate.next(view({ needsAttention: true, completionToken: null }))).toBeNull();
  });
});
