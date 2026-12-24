import { randomUuid } from '../net/browserCrypto';
import type {
  RemoteActionInvokeRequest,
  RemoteActionInvokeResponse,
  RemoteCollectionDescriptor,
  RemoteCollectionItem,
  RemoteCollectionListRequest,
  RemoteCollectionListResponse,
  RemoteResource,
  RemoteResourceGetRequest,
  RemoteResourceRef,
} from '@cindy/device-link';
import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  botGroupOwnWords,
  formatBotGroupSelectionQuotes,
  type BotGroupAttachment,
  type BotGroupDetail,
  type BotGroupMemberView,
  type BotGroupMention,
  type BotGroupMessageView,
  type BotGroupPlanView,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import { DEMO_CLARA_AVATAR_URL } from './demoBuddySettings';
import { DEMO_MAIL_BANNER_URL } from './demoFiles';
import { failDemoSendOnce } from './demoSendFailure';

export const DEMO_HOUSEHOLD_GROUP_ID = '11111111-1111-4111-8111-111111111111';
export const DEMO_SQUAD_GROUP_ID = '22222222-2222-4222-8222-222222222222';
export const DEMO_HIKERS_GROUP_ID = '44444444-4444-4444-8444-444444444444';
export const DEMO_TRIP_GROUP_ID = '33333333-3333-4333-8333-333333333333';
export const DEMO_HOUSEHOLD_MSG_1_ID = '11111111-1111-4111-8111-000000000001';
export const DEMO_HOUSEHOLD_MSG_2_ID = '11111111-1111-4111-8111-000000000002';
export const DEMO_HOUSEHOLD_MSG_3_ID = '11111111-1111-4111-8111-000000000003';
export const DEMO_HOUSEHOLD_MSG_4_ID = '11111111-1111-4111-8111-000000000004';

interface DemoGroupState {
  detail: BotGroupDetail;
  devices: readonly string[];
  localReadAt: number;
  revision: number;
}

function groupRef(groupId: string): RemoteResourceRef {
  return {
    collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
    kind: BOT_GROUP_REMOTE_RESOURCE_KIND,
    id: groupId,
  };
}

function buildTripGroup(now: number, members: BotGroupMemberView[]): BotGroupDetail {
  const lines: [author: 'maya' | 'clara' | 'cindy' | 'self', text: string][] = [
    ['maya', 'Shall we lock the Kyoto dates? I can take Thursday and Friday off.'],
    ['self', 'Thursday to Sunday works for me.'],
    ['clara', 'Noted: **Thursday to Sunday**, three nights, two adults.'],
    ['maya', 'Somewhere quiet, please. Last time the street was loud until two.'],
    ['self', 'Agreed. Walking distance to a train station would be nice too.'],
    ['cindy', 'I will compare a few inns near quieter stations and report back here.'],
    ['self', 'Thanks! I am on my phone for the rest of the day.'],
    ['cindy', 'First pass: three inns have rooms for all three nights, all under the budget.'],
    [
      'cindy',
      [
        '```cindy-ui',
        JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'inns', kind: 'row' }),
        JSON.stringify({ seq: 2, op: 'create', id: 'inn-a', kind: 'stat', parent: 'inns', props: { label: 'Riverside', value: 4, suffix: ' min walk' } }),
        JSON.stringify({ seq: 3, op: 'create', id: 'inn-b', kind: 'stat', parent: 'inns', props: { label: 'Garden', value: 7, suffix: ' min walk' } }),
        JSON.stringify({ seq: 4, op: 'create', id: 'inn-c', kind: 'stat', parent: 'inns', props: { label: 'Hillside', value: 12, suffix: ' min walk' } }),
        '```',
      ].join('\n'),
    ],
    ['maya', 'The garden one looks lovely. Does it include breakfast?'],
    ['clara', 'It does: a set breakfast from 07:00 to 09:30, and they can pack it for early trains.'],
    ['clara', 'Here is the picture from their booking page.'],
    ['maya', 'Oh, that is the one. Can we get the room facing the garden?'],
    [
      'cindy',
      [
        'Two garden-facing rooms are left. What changes compared with the standard room:',
        '',
        '- Slightly larger, with a low table by the window',
        '- Check-in from 14:00 instead of 15:00',
        '- Free cancellation until three days before',
      ].join('\n'),
    ],
    ['maya', 'Perfect. I would take it before the weekend rush.'],
    ['clara', 'Trains: the 09:12 arrives at 11:27, the 10:06 arrives at 12:21. Both have seats together.'],
    ['maya', '09:12 for me, then we have the whole afternoon.'],
    ['cindy', 'I can hold the room until 20:00 tonight. @Alex Chen, a yes from you is all that is missing.'],
  ];
  const authors = {
    maya: { authorKind: 'user', isSelf: false, authorBotId: 'human-lin', authorName: 'Maya Lin' },
    self: { authorKind: 'user', isSelf: true, authorBotId: 'human-self', authorName: 'Alex Chen' },
    clara: { authorKind: 'bot', authorBotId: 'bot-clara', authorName: 'Clara' },
    cindy: { authorKind: 'bot', authorBotId: 'bot-cindy', authorName: 'Cindy' },
  } as const;
  const createdAt = (index: number) => now - (lines.length - index + 50) * 60_000;
  const messages = lines.map(([author, content], index): BotGroupMessageView => ({
    id: `trip-msg-${index + 1}`,
    sequence: index + 1,
    serverSequence: String(101 + index),
    kind: 'message',
    ...authors[author],
    content,
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments:
      content === 'Here is the picture from their booking page.'
        ? [
            {
              id: 'trip-att-1',
              name: 'garden-inn.png',
              category: 'image',
              mimeType: 'image/png',
              size: 48_120,
              url: DEMO_MAIL_BANNER_URL,
              path: null,
            },
          ]
        : [],
    createdAt: createdAt(index),
  }));
  const last = messages.at(-1)!;
  return {
    id: DEMO_TRIP_GROUP_ID,
    name: 'Kyoto trip',
    serverBacked: true,
    readSequence: '106',
    serverUnread: { count: 11, mentioned: false },
    notificationMode: 'all',
    replyMode: 'mentioned',
    speakingMode: 'auto',
    members,
    organizerBotId: 'bot-cindy',
    projectDir: null,
    lastMessage: {
      authorKind: 'bot',
      authorName: last.authorName,
      preview: last.content,
      createdAt: last.createdAt,
    },
    lastReplyAt: last.createdAt,
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: now - 5 * 86_400_000,
    updatedAt: last.createdAt,
    messages,
    hasMoreBefore: false,
    round: { status: 'idle', speakers: [], canContinue: false, canStop: false },
    plans: [],
    supportsMentionAudiences: true,
    supportsOwnedStop: true,
    supportsScopedStop: true,
    supportsNotificationSettings: true,
    revision: 1,
  };
}

