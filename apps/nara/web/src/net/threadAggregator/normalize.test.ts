import { describe, expect, it } from 'vitest';
import { originGroupName, parseCreatedBySession } from './normalize';

describe('task origin group', () => {
  it('keeps a trimmed group name and drops blank or invalid ones', () => {
    expect(
      parseCreatedBySession({ sessionId: 's', botId: 'b', groupName: '  Release Squad ' }),
    ).toEqual({ sessionId: 's', botId: 'b', groupName: 'Release Squad' });
    expect(parseCreatedBySession({ sessionId: 's', botId: 'b', groupName: '  ' })).toEqual({
      sessionId: 's',
      botId: 'b',
    });
    expect(parseCreatedBySession({ sessionId: 's', groupName: 7 })).toEqual({ sessionId: 's' });
  });

  it('names the group only for tasks a buddy started', () => {
    const named = (createdBySession: ReturnType<typeof parseCreatedBySession>) =>
      originGroupName({ createdBySession });
    expect(named({ sessionId: 's', botId: 'b', groupName: 'Squad' })).toBe('Squad');
    expect(named({ sessionId: 's', groupId: 'g', groupName: 'Squad' })).toBeNull();
    expect(named({ sessionId: 's', botId: 'b' })).toBeNull();
    expect(named(null)).toBeNull();
  });
});
