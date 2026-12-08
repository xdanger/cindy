import { describe, expect, it } from 'vitest';
import { en } from './i18n/en';
import zhCN from './i18n/locales/zh-CN';
import type { MessageKey } from './i18n';
import { endsMakerTurn, formatModelRetryProgress, isTerminalMakerErrorEvent, settlesMakerTurn } from './modelRetry';

const tEn = (key: MessageKey) => en[key];

describe('isTerminalMakerErrorEvent', () => {
  it.each([
    [{ isTerminal: false, willRetry: true }, false],
    [{ isTerminal: true, willRetry: true }, true],
    [{ willRetry: true }, false],
    [{ willRetry: false }, true],
    [{ message: 'boom' }, true],
    [undefined, true],
  ])('classifies %j as terminal=%s', (data, terminal) => {
    expect(isTerminalMakerErrorEvent({ type: 'error', data })).toBe(terminal);
  });

  it('only ends the turn on done or a terminal error', () => {
    expect(endsMakerTurn({ type: 'done' })).toBe(true);
    expect(endsMakerTurn({ type: 'error', data: { isTerminal: false } })).toBe(false);
    expect(endsMakerTurn({ type: 'text', data: { text: 'x' } })).toBe(false);
  });

  it('never lets background work settle the foreground turn', () => {
    expect(endsMakerTurn({ type: 'done', turnScope: 'background' })).toBe(false);
    expect(settlesMakerTurn({ type: 'status', turnScope: 'background', data: { isRunning: false } })).toBe(false);
    expect(settlesMakerTurn({ type: 'status', data: { isRunning: false } })).toBe(true);
    expect(settlesMakerTurn({ type: 'error', data: { isTerminal: false, willRetry: true } })).toBe(false);
  });

  it('does not settle the product turn at a continuation boundary', () => {
    expect(endsMakerTurn({ type: 'done', turnContinuationId: 2 })).toBe(false);
    expect(settlesMakerTurn({ type: 'status', turnContinuationId: 2, data: { isRunning: false } })).toBe(false);
  });
});

describe('formatModelRetryProgress', () => {
  it('shows the attempt counter when the engine supplies one', () => {
    expect(formatModelRetryProgress({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 }, tEn)).toBe(
      'Retrying · 2/5',
    );
  });

  it('omits the counter when it is unknown', () => {
    expect(formatModelRetryProgress({ recoveryAction: 'retry' }, tEn)).toBe('Retrying');
  });

  it('labels a route switch without a counter', () => {
    expect(formatModelRetryProgress({ recoveryAction: 'switch-source' }, tEn)).toBe('Trying another source');
    expect(formatModelRetryProgress({ recoveryAction: 'retry-source', attempt: 1, maxAttempts: 2 }, tEn)).toBe(
      'Retrying source · 1/2',
    );
  });

  it('localizes through the Nara catalog', () => {
    const tZh = (key: MessageKey) => zhCN[key] ?? en[key];
    expect(formatModelRetryProgress({ recoveryAction: 'retry', attempt: 1, maxAttempts: 3 }, tZh)).toBe('正在重试 · 1/3');
  });
});