function buildInitialGroups(now: number): Map<string, DemoGroupState> {
  const householdMembers: BotGroupMemberView[] = [
    {
      botId: 'human-self',
      actorId: 'human-self',
      actorKind: 'human',
      name: 'Alex Chen',
      displayName: 'Alex Chen',
      role: 'owner',
      isSelf: true,
      avatar: '',
      avatarColor: 'blue',
      status: 'active',
    },
    {
      botId: 'bot-cindy',
      actorId: 'bot-cindy',
      actorKind: 'bot',
      name: 'Cindy',
      displayName: 'Cindy',
      avatar: 'cindy://avatar/preset/cindy',
      avatarColor: 'amber',
      status: 'active',
      isOwned: true,
      assistant: true,
      homeDeviceId: 'runner-studio',
    },
    {
      botId: 'bot-clara',
      actorId: 'bot-clara',
      actorKind: 'bot',
      name: 'Clara',
      displayName: 'Clara',
      avatar: DEMO_CLARA_AVATAR_URL,
      avatarColor: 'pink',
      status: 'active',
      isOwned: true,
      homeDeviceId: 'runner-studio',
    },
    {
      botId: 'human-lin',
      actorId: 'human-lin',
      actorKind: 'human',
      name: 'Maya Lin',
      displayName: 'Maya Lin',
      role: 'member',
      isSelf: false,
      avatar: '',
      avatarColor: 'teal',
      status: 'active',
    },
  ];

  const householdMessages: BotGroupMessageView[] = [
    {
      id: DEMO_HOUSEHOLD_MSG_1_ID,
      sequence: 1,
      serverSequence: '101',
      kind: 'message',
      authorKind: 'user',
      isSelf: false,
      authorBotId: 'human-lin',
      authorName: 'Maya Lin',
      content: 'Weekend grocery run is tomorrow morning — @Cindy can you organize what we still need?',
      replyCount: 4,
      threadUnread: { count: 2, mentioned: true },
      threadPreview: {
        replies: [
          {
            id: 'hg-reply-clara',
            authorKind: 'bot',
            authorBotId: 'bot-clara',
            authorName: 'Clara',
            text: '@Alex Chen we are out of oat milk and coffee filters, and the olive oil will not last the week. The farmers market has strawberries until noon, the bakery keeps two sourdough loaves for us, and the corner shop is the only one that still stocks the filters. If you take the car, please also bring back the empty bottles.'.slice(
              0,
              280,
            ),
            attachments: [],
            createdAt: now - 20 * 60_000,
          },
          {
            id: 'hg-reply-maya',
            authorKind: 'user',
            isSelf: false,
            authorBotId: 'human-lin',
            authorName: 'Maya Lin',
            text: '',
            attachments: [
              { name: 'fridge-shelf.jpg', category: 'image' },
              { name: 'receipt.pdf', category: 'pdf' },
            ],
            createdAt: now - 18 * 60_000,
          },
        ],
      },
      mentions: { all: false, botIds: ['bot-cindy'] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: now - 42 * 60_000,
    },
    {
      id: 'hg-msg-share',
      sequence: 2,
      serverSequence: '102',
      kind: 'message',
      authorKind: 'user',
      isSelf: false,
      authorBotId: 'human-lin',
      authorName: 'Maya Lin',
      content: '↪ Clara: The pharmacy closes at 17:00 on Saturdays.',
      threadShare: {
        messageId: 'hg-reply-pharmacy',
        threadRootId: 'hg-msg-errands',
        status: 'available',
        authorKind: 'bot',
        authorBotId: 'bot-clara',
        authorName: 'Clara',
        sharedByAuthor: false,
        content: 'The pharmacy closes at **17:00** on Saturdays.',
        attachments: [],
        createdAt: now - 50 * 60_000,
        edited: false,
      },
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: now - 41 * 60_000,
    },
    {
      id: DEMO_HOUSEHOLD_MSG_2_ID,
      sequence: 3,
      serverSequence: '103',
      kind: 'message',
      authorKind: 'bot',
      authorBotId: 'bot-cindy',
      authorName: 'Cindy',
      content: [
        'Here is the updated weekend checklist for **household**:',
        '',
        '```cindy-ui',
        JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'supply-row', kind: 'row' }),
        JSON.stringify({ seq: 2, op: 'create', id: 's1', kind: 'stat', parent: 'supply-row', props: { label: 'Pantry', value: 2, suffix: ' items' } }),
        JSON.stringify({ seq: 3, op: 'create', id: 's2', kind: 'stat', parent: 'supply-row', props: { label: 'Produce', value: 3, suffix: ' items' } }),
        JSON.stringify({ seq: 4, op: 'create', id: 's3', kind: 'stat', parent: 'supply-row', props: { label: 'Restock', value: 1, suffix: ' item' } }),
        JSON.stringify({ seq: 5, op: 'create', id: 'add-btn', kind: 'button', props: { label: 'Add berries to list', send: 'Also add strawberries and blueberries to the list' } }),
        '```',
      ].join('\n'),
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: now - 40 * 60_000,
    },
    {
      id: DEMO_HOUSEHOLD_MSG_3_ID,
      sequence: 4,
      serverSequence: '104',
      kind: 'message',
      authorKind: 'user',
      isSelf: true,
      authorBotId: 'human-self',
      authorName: 'Alex Chen',
      content: 'Looks great! @Clara please check if the smart thermostat schedule is ready for Sunday.',
      replyCount: 1,
      threadPreview: {
        replies: [
          {
            id: 'hg-reply-self',
            authorKind: 'user',
            isSelf: true,
            authorBotId: 'human-self',
            authorName: 'Alex Chen',
            text: 'No rush, any time before Saturday evening works.',
            attachments: [],
            createdAt: now - 15 * 60_000,
          },
        ],
      },
      mentions: { all: false, botIds: ['bot-clara'] },
      quote: {
        messageId: DEMO_HOUSEHOLD_MSG_2_ID,
        authorKind: 'bot',
        authorName: 'Cindy',
        excerpt: 'Here is the updated weekend checklist for household:',
        attachmentCount: 0,
        attachmentName: null,
        sequence: 3,
      },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: now - 16 * 60_000,
    },
    {
      id: 'hg-msg-snippet',
      sequence: 5,
      serverSequence: '105',
      kind: 'message',
      authorKind: 'user',
      isSelf: false,
      authorBotId: 'human-lin',
      authorName: 'Maya Lin',
      content: formatBotGroupSelectionQuotes(
        [
          { authorName: 'Cindy', text: 'Here is the updated weekend checklist for household:' },
          {
            authorName: 'Alex Chen',
            text: [
              'Saturday plan:',
              '- 09:00 farmers market',
              '- 10:30 pharmacy',
              '- 11:15 bakery, two loaves',
              '- 12:00 lunch with the neighbors',
              '- 14:00 pick up the bikes',
              '- 16:00 @Clara checks the thermostat',
            ].join('\n'),
          },
        ],
        'I can take the produce. Should we move the bikes to Sunday?',
      ),
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: now - 12 * 60_000,
    },
    {
      id: DEMO_HOUSEHOLD_MSG_4_ID,
      sequence: 6,
      serverSequence: '106',
      kind: 'message',
      authorKind: 'bot',
      authorBotId: 'bot-clara',
      authorName: 'Clara',
      content:
        'Checked! Living room drops to **20°C** at 22:30 and warms to **22°C** at 07:30 Sunday. Attached the weekly schedule snapshot.',
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [
        {
          id: 'hg-att-1',
          name: 'thermostat-schedule.png',
          category: 'image',
          mimeType: 'image/png',
          size: 48_120,
          url: DEMO_MAIL_BANNER_URL,
          path: null,
        },
      ],
      createdAt: now - 4 * 60_000,
    },
  ];

  const household: BotGroupDetail = {
    id: DEMO_HOUSEHOLD_GROUP_ID,
    name: 'household',
    serverBacked: true,
    readSequence: '105',
    serverUnread: { count: 1, mentioned: false },
    notificationMode: 'all',
    replyMode: 'mentioned',
    speakingMode: 'auto',
    members: householdMembers,
    organizerBotId: 'bot-cindy',
    projectDir: null,
    lastMessage: {
      authorKind: 'bot',
      authorName: 'Clara',
      preview: 'Checked! Living room drops to 20°C at 22:30 and warms to 22°C at 07:30 Sunday.',
      createdAt: now - 4 * 60_000,
    },
    lastReplyAt: now - 4 * 60_000,
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: now - 7 * 86_400_000,
    updatedAt: now - 4 * 60_000,
    messages: householdMessages,
    hasMoreBefore: true,
    round: {
      status: 'idle',
      speakers: [],
      canContinue: false,
      canStop: false,
    },
    plans: [],
    supportsMentionAudiences: true,
    allowMentionAllBots: true,
    supportsMemberMentionAll: true,
    allowMemberMentionAll: true,
    supportsOwnedStop: true,
    supportsScopedStop: true,
    supportsNotificationSettings: true,
    revision: 4,
  };

  const squadMembers: BotGroupMemberView[] = [
    {
      botId: 'bot-cindy',
      actorKind: 'bot',
      name: 'Cindy',
      displayName: 'Cindy',
      avatar: 'cindy://avatar/preset/cindy',
      avatarColor: 'amber',
      status: 'active',
      isOwned: true,
      homeDeviceId: 'runner-studio',
    },
    {
      botId: 'bot-dash',
      actorKind: 'bot',
      name: 'Dash',
      displayName: 'Dash',
      avatar: 'cindy://avatar/preset/dash',
      avatarColor: 'blue',
      status: 'active',
      isOwned: true,
      homeDeviceId: 'runner-studio',
    },
    {
      botId: 'bot-lizi',
      actorKind: 'bot',
      name: 'Lizi',
      displayName: 'Lizi',
      avatar: 'cindy://avatar/preset/lizi',
      avatarColor: 'green',
      status: 'active',
      isOwned: true,
      homeDeviceId: 'runner-studio',
    },
  ];

  const squadPlan: BotGroupPlanView = {
    id: 'demo-plan-release',
    status: 'proposed',
    kind: 'work',
    canManage: true,
    canStop: true,
    autoContinue: false,
    canSetAutoContinue: true,
    organizerBotId: 'bot-cindy',
    organizerName: 'Cindy',
    steps: [
      {
        position: 1,
        botId: 'bot-dash',
        botName: 'Dash',
        task: 'Verify web bundle build & unit test suite',
        status: 'pending',
        canStop: false,
      },
      {
        position: 2,
        botId: 'bot-lizi',
        botName: 'Lizi',
        task: 'Draft release highlights across 12 locales',
        status: 'pending',
        canStop: false,
      },
    ],
    currentStep: null,
    workDir: null,
    branch: 'nara',
    createdAt: now - 35 * 60_000,
    updatedAt: now - 35 * 60_000,
  };

  const squadNotice = (
    sequence: number,
    overrides: Partial<BotGroupMessageView>,
  ): BotGroupMessageView => ({
    id: `sq-notice-${sequence}`,
    sequence,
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
    createdAt: now - 36 * 60_000 + sequence,
    ...overrides,
  });

  const squadMessages: BotGroupMessageView[] = [
    {
      id: 'sq-msg-1',
      sequence: 1,
      kind: 'message',
      authorKind: 'user',
      isSelf: true,
      authorBotId: null,
      authorName: 'Alex Chen',
      content: 'Prep the Nara weekly release checklist and verify CI.',
      mentions: { all: true, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: now - 38 * 60_000,
    },
    {
      id: 'sq-msg-2',
      sequence: 2,
      kind: 'message',
      authorKind: 'bot',
      authorBotId: 'bot-dash',
      authorName: 'Dash',
      content: 'Ran the preflight typecheck and smoke check on `apps/nara`. Ready for the release plan.',
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      files: [],
      liveTask: {
        taskId: 'task-preflight',
        deviceId: 'runner-studio',
        title: 'Nara preflight checks',
        state: 'idle',
        requesterName: 'Alex Chen',
        botName: 'Dash',
        summary: 'Typecheck & unit tests green (0 errors)',
      },
      liveTasks: [
        {
          taskId: 'task-preflight',
          deviceId: 'runner-studio',
          title: 'Nara preflight checks',
          state: 'idle',
          requesterName: 'Alex Chen',
          botName: 'Dash',
          summary: 'Typecheck & unit tests green (0 errors)',
        },
      ],
      attachments: [],
      createdAt: now - 36 * 60_000,
    },
    squadNotice(3, {
      noticeCode: 'member-timeout',
      runtimeFailureCode: 'RUNTIME_TIMEOUT',
      runtimeFailureReason: 'unclaimed_timeout',
    }),
    squadNotice(4, {
      noticeCode: 'member-failed',
      runtimeFailureCode: 'MODEL_UNAVAILABLE',
      authorBotId: 'bot-lizi',
      authorName: 'Lizi',
    }),
    squadNotice(5, { noticeCode: 'member-failed', runtimeFailureCode: 'AUTH_REQUIRED' }),
    squadNotice(6, { noticeCode: 'workdir-unavailable', planId: 'demo-plan-earlier' }),
    squadNotice(7, { noticeCode: 'plan-stopped', planId: 'demo-plan-earlier', authorBotId: null, authorName: '' }),
    {
      id: 'sq-msg-3',
      sequence: 8,
      kind: 'plan',
      authorKind: 'bot',
      authorBotId: 'bot-cindy',
      authorName: 'Cindy',
      content: 'Proposed a 2-step release plan.',
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: squadPlan.id,
      files: [],
      attachments: [],
      createdAt: now - 35 * 60_000,
    },
  ];

  const squad: BotGroupDetail = {
    id: DEMO_SQUAD_GROUP_ID,
    name: 'Nara Release Squad',
    serverBacked: false,
    replyMode: 'all',
    speakingMode: 'auto',
    members: squadMembers,
    organizerBotId: 'bot-cindy',
    projectDir: null,
    lastMessage: {
      authorKind: 'bot',
      authorName: 'Cindy',
      preview: 'Proposed a 2-step release plan.',
      createdAt: now - 35 * 60_000,
    },
    lastReplyAt: now - 35 * 60_000,
    speakingBotIds: [],
    planningBotId: null,
    openPlan: {
      id: squadPlan.id,
      status: 'proposed',
      currentStep: null,
      stepCount: 2,
      currentBotName: 'Dash',
      currentStepStatus: 'pending',
    },
    createdAt: now - 3 * 86_400_000,
    updatedAt: now - 35 * 60_000,
    messages: squadMessages,
    hasMoreBefore: false,
    round: {
      status: 'idle',
      speakers: [],
      canContinue: false,
      canStop: false,
    },
    plans: [squadPlan],
    supportsDivision: true,
    supportsOwnedStop: true,
  };

  const hikerBase = { avatar: '', avatarColor: 'teal', status: 'active', isSelf: false } as const;
  const hikerMembers: BotGroupMemberView[] = [
    householdMembers[0]!,
    householdMembers[1]!,
    {
      ...householdMembers[2]!,
      botId: 'bot-cindy-alex',
      actorId: 'bot-cindy-alex',
      name: 'Cindy (Alex Chen)',
      displayName: 'Cindy',
      ownerName: 'Alex Chen',
      avatar: 'cindy://avatar/preset/cindy',
      avatarColor: 'blue',
    },
    {
      ...hikerBase,
      botId: 'bot-cindy-maya',
      actorId: 'bot-cindy-maya',
      actorKind: 'bot',
      name: 'Cindy (Maya Lin)',
      displayName: 'Cindy',
      ownerName: 'Maya Lin',
      avatar: 'cindy://avatar/preset/cindy',
      isOwned: false,
    },
    householdMembers[3]!,
    {
      ...hikerBase,
      botId: 'human-wei',
      actorId: 'human-wei',
      actorKind: 'human',
      name: '伟叔',
      nickname: '伟叔',
      displayName: 'Zhang Wei',
      role: 'admin',
      avatarColor: 'violet',
    },
    ...[
      'Ana Silva', 'Ben Ortiz', 'Chloe Martin', 'Daniel Kim', 'Emma Novak', 'Felix Braun', 'Grace Lee',
      'Hugo Costa', 'Ivy Zhao', 'Jonas Weber', 'Kira Sato', 'Liam Walsh', 'Nina Rossi', 'Omar Haddad',
    ].map((name, index): BotGroupMemberView => ({
      ...hikerBase,
      botId: `human-hiker-${index + 1}`,
      actorId: `human-hiker-${index + 1}`,
      actorKind: 'human',
      name,
      displayName: name,
      role: 'member',
    })),
  ];
  const hikerMessage = (
    sequence: number,
    author: BotGroupMemberView,
    content: string,
    botIds: string[] = [],
  ): BotGroupMessageView => ({
    id: `hk-msg-${sequence}`,
    sequence,
    serverSequence: String(100 + sequence),
    kind: 'message',
    authorKind: author.actorKind === 'bot' ? 'bot' : 'user',
    isSelf: false,
    authorBotId: author.botId,
    authorName: author.name,
    content,
    mentions: { all: false, botIds },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: now - (60 - sequence) * 3_600_000,
  });
  const hikerMessages = [
    hikerMessage(1, hikerMembers[5]!, '@Cindy (Maya Lin) how is the ridge trail this weekend?', ['bot-cindy-maya']),
    hikerMessage(2, hikerMembers[3]!, 'Dry until Sunday noon. The north car park is closed.'),
    hikerMessage(3, hikerMembers[2]!, 'I moved the start to 08:30 at the south entrance.'),
  ];
  const hikers: BotGroupDetail = {
    ...household,
    id: DEMO_HIKERS_GROUP_ID,
    name: 'Weekend Hikers',
    readSequence: '103',
    serverUnread: { count: 0, mentioned: false },
    members: hikerMembers,
    lastMessage: {
      authorKind: 'bot',
      authorName: 'Cindy (Alex Chen)',
      preview: 'I moved the start to 08:30 at the south entrance.',
      createdAt: hikerMessages[2]!.createdAt,
    },
    lastReplyAt: hikerMessages[2]!.createdAt,
    createdAt: now - 30 * 86_400_000,
    updatedAt: hikerMessages[2]!.createdAt,
    messages: hikerMessages,
    hasMoreBefore: false,
  };
  const trip = buildTripGroup(now, householdMembers);

  return new Map<string, DemoGroupState>([
    [household.id, { detail: household, devices: ['runner-studio', 'runner-linux'], localReadAt: 0, revision: 1 }],
    [hikers.id, { detail: hikers, devices: ['runner-studio'], localReadAt: 0, revision: 1 }],
    [squad.id, { detail: squad, devices: ['runner-studio'], localReadAt: now - 40 * 60_000, revision: 1 }],
    [trip.id, { detail: trip, devices: ['runner-studio'], localReadAt: 0, revision: 1 }],
  ]);
}

