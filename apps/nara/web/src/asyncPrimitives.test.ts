import { describe, expect, it, vi } from 'vitest';
import { AsyncScope, KeyedSerialQueue, SerialQueue, SingleFlight } from './asyncPrimitives';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AsyncScope', () => {
  it('advances monotonically and invalidates earlier tokens and signals on reset', () => {
    const scope = new AsyncScope();
    const first = scope.token();
    const firstSignal = first.signal;
    expect(first.generation).toBe(0);
    expect(first.isCurrent()).toBe(true);
    expect(firstSignal.aborted).toBe(false);

    const nextGen = scope.reset('changed');
    expect(nextGen).toBe(1);
    expect(scope.generation).toBe(1);
    expect(first.isCurrent()).toBe(false);
    expect(firstSignal.aborted).toBe(true);
    expect(firstSignal.reason).toBe('changed');
    expect(scope.isCurrent(0)).toBe(false);
    expect(scope.isCurrent(1)).toBe(true);

    const second = scope.enter();
    expect(second.generation).toBe(2);
    expect(second.isCurrent()).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  it('returns an aborted signal when accessed lazily after reset', () => {
    const scope = new AsyncScope();
    const stale = scope.token();
    scope.reset();
    expect(stale.signal.aborted).toBe(true);
    expect(scope.signal.aborted).toBe(false);
  });

  it('cascades reset and dispose from parent to child scopes and detaches disposed children', () => {
    const parent = new AsyncScope();
    const child = parent.child();
    const sibling = parent.child();
    const childToken = child.token();
    const siblingToken = sibling.token();
    const childSignal = childToken.signal;

    parent.reset('session-end');
    expect(childToken.isCurrent()).toBe(false);
    expect(siblingToken.isCurrent()).toBe(false);
    expect(childSignal.aborted).toBe(true);
    expect(childSignal.reason).toBe('session-end');

    const childAfterReset = child.token();
    const siblingAfterReset = sibling.token();
    child.reset();
    expect(childAfterReset.isCurrent()).toBe(false);
    expect(siblingAfterReset.isCurrent()).toBe(true);

    const siblingGenBefore = sibling.generation;
    sibling.dispose();
    expect(sibling.token().isCurrent()).toBe(false);
    expect(sibling.token().signal.aborted).toBe(true);
    expect(sibling.generation).toBe(siblingGenBefore + 1);
    parent.reset();
    expect(sibling.generation).toBe(siblingGenBefore + 1);

    const liveChild = parent.child();
    parent.dispose();
    expect(liveChild.token().isCurrent()).toBe(false);
    expect(liveChild.signal.aborted).toBe(true);
    expect(parent.child().token().isCurrent()).toBe(false);
  });
});

