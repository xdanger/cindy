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
    expect(gate.next(view({ threadId: B }))).toBe(B);
    gate.begin(B);
    // Back on A while its first receipt is still pending: no duplicate write.
    expect(gate.next(view())).toBeNull();
    // B failing after the user left must not schedule a retry or spend A's budget.
    expect(gate.settle(B, false)).toBeNull();
    // A's old receipt cannot vouch for what arrived while the user was away: still owed.
    expect(gate.settle(A, true)).toBe(0);
    expect(gate.next(view())).toBe(A);
  });

  it('retries a failed receipt with a bounded backoff', () => {
    const gate = new ReadReceiptGate();
    const delays: Array<number | null> = [];
    for (let i = 0; i < 4; i += 1) {
      expect(gate.next(view())).toBe(A);
      gate.begin(A);
      delays.push(gate.settle(A, false));
    }
    expect(delays).toEqual([5_000, 15_000, 45_000, null]);

    gate.resetRetries();
    gate.begin(A);
    expect(gate.settle(A, false)).toBe(5_000);
  });
});
