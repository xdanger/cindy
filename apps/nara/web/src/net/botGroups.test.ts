import { describe, expect, it } from 'vitest';
import {
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  type RemoteCollectionItem,
  type RemoteResource,
} from '@cindy/device-link';
import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
} from '@cindy/maker-shared/botGroupChat';
import {
  botGroupChatDataFromResource,
  botGroupExecutionTierFromResource,
  botGroupResourceRef,
  buildBotGroupClientDescriptor,
  buildUnifiedBotGroups,
  clearArchivedFlagInCachedBotGroupDetails,
  isBotGroupUnsupportedError,
  peekCachedBotGroupDetail,
  resolveBotGroupErrorKey,
  resolveBotGroupRunningState,
  resolveBotGroupSidebarMembers,
  resolveBotGroupUnreadInfo,
  writeCachedBotGroupDetail,
  type BotGroupHostEntry,
  parseBotGroupChatData,
} from './botGroups';
import {
  DEMO_HOUSEHOLD_GROUP_ID,
  DEMO_HOUSEHOLD_MSG_4_ID,
  DEMO_SQUAD_GROUP_ID,
  createDemoBotGroups,
} from '../dev/demoBotGroups';
import { formatNaraUrl, isWorkspaceRoute, parseNaraUrl, resolveInternalNaraLink, routesEqual } from '../router';
import type { BuddyProfile, RunnerDevice } from '../types';

function makeRunner(overrides: Partial<RunnerDevice> & { deviceId: string }): RunnerDevice {
  return {
    name: overrides.deviceId,
    platform: 'darwin',
    online: true,
    remoteControlEnabled: true,
    linked: true,
    rttMs: 25,
    ...overrides,
  };
}

function makeGroupItem(id: string, overrides?: Partial<RemoteCollectionItem['display']>): RemoteCollectionItem {
  return {
    ref: botGroupResourceRef(id),
    display: {
      title: 'household',
      subtitle: 'Cindy、Clara',
      preview: 'Clara: Ready',
      timestamp: 1000,
      lastReplyAt: 1000,
      ...overrides,
    },
    links: [
      {
        rel: BOT_GROUP_MEMBER_LINK_REL,
        target: {
          kind: 'resource',
          ref: { collectionId: 'teammates', kind: 'bot', id: 'cindy-default' },
        },
        label: 'Cindy',
      },
      {
        rel: BOT_GROUP_MEMBER_LINK_REL,
        target: {
          kind: 'resource',
          ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-clara' },
        },
        label: 'Clara',
      },
    ],
    revision: 'rev-1',
  };
}