function toCollectionItem(state: DemoGroupState): RemoteCollectionItem {
  const { detail } = state;
  const last = detail.lastMessage;
  const preview = last
    ? last.authorKind === 'user' && last.isSelf !== false
      ? `You: ${last.preview}`
      : last.authorName
        ? `${last.authorName}: ${last.preview}`
        : last.preview
    : undefined;
  const phase =
    detail.round.speakers.length > 0
      ? 'running'
      : detail.openPlan?.status === 'proposed' || detail.openPlan?.status === 'waiting'
        ? 'needs-interaction'
        : 'idle';
  return {
    ref: groupRef(detail.id),
    display: {
      title: detail.name,
      subtitle: detail.members.map((m) => m.name).join('、'),
      ...(preview ? { preview } : {}),
      timestamp: Math.max(detail.lastMessage?.createdAt ?? 0, detail.createdAt),
      lastReplyAt: detail.lastReplyAt,
      ...(detail.serverBacked ? {} : { lastReadAt: state.localReadAt }),
      teammateActivity: { phase },
    },
    links: detail.members
      .filter((m) => m.actorKind !== 'human')
      .map((member) => ({
        rel: BOT_GROUP_MEMBER_LINK_REL,
        target: {
          kind: 'resource' as const,
          ref: { collectionId: 'teammates', kind: 'bot', id: member.botId },
        },
        label: member.name,
      })),
    revision: `demo-rev-${state.revision}`,
  };
}