describe('SingleFlight', () => {
  it('coalesces concurrent calls for the same key and clears after settlement', async () => {
    const flight = new SingleFlight<string, string>();
    const gate = deferred<string>();
    const task = vi.fn(() => gate.promise);

    const first = flight.run('a', task);
    const second = flight.run('a', task);
    expect(first).toBe(second);
    expect(flight.has('a')).toBe(true);
    expect(flight.get('a')).toBe(first);
    expect([...flight.keys()]).toEqual(['a']);

    gate.resolve('ok');
    expect(await Promise.all([first, second])).toEqual(['ok', 'ok']);
    expect(flight.has('a')).toBe(false);
    expect(task).toHaveBeenCalledTimes(1);

    const third = await flight.run('a', () => 'next');
    expect(third).toBe('next');
  });

  it('isolates replaced flights so stale settlement cannot evict the replacement', async () => {
    const flight = new SingleFlight<string, string>();
    const firstGate = deferred<string>();
    const secondGate = deferred<string>();

    const first = flight.run('k', () => firstGate.promise);
    const second = flight.run('k', () => secondGate.promise, { mode: 'replace' });
    expect(second).not.toBe(first);

    firstGate.resolve('old');
    await expect(first).resolves.toBe('old');
    expect(flight.get('k')).toBe(second);

    secondGate.resolve('new');
    await expect(second).resolves.toBe('new');
    expect(flight.has('k')).toBe(false);
  });

  it('reruns once when trailing or invalidated mid-flight and invokes onRerunSkipped when gated off', async () => {
    const flight = new SingleFlight<string, number>();
    const gates = [deferred<number>(), deferred<number>()];
    let calls = 0;
    const run = () => {
      const idx = calls++;
      return gates[idx]!.promise;
    };

    const onIdle = vi.fn();
    const p1 = flight.run('k', run, { onIdle });
    const p2 = flight.run('k', run, { mode: 'trailing', onIdle });
    const p3 = flight.run('k', run, { mode: 'trailing', onIdle });
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    expect(calls).toBe(1);

    gates[0]!.resolve(1);
    await expect(p1).resolves.toBe(1);
    expect(calls).toBe(2);
    expect(flight.has('k')).toBe(true);
    expect(onIdle).not.toHaveBeenCalled();

    gates[1]!.resolve(2);
    await flight.get('k');
    expect(flight.has('k')).toBe(false);
    expect(onIdle).toHaveBeenCalledTimes(1);

    const thirdGate = deferred<number>();
    const skipped = vi.fn();
    const p4 = flight.run('k', () => thirdGate.promise);
    flight.invalidate('k');
    flight.run('k', () => 99, { shouldRerun: () => false, onRerunSkipped: skipped });
    thirdGate.resolve(3);
    await expect(p4).resolves.toBe(3);
    expect(skipped).toHaveBeenCalledTimes(1);
    expect(flight.has('k')).toBe(false);
  });

  it('converts synchronous throws into rejected promises and clears the slot', async () => {
    const flight = new SingleFlight<string, string>();
    await expect(
      flight.run('boom', () => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(flight.has('boom')).toBe(false);
  });

  it('registers the slot before invoking task so re-entrant callers join the same promise', async () => {
    const flight = new SingleFlight<string, string>();
    const gate = deferred<string>();
    let inner!: Promise<string>;
    const outer = flight.run('reenter', () => {
      inner = flight.run('reenter', () => 'duplicate');
      return gate.promise;
    });
    expect(inner).toBe(outer);
    gate.resolve('primary');
    expect(await Promise.all([outer, inner])).toEqual(['primary', 'primary']);
    expect(flight.has('reenter')).toBe(false);
  });

  it('releases the slot when shouldRerun throws', async () => {
    const flight = new SingleFlight<string, string>();
    const gate = deferred<string>();
    const first = flight.run('k', () => gate.promise);
    flight.run('k', () => 'next', {
      mode: 'trailing',
      shouldRerun: () => {
        throw new Error('predicate-boom');
      },
    });
    gate.resolve('ok');
    await expect(first).rejects.toThrow('predicate-boom');
    expect(flight.has('k')).toBe(false);
    await expect(flight.run('k', () => 'recovered')).resolves.toBe('recovered');
  });

  it('rejects the caller promise instead of hanging when onIdle or onRerunSkipped throws', async () => {
    const flight = new SingleFlight<string, string>();
    await expect(
      flight.run('idle', () => 'ok', {
        onIdle: () => {
          throw new Error('idle-boom');
        },
      }),
    ).rejects.toThrow('idle-boom');
    expect(flight.has('idle')).toBe(false);

    const gate = deferred<string>();
    const skipped = flight.run('skip', () => gate.promise);
    flight.run('skip', () => 'next', {
      mode: 'trailing',
      shouldRerun: () => false,
      onRerunSkipped: () => {
        throw new Error('skip-boom');
      },
    });
    gate.resolve('ok');
    await expect(skipped).rejects.toThrow('skip-boom');
    expect(flight.has('skip')).toBe(false);
  });
});

describe('SerialQueue', () => {
  it('runs FIFO tasks strictly sequentially even across rejections', async () => {
    const queue = new SerialQueue();
    const firstGate = deferred<string>();
    const secondGate = deferred<string>();
    const events: string[] = [];

    const first = queue.enqueue(async () => {
      events.push('start-1');
      const value = await firstGate.promise;
      events.push('end-1');
      return value;
    });
    const second = queue.enqueue(() => {
      events.push('throw-2');
      throw new Error('fail-2');
    });
    const third = queue.enqueue(async () => {
      events.push('start-3');
      const value = await secondGate.promise;
      events.push('end-3');
      return value;
    });

    expect(queue.isBusy).toBe(true);
    expect(queue.hasPending).toBe(true);
    expect(events).toEqual(['start-1']);

    const idle = queue.waitForIdle();
    firstGate.resolve('one');
    await expect(first).resolves.toBe('one');
    await expect(second).rejects.toThrow('fail-2');
    expect(events).toEqual(['start-1', 'end-1', 'throw-2', 'start-3']);

    secondGate.resolve('three');
    await expect(third).resolves.toBe('three');
    await idle;
    expect(queue.isBusy).toBe(false);
    expect(queue.hasPending).toBe(false);
  });

  it('removes queued FIFO work immediately when its abort signal fires', async () => {
    const queue = new SerialQueue();
    const blocker = deferred<void>();
    const controller = new AbortController();
    const skipped = vi.fn();
    const ran = vi.fn(() => 'done');

    const first = queue.enqueue(() => blocker.promise);
    const cancelled = queue.enqueue(skipped, controller.signal);
    const after = queue.enqueue(ran);

    controller.abort(new Error('stop'));
    await expect(cancelled).rejects.toThrow('stop');

    blocker.resolve();
    await first;
    await expect(after).resolves.toBe('done');
    expect(skipped).not.toHaveBeenCalled();

    await expect(queue.enqueue(skipped, controller.signal)).rejects.toThrow('stop');
  });

  it('coalesces pending enqueueLatest calls so only the newest runs', async () => {
    const queue = new SerialQueue<string>();
    const gate1 = deferred<string>();
    const gate3 = deferred<string>();
    const ran: number[] = [];

    const p1 = queue.enqueueLatest(() => {
      ran.push(1);
      return gate1.promise;
    });
    const p2 = queue.enqueueLatest(() => {
      ran.push(2);
      return 'two';
    });
    const p3 = queue.enqueueLatest(() => {
      ran.push(3);
      return gate3.promise;
    });

    gate1.resolve('one');
    await expect(p1).resolves.toBe('one');
    expect(ran).toEqual([1, 3]);

    gate3.resolve('three');
    expect(await Promise.all([p2, p3])).toEqual(['three', 'three']);
    expect(queue.isBusy).toBe(false);
  });

  it('rejects pending entries on clearPending without disturbing the active task', async () => {
    const queue = new SerialQueue<string>();
    const gate = deferred<string>();
    const active = queue.enqueue(() => gate.promise);
    const pendingFifo = queue.enqueue(() => 'fifo');
    const pendingLatest = queue.enqueueLatest(() => 'latest');

    queue.clearPending(new Error('cleared'));
    await expect(pendingFifo).rejects.toThrow('cleared');
    await expect(pendingLatest).rejects.toThrow('cleared');
    expect(queue.hasPending).toBe(false);

    gate.resolve('ok');
    await expect(active).resolves.toBe('ok');
    expect(queue.isBusy).toBe(false);
  });
});

describe('KeyedSerialQueue', () => {
  it('serializes matching keys independently and resolves waitForIdle once drained', async () => {
    const queues = new KeyedSerialQueue<string>();
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const order: string[] = [];

    const a1 = queues.enqueue('a', async () => {
      order.push('a1');
      await gateA.promise;
    });
    const a2 = queues.enqueue('a', () => {
      order.push('a2');
    });
    const b1 = queues.enqueue('b', async () => {
      order.push('b1');
      await gateB.promise;
    });

    expect(order).toEqual(['a1', 'b1']);
    expect(queues.isBusy('a')).toBe(true);
    expect(queues.hasPending('a')).toBe(true);
    expect(queues.hasPending('b')).toBe(false);

    const idleA = queues.waitForIdle('a');
    gateA.resolve();
    await Promise.all([a1, a2, idleA]);
    expect(order).toEqual(['a1', 'b1', 'a2']);
    expect(queues.isBusy('a')).toBe(false);
    expect(queues.isBusy('b')).toBe(true);

    gateB.resolve();
    await b1;
    expect(queues.isBusy('b')).toBe(false);
  });
});
