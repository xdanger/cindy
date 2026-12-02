/**
 * Read receipts for the executing device.
 *
 * The device that runs a thread owns its unread state (app badge, sidebar dots). It only clears
 * that state when a controller reports that the user actually saw the thread, so Nara has to send
 * a receipt whenever a thread's chat is really on screen.
 */

/** How long a thread must stay on screen before it counts as read. */
export const READ_RECEIPT_DWELL_MS = 200;

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

export interface ReadReceiptView {
  /** Thread whose chat tab is on screen, or null when none is. */
  threadId: string | null;
  visible: boolean;
  focused: boolean;
  /** The thread's messages are rendered, not still loading. */
  contentReady: boolean;
  /** The executing device currently reports attention for this thread. */
  needsAttention: boolean;
}

/**
 * Decides when a viewed thread owes the executing device a receipt: once per visit, and again
 * each time attention rises while the thread stays open.
 */
export class ReadReceiptGate {
  private ackedThreadId: string | null = null;
  private rearmed = false;
  private inflightThreadId: string | null = null;
  private failures = 0;

  /** Returns the thread to acknowledge now, or null when nothing is owed. */
  next(view: ReadReceiptView): string | null {
    const { threadId } = view;
    if (!threadId) {
      this.ackedThreadId = null;
      this.rearmed = false;
      this.failures = 0;
      return null;
    }
    if (threadId === this.ackedThreadId && !view.needsAttention) this.rearmed = true;
    if (!view.visible || !view.focused || !view.contentReady) return null;
    if (threadId === this.inflightThreadId) return null;
    if (threadId !== this.ackedThreadId) return threadId;
    return view.needsAttention && this.rearmed ? threadId : null;
  }

  begin(threadId: string): void {
    this.inflightThreadId = threadId;
  }

  /** Records the outcome. Returns a delay after which the caller should re-evaluate, if any. */
  settle(threadId: string, delivered: boolean): number | null {
    if (this.inflightThreadId === threadId) this.inflightThreadId = null;
    if (delivered) {
      this.ackedThreadId = threadId;
      this.rearmed = false;
      this.failures = 0;
      return null;
    }
    const delay = RETRY_DELAYS_MS[this.failures] ?? null;
    this.failures += 1;
    return delay;
  }

  /** A fresh user signal (focus, visibility) earns a new round of retries. */
  resetRetries(): void {
    this.failures = 0;
  }
}
