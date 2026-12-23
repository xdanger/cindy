import { describe, expect, it } from 'vitest';
import {
  BOT_GROUP_CAPABILITY_NOTICE_CODES,
  BOT_GROUP_RUNTIME_FAILURE_CODES,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupNoticeCode,
} from '@cindy/maker-shared/botGroupChat';
import { translate } from '../../i18n';
import { botGroupNoticeText, isBotGroupRuntimeFailureNotice } from './botGroupNoticeText';

const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
  translate('en', key, params);

const member = (overrides: Partial<BotGroupMemberView>): BotGroupMemberView => ({
  botId: 'bot-dash',
  actorKind: 'bot',
  name: 'Dash',
  avatar: '',
  avatarColor: 'blue',
  status: 'active',
  ...overrides,
});

const text = (overrides: Partial<BotGroupMessageView>, members = [member({})]) =>
  botGroupNoticeText(
    {
      id: 'n',
      sequence: 1,
      kind: 'notice',
      authorKind: 'system',
      authorBotId: 'bot-dash',
      authorName: 'Dash',
      content: '',
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: 0,
      ...overrides,
    },
    members,
    t,
  );

describe('botGroupNoticeText', () => {
  it('gives every runtime failure its own line and never shows the identifier', () => {
    const lines = BOT_GROUP_RUNTIME_FAILURE_CODES.map((runtimeFailureCode) => text({ runtimeFailureCode }));
    lines.push(text({ runtimeFailureCode: 'RUNTIME_TIMEOUT', runtimeFailureReason: 'unclaimed_timeout' }));
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of lines) {
      expect(line).toContain('Dash');
      expect(line).not.toMatch(/[A-Za-z]_[A-Za-z]|botGroup\./);
    }
  });

  it('sends each kind of member to where its model is really set', () => {
    const at = (members: BotGroupMemberView[]) => text({ runtimeFailureCode: 'MODEL_UNAVAILABLE' }, members);
    expect(at([member({})])).toMatch(/Group runtime settings or Buddy models/);
    expect(at([member({ assistant: true })])).toContain('execution computer');
    expect(at([])).toContain('Check that member’s model');
  });

  it('covers the other notice codes, with plan steps worded as steps', () => {
    const codes: BotGroupNoticeCode[] = [
      'member-joined', 'member-failed', 'member-timeout', 'member-unavailable',
      'plan-failed', 'plan-stopped', 'workdir-unavailable',
    ];
    const lines = codes.map((noticeCode) => text({ noticeCode }));
    expect(new Set(lines).size).toBe(codes.length);
    expect(text({ noticeCode: 'plan-stopped', authorName: '', authorBotId: null })).toBe('Plan stopped');
    expect(text({ noticeCode: 'member-timeout', planId: 'p' })).toContain('step');
    for (const capabilityNoticeCode of BOT_GROUP_CAPABILITY_NOTICE_CODES) {
      const line = text({ capabilityNoticeCode });
      expect(line).toContain('Dash');
      expect(line).not.toContain('_');
    }
  });

  it('keeps host text, reads the internal failure prefix, and falls back for unknown codes', () => {
    expect(text({ content: ' Host says so ', runtimeFailureCode: 'AUTH_REQUIRED' })).toBe('Host says so');
    expect(text({ content: 'cindy-runtime-error:RATE_LIMITED' })).toContain('request limit');
    expect(text({ content: 'cindy-runtime-error:SOMETHING_NEW' })).toBe('Dash could not reply');
    expect(text({ noticeCode: 'brand-new' as BotGroupNoticeCode })).toBe('Dash could not reply');
    expect(text({ authorName: '', noticeCode: 'member-failed' })).toBe('Dash could not reply');
  });

  it('classifies structured and legacy prefixed runtime failures as error notices', () => {
    expect(isBotGroupRuntimeFailureNotice({ content: '', runtimeFailureCode: 'AUTH_REQUIRED' })).toBe(true);
    expect(
      isBotGroupRuntimeFailureNotice({ content: '', runtimeFailureReason: 'unclaimed_timeout' }),
    ).toBe(true);
    expect(
      isBotGroupRuntimeFailureNotice({ content: 'cindy-runtime-error:RATE_LIMITED' }),
    ).toBe(true);
    expect(
      isBotGroupRuntimeFailureNotice({ content: 'cindy-runtime-error:SOMETHING_NEW' }),
    ).toBe(true);
    expect(isBotGroupRuntimeFailureNotice({ content: 'Dash joined the group' })).toBe(false);
    expect(isBotGroupRuntimeFailureNotice({ content: '' })).toBe(false);
  });
});
