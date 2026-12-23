import { describe, expect, it } from 'vitest';
import { resolveAutomationsNavSignal, resolveThreadsNavSignal } from './navSignals';

describe('navigation signals', () => {
  it('orders thread signals as failed > needs > waiting > running', () => {
    expect(resolveThreadsNavSignal({ needsYou: false, running: false })).toBeNull();
    expect(resolveThreadsNavSignal({ needsYou: false, running: true })).toBe('running');
    expect(
      resolveThreadsNavSignal({ unsent: { waiting: 1, failed: 0 }, needsYou: false, running: true }),
    ).toBe('waiting');
    expect(
      resolveThreadsNavSignal({ unsent: { waiting: 1, failed: 0 }, needsYou: true, running: true }),
    ).toBe('needs');
    expect(
      resolveThreadsNavSignal({ unsent: { waiting: 1, failed: 1 }, needsYou: true, running: true }),
    ).toBe('failed');
  });

  it('orders automation signals as failed > running', () => {
    expect(resolveAutomationsNavSignal({ alertCount: 0, runningCount: 0 })).toBeNull();
    expect(resolveAutomationsNavSignal({ alertCount: 0, runningCount: 2 })).toBe('running');
    expect(resolveAutomationsNavSignal({ alertCount: 1, runningCount: 2 })).toBe('failed');
  });
});
