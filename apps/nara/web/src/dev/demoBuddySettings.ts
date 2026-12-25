import {
  COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteActionDescriptor,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteCollectionItem,
  type RemoteCollectionListRequest,
  type RemoteCollectionListResponse,
  type RemoteResource,
  type RemoteResourceBlock,
  type RemoteResourceGetRequest,
  type RemoteResourceManifestResponse,
} from '@cindy/device-link';
import {
  normalizeCompanionModelRoute,
  serializeModelRoutes,
  type CompanionModelRoute,
} from '@cindy/maker-shared/model-route';
import type {
  BuddyLifecycleStatus,
  BuddyMemoryDetail,
  BuddyMemoryType,
  BuddyPermissionMode,
} from '../net/buddySettings';
import { makeThreadKey } from '../threadKey';
import type { BuddyProfile, RunnerDevice } from '../types';
import { HOUR, type DemoScenario, type DemoThreadRecord } from './demoSeed';

const TEAMMATES_COLLECTION_ID = 'teammates';
const BOT_SETTINGS_ACTION_ID = 'management:settings';
const BOT_SETTINGS_PROTOCOL_VERSION = 1;

export const DEMO_CLARA_AVATAR_URL = `cindy-media://blobs/${'c'.repeat(64)}.png`;

interface DemoBotMemory extends BuddyMemoryDetail {}

interface DemoBotRecord {
  id: string;
  pinnedAt?: number;
  lastReplyAt?: number;
  lastReadAt?: number;
  home?: string;
  createdAt?: number;
  stage?: 'preparing' | 'failed' | 'ready';
  name: string;
  description: string;
  identitySource: string;
  userContextSource: string;
  avatar: string;
  avatarColor: string;
  status: BuddyLifecycleStatus;
  currentVersion: number;
  canonicalSessionId: string;
  sessions: Array<{ id: string }>;
  followsDefaultModel: boolean;
  modelRoute: CompanionModelRoute | null;
  memoryEnabled: boolean;
  permissions: BuddyPermissionMode;
  memories: DemoBotMemory[];
}

const DEFAULT_MODEL_ROUTE: CompanionModelRoute = {
  harness: 'claude',
  model: 'claude-opus-5-5',
  providerId: 'anthropic',
  effort: 'medium',
  fastMode: false,
};

export const DEMO_BUDDY_READ_AGE_MS: Readonly<Record<string, number>> = {
  'bot-clara': 10 * HOUR,
  'bot-dash': 62 * HOUR,
};

const STRUCTURED_OPS = [
  'caps',
  'profile.get',
  'profile.update',
  'profile.acceptModelSelection',
  'profile.chooseAvatar',
  'lifecycle.run',
  'models.default',
  'memory.list',
  'memory.read',
  'memory.update',
  'memory.delete',
] as const;

function createSeedBots(scenario: DemoScenario, now: number): DemoBotRecord[] {
  if (scenario === 'empty' || scenario === 'login') return [];
  const iso = (offsetMs: number) => new Date(now - offsetMs).toISOString();
  return [
    {
      id: 'bot-cindy',
      name: 'Cindy',
      description: 'Personal AI Buddy',
      identitySource:
        'Warm, direct collaborator who keeps updates concise and flags risks early.',
      userContextSource:
        'Prefers concise summaries, TypeScript + React stack, and dark mode during late-night work.',
      avatar: 'cindy://avatar/preset/cindy',
      avatarColor: 'violet',
      status: 'active',
      currentVersion: 3,
      canonicalSessionId: 'sess-buddy-cindy-main',
      sessions: [{ id: 'sess-buddy-cindy-main' }],
      followsDefaultModel: true,
      modelRoute: null,
      memoryEnabled: true,
      permissions: 'auto',
      memories: [
        {
          filename: 'user_workspace_stack.md',
          type: 'user',
          title: 'Primary engineering stack',
          body: 'Works mainly in TypeScript, React, Vite, and Node monorepos using pnpm.',
          updatedAt: iso(2 * HOUR),
        },
        {
          filename: 'feedback_concise_updates.md',
          type: 'feedback',
          title: 'Keep daily recaps short',
          body: 'Lead with blockers and merged PRs; skip verbose background recaps unless asked.',
          updatedAt: iso(18 * HOUR),
        },
        {
          filename: 'project_nara_deploy.md',
          type: 'project',
          title: 'Nara production health check',
          body: 'After merging to origin/nara, confirm runcindy.com/proxy/health returns OK.',
          updatedAt: iso(36 * HOUR),
        },
      ],
    },
    {
      id: 'bot-clara',
      pinnedAt: 1,
      name: 'Clara',
      description: 'Finance & Ops Buddy',
      identitySource:
        'Detail-oriented operations partner who double-checks totals, due dates, and vendor invoices.',
      userContextSource: 'Monthly closing happens on the 25th; flag any discrepancy over 1%.',
      avatar: DEMO_CLARA_AVATAR_URL,
      avatarColor: 'teal',
      status: 'active',
      currentVersion: 2,
      canonicalSessionId: 'sess-buddy-clara-main',
      sessions: [{ id: 'sess-buddy-clara-main' }],
      followsDefaultModel: false,
      modelRoute: {
        harness: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
      },
      memoryEnabled: true,
      permissions: 'ask',
      memories: [
        {
          filename: 'project_invoice_schedule.md',
          type: 'project',
          title: 'Monthly invoice review window',
          body: 'Collect cloud and contractor invoices by the 22nd each month.',
          updatedAt: iso(10 * HOUR),
        },
        {
          filename: 'reference_expense_sheet.md',
          type: 'reference',
          title: 'Vendor ledger categories',
          body: 'Track infrastructure, AI APIs, and design tools under separate cost centers.',
          updatedAt: iso(48 * HOUR),
        },
      ],
    },
    {
      id: 'bot-dash',
      name: 'Dash',
      description: 'Release & QA Buddy',
      identitySource:
        'Fast, methodical release verifier focused on test coverage, bundle size, and regression checks.',
      userContextSource: 'Always check light/dark themes and narrow mobile viewports before release.',
      avatar: 'cindy://avatar/preset/dash',
      avatarColor: 'amber',
      status: 'active',
      currentVersion: 1,
      canonicalSessionId: 'sess-buddy-dash-main',
      sessions: [{ id: 'sess-buddy-dash-main' }],
      followsDefaultModel: true,
      modelRoute: null,
      memoryEnabled: true,
      permissions: 'trusted',
      memories: [
        {
          filename: 'feedback_mobile_qa.md',
          type: 'feedback',
          title: 'Check 380px viewport before shipping',
          body: 'Verify responsive drawer, focus rings, and modal scroll on 380px width.',
          updatedAt: iso(5 * HOUR),
        },
      ],
    },
  ];
}