describe('botGroups data model and host ranking', () => {
  it('deduplicates groups across runners and ranks online desktop execution hosts first', () => {
    const runners: RunnerDevice[] = [
      makeRunner({ deviceId: 'host-linux', platform: 'linux', online: true, rttMs: 12 }),
      makeRunner({ deviceId: 'mac-studio', platform: 'darwin', online: true, rttMs: 20 }),
      makeRunner({ deviceId: 'mac-offline', platform: 'darwin', online: false }),
    ];
    const entries: BotGroupHostEntry[] = [
      {
        deviceId: 'mac-offline',
        deviceName: 'Offline Mac',
        item: makeGroupItem('g-1', { timestamp: 5000 }),
        fetchedAt: 5000,
      },
      {
        deviceId: 'host-linux',
        deviceName: 'Linux Host',
        item: makeGroupItem('g-1', { timestamp: 4000 }),
        executionTier: 1,
        fetchedAt: 4000,
      },
      {
        deviceId: 'mac-studio',
        deviceName: 'Mac Studio',
        item: makeGroupItem('g-1', { timestamp: 3900 }),
        executionTier: 2,
        fetchedAt: 3900,
      },
      {
        deviceId: 'host-linux',
        deviceName: 'Linux Host',
        item: makeGroupItem('g-2', { title: 'ops', timestamp: 6000 }),
        fetchedAt: 6000,
      },
    ];

    const unified = buildUnifiedBotGroups(entries, runners);
    expect(unified.map((g) => g.id)).toEqual(['g-2', 'g-1']);
    const g1 = unified.find((g) => g.id === 'g-1')!;
    expect(g1.primaryDeviceId).toBe('mac-studio');
    expect(g1.hostDeviceIds).toEqual(['mac-studio', 'host-linux', 'mac-offline']);
    expect(g1.hasOnlineHost).toBe(true);
  });

  it('parses remote resource blocks and applies execution tier / read-only gating', () => {
    const baseData = {
      id: 'g-1',
      name: 'household',
      serverBacked: true,
      supportsGroupExecution: true,
      supportsAttachments: true,
      members: [
        { botId: 'cindy-default', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'amber', status: 'active' },
      ],
      messages: [
        {
          id: 'm-1',
          sequence: 1,
          serverSequence: '10',
          kind: 'message',
          authorKind: 'bot',
          authorBotId: 'cindy-default',
          authorName: 'Cindy',
          content: 'Hello',
          mentions: { all: false, botIds: [] },
          noticeCode: null,
          planId: null,
          files: [],
          attachments: [
            {
              id: 'a-1',
              name: 'pic.png',
              category: 'image',
              mimeType: 'image/png',
              size: 123,
              url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png',
              path: '/secret/local/path.png',
            },
          ],
          createdAt: 1000,
        },
      ],
      plans: [],
      round: { status: 'idle', speakers: [], canContinue: false },
      createdAt: 500,
      updatedAt: 1000,
    };

    const readOnlyRes: Pick<RemoteResource, 'blocks'> = {
      blocks: [
        {
          id: 'chat',
          primitive: BOT_GROUP_READ_ONLY_PRIMITIVE,
          fallbackMarkdown: '',
          data: baseData,
        },
      ],
    };
    const parsedRo = botGroupChatDataFromResource(readOnlyRes);
    expect(parsedRo?.supportsGroupExecution).toBe(false);
    expect(parsedRo?.messages[0]?.attachments[0]?.path).toBeNull();
    expect(botGroupExecutionTierFromResource(readOnlyRes)).toBe(0);

    const execRes: Pick<RemoteResource, 'blocks'> = {
      blocks: [
        {
          id: 'chat',
          primitive: BOT_GROUP_EXECUTION_PRIMITIVE,
          fallbackMarkdown: '',
          data: { ...baseData, supportsGroupExecution: true },
        },
      ],
    };
    expect(botGroupExecutionTierFromResource(execRes)).toBe(1);
    expect(botGroupChatDataFromResource(execRes)?.supportsGroupExecution).toBe(true);

    const desktopRes: Pick<RemoteResource, 'blocks'> = {
      blocks: [
        {
          id: 'chat',
          primitive: BOT_GROUP_CHAT_PRIMITIVE,
          fallbackMarkdown: '',
          data: baseData,
        },
      ],
    };
    expect(botGroupExecutionTierFromResource(desktopRes)).toBe(2);
  });

  it('resolves sidebar member avatars from known buddies and computes unread states', () => {
    const runners = [makeRunner({ deviceId: 'mac-studio' })];
    const [group] = buildUnifiedBotGroups(
      [
        {
          deviceId: 'mac-studio',
          deviceName: 'Mac Studio',
          item: makeGroupItem('g-1', { lastReplyAt: 2000, lastReadAt: 1000 }),
          fetchedAt: 2000,
        },
      ],
      runners,
    );
    const buddies: BuddyProfile[] = [
      {
        id: 'buddy:cindy',
        botId: 'cindy-default',
        executorId: 'mac-studio',
        executorName: 'Mac Studio',
        executorOnline: true,
        name: 'Cindy',
        description: null,
        avatar: 'cindy://avatar/preset/cindy',
        avatarColor: 'amber',
        status: 'active',
        canonicalSessionId: 's-1',
        canonicalThreadId: 'mac-studio::s-1',
        sessionIds: ['s-1'],
        lastActivityAt: 1000,
        running: false,
        needsYou: false,
      },
    ];
    const members = resolveBotGroupSidebarMembers(group!, buddies, 'en');
    expect(members).toHaveLength(2);
    expect(members[0]?.avatar).toBe('cindy://avatar/preset/cindy');
    expect(members[1]?.name).toBe('Clara');

    expect(resolveBotGroupUnreadInfo(group!, undefined)).toMatchObject({ unread: true, count: 1 });
    expect(resolveBotGroupUnreadInfo(group!, { lastReadAt: 2500 })).toMatchObject({
      unread: false,
      count: 0,
    });

    const staleDetail = {
      id: 'g-1',
      name: 'household',
      serverBacked: true,
      serverUnread: { count: 0, mentioned: false },
      replyMode: 'all' as const,
      speakingMode: 'auto' as const,
      members: [],
      organizerBotId: null,
      projectDir: null,
      projectDirName: null,
      lastMessage: { authorKind: 'bot' as const, authorName: 'Cindy', preview: 'Old', createdAt: 1000 },
      lastReplyAt: 1000,
      speakingBotIds: [],
      planningBotId: null,
      openPlan: null,
      createdAt: 500,
      updatedAt: 1000,
      messages: [],
      hasMoreBefore: false,
      round: { status: 'idle' as const, speakers: [], canContinue: false },
      plans: [],
    };
    const [newerGroup] = buildUnifiedBotGroups(
      [
        {
          deviceId: 'mac-studio',
          deviceName: 'Mac Studio',
          item: makeGroupItem('g-1', {
            lastReplyAt: 3000,
            timestamp: 3000,
            teammateActivity: { phase: 'needs-interaction' },
          }),
          fetchedAt: 3000,
        },
      ],
      runners,
    );
    expect(
      resolveBotGroupUnreadInfo(newerGroup!, { lastReadAt: 1000 }, staleDetail),
    ).toMatchObject({ unread: true, count: 1 });
    expect(resolveBotGroupRunningState(newerGroup!, staleDetail)).toMatchObject({
      awaiting: true,
      running: false,
    });
    expect(isBotGroupUnsupportedError(Object.assign(new Error('HOST_NOT_READY'), { code: 'NOT_FOUND' }))).toBe(false);
    expect(isBotGroupUnsupportedError(Object.assign(new Error('missing'), { code: 'CHANNEL_NOT_ALLOWED' }))).toBe(true);
    expect(resolveBotGroupErrorKey(new Error('TOPIC_POST_FORBIDDEN'), 'send')).toBe(
      'botGroup.state.topicManagersOnly',
    );
    expect(resolveBotGroupErrorKey(new Error('ALL_BOTS_MENTION_DISABLED'), 'send')).toBe(
      'botGroup.error.permissionDenied',
    );
  });
});