function toRemoteChatData(detail: BotGroupDetail, deviceId: string): BotGroupRemoteChatData {
  const isDesktop = deviceId === 'runner-studio';
  return {
    ...detail,
    projectDir: null,
    projectDirName: null,
    supportsGroupExecution: true,
    supportsAttachments: isDesktop,
    supportsReadReceipts: detail.serverBacked === true,
    ...(detail.serverBacked ? {} : { supportsLocalReadSync: true }),
    supportsPersonalMask: isDesktop && detail.serverBacked === true,
    supportsMemberRemoval: detail.serverBacked === true,
    supportsSettingsManagement: detail.serverBacked === true,
  };
}

export function createDemoBotGroups(
  scenario: string,
  emitChanged: (deviceId: string, groupId: string) => void,
  roster?: (id: string) => Record<string, unknown>[],
) {
  const states =
    scenario === 'empty' || scenario === 'login'
      ? new Map<string, DemoGroupState>()
      : buildInitialGroups(Date.now());
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const seenClientIds = new Set<string>();

  const notify = (state: DemoGroupState) => {
    state.revision += 1;
    for (const devId of state.devices) {
      emitChanged(devId, state.detail.id);
    }
  };

  const clearGroupTimer = (groupId: string) => {
    const timer = timers.get(groupId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(groupId);
    }
  };

  const collectionDescriptor: RemoteCollectionDescriptor = {
    id: BOT_GROUP_REMOTE_COLLECTION_ID,
    title: 'Groups',
    actions: [{ id: 'create', label: 'Create' }],
    resourceKind: BOT_GROUP_REMOTE_RESOURCE_KIND,
  };

  return {
    collectionDescriptor,
    handleList(deviceId: string, request: RemoteCollectionListRequest): RemoteCollectionListResponse {
      if (request.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) {
        return { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, items: [], revision: '0' };
      }
      const items: RemoteCollectionItem[] = [];
      for (const state of states.values()) {
        if (!state.devices.includes(deviceId)) continue;
        items.push(toCollectionItem(state));
      }
      return {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        items,
        revision: items.map((item) => item.revision).join('|') || '0',
      };
    },
    handleGet(deviceId: string, request: RemoteResourceGetRequest): RemoteResource | null {
      const state = states.get(request.ref.id);
      if (!state || !state.devices.includes(deviceId)) return null;
      const primitive =
        state.devices[0] === deviceId ? BOT_GROUP_CHAT_PRIMITIVE : BOT_GROUP_EXECUTION_PRIMITIVE;
      const data = toRemoteChatData(state.detail, deviceId);
      const listItem = toCollectionItem(state);
      return {
        ref: groupRef(state.detail.id),
        revision: `demo-rev-${state.revision}`,
        display: listItem.display,
        blocks: [
          {
            id: 'chat',
            primitive,
            fallbackMarkdown: '',
            data,
          },
        ],
        links: listItem.links,
        actions: [],
      };
    },
    handleInvoke(
      deviceId: string,
      request: RemoteActionInvokeRequest,
    ): RemoteActionInvokeResponse | null {
      if (request.actionId === 'create') {
        const ids = request.input?.botIds;
        const name = String(request.input?.name ?? '').trim();
        const available = roster?.(deviceId) ?? [];
        if (
          !name ||
          name.length > 40 ||
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > 6 ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => !available.some((bot) => bot.id === id))
        )
          throw new Error('[INVALID_PARAMS] Invalid group');
        const at = Date.now(),
          id = randomUuid();
        const template = buildInitialGroups(at).get(DEMO_HOUSEHOLD_GROUP_ID)!;
        const members: BotGroupMemberView[] = ids.map((botId) => {
          const bot = available.find((b) => b.id === botId)!;
          return {
            ...template.detail.members[1]!,
            botId,
            actorId: botId,
            name: String(bot.name),
            displayName: String(bot.name),
            avatar: String(bot.avatar),
            homeDeviceId: deviceId,
            assistant: botId === ids[0],
          };
        });
        const state: DemoGroupState = {
          ...template,
          devices: [deviceId],
          detail: {
            ...template.detail,
            id,
            name,
            members: [template.detail.members[0]!, ...members],
            organizerBotId: ids[0],
            messages: [],
            readSequence: undefined,
            serverUnread: { count: 0, mentioned: false },
            hasMoreBefore: false,
            lastMessage: null,
            lastReplyAt: undefined,
            createdAt: at,
            updatedAt: at,
          },
        };
        states.set(id, state);
        notify(state);
        return {
          effects: [
            { kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
            { kind: 'navigate', target: { kind: 'resource', ref: groupRef(id) } },
          ],
        };
      }
      const groupId = request.resourceRef?.id;
      if (!groupId) return null;
      const state = states.get(groupId);
      if (!state || !state.devices.includes(deviceId)) return null;
      const input = (request.input ?? {}) as Record<string, unknown>;
      const { detail } = state;

      if (request.actionId === 'read') {
        if (detail.serverBacked && typeof input.messageId === 'string') {
          const msg = detail.messages.find((m) => m.id === input.messageId);
          if (msg?.serverSequence) {
            detail.readSequence = msg.serverSequence;
            detail.serverUnread = { count: 0, mentioned: false };
            notify(state);
          }
        } else if (typeof input.at === 'number') {
          state.localReadAt = Math.max(state.localReadAt, input.at);
          notify(state);
        }
        return { effects: [] };
      }

      if (request.actionId === 'send') {
        const clientId = typeof input.clientId === 'string' ? input.clientId : '';
        if (clientId && seenClientIds.has(clientId)) {
          return { effects: [{ kind: 'refresh-resource', ref: groupRef(groupId) }] };
        }
        const textValue = typeof input.text === 'string' ? input.text.trim() : '';
        failDemoSendOnce(clientId, textValue);
        if (clientId) seenClientIds.add(clientId);
        const rawMentions = (input.mentions ?? {}) as Partial<BotGroupMention>;
        const mentions: BotGroupMention = {
          all: rawMentions.all === true,
          ...(rawMentions.allBots === true ? { allBots: true } : {}),
          botIds: Array.isArray(rawMentions.botIds)
            ? rawMentions.botIds.filter((id): id is string => typeof id === 'string')
            : [],
        };
        const quoteInput = input.quote as { messageId?: string } | undefined;
        const quotedMsg = quoteInput?.messageId
          ? detail.messages.find((m) => m.id === quoteInput.messageId)
          : undefined;
        const rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
        const attachments: BotGroupAttachment[] = rawAttachments.flatMap((raw, idx) => {
          if (!raw || typeof raw !== 'object') return [];
          const rec = raw as Record<string, unknown>;
          const name = typeof rec.name === 'string' ? rec.name : `file-${idx + 1}`;
          return [
            {
              id: typeof rec.id === 'string' ? rec.id : `demo-att-${Date.now()}-${idx}`,
              name,
              category:
                rec.category === 'image' ||
                rec.category === 'pdf' ||
                rec.category === 'text' ||
                rec.category === 'office'
                  ? rec.category
                  : 'file',
              mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : '',
              size: typeof rec.size === 'number' ? rec.size : 0,
              url: typeof rec.url === 'string' ? rec.url : null,
              path: null,
            },
          ];
        });
        const now = Date.now();
        const nextSeq = (detail.messages.at(-1)?.sequence ?? 0) + 1;
        const nextServerSeq = detail.serverBacked ? String(100 + nextSeq) : undefined;
        const userMessage: BotGroupMessageView = {
          id: `demo-msg-${nextSeq}-${now}`,
          sequence: nextSeq,
          ...(nextServerSeq ? { serverSequence: nextServerSeq } : {}),
          kind: 'message',
          authorKind: 'user',
          isSelf: true,
          authorBotId: 'human-self',
          authorName: 'Alex Chen',
          content: textValue,
          mentions,
          ...(quotedMsg
            ? {
                quote: {
                  messageId: quotedMsg.id,
                  authorKind: quotedMsg.authorKind === 'user' ? 'user' : 'bot',
                  authorName: quotedMsg.authorName,
                  excerpt: quotedMsg.content.slice(0, 120),
                  attachmentCount: quotedMsg.attachments.length,
                  attachmentName: quotedMsg.attachments[0]?.name ?? null,
                  sequence: quotedMsg.sequence,
                },
              }
            : {}),
          noticeCode: null,
          planId: null,
          files: [],
          attachments,
          createdAt: now,
        };
        detail.messages = [...detail.messages, userMessage];
        detail.lastMessage = {
          authorKind: 'user',
          isSelf: true,
          authorName: 'Alex Chen',
          preview: botGroupOwnWords(textValue) || attachments[0]?.name || '',
          createdAt: now,
        };
        detail.updatedAt = now;
        if (nextServerSeq) detail.readSequence = nextServerSeq;
        if (detail.serverBacked) detail.serverUnread = { count: 0, mentioned: false };

        const targetBot =
          detail.members.find((m) => m.actorKind === 'bot' && mentions.botIds.includes(m.botId)) ??
          detail.members.find((m) => m.actorKind === 'bot');

        if (targetBot) {
          clearGroupTimer(groupId);
          detail.round = {
            status: 'running',
            speakers: [
              {
                botId: targetBot.botId,
                sessionId: null,
                activity: 'reply',
                sourceMessageId: userMessage.id,
                isSelfRequested: true,
                startedAt: now,
                executionStatus: 'running',
              },
            ],
            canContinue: false,
            canStop: true,
          };
          detail.speakingBotIds = [targetBot.botId];
          notify(state);

          const timer = setTimeout(() => {
            timers.delete(groupId);
            const replyAt = Date.now();
            const replySeq = (detail.messages.at(-1)?.sequence ?? 0) + 1;
            const replyServerSeq = detail.serverBacked ? String(100 + replySeq) : undefined;
            const replyText = `Got it — noted "${textValue || attachments[0]?.name || 'your update'}" for **${detail.name}**.`;
            const botMsg: BotGroupMessageView = {
              id: `demo-msg-${replySeq}-${replyAt}`,
              sequence: replySeq,
              ...(replyServerSeq ? { serverSequence: replyServerSeq } : {}),
              kind: 'message',
              authorKind: 'bot',
              authorBotId: targetBot.botId,
              authorName: targetBot.name,
              content: replyText,
              mentions: { all: false, botIds: [] },
              noticeCode: null,
              planId: null,
              files: [],
              attachments: [],
              createdAt: replyAt,
            };
            detail.messages = [...detail.messages, botMsg];
            detail.lastMessage = {
              authorKind: 'bot',
              authorName: botMsg.authorName,
              preview: replyText,
              createdAt: replyAt,
            };
            detail.lastReplyAt = replyAt;
            detail.updatedAt = replyAt;
            detail.round = { status: 'idle', speakers: [], canContinue: false, canStop: false };
            detail.speakingBotIds = [];
            notify(state);
          }, 900);
          timers.set(groupId, timer);
        } else {
          notify(state);
        }
        return { effects: [{ kind: 'refresh-resource', ref: groupRef(groupId) }] };
      }

      if (request.actionId === 'stop') {
        clearGroupTimer(groupId);
        detail.round = { status: 'idle', speakers: [], canContinue: false, canStop: false };
        detail.speakingBotIds = [];
        notify(state);
        return { effects: [{ kind: 'refresh-resource', ref: groupRef(groupId) }] };
      }

      if (request.actionId === 'continue') {
        const bot = detail.members.find((m) => m.actorKind === 'bot');
        if (bot) {
          const now = Date.now();
          const seq = (detail.messages.at(-1)?.sequence ?? 0) + 1;
          const msg: BotGroupMessageView = {
            id: `demo-msg-${seq}-${now}`,
            sequence: seq,
            kind: 'message',
            authorKind: 'bot',
            authorBotId: bot.botId,
            authorName: bot.name,
            content: 'Continuing with the next follow-up item.',
            mentions: { all: false, botIds: [] },
            noticeCode: null,
            planId: null,
            files: [],
            attachments: [],
            createdAt: now,
          };
          detail.messages = [...detail.messages, msg];
          detail.lastMessage = {
            authorKind: 'bot',
            authorName: msg.authorName,
            preview: msg.content,
            createdAt: now,
          };
          detail.lastReplyAt = now;
          detail.round = { status: 'idle', speakers: [], canContinue: false, canStop: false };
          notify(state);
        }
        return { effects: [{ kind: 'refresh-resource', ref: groupRef(groupId) }] };
      }

      if (
        request.actionId === 'plan-start' ||
        request.actionId === 'plan-dismiss' ||
        request.actionId === 'plan-continue' ||
        request.actionId === 'plan-retry' ||
        request.actionId === 'plan-auto-continue'
      ) {
        const planId = typeof input.planId === 'string' ? input.planId : '';
        const plan = detail.plans.find((p) => p.id === planId);
        if (plan) {
          if (request.actionId === 'plan-auto-continue') {
            plan.autoContinue = input.autoContinue === true;
          } else if (request.actionId === 'plan-dismiss') {
            plan.status = 'dismissed';
            detail.openPlan = null;
          } else if (request.actionId === 'plan-start') {
            plan.status = 'waiting';
            plan.currentStep = 1;
            if (plan.steps[0]) plan.steps[0].status = 'done';
            detail.openPlan = {
              id: plan.id,
              status: 'waiting',
              currentStep: 2,
              stepCount: plan.steps.length,
              currentBotName: plan.steps[1]?.botName ?? null,
              currentStepStatus: 'pending',
            };
          } else if (request.actionId === 'plan-continue' || request.actionId === 'plan-retry') {
            for (const step of plan.steps) step.status = 'done';
            plan.status = 'done';
            plan.currentStep = null;
            detail.openPlan = null;
          }
          plan.updatedAt = Date.now();
          notify(state);
        }
        return { effects: [{ kind: 'refresh-resource', ref: groupRef(groupId) }] };
      }

      return { effects: [] };
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
