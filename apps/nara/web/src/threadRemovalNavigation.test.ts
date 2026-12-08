import { describe, expect, it } from 'vitest';
import { parseRowKey, pickThreadAfterRemoval, workerRowKey } from './threadRemovalNavigation';

const always = () => true;

describe('pickThreadAfterRemoval', () => {
  it('moves to the row below the removed one', () => {
    expect(pickThreadAfterRemoval(['a', 'b', 'c'], ['a', 'b', 'c'], 'b', always)).toBe('c');
    expect(pickThreadAfterRemoval(['a', 'b', 'c'], ['a', 'b', 'c'], 'a', always)).toBe('b');
  });

  it('falls back to the row above when the last row is removed', () => {
    expect(pickThreadAfterRemoval(['a', 'b', 'c'], ['a', 'b', 'c'], 'c', always)).toBe('b');
  });

  it('finds nothing when the removed row was the only one', () => {
    expect(pickThreadAfterRemoval(['a'], ['a'], 'a', always)).toBeNull();
    expect(pickThreadAfterRemoval(['a'], [], 'a', always)).toBeNull();
  });

  it('leaves navigation alone when the removed row was not on screen or the list is not shown', () => {
    expect(pickThreadAfterRemoval(['a', 'c'], ['a', 'c'], 'b', always)).toBeNull();
    expect(pickThreadAfterRemoval(null, ['a', 'b'], 'a', always)).toBeNull();
    expect(pickThreadAfterRemoval(['a', 'b'], null, 'a', always)).toBeNull();
  });

  it('skips neighbours that left the list while the removal was in flight', () => {
    expect(pickThreadAfterRemoval(['a', 'b', 'c', 'd'], ['a', 'b', 'd'], 'b', always)).toBe('d');
    expect(pickThreadAfterRemoval(['a', 'b', 'c'], ['a', 'b', 'c'], 'b', (id) => id !== 'c')).toBe('a');
  });

  it('keeps the order seen before the removal when rows were reordered meanwhile', () => {
    expect(pickThreadAfterRemoval(['a', 'b', 'c'], ['c', 'b', 'a'], 'b', always)).toBe('c');
  });

  it('falls back to any remaining row when every earlier neighbour is gone', () => {
    expect(pickThreadAfterRemoval(['a', 'b'], ['b', 'x'], 'b', always)).toBe('x');
  });

  it('treats a Lead\'s visible Workers as rows, and drops them with their Lead', () => {
    const worker = workerRowKey('lead', 'w-1');
    expect(parseRowKey(worker)).toEqual({ threadId: 'lead', workerSessionId: 'w-1' });
    expect(parseRowKey('a')).toEqual({ threadId: 'a', workerSessionId: null });
    expect(pickThreadAfterRemoval(['lead', worker, 'b'], ['lead', worker, 'b'], 'b', always)).toBe(worker);
    expect(pickThreadAfterRemoval(['a', 'lead', worker, 'b'], ['a', 'lead', worker, 'b'], 'lead', always)).toBe('b');
    expect(pickThreadAfterRemoval(['a', 'lead', worker], ['a', 'lead', worker], 'lead', always)).toBe('a');
  });
});
