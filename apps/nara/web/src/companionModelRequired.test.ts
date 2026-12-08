import { describe, expect, it } from 'vitest';
import { isCompanionModelRequiredError } from './companionModelRequired';

describe('isCompanionModelRequiredError', () => {
  it.each([
    '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型',
    '[IPC_ERROR] [PRECONDITION_FAILED] 请先选择已开启的伙伴模型',
    '  [PRECONDITION_FAILED]请先选择已开启的伙伴模型\n',
  ])('recognizes the host refusal %j', (message) => {
    expect(isCompanionModelRequiredError(message)).toBe(true);
  });

  it.each([
    null,
    undefined,
    '',
    '请先选择已开启的伙伴模型',
    '[PRECONDITION_FAILED] 工作目录不存在',
    '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型，然后再试',
    'Error: something [PRECONDITION_FAILED] 请先选择已开启的伙伴模型',
  ])('ignores other errors %j', (message) => {
    expect(isCompanionModelRequiredError(message)).toBe(false);
  });
});