function previewOf(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 119).trimEnd()}…` : flat;
}

function serializeProfile(bot: DemoBotRecord): Record<string, unknown> {
  const activeRoute = bot.followsDefaultModel ? DEFAULT_MODEL_ROUTE : bot.modelRoute ?? DEFAULT_MODEL_ROUTE;
  return {
    id: bot.id,
    name: bot.name,
    description: bot.description,
    identitySource: bot.identitySource,
    userContextSource: bot.userContextSource,
    avatar: bot.avatar,
    avatarColor: bot.avatarColor,
    status: bot.status,
    currentVersion: bot.currentVersion,
    canonicalSessionId: bot.canonicalSessionId,
    sessions: bot.sessions,
    capabilities: {
      harness: activeRoute.harness,
      model: activeRoute.model,
      providerId: activeRoute.providerId,
      effort: activeRoute.effort,
      fastMode: activeRoute.fastMode,
      modelChain: [activeRoute],
      modelChainOverride: bot.followsDefaultModel ? null : [activeRoute],
      modelOverride: bot.followsDefaultModel
        ? null
        : {
            model: activeRoute.model,
            providerId: activeRoute.providerId,
            effort: activeRoute.effort,
            fastMode: activeRoute.fastMode,
          },
      memory: bot.memoryEnabled,
      permissions: bot.permissions,
    },
  };
}

export function createDemoBuddySettings(
  scenario: DemoScenario,
  now: number,
  onChanged: (deviceId: string) => void,
  onBotDeleted?: (
    deviceId: string,
    botId: string,
    sessionIds: readonly string[],
    options?: { keepLocalProject: boolean; retainHistory?: boolean; botName: string },
  ) => void,
  onConversation?: (
    deviceId: string,
    botId: string,
    sessionId: string,
    name: string,
    ready: boolean,
  ) => void,
) {
  let bots = createSeedBots(scenario, now);
  const count = typeof window==='undefined'?null:new URLSearchParams(window.location.search).get('buddies');
  if(count==='1')bots=bots.slice(0,1);
  if(count==='10'&&bots.length){
    for(const name of ['Ada','Kai','Luna','Milo','Rin','Jo','Sage']){
      const id='demo-'+name;
      bots.push({...bots[0]!,id,name,avatar:name[0]!,canonicalSessionId:id,sessions:[{id}]});
    }
  }
  bots.forEach((bot, index) => {
    bot.lastReplyAt = now - (index + 1) * 60_000;
    bot.lastReadAt = DEMO_BUDDY_READ_AGE_MS[bot.id]
      ? now - DEMO_BUDDY_READ_AGE_MS[bot.id]!
      : bot.lastReplyAt;
  });
  const supports = (id: string) =>
    id === 'runner-studio' || (id === 'runner-linux' && scenario === 'default');
  const onDevice = (id: string) => bots.filter((bot) => (bot.home ?? 'runner-studio') === id);
  const createGrants = new Map<string, string>();
  const scheduleReady = (bot: DemoBotRecord, fail: boolean) => {
    const device = bot.home!;
    bot.stage = 'preparing';
    setTimeout(() => {
      if (!bots.includes(bot)) return;
      bot.stage = fail ? 'failed' : 'ready';
      bot.canonicalSessionId = 'session-' + bot.id;
      bot.sessions = [{ id: bot.canonicalSessionId }];
      if (!fail) bot.lastReplyAt = Date.now();
      onConversation?.(device, bot.id, bot.canonicalSessionId, bot.name, !fail);
      onChanged(device);
    }, 2500);
  };
  const grants = new Map<
    string,
    {
      botId: string;
      op: 'profile' | 'memory' | 'permissions' | 'models' | 'restart' | 'resume' | 'delete' | 'mem-entry' | 'mem-remove';
      filename?: string;
    }
  >();
  let nextGrantSeq = 1;

  const findBot = (botId: string): DemoBotRecord | undefined =>
    bots.find((entry) => entry.id === botId);

  const issueGrant = (
    botId: string,
    op: 'profile' | 'memory' | 'permissions' | 'models' | 'restart' | 'resume' | 'delete' | 'mem-entry' | 'mem-remove',
    filename?: string,
  ): string => {
    const id = `demo-grant-${nextGrantSeq++}`;
    grants.set(id, { botId, op, filename });
    return id;
  };

  const applyProfilePatch = (bot: DemoBotRecord, patch: Record<string, unknown>): string | null => {
    if (typeof patch.name === 'string') {
      const nextName = patch.name.trim();
      if (!nextName) return 'Name is required';
      const duplicate = bots.some(
        (other) => other.id !== bot.id && other.name.trim().toLowerCase() === nextName.toLowerCase(),
      );
      if (duplicate) return 'ALREADY_EXISTS';
      bot.name = nextName;
    }
    if (typeof patch.description === 'string') bot.description = patch.description;
    if (typeof patch.identitySource === 'string') bot.identitySource = patch.identitySource;
    if (typeof patch.userContextSource === 'string') bot.userContextSource = patch.userContextSource;
    if (typeof patch.avatar === 'string') bot.avatar = patch.avatar;
    if (typeof patch.avatarColor === 'string') bot.avatarColor = patch.avatarColor;
    if (patch.capabilities && typeof patch.capabilities === 'object') {
      const caps = patch.capabilities as Record<string, unknown>;
      if (typeof caps.memory === 'boolean') bot.memoryEnabled = caps.memory;
      if (caps.modelChainOverride === null) {
        bot.followsDefaultModel = true;
        bot.modelRoute = null;
      } else if (Array.isArray(caps.modelChainOverride) && caps.modelChainOverride.length > 0) {
        const normalized = normalizeCompanionModelRoute(caps.modelChainOverride[0]);
        if (normalized) {
          bot.followsDefaultModel = false;
          bot.modelRoute = normalized;
        }
      }
    }
    bot.currentVersion += 1;
    return null;
  };

  const listRawBots = (deviceId: string): Record<string, unknown>[] => {
    if (!supports(deviceId)) return [];
    return onDevice(deviceId).map((bot) => ({
      id: bot.id,
      name: bot.name,
      description: bot.description,
      avatar: bot.avatar,
      avatarColor: bot.avatarColor,
      status: bot.status,
      canonicalSessionId: bot.canonicalSessionId,
      sessions: bot.sessions,
      lastReplyAt: bot.lastReplyAt,
      pinnedAt: bot.pinnedAt ?? null,
    }));
  };

  const listBuddyProfiles = (
    runners: readonly RunnerDevice[],
    records: ReadonlyMap<string, DemoThreadRecord>,
    at: number,
  ): BuddyProfile[] => {
    const studio = runners.find((r) => r.deviceId === 'runner-studio');
    if (!studio) return [];
    return onDevice(studio.deviceId).map((bot) => {
      const canonicalThreadId = makeThreadKey(studio.deviceId, bot.canonicalSessionId);
      return {
        id: makeThreadKey(studio.deviceId, bot.id),
        botId: bot.id,
        executorId: studio.deviceId,
        executorName: studio.name,
        executorOnline: scenario !== 'offline',
        name: bot.name,
        description: bot.description,
        avatar: bot.avatar,
        avatarColor: bot.avatarColor,
        status: bot.status,
        canonicalSessionId: bot.canonicalSessionId,
        canonicalThreadId,
        sessionIds: bot.sessions.map((s) => s.id),
        lastReplyAt: bot.lastReplyAt,
        pinnedAt: bot.pinnedAt ?? null,
        lastActivityAt: records.get(canonicalThreadId)?.thread.updatedAt ?? at - 9 * HOUR,
        running: !!count && bot.id === 'bot-dash',
        needsYou: !!count && (bot.id === 'bot-cindy'||bot.name==='Sage'),
      };
    });
  };

  const handleManifest = (deviceId: string): RemoteResourceManifestResponse => ({
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
    collections: supports(deviceId)
      ? [
          {
            id: TEAMMATES_COLLECTION_ID,
            resourceKind: 'bot',
            title: 'Buddies',
            actions:
              scenario === 'legacy'
                ? []
                : [
                    { id: BOT_SETTINGS_ACTION_ID, label: 'Settings' },
                    { id: 'open-create', label: 'New buddy' },
                  ],
          },
        ]
      : [],
  });

  const handleGet = (deviceId: string, request: RemoteResourceGetRequest): RemoteResource | null => {
    if (!supports(deviceId) || request.ref.collectionId !== TEAMMATES_COLLECTION_ID) {
      return null;
    }
    const refId = request.ref.id;
    if (refId === 'create' && scenario !== 'legacy') {
      const actionId = 'demo-create-' + nextGrantSeq++;
      createGrants.set(actionId, deviceId);
      return {
        ref: request.ref,
        revision: '1',
        display: { title: 'Create' },
        links: [],
        blocks: [
          {
            id: 'create',
            primitive: 'form',
            fallbackMarkdown: '',
            data: {
              actionId,
              creationModelChain: serializeModelRoutes(
                deviceId === 'runner-linux' ? [] : [DEFAULT_MODEL_ROUTE],
              ),
            },
          },
        ],
        actions: [{ id: actionId, label: 'Create' }],
      };
    }
    if (refId.startsWith('settings:')) {
      const rest = refId.slice('settings:'.length);
      const [botId, sub, entry] = rest.split('/');
      const bot = onDevice(deviceId).find((b) => b.id === botId);
      if (!bot || sub !== 'memory') return null;
      if (!entry) {
        const query = (request.query ?? '').trim().toLowerCase();
        const filtered = query
          ? bot.memories.filter(
              (m) =>
                m.title.toLowerCase().includes(query) || m.body.toLowerCase().includes(query),
            )
          : bot.memories;
        const blocks: RemoteResourceBlock[] = [];
        for (const type of ['user', 'feedback', 'project', 'reference'] as BuddyMemoryType[]) {
          const items = filtered.filter((m) => m.type === type);
          if (items.length === 0) continue;
          blocks.push({
            id: `memory-${type}`,
            primitive: 'list',
            fallbackMarkdown: items.map((m) => `- ${m.title}`).join('\n'),
            data: {
              count: items.length,
              entries: items.map((m) => {
                const stem = m.filename.replace(/\.md$/, '');
                return {
                  id: stem,
                  title: m.title,
                  subtitle: previewOf(m.body),
                  timestamp: Date.parse(m.updatedAt),
                  resourceId: `settings:${bot.id}/memory/${stem}`,
                };
              }),
            },
          });
        }
        return {
          ref: request.ref,
          revision: String(bot.currentVersion),
          display: { title: 'Saved Memories' },
          links: [],
          blocks,
        };
      }
      const memory = bot.memories.find((m) => m.filename === `${entry}.md`);
      if (!memory) return null;
      const editId = issueGrant(bot.id, 'mem-entry', memory.filename);
      const removeId = issueGrant(bot.id, 'mem-remove', memory.filename);
      return {
        ref: request.ref,
        revision: memory.updatedAt,
        display: { title: memory.title },
        links: [],
        blocks: [
          {
            id: 'entry',
            primitive: 'form',
            fallbackMarkdown: memory.body,
            data: { actionId: editId, values: { title: memory.title, body: memory.body } },
          },
          {
            id: 'remove',
            primitive: 'action',
            fallbackMarkdown: 'Delete Memory',
            data: { actionId: removeId },
          },
        ],
        actions: [
          {
            id: editId,
            label: 'Edit',
            fields: [
              { id: 'title', label: 'Title', kind: 'text', required: true },
              { id: 'body', label: 'Content', kind: 'multiline', required: true },
            ],
          },
          { id: removeId, label: 'Delete Memory', tone: 'destructive' },
        ],
      };
    }

    const bot = onDevice(deviceId).find((b) => b.id === refId);
    if (!bot) return null;
    if (bot.stage && !request.client?.primitives.includes('form')) {
      return {
        ref: request.ref,
        revision: bot.stage,
        display: { title: bot.name },
        links: bot.canonicalSessionId
          ? [
              {
                rel: 'conversation',
                target: { kind: 'session', sessionId: bot.canonicalSessionId },
              },
            ]
          : [],
        blocks: [
          {
            id: 'invitation',
            primitive: 'status',
            fallbackMarkdown: '',
            data: { stage: bot.stage },
          },
        ],
      };
    }
    const activeRoute = bot.followsDefaultModel
      ? DEFAULT_MODEL_ROUTE
      : bot.modelRoute ?? DEFAULT_MODEL_ROUTE;
    const profileId = issueGrant(bot.id, 'profile');
    const memoryId = issueGrant(bot.id, 'memory');
    const permissionsId = issueGrant(bot.id, 'permissions');
    const modelsId = issueGrant(bot.id, 'models');
    const lifecycleOp = bot.status === 'paused' ? 'resume' : 'restart';
    const lifecycleId = issueGrant(bot.id, lifecycleOp);
    const deleteId = issueGrant(bot.id, 'delete');

    const supportsKeepProject =
      scenario !== 'legacy' &&
      Array.isArray(request.client?.primitives) &&
      request.client.primitives.includes(COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE);

    const actions: RemoteActionDescriptor[] = [
      {
        id: profileId,
        label: 'Profile & Personality',
        fields: [
          { id: 'name', label: 'Name', kind: 'text', required: true },
          { id: 'description', label: 'About', kind: 'multiline' },
          { id: 'identity', label: 'Personality', kind: 'multiline' },
        ],
      },
      {
        id: memoryId,
        label: 'Memory',
        fields: [
          { id: 'memory', label: 'Remember Things About Me', kind: 'toggle' },
          { id: 'userContext', label: 'What You Know About Me', kind: 'multiline' },
        ],
      },
      {
        id: permissionsId,
        label: 'Operation Permissions',
        fields: [
          {
            id: 'permissions',
            label: 'Operation Permissions',
            kind: 'select',
            options: [
              { value: 'ask', label: 'Ask Before Acting' },
              { value: 'auto', label: 'Auto Approval' },
              { value: 'trusted', label: 'Full Access' },
            ],
          },
        ],
      },
      {
        id: modelsId,
        label: 'Models',
        fields: [
          { id: 'followsDefault', label: 'Follow app default', kind: 'toggle' },
          { id: 'modelChain', label: 'Models', kind: 'multiline' },
        ],
      },
      { id: lifecycleId, label: lifecycleOp === 'resume' ? 'Resume Buddy' : 'Restart Buddy' },
      {
        id: deleteId,
        label: 'Delete Buddy',
        tone: 'destructive',
        fields: supportsKeepProject
          ? [{ id: 'keepLocalProject', label: 'Keep local project folder and automations', kind: 'toggle' }]
          : [{ id: 'confirmName', label: 'Name', kind: 'text', required: true }],
      },
    ];

    const blocks: RemoteResourceBlock[] = [
      {
        id: 'profile',
        primitive: 'form',
        fallbackMarkdown: bot.name,
        data: {
          actionId: profileId,
          values: {
            name: bot.name,
            description: bot.description,
            identity: bot.identitySource,
          },
        },
      },
      {
        id: 'memory',
        primitive: 'form',
        fallbackMarkdown: bot.userContextSource,
        data: {
          actionId: memoryId,
          values: { memory: bot.memoryEnabled, userContext: bot.userContextSource },
        },
      },
      {
        id: 'permissions',
        primitive: 'form',
        fallbackMarkdown: bot.permissions,
        data: { actionId: permissionsId, values: { permissions: bot.permissions } },
      },
      {
        id: 'models',
        primitive: 'form',
        fallbackMarkdown: activeRoute.model,
        data: {
          actionId: modelsId,
          values: {
            followsDefault: bot.followsDefaultModel,
            modelChain: serializeModelRoutes([activeRoute]),
          },
        },
      },
      {
        id: 'memories',
        primitive: 'list',
        fallbackMarkdown: '',
        data: {
          entries: [
            {
              id: 'memories',
              title: 'Saved Memories',
              resourceId: `settings:${bot.id}/memory`,
            },
          ],
        },
      },
      {
        id: lifecycleOp,
        primitive: 'action',
        fallbackMarkdown: lifecycleOp,
        data: { actionId: lifecycleId },
      },
      {
        id: 'delete',
        primitive: 'action',
        fallbackMarkdown: 'Delete Buddy',
        data: { actionId: deleteId },
      },
    ];

    return {
      ref: request.ref,
      revision: String(bot.currentVersion),
      display: {
        title: bot.name,
        avatar: {
          kind: 'image',
          value: bot.avatar,
          fallbackText: bot.name.slice(0, 1).toUpperCase(),
          color: bot.avatarColor,
        },
        status: { label: bot.status },
      },
      links: [],
      blocks,
      actions,
    };
  };

  const handleInvoke = (
    deviceId: string,
    request: RemoteActionInvokeRequest,
  ): RemoteActionInvokeResponse => {
    if (!supports(deviceId)) {
      throw Object.assign(new Error('[NOT_FOUND] Buddy unavailable'), { code: 'NOT_FOUND' });
    }

    if (request.actionId === 'read') {
      const bot = findBot(request.resourceRef?.id ?? '');
      if (scenario === 'legacy') {
        throw Object.assign(new Error('Unknown buddy action'), { code: 'UNSUPPORTED_CAPABILITY' });
      }
      if (!bot) throw Object.assign(new Error('Buddy unavailable'), { code: 'NOT_FOUND' });
      const at = Math.min(Number(request.input?.at) || 0, bot.lastReplyAt ?? 0);
      if (at > (bot.lastReadAt ?? 0)) {
        bot.lastReadAt = at;
        onChanged(deviceId);
      }
      const response = { effects: [], lastReadAt: bot.lastReadAt ?? 0 };
      return response;
    }

    if (request.resourceRef?.id === 'create') {
      if (createGrants.get(request.actionId) !== deviceId)
        throw new Error('[PRECONDITION_FAILED] Refresh');
      createGrants.delete(request.actionId);
      const name = String(request.input?.name ?? '').trim();
      const avatar = String(request.input?.avatarImageBase64 ?? '');
      const id = 'demo-' + String(request.input?.requestId ?? '');
      if (
        !name ||
        name.length > 200 ||
        !avatar ||
        avatar.length > 60000 ||
        !request.input?.requestId
      )
        throw new Error('[INVALID_PARAMS] Invalid input');
      if (!findBot(id)) {
        if (
          onDevice(deviceId).some(
            (b) => b.name.normalize('NFKC').toLowerCase() === name.normalize('NFKC').toLowerCase(),
          )
        )
          throw new Error('[ALREADY_EXISTS] Duplicate');
        const bot: DemoBotRecord = {
          ...createSeedBots('default', now)[0]!,
          id,
          name,
          home: deviceId,
          createdAt: Date.now(),
          avatar: 'data:image/jpeg;base64,' + avatar,
          description: '',
          identitySource: '',
          userContextSource: '',
          memories: [],
          sessions: [],
          canonicalSessionId: '',
        };
        bots.push(bot);
        scheduleReady(bot, name.toLowerCase() === 'demo-fail');
        onChanged(deviceId);
      }
      return {
        effects: [
          { kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID },
          {
            kind: 'navigate',
            target: {
              kind: 'resource',
              ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id },
            },
          },
        ],
      };
    }
    if (request.actionId === BOT_SETTINGS_ACTION_ID) {
      const input = request.input ?? {};
      const op = String(input.op ?? '');
      const args = (input.args ?? {}) as Record<string, unknown>;
      if (op === 'caps') {
        return {
          effects: [],
          result: {
            ok: true,
            value: { version: BOT_SETTINGS_PROTOCOL_VERSION, ops: [...STRUCTURED_OPS] },
          },
        };
      }
      if (op === 'models.default') {
        return {
          effects: [],
          result: { ok: true, value: { modelChain: [DEFAULT_MODEL_ROUTE] } },
        };
      }
      const botId = request.resourceRef?.id ?? '';
      const bot = onDevice(deviceId).find((b) => b.id === botId);
      if (!bot) {
        return {
          effects: [],
          result: { ok: false, code: 'NOT_FOUND', message: 'Buddy unavailable' },
        };
      }
      if (op === 'profile.retryInvitation' && bot.stage === 'failed') {
        scheduleReady(bot, false);
        return { effects: [], result: { ok: true, value: { profile: serializeProfile(bot) } } };
      }
      if (op === 'profile.get') {
        return {
          effects: [],
          result: { ok: true, value: { profile: serializeProfile(bot) } },
        };
      }
      if (op === 'profile.update' || op === 'profile.acceptModelSelection') {
        if (
          op === 'profile.acceptModelSelection' &&
          args.expectedVersion !== undefined &&
          args.expectedVersion !== bot.currentVersion
        ) {
          return {
            effects: [],
            result: {
              ok: false,
              code: 'PRECONDITION_FAILED',
              message: 'Buddy settings changed; refresh before retrying',
            },
          };
        }
        const patch = (args.patch ?? {}) as Record<string, unknown>;
        const err = applyProfilePatch(bot, patch);
        if (err === 'ALREADY_EXISTS') {
          return {
            effects: [],
            result: { ok: false, code: 'ALREADY_EXISTS', message: 'A buddy with this name already exists' },
          };
        }
        if (err) {
          return { effects: [], result: { ok: false, code: 'INVALID_PARAMS', message: err } };
        }
        onChanged(deviceId);
        return {
          effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }],
          result: { ok: true, value: { profile: serializeProfile(bot) } },
        };
      }
      if (op === 'profile.chooseAvatar') {
        const b64 = typeof args.avatarImageBase64 === 'string' ? args.avatarImageBase64.trim() : '';
        if (!b64) {
          return {
            effects: [],
            result: { ok: false, code: 'INVALID_PARAMS', message: 'Avatar required' },
          };
        }
        bot.avatar = `data:image/jpeg;base64,${b64}`;
        bot.currentVersion += 1;
        onChanged(deviceId);
        return {
          effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }],
          result: { ok: true, value: { profile: serializeProfile(bot) } },
        };
      }
      if (op === 'memory.list') {
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const list = bot.memories
          .filter(
            (m) =>
              !query ||
              m.title.toLowerCase().includes(query) ||
              m.body.toLowerCase().includes(query),
          )
          .map((m) => ({
            filename: m.filename,
            type: m.type,
            title: m.title,
            preview: previewOf(m.body),
            updatedAt: m.updatedAt,
          }));
        return { effects: [], result: { ok: true, value: list } };
      }
      if (op === 'memory.read') {
        const filename = String(args.filename ?? '');
        const found = bot.memories.find((m) => m.filename === filename);
        if (!found) {
          return {
            effects: [],
            result: { ok: false, code: 'NOT_FOUND', message: 'Memory not found' },
          };
        }
        return { effects: [], result: { ok: true, value: { ...found } } };
      }
      if (op === 'memory.update') {
        const filename = String(args.filename ?? '');
        const found = bot.memories.find((m) => m.filename === filename);
        if (!found) {
          return {
            effects: [],
            result: { ok: false, code: 'NOT_FOUND', message: 'Memory not found' },
          };
        }
        if (
          typeof args.expectedUpdatedAt === 'string' &&
          args.expectedUpdatedAt !== found.updatedAt
        ) {
          return {
            effects: [],
            result: {
              ok: false,
              code: 'PRECONDITION_FAILED',
              message: 'Memory changed; refresh before retrying',
            },
          };
        }
        found.title = String(args.title ?? found.title).trim() || found.title;
        found.body = String(args.body ?? found.body);
        found.updatedAt = new Date().toISOString();
        return { effects: [], result: { ok: true, value: { ...found } } };
      }
      if (op === 'memory.delete') {
        const filename = String(args.filename ?? '');
        const idx = bot.memories.findIndex((m) => m.filename === filename);
        if (idx < 0) {
          return {
            effects: [],
            result: { ok: false, code: 'NOT_FOUND', message: 'Memory not found' },
          };
        }
        bot.memories.splice(idx, 1);
        return { effects: [], result: { ok: true, value: null } };
      }
      if (op === 'lifecycle.run') {
        const action = String(args.action ?? '');
        if (action === 'delete') {
          if (scenario === 'legacy' && String(args.confirmName ?? '').trim() !== bot.name.trim()) {
            return {
              effects: [],
              result: {
                ok: false,
                code: 'INVALID_PARAMS',
                message: 'Confirmation name does not match buddy name',
              },
            };
          }
          if ('keepLocalProject' in args && typeof args.keepLocalProject !== 'boolean') {
            return {
              effects: [],
              result: {
                ok: false,
                code: 'INVALID_PARAMS',
                message: 'Invalid delete option',
              },
            };
          }
          const keepLocalProject = scenario !== 'legacy' && args.keepLocalProject === true;
          const deletedSessionIds = Array.from(
            new Set([
              ...(bot.canonicalSessionId ? [bot.canonicalSessionId] : []),
              ...bot.sessions.map((s) => s.id),
            ]),
          );
          bots = bots.filter((entry) => entry.id !== bot.id);
          onBotDeleted?.(deviceId, bot.id, deletedSessionIds, { keepLocalProject, botName: bot.name });
          onChanged(deviceId);
          return {
            effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }],
            result: {
              ok: true,
              value: {
                botId: bot.id,
                action: 'delete',
                status: 'deleted',
                affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
              },
            },
          };
        }
        if (action === 'restart' || action === 'resume') {
          bot.status = 'active';
          bot.currentVersion += 1;
          onChanged(deviceId);
          return {
            effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }],
            result: {
              ok: true,
              value: {
                botId: bot.id,
                action,
                status: 'active',
                affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
              },
            },
          };
        }
      }
      return {
        effects: [],
        result: { ok: false, code: 'UNSUPPORTED_CAPABILITY', message: 'Unsupported operation' },
      };
    }

    const grant = grants.get(request.actionId);
    if (!grant) {
      throw Object.assign(new Error('[PRECONDITION_FAILED] Refresh buddy settings before retrying'), {
        code: 'PRECONDITION_FAILED',
      });
    }
    grants.delete(request.actionId);
    const bot = onDevice(deviceId).find((b) => b.id === grant.botId);
    if (!bot) {
      throw Object.assign(new Error('[NOT_FOUND] Buddy unavailable'), { code: 'NOT_FOUND' });
    }
    const input = request.input ?? {};
    if (grant.op === 'permissions') {
      const nextPerm = String(input.permissions ?? '');
      if (nextPerm !== 'ask' && nextPerm !== 'auto' && nextPerm !== 'trusted') {
        throw Object.assign(new Error('[INVALID_PARAMS] Invalid permissions'), {
          code: 'INVALID_PARAMS',
        });
      }
      bot.permissions = nextPerm;
      bot.currentVersion += 1;
      onChanged(deviceId);
      return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }] };
    }
    if (grant.op === 'profile') {
      const err = applyProfilePatch(bot, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.identity !== undefined ? { identitySource: input.identity } : {}),
      });
      if (err === 'ALREADY_EXISTS') {
        throw Object.assign(new Error('[ALREADY_EXISTS] A buddy with this name already exists'), {
          code: 'ALREADY_EXISTS',
        });
      }
      onChanged(deviceId);
      return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }] };
    }
    if (grant.op === 'memory') {
      applyProfilePatch(bot, {
        ...(input.userContext !== undefined ? { userContextSource: input.userContext } : {}),
        ...(typeof input.memory === 'boolean' ? { capabilities: { memory: input.memory } } : {}),
      });
      onChanged(deviceId);
      return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }] };
    }
    if (grant.op === 'models') {
      if (input.followsDefault === true) {
        bot.followsDefaultModel = true;
        bot.modelRoute = null;
      } else if (typeof input.modelChain === 'string') {
        const parsed = JSON.parse(input.modelChain) as unknown[];
        const route = Array.isArray(parsed) ? normalizeCompanionModelRoute(parsed[0]) : null;
        if (route) {
          bot.followsDefaultModel = false;
          bot.modelRoute = route;
        }
      }
      bot.currentVersion += 1;
      onChanged(deviceId);
      return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }] };
    }
    if (grant.op === 'restart' || grant.op === 'resume') {
      bot.status = 'active';
      bot.currentVersion += 1;
      onChanged(deviceId);
      return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }] };
    }
    if (grant.op === 'delete') {
      if (scenario === 'legacy') {
        if ('keepLocalProject' in input) {
          throw Object.assign(new Error('[INVALID_PARAMS] Unknown buddy field'), {
            code: 'INVALID_PARAMS',
          });
        }
        if (String(input.confirmName ?? '').trim() !== bot.name.trim()) {
          throw Object.assign(new Error('[INVALID_PARAMS] Confirmation name does not match buddy name'), {
            code: 'INVALID_PARAMS',
          });
        }
      } else if ('keepLocalProject' in input && typeof input.keepLocalProject !== 'boolean') {
        throw Object.assign(new Error('[INVALID_PARAMS] Invalid delete option'), {
          code: 'INVALID_PARAMS',
        });
      }
      const keepLocalProject = scenario !== 'legacy' && input.keepLocalProject === true;
      const deletedSessionIds = Array.from(
        new Set([
          ...(bot.canonicalSessionId ? [bot.canonicalSessionId] : []),
          ...bot.sessions.map((s) => s.id),
        ]),
      );
      bots = bots.filter((entry) => entry.id !== bot.id);
      onBotDeleted?.(deviceId, bot.id, deletedSessionIds, {
        keepLocalProject,
        retainHistory: scenario === 'legacy',
        botName: bot.name,
      });
      onChanged(deviceId);
      return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_COLLECTION_ID }] };
    }
    if (grant.op === 'mem-entry' && grant.filename) {
      const mem = bot.memories.find((m) => m.filename === grant.filename);
      if (mem) {
        if (typeof input.title === 'string') mem.title = input.title;
        if (typeof input.body === 'string') mem.body = input.body;
        mem.updatedAt = new Date().toISOString();
      }
      return { effects: [] };
    }
    if (grant.op === 'mem-remove' && grant.filename) {
      bot.memories = bot.memories.filter((m) => m.filename !== grant.filename);
      return { effects: [] };
    }
    return { effects: [] };
  };

  const handleList = (
    deviceId: string,
    request: RemoteCollectionListRequest,
  ): RemoteCollectionListResponse => {
    if (!supports(deviceId) || request.collectionId !== TEAMMATES_COLLECTION_ID) {
      return {
        collectionId: TEAMMATES_COLLECTION_ID,
        revision: 'empty',
        items: [],
      };
    }
    const items: RemoteCollectionItem[] = onDevice(deviceId)
      .filter((bot) => bot.status !== 'archived' && bot.status !== 'deleting')
      .map((bot, index) => ({
        ref: {
          collectionId: TEAMMATES_COLLECTION_ID,
          kind: 'bot',
          id: bot.id,
        },
        display: {
          title: bot.name,
          subtitle: bot.description,
          lastReplyAt: bot.lastReplyAt,
          ...(bot.pinnedAt ? { pinnedAt: bot.pinnedAt } : {}),
          ...(scenario === 'legacy' ? {} : { lastReadAt: bot.lastReadAt ?? 0 }),
          timestamp: bot.createdAt ?? now - (index + 1) * HOUR,
          avatar: {
            kind: bot.avatar.startsWith('cindy://avatar/')
              ? 'asset'
              : bot.avatar.startsWith('cindy-media://')
                ? 'media'
                : 'text',
            value: bot.avatar,
            fallbackText: Array.from(bot.name.trim())[0] ?? 'B',
            color: bot.avatarColor,
          },
          status: {
            label:
              bot.status === 'paused'
                ? 'Paused'
                : bot.status === 'error'
                  ? 'Needs attention'
                  : 'Available',
            tone:
              bot.status === 'error'
                ? 'critical'
                : bot.status === 'paused'
                  ? 'neutral'
                  : 'positive',
          },
        },
        links: bot.canonicalSessionId
          ? [
              {
                rel: 'conversation',
                target: { kind: 'session', sessionId: bot.canonicalSessionId },
              },
            ]
          : [],
        revision: `${bot.currentVersion}:${bot.status}:${bot.canonicalSessionId}:${bot.lastReplyAt ?? 0}`,
      }));
    return {
      collectionId: TEAMMATES_COLLECTION_ID,
      revision: items.map((item) => item.revision).join('|'),
      items,
    };
  };

  return {
    recordReply(deviceId: string, sessionId: string, at: number) {
      const bot = onDevice(deviceId).find((row) => row.canonicalSessionId === sessionId);
      if (!bot || !sessionId || (bot.lastReplyAt ?? 0) >= at) return;
      bot.lastReplyAt = at;
      onChanged(deviceId);
    },
    listRawBots,
    listBuddyProfiles,
    handleManifest,
    handleList,
    handleGet,
    handleInvoke,
  };
}