describe('bot-group routing', () => {
  it('parses, formats, compares, and resolves /buddies/groups/:groupId without colliding with buddy routes', () => {
    const parsed = parseNaraUrl(`/buddies/groups/${DEMO_HOUSEHOLD_GROUP_ID}`, '?device=runner-studio');
    expect(parsed).toEqual({
      kind: 'bot-group',
      groupId: DEMO_HOUSEHOLD_GROUP_ID,
      deviceId: 'runner-studio',
    });
    expect(isWorkspaceRoute(parsed)).toBe(true);
    expect(formatNaraUrl(parsed, '?demo=1')).toBe(
      `/buddies/groups/${DEMO_HOUSEHOLD_GROUP_ID}?demo=1`,
    );
    expect(
      routesEqual(
        { kind: 'bot-group', groupId: DEMO_HOUSEHOLD_GROUP_ID },
        { kind: 'bot-group', groupId: DEMO_HOUSEHOLD_GROUP_ID },
      ),
    ).toBe(true);
    expect(parseNaraUrl('/buddies/cindy')).toEqual({ kind: 'buddy', buddyId: 'buddy:cindy' });
    expect(parseNaraUrl('/buddies/dev-1/bot-2')).toEqual({ kind: 'buddy', buddyId: 'dev-1::bot-2' });

    const internal = resolveInternalNaraLink(
      `https://runcindy.com/buddies/groups/${DEMO_HOUSEHOLD_GROUP_ID}`,
      'https://runcindy.com/threads',
    );
    expect(internal?.route).toEqual({ kind: 'bot-group', groupId: DEMO_HOUSEHOLD_GROUP_ID });
  });
});

