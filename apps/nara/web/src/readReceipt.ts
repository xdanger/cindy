/**
 * Read receipts for the executing device.
 *
 * The device that runs a thread owns its unread state (app badge, sidebar dots). It only clears
 * that state when a controller reports that the user actually saw the thread, so Nara has to send
 * a receipt whenever a thread's chat is really on screen.
 */

/** How long a thread must stay on screen before it counts as read. */
export const READ_RECEIPT_DWELL_MS = 200;

/** Distance from the bottom of the transcript within which the latest reply counts as on screen. */
export const READ_RECEIPT_TAIL_SLACK_PX = 120;

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

export interface ReadReceiptView {
  /** Thread whose chat tab is on screen, or null when none is. */
  threadId: string | null;
  visible: boolean;
  focused: boolean;
  /** Up-to-date messages for the thread are rendered, not a stale cache or a spinner. */
  contentReady: boolean;
  /** Attention the thread is known to have when the visit starts. */
  needsAttention: boolean;
}

/**
 * Decides when a viewed thread owes the executing device a receipt: once per visit, and again
 * each time attention rises while the thread stays open.
 */
export class ReadReceiptGate {
  private visitThreadId: string | null = null;
  private attention = false;
  private owed = false;
  private failures = 0;
  /** Earliest time the next attempt may go out; Infinity once retries are spent. */
  private retryAt = 0;
  private lastResultToken: string | null = null;
  private visitSeq = 0;
  /** In-flight receipts by thread, with the visit they were sent for. */
  private readonly inflight = new Map<string, { visitSeq: number; predatesAttention: boolean }>();

  /** Returns the thread to acknowledge now, or null when nothing is owed. */
  next(view: ReadReceiptView, now = Date.now()): string | null {
    const { threadId } = view;
    if (threadId !== this.visitThreadId) {
      this.visitThreadId = threadId;
      this.visitSeq += 1;
      this.attention = view.needsAttention;
      this.owed = threadId !== null;
      this.lastResultToken = null;
      this.resetRetries();
    }
    if (!threadId || !this.owed) return null;
    if (!view.visible || !view.focused || !view.contentReady) return null;
    if (this.inflight.has(threadId) || now < this.retryAt) return null;
    return threadId;
  }

  /**
   * Feed every live attention report. Returns true when the viewed thread newly owes a receipt
   * and the caller should re-evaluate.
   */
  observeAttention(threadId: string, attention: boolean): boolean {
    if (threadId !== this.visitThreadId) return false;
    const rose = attention && !this.attention;
    this.attention = attention;
    return rose ? this.owe(threadId) : false;
  }

  /**
   * Feed the identity of each finished result. A new one is unread content even when attention
   * never dropped in between (an approval followed by a quick completion).
   */
  observeResult(threadId: string, token: string): boolean {
    if (threadId !== this.visitThreadId || token === this.lastResultToken) return false;
    this.lastResultToken = token;
    return this.owe(threadId);
  }

  private owe(threadId: string): boolean {
    this.owed = true;
    const pending = this.inflight.get(threadId);
    if (pending) pending.predatesAttention = true;
    return true;
  }

  begin(threadId: string): void {
    this.inflight.set(threadId, { visitSeq: this.visitSeq, predatesAttention: false });
  }

  /** Whether the user is still on the visit this in-flight receipt was sent for. */
  isCurrent(threadId: string): boolean {
    return (
      threadId === this.visitThreadId && this.inflight.get(threadId)?.visitSeq === this.visitSeq
    );
  }

  /** Records the outcome. Returns a delay after which the caller should re-evaluate, if any. */
  settle(threadId: string, delivered: boolean, now = Date.now()): number | null {
    const pending = this.inflight.get(threadId);
    this.inflight.delete(threadId);
    // A receipt for a thread the user already left has no bearing on the current visit.
    if (threadId !== this.visitThreadId) return null;
    // One sent during an earlier visit to this thread cannot vouch for what arrived since.
    if (pending?.visitSeq !== this.visitSeq) return this.owed ? 0 : null;
    if (delivered) {
      this.resetRetries();
      this.owed = pending.predatesAttention;
      return this.owed ? 0 : null;
    }
    this.owed = true;
    const delay = RETRY_DELAYS_MS[this.failures] ?? null;
    this.failures += 1;
    this.retryAt = delay === null ? Number.POSITIVE_INFINITY : now + delay;
    return delay;
  }

  /** Time left before an owed receipt may be retried, or null when no retry is pending. */
  pendingRetryDelay(now = Date.now()): number | null {
    if (!this.owed || !Number.isFinite(this.retryAt) || this.retryAt <= now) return null;
    return this.retryAt - now;
  }

  /** A fresh user signal (focus, visibility) earns a new round of retries. */
  resetRetries(): void {
    this.failures = 0;
    this.retryAt = 0;
  }
}
