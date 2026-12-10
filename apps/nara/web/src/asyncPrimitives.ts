const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('Aborted', 'AbortError');

function invokeAsync<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

export interface AsyncToken {
  readonly generation: number;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

export class AsyncScope {
  private gen = 0;
  private controller: AbortController | null = null;
  private children: Set<AsyncScope> | null = null;
  private disposed = false;

  constructor(private readonly parent?: AsyncScope) {
    if (parent?.disposed) this.disposed = true;
    else if (parent) (parent.children ??= new Set()).add(this);
  }

  get generation(): number {
    return this.gen;
  }

  get signal(): AbortSignal {
    if (!this.controller) {
      this.controller = new AbortController();
      if (this.disposed) this.controller.abort();
    }
    return this.controller.signal;
  }

  isCurrent(generation: number): boolean {
    return !this.disposed && this.gen === generation;
  }

  token(): AsyncToken {
    const scope = this;
    const generation = this.gen;
    let bound: AbortSignal | undefined;
    return {
      generation,
      isCurrent: () => scope.isCurrent(generation),
      get signal() {
        return (bound ??= scope.isCurrent(generation) ? scope.signal : AbortSignal.abort());
      },
    };
  }

  enter(reason?: unknown): AsyncToken {
    this.reset(reason);
    return this.token();
  }

  reset(reason?: unknown): number {
    const next = this.bump(reason);
    if (this.children) for (const child of [...this.children]) child.reset(reason);
    return next;
  }

  child(): AsyncScope {
    return new AsyncScope(this);
  }

  dispose(reason?: unknown): void {
    if (this.disposed) return;
    this.disposed = true;
    this.parent?.children?.delete(this);
    this.bump(reason);
    if (this.children) for (const child of [...this.children]) child.dispose(reason);
  }

  private bump(reason?: unknown): number {
    this.gen += 1;
    const prev = this.controller;
    this.controller = null;
    prev?.abort(reason);
    return this.gen;
  }
}

export interface SingleFlightRunOptions {
  mode?: 'join' | 'replace' | 'trailing';
  shouldRerun?: () => boolean;
  onRerunSkipped?: () => void;
  onIdle?: () => void;
}

interface FlightSlot<V> {
  promise: Promise<V>;
  dirty: boolean;
  invalidated: boolean;
  next: () => Promise<V> | V;
  opts?: SingleFlightRunOptions;
}

export class SingleFlight<K, V = unknown> {
  private readonly slots = new Map<K, FlightSlot<V>>();

  get(key: K): Promise<V> | undefined {
    return this.slots.get(key)?.promise;
  }
  has(key: K): boolean { return this.slots.has(key); }
  keys(): IterableIterator<K> { return this.slots.keys(); }
  delete(key: K): boolean { return this.slots.delete(key); }
  clear(): void { this.slots.clear(); }
  invalidate(key: K): void {
    const slot = this.slots.get(key);
    if (slot) slot.invalidated = true;
  }

  run(key: K, task: () => Promise<V> | V, opts?: SingleFlightRunOptions): Promise<V> {
    const mode = opts?.mode ?? 'join';
    const existing = this.slots.get(key);
    if (existing && mode !== 'replace') {
      if (mode === 'trailing' || existing.invalidated) {
        existing.dirty = true;
        existing.next = task;
        existing.opts = opts;
      }
      return existing.promise;
    }
    const start = (fn: () => Promise<V> | V, runOpts?: SingleFlightRunOptions): Promise<V> => {
      let resolve!: (value: V) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<V>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const slot: FlightSlot<V> = { promise, dirty: false, invalidated: false, next: fn, opts: runOpts };
      this.slots.set(key, slot);
      const finish = (settle: () => void) => {
        if (this.slots.get(key) === slot) {
          try {
            const rerun = slot.dirty && (!slot.opts?.shouldRerun || slot.opts.shouldRerun());
            if (rerun) {
              void start(slot.next, slot.opts).catch(() => undefined);
            } else {
              this.slots.delete(key);
              if (slot.dirty) slot.opts?.onRerunSkipped?.();
              slot.opts?.onIdle?.();
            }
          } catch (err) {
            if (this.slots.get(key) === slot) this.slots.delete(key);
            reject(err);
            return;
          }
        }
        settle();
      };
      invokeAsync(fn).then(
        (value) => finish(() => resolve(value)),
        (err) => finish(() => reject(err)),
      );
      return promise;
    };
    return start(task, opts);
  }
}

type Waiter = { resolve: (value: unknown) => void; reject: (err: unknown) => void };
type PendingEntry = { fn: () => unknown; waiters: Waiter[]; cleanup?: () => void };

export class SerialQueue<TLatest = void> {
  private active = false;
  private fifo: PendingEntry[] = [];
  private latest: PendingEntry | null = null;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly onIdle?: () => void) {}