describe('demoBotGroups fixture', () => {
  it('lists, fetches, sends, marks read, and advances plans over remote-resources contract', () => {
    const changed: Array<{ deviceId: string; groupId: string }> = [];
    const demo = createDemoBotGroups('default', (deviceId, groupId) => {
      changed.push({ deviceId, groupId });
    });

    const listRes = demo.handleList('runner-studio', {
      client: buildBotGroupClientDescriptor('en'),
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      limit: 200,
    });
    expect(listRes.collectionId).toBe(BOT_GROUP_REMOTE_COLLECTION_ID);
    expect(listRes.items.map((i) => i.ref.id)).toContain(DEMO_HOUSEHOLD_GROUP_ID);
    expect(listRes.items.map((i) => i.ref.id)).toContain(DEMO_SQUAD_GROUP_ID);

    const getRes = demo.handleGet('runner-studio', {
      client: buildBotGroupClientDescriptor('en'),
      ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
    });
    const chat = getRes ? botGroupChatDataFromResource(getRes) : null;
    expect(chat?.name).toBe('household');
    expect(chat?.supportsAttachments).toBe(true);
    expect(chat?.messages.length).toBeGreaterThanOrEqual(4);

    demo.handleInvoke('runner-studio', {
      client: buildBotGroupClientDescriptor('en'),
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
      actionId: 'read',
      input: { messageId: DEMO_HOUSEHOLD_MSG_4_ID },
    });
    const afterRead = botGroupChatDataFromResource(
      demo.handleGet('runner-studio', {
        client: buildBotGroupClientDescriptor('en'),
        ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
      })!,
    );
    expect(afterRead?.serverUnread?.count).toBe(0);

    demo.handleInvoke('runner-studio', {
      client: buildBotGroupClientDescriptor('en'),
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
      actionId: 'send',
      input: {
        text: 'Add lemons please',
        mentions: { all: false, botIds: ['cindy-default'] },
        clientId: 'client-1',
      },
    });
    const afterSend = botGroupChatDataFromResource(
      demo.handleGet('runner-studio', {
        client: buildBotGroupClientDescriptor('en'),
        ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
      })!,
    );
    expect(afterSend?.messages.at(-1)?.content).toBe('Add lemons please');
    expect(afterSend?.round.status).toBe('running');
    expect(changed.some((c) => c.groupId === DEMO_HOUSEHOLD_GROUP_ID)).toBe(true);

    demo.handleInvoke('runner-studio', {
      client: buildBotGroupClientDescriptor('en'),
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: botGroupResourceRef(DEMO_SQUAD_GROUP_ID),
      actionId: 'plan-start',
      input: { planId: 'demo-plan-release' },
    });
    const squadAfterStart = botGroupChatDataFromResource(
      demo.handleGet('runner-studio', {
        client: buildBotGroupClientDescriptor('en'),
        ref: botGroupResourceRef(DEMO_SQUAD_GROUP_ID),
      })!,
    );
    expect(squadAfterStart?.plans[0]?.status).toBe('waiting');
    demo.dispose();

    expect([REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL]).toHaveLength(3);
    expect(BOT_GROUP_REMOTE_RESOURCE_KIND).toBe('bot-group');
  });

  it('clears stale archived flag in cached details when a restored group reappears in active list', () => {
    const demo = createDemoBotGroups('default', () => undefined);
    const detail = botGroupChatDataFromResource(
      demo.handleGet('runner-studio', {
        client: buildBotGroupClientDescriptor('en'),
        ref: botGroupResourceRef(DEMO_HOUSEHOLD_GROUP_ID),
      })!,
    )!;
    const scope = 'test-archived-reconcile';
    writeCachedBotGroupDetail(scope, { ...detail, archived: true });
    expect(peekCachedBotGroupDetail(scope, DEMO_HOUSEHOLD_GROUP_ID)?.archived).toBe(true);

    const cleared = clearArchivedFlagInCachedBotGroupDetails(
      scope,
      new Set([DEMO_HOUSEHOLD_GROUP_ID]),
    );
    expect(cleared).toEqual([DEMO_HOUSEHOLD_GROUP_ID]);
    expect(peekCachedBotGroupDetail(scope, DEMO_HOUSEHOLD_GROUP_ID)?.archived).toBe(false);
    demo.dispose();
  });
});

