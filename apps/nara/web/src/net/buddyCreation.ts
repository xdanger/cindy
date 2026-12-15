import {
  BOT_GROUP_REMOTE_COLLECTION_ID as GROUPS,
  BOT_GROUP_REMOTE_RESOURCE_KIND as GROUP,
} from '@cindy/maker-shared/botGroupChat';
import { serializeModelRoutes, type CompanionModelRoute } from '@cindy/maker-shared/model-route';
import type { RemoteActionInvokeResponse } from '@cindy/device-link';
import { api } from '../api';
import type { BuddyProfile } from '../types';
import { buildBotGroupClientDescriptor } from './botGroups';
import {
  BuddySettingsError,
  parseBuddySettingsError,
  readBuddyCreateForm,
  TEAMMATES_COLLECTION_ID as BUDDIES,
  type BuddySettingsTransport,
} from './buddySettings';

export type CreationKind = 'buddy' | 'group';
export type CreationTarget = { deviceId: string; buddy: boolean; group: boolean };
export type BuddyForm = Awaited<ReturnType<typeof readBuddyCreateForm>>;
export function memberId(buddy: BuddyProfile, deviceId: string) {
  return (
    buddy.memberKeys?.find((key) => key.executorId === deviceId)?.botId ??
    (buddy.executorId === deviceId ? buddy.botId : null)
  );
}
export function duplicateBuddy(buddies: BuddyProfile[], deviceId: string, name: string) {
  const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
  return buddies.some((b) => memberId(b, deviceId) && normalize(b.name) === normalize(name));
}

export async function creationTarget(
  deviceId: string,
  locale: string,
  transport: BuddySettingsTransport = api,
): Promise<CreationTarget> {
  const client = buildBotGroupClientDescriptor(locale);
  const manifest = await transport.remoteResourceManifest(deviceId, {
    client: {
      ...client,
      primitives: [...new Set([...client.primitives, 'form', 'action', 'status'])],
    },
  });
  const supports = (id: string, kind: string, actionId: string) =>
    !!manifest?.collections.some(
      (c) =>
        c.id === id &&
        c.resourceKind === kind &&
        c.actions?.some((a) => a.id === actionId && !a.disabled),
    );
  return {
    deviceId,
    buddy: supports(BUDDIES, 'bot', 'open-create'),
    group: supports(GROUPS, GROUP, 'create'),
  };
}
function receipt(response: RemoteActionInvokeResponse | null, collectionId: string, kind: string) {
  for (const effect of response?.effects ?? []) {
    if (effect.kind !== 'navigate' || effect.target.kind !== 'resource') continue;
    const ref = effect.target.ref;
    if (ref.collectionId === collectionId && ref.kind === kind && ref.id && ref.id !== 'create')
      return ref.id;
  }
  throw new BuddySettingsError('UNCONFIRMED', 'Missing creation receipt');
}

export async function createBuddy(
  deviceId: string,
  locale: string,
  form: BuddyForm,
  input: {
    name: string;
    avatarImageBase64: string;
    requestId: string;
    model?: CompanionModelRoute;
  },
  transport: BuddySettingsTransport = api,
) {
  const { model, ...values } = input;
  values.name = values.name.trim();
  if (
    !values.name ||
    values.name.length > 200 ||
    !values.avatarImageBase64 ||
    values.avatarImageBase64.length > 55000 ||
    !/^[\w-]{16,80}$/.test(values.requestId)
  )
    throw new BuddySettingsError('INVALID_PARAMS', 'Invalid buddy');
  const submit = async (current: BuddyForm) => {
    if (current.needsModel && !model)
      throw new BuddySettingsError('MODEL_REQUIRED', 'Model route unavailable');
    return receipt(
      await transport.remoteResourceInvoke(deviceId, {
        client: current.client,
        collectionId: BUDDIES,
        resourceRef: current.ref,
        actionId: current.actionId,
        input: { ...values, ...(model ? { modelChain: serializeModelRoutes([model]) } : {}) },
      }),
      BUDDIES,
      'bot',
    );
  };
  try {
    return await submit(form);
  } catch (e) {
    if (parseBuddySettingsError(e).code !== 'PRECONDITION_FAILED') throw e;
    return submit(await readBuddyCreateForm(deviceId, locale, transport));
  }
}
export async function createGroup(
  deviceId: string,
  locale: string,
  name: string,
  botIds: string[],
  transport: BuddySettingsTransport = api,
) {
  name = name.trim();
  if (
    !name ||
    name.length > 40 ||
    !botIds.length ||
    botIds.length > 6 ||
    new Set(botIds).size !== botIds.length ||
    botIds.some((id) => !id.trim())
  )
    throw new BuddySettingsError('INVALID_PARAMS', 'Invalid group');
  const result = await transport.remoteResourceInvoke(deviceId, {
    client: buildBotGroupClientDescriptor(locale),
    collectionId: GROUPS,
    actionId: 'create',
    input: { name, botIds },
  });
  return receipt(result, GROUPS, GROUP);
}
export async function invitationStage(
  deviceId: string,
  id: string,
  locale: string,
  transport: BuddySettingsTransport = api,
) {
  const client = buildBotGroupClientDescriptor(locale);
  const resource = await transport.remoteResourceGet(deviceId, {
    client: { ...client, primitives: ['status', 'session-link'] },
    ref: { collectionId: BUDDIES, kind: 'bot', id },
  });
  const data = resource?.blocks?.find((b) => b.id === 'invitation')?.data as
    { stage?: string } | undefined;
  if (data?.stage === 'failed') return 'failed';
  if (data?.stage && data.stage !== 'ready') return 'preparing';
  if (resource?.links.some((l) => l.rel === 'conversation' && l.target.kind === 'session'))
    return 'ready';
  return null;
}
