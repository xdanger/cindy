import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { createDemoBuddySettings } from '../dev/demoBuddySettings';
import { createDemoBotGroups } from '../dev/demoBotGroups';
import {
  duplicateBuddy,
  creationTarget,
  createBuddy,
  createGroup,
  invitationStage,
} from './buddyCreation';
import {
  readBuddyCreateForm,
  retryBuddyInvitation,
  type BuddySettingsTransport,
} from './buddySettings';
import type { BuddyProfile } from '../types';

const device = 'runner-studio';
const locale = 'zh-CN';
const input = { name: 'Nara', avatarImageBase64: 'abc', requestId: 'abc-def-0123456789' };

function setup(scenario: 'default' | 'legacy' = 'default') {
  const conversation = vi.fn();
  const bots = createDemoBuddySettings(scenario, Date.now(), vi.fn(), undefined, conversation);
  const groups = createDemoBotGroups(scenario, vi.fn(), bots.listRawBots);
  const transport: BuddySettingsTransport = {
    remoteResourceManifest: async (id) => {
      const manifest = bots.handleManifest(id);
      return { ...manifest, collections: [...manifest.collections, groups.collectionDescriptor] };
    },
    remoteResourceGet: async (id, req) => bots.handleGet(id, req),
    remoteResourceInvoke: async (id, req) =>
      req.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID
        ? groups.handleInvoke(id, req)
        : bots.handleInvoke(id, req),
  };
  return { transport, conversation, groups, bots };
}
afterEach(() => {
  vi.useRealTimers();
});
describe('remote creation', () => {
  it('advances demo reply time only for a reply to the main conversation on its own device', () => {
    const { bots } = setup();
    const before = bots.listRawBots(device);
    const at = Date.now();
    const session = 'sess-buddy-clara-main';
    bots.recordReply(device, 'ordinary-task', at);
    bots.recordReply('runner-linux', session, at);
    expect(bots.listRawBots(device)).toEqual(before);
    bots.recordReply(device, session, at);
    expect(bots.listRawBots(device).find((row) => row.id === 'bot-clara')?.lastReplyAt).toBe(at);
  });

  it('requires enabled actions and a form issued for the create resource', async () => {
    const { transport } = setup();
    expect(await creationTarget(device, locale, transport)).toEqual({
      deviceId: device,
      buddy: true,
      group: true,
    });
    expect((await creationTarget(device, locale, setup('legacy').transport)).buddy).toBe(false);
    const get = transport.remoteResourceGet;
    transport.remoteResourceGet = async (id, req) => {
      const resource = (await get(id, req))!;
      return { ...resource, ref: { ...resource.ref, id: 'other' } };
    };
    await expect(readBuddyCreateForm(device, locale, transport)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
  });
  it('refreshes a spent form once, keeping the same request id and a single result', async () => {
    vi.useFakeTimers();
    const { transport, conversation, bots } = setup();
    const get = vi.spyOn(transport, 'remoteResourceGet');
    const form = await readBuddyCreateForm(device, locale, transport);
    const id = await createBuddy(device, locale, form, input, transport);
    expect(await createBuddy(device, locale, form, input, transport)).toBe(id);
    expect(get).toHaveBeenCalledTimes(2);
    expect(bots.listRawBots(device).filter((row) => row.id === id)).toHaveLength(1);
    expect(await invitationStage(device, id, locale, transport)).toBe('preparing');
    await vi.advanceTimersByTimeAsync(3000);
    expect(conversation).toHaveBeenCalledOnce();
    expect(await invitationStage(device, id, locale, transport)).toBe('ready');
  });
  it('retries a failed invitation through settings without creating another buddy', async () => {
    vi.useFakeTimers();
    const { transport, conversation, bots } = setup();
    const id = await createBuddy(
      device,
      locale,
      await readBuddyCreateForm(device, locale, transport),
      { ...input, name: 'demo-fail' },
      transport,
    );
    await vi.advanceTimersByTimeAsync(3000);
    const session = () => bots.listRawBots(device).find((bot) => bot.id === id)?.canonicalSessionId;
    const existing = session();
    expect(existing).toBeTruthy();
    expect(conversation).toHaveBeenCalledWith(device, id, existing, 'demo-fail', false);
    expect(await invitationStage(device, id, locale, transport)).toBe('failed');
    await retryBuddyInvitation(device, id, locale, transport);
    expect(session()).toBe(existing);
    expect(await invitationStage(device, id, locale, transport)).toBe('preparing');
    await vi.advanceTimersByTimeAsync(3000);
    expect(conversation).toHaveBeenCalledTimes(2);
    expect(conversation).toHaveBeenLastCalledWith(device, id, existing, 'demo-fail', true);
    expect(await invitationStage(device, id, locale, transport)).toBe('ready');
  });
  it('rejects invalid portraits and asks for a model when no default is available', async () => {
    const { transport } = setup();
    const other = 'runner-linux';
    const form = await readBuddyCreateForm(other, locale, transport);
    const invoke = vi.spyOn(transport, 'remoteResourceInvoke');
    await expect(
      createBuddy(
        other,
        locale,
        form,
        { ...input, avatarImageBase64: 'a'.repeat(55001) },
        transport,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(createBuddy(other, locale, form, input, transport)).rejects.toMatchObject({
      code: 'MODEL_REQUIRED',
    });
    expect(invoke).not.toHaveBeenCalled();
  });
  it('checks normalized names on the selected device only', () => {
    const buddies = [{ name: 'Ｃlara', executorId: device, botId: 'b' }] as BuddyProfile[];
    expect(duplicateBuddy(buddies, device, ' clara ')).toBe(true);
    expect(duplicateBuddy(buddies, 'runner-linux', 'clara')).toBe(false);
  });
  it('creates a group with local members and refuses duplicate or out of range member lists', async () => {
    const { transport, groups } = setup();
    const invoke = vi.spyOn(transport, 'remoteResourceInvoke');
    for (const ids of [[], ['b', 'b'], Array.from({ length: 7 }, (_, i) => String(i))])
      await expect(createGroup(device, locale, 'Nara', ids, transport)).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });
    await expect(
      createGroup(device, locale, 'a'.repeat(41), ['b'], transport),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(invoke).not.toHaveBeenCalled();
    const id = await createGroup(device, locale, ' Nara ', ['bot-cindy', 'bot-clara'], transport);
    expect(
      groups
        .handleList(device, {
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
          client: invoke.mock.calls[0]![1].client,
        })
        .items.find((item) => item.ref.id === id)?.display.title,
    ).toBe('Nara');
  });
  it('does not replay an unconfirmed group creation', async () => {
    const { transport } = setup();
    const invoke = vi.spyOn(transport, 'remoteResourceInvoke').mockResolvedValue({ effects: [] });
    await expect(
      createGroup(device, locale, 'Nara', ['bot-clara'], transport),
    ).rejects.toMatchObject({ code: 'UNCONFIRMED' });
    expect(invoke).toHaveBeenCalledOnce();
  });
});