  get isBusy(): boolean {
    return this.active;
  }
  get hasPending(): boolean {
    return this.fifo.length > 0 || this.latest !== null;
  }

  enqueue<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise<T>((resolve, reject) => {
      const entry: PendingEntry = { fn, waiters: [{ resolve: resolve as (v: unknown) => void, reject }] };
      if (!this.active) return this.runEntry(entry);
      if (signal) {
        const onAbort = () => {
          const idx = this.fifo.indexOf(entry);
          if (idx >= 0) this.fifo.splice(idx, 1);
          reject(abortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.fifo.push(entry);
    });
  }

  enqueueLatest(fn: () => Promise<TLatest> | TLatest): Promise<TLatest> {
    return new Promise<TLatest>((resolve, reject) => {
      const waiter: Waiter = { resolve: resolve as (v: unknown) => void, reject };
      if (!this.active) return this.runEntry({ fn, waiters: [waiter] });
      if (this.latest) {
        this.latest.fn = fn;
        this.latest.waiters.push(waiter);
      } else {
        this.latest = { fn, waiters: [waiter] };
      }
    });
  }

  waitForIdle(): Promise<void> {
    return this.active ? new Promise((resolve) => void this.idleWaiters.push(resolve)) : Promise.resolve();
  }

  clearPending(reason?: unknown): void {
    const err = reason ?? new DOMException('Cancelled', 'AbortError');
    const dropped = this.latest ? [...this.fifo, this.latest] : this.fifo;
    this.fifo = [];
    this.latest = null;
    for (const entry of dropped) {
      entry.cleanup?.();
      for (const waiter of entry.waiters) waiter.reject(err);
    }
  }

  private runEntry(entry: PendingEntry): void {
    this.active = true;
    entry.cleanup?.();
    const settle = (ok: boolean, value: unknown) => {
      for (const waiter of entry.waiters) (ok ? waiter.resolve : waiter.reject)(value);
      const next = this.fifo.shift() ?? this.latest;
      if (next === this.latest) this.latest = null;
      if (next) return this.runEntry(next);
      this.active = false;
      for (const resolve of this.idleWaiters.splice(0)) resolve();
      this.onIdle?.();
    };
    invokeAsync(entry.fn).then((v) => settle(true, v), (e) => settle(false, e));
  }
}

export class KeyedSerialQueue<K, TLatest = void> {
  private readonly queues = new Map<K, SerialQueue<TLatest>>();

  isBusy(key: K): boolean { return this.queues.get(key)?.isBusy ?? false; }
  hasPending(key: K): boolean { return this.queues.get(key)?.hasPending ?? false; }
  waitForIdle(key: K): Promise<void> { return this.queues.get(key)?.waitForIdle() ?? Promise.resolve(); }
  clear(): void { this.queues.clear(); }

  enqueue<T>(key: K, fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    return signal?.aborted ? Promise.reject(abortError(signal)) : this.queueFor(key).enqueue(fn, signal);
  }

  enqueueLatest(key: K, fn: () => Promise<TLatest> | TLatest): Promise<TLatest> {
    return this.queueFor(key).enqueueLatest(fn);
  }

  private queueFor(key: K): SerialQueue<TLatest> {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new SerialQueue<TLatest>(() => {
        if (this.queues.get(key) === queue) this.queues.delete(key);
      });
      this.queues.set(key, queue);
    }
    return queue;
  }
}
