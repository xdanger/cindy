import { describe, expect, it } from 'vitest';
import { splitSlottedText, textSlot } from './slottedText';

describe('splitSlottedText', () => {
  it('sets each value apart from the surrounding copy', () => {
    expect(
      splitSlottedText(`Moved from ${textSlot(0)} to ${textSlot(1)}`, ['MacBook Pro · Studio', 'Linux Build Box']),
    ).toEqual([
      { slot: null, text: 'Moved from ' },
      { slot: 0, text: 'MacBook Pro · Studio' },
      { slot: null, text: ' to ' },
      { slot: 1, text: 'Linux Build Box' },
    ]);
  });

  it('follows the order the translation puts the slots in', () => {
    expect(splitSlottedText(`${textSlot(1)}へ${textSlot(0)}から`, ['A', 'B'])).toEqual([
      { slot: 1, text: 'B' },
      { slot: null, text: 'へ' },
      { slot: 0, text: 'A' },
      { slot: null, text: 'から' },
    ]);
  });

  it('leaves copy without slots whole', () => {
    expect(splitSlottedText('将于 12月8日 09:05 自动继续', ['x'])).toEqual([
      { slot: null, text: '将于 12月8日 09:05 自动继续' },
    ]);
  });
});