it('keeps whether a conversation is direct', () => {
  const data = { id: DEMO_HOUSEHOLD_MSG_4_ID, name: 'Clara', members: [], messages: [] };
  expect(parseBotGroupChatData({ ...data, conversationKind: 'direct' })?.conversationKind).toBe('direct');
  expect(parseBotGroupChatData({ ...data, conversationKind: 'group' })).not.toHaveProperty('conversationKind');
});

describe('group thread fields', () => {
  const reply = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    authorKind: 'user',
    authorBotId: 'human-lin',
    authorName: 'Maya Lin',
    text: id,
    attachments: [],
    createdAt: 1_000,
    ...extra,
  });
  const parse = (extra: Record<string, unknown>) =>
    parseBotGroupChatData({
      id: 'g',
      name: 'g',
      members: [],
      messages: [
        { id: 'm', sequence: 1, kind: 'message', authorKind: 'user', content: 'x', createdAt: 1, ...extra },
      ],
    })!.messages[0]!;

  it('keeps the newest replies and survives a cache round trip', () => {
    const message = parse({
      replyCount: 3,
      threadUnread: { count: 2, mentioned: true, latest: 9 },
      threadPreview: { replies: [reply('a'), reply('b'), reply('c')] },
    });
    expect(message).toMatchObject({ replyCount: 3, threadUnread: { count: 2, mentioned: true } });
    expect(message.threadPreview?.replies.map(({ id }) => id)).toEqual(['b', 'c']);
    expect(parse({ ...message })).toEqual(message);
    expect(
      parse({ replyCount: 1, threadPreview: { replies: [reply('a'), reply('b')] } }).threadPreview?.replies,
    ).toHaveLength(1);
  });

  it.each([
    ['no count', { threadPreview: { replies: [reply('a')] }, threadUnread: { count: 1 } }],
    ['a fractional count', { replyCount: 1.5, threadPreview: { replies: [reply('a')] } }],
    ['a reply as root', { threadRootId: 'r', replyCount: 2, threadPreview: { replies: [reply('a')] } }],
  ])('ignores thread data with %s', (_name, extra) => {
    const message = parse(extra);
    expect(message.replyCount).toBeUndefined();
    expect(message.threadPreview).toBeUndefined();
    expect(message.threadUnread).toBeUndefined();
  });

  it('drops malformed replies and shares', () => {
    const message = parse({
      replyCount: 2,
      threadUnread: { count: '2' },
      threadPreview: {
        replies: [reply('a', { createdAt: 1e20 }), reply('b', { attachments: [null, { name: 'f', category: 'x' }] })],
      },
      threadShare: { messageId: 'a', threadRootId: 'b', status: 'other', authorKind: 'user', authorName: '', content: '' },
    });
    expect(message.threadPreview?.replies).toEqual([
      reply('b', { attachments: [{ name: 'f', category: 'file' }] }),
    ]);
    expect(message.threadUnread).toBeUndefined();
    expect(message.threadShare).toBeUndefined();
    expect(parse({ replyCount: 1, threadPreview: { replies: [reply('a', { deleted: true })] } })).not.toHaveProperty(
      'threadPreview',
    );
  });
});
