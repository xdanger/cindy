// Basis: the executing device clears a thread's unread state only on a controller's read receipt
// (`notification:clear-session-attention`), so Nara must owe one per real viewing and per new
// attention edge — never while hidden, unfocused, or still loading, and never in a resend loop.
// Coverage gap: Nara sent no receipt at all, leaving desktop unread counts stuck after reading on the web.
// Minimal failing input: a visible, focused, loaded thread, followed by a new completion while it stays open.
// Tier: unit
import { describe, expect, it } from 'vitest';
import { ReadReceiptGate, type ReadReceiptView } from './readReceipt';

function view(overrides: Partial<ReadReceiptView> = {}): ReadReceiptView {
  return {
    threadId: 'dev-a:sess-1',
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

    expect(gate.next(view({ needsAttention: true }))).toBe('dev-a:sess-1');
    gate.begin('dev-a:sess-1');
    expect(gate.next(view({ needsAttention: true }))).toBeNull();
    expect(gate.settle('dev-a:sess-1', true)).toBeNull();

    // Attention that survives the receipt (a pending question) must not trigger resends.
    expect(gate.next(view({ needsAttention: true }))).toBeNull();
    expect(gate.next(view())).toBeNull();
    // A later completion while the thread stays open is new unread content.
    expect(gate.next(view({ needsAttention: true }))).toBe('dev-a:sess-1');
    gate.begin('dev-a:sess-1');
    gate.settle('dev-a:sess-1', true);

    // Leaving and coming back is a new visit.
    expect(gate.next(view({ threadId: null }))).toBeNull();
    expect(gate.next(view())).toBe('dev-a:sess-1');
  });

  it('retries a failed receipt with a bounded backoff', () => {
    const gate = new ReadReceiptGate();
    const delays: Array<number | null> = [];
    for (let i = 0; i < 4; i += 1) {
      expect(gate.next(view())).toBe('dev-a:sess-1');
      gate.begin('dev-a:sess-1');
      delays.push(gate.settle('dev-a:sess-1', false));
    }
    expect(delays).toEqual([5_000, 15_000, 45_000, null]);

    gate.resetRetries();
    gate.begin('dev-a:sess-1');
    expect(gate.settle('dev-a:sess-1', false)).toBe(5_000);
  });
});
