import { AGENT_NET_DEVICE_NAME_MAX_LENGTH } from '@cindy/device-link';
import type { PortableAgentNetClient } from '@cindy/agent-net/portable';
import { DIRECTORY_FETCH_TIMEOUT_MS } from './constants';
import type { ControllerContext } from './types';

function createSessionMutationGuards(
  ctx: ControllerContext,
  assertExternalCurrent?: () => void,
) {
  const startGen = ctx.startGeneration;
  const startRegion = ctx.auth.getRegion();
  const startUserId = ctx.auth.getUserId();
  const assertAccountCurrent = () => {
    assertExternalCurrent?.();
    if (ctx.auth.getRegion() !== startRegion || ctx.auth.getUserId() !== startUserId) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
  };
  const assertCurrent = () => {
    assertAccountCurrent();
    if (ctx.startGeneration !== startGen) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
  };
  return { startGen, startRegion, startUserId, assertAccountCurrent, assertCurrent };
}

async function resolveAgentNetApiForMutation(
  ctx: ControllerContext,
  guards: ReturnType<typeof createSessionMutationGuards>,
): Promise<PortableAgentNetClient> {
  if (ctx.agentNetApi) {
    return ctx.agentNetApi;
  }
  if (ctx.agentNetRefused || !guards.startUserId) {
    throw Object.assign(new Error('Agent-Net is unavailable'), { code: 'AGENT_NET_UNAVAILABLE' });
  }
  try {
    const member = await ctx.ensureAgentNetMemberSingleFlight(
      guards.startRegion,
      guards.startUserId,
      guards.startGen,
    );
    guards.assertCurrent();
    return member.api;
  } catch (error) {
    guards.assertCurrent();
    throw Object.assign(new Error('Agent-Net is unavailable'), {
      code: 'AGENT_NET_UNAVAILABLE',
      cause: error,
    });
  }
}

function applyCachedDeviceRename(ctx: ControllerContext, id: string, nextName: string): void {
  ctx.recentDeviceRenames.set(id, { name: nextName, epoch: ++ctx.deviceRenameEpoch });
  if (ctx.lastDirectorySnapshot) {
    for (const runner of ctx.lastDirectorySnapshot.runners) {
      if (runner.deviceId === id) {
        runner.name = nextName;
      }
    }
  }
  const existingPresence = ctx.presenceById.get(id);
  if (existingPresence) {
    ctx.presenceById.set(id, {
      snap: { ...existingPresence.snap, deviceName: nextName },
      epoch: ++ctx.presenceEpoch,
    });
  }
}

function isExplicitNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown };
  return err.status === 404 && err.code === 'NOT_FOUND';
}

function isDefinitiveClientRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

export async function renameControllerDevice(
  ctx: ControllerContext,
  deviceId: string,
  name: string,
  assertExternalCurrent?: () => void,
): Promise<{ deviceId: string; name: string }> {
  const id = deviceId.trim();
  if (!id) throw Object.assign(new Error('deviceId is required'), { code: 'INVALID_PARAMS' });
  const trimmed = name.trim();
  if (!trimmed) {
    throw Object.assign(new Error('Device name is required'), { code: 'DEVICE_NAME_REQUIRED' });
  }
  if (trimmed.length > AGENT_NET_DEVICE_NAME_MAX_LENGTH) {
    throw Object.assign(
      new Error(`Device name must be ${AGENT_NET_DEVICE_NAME_MAX_LENGTH} characters or fewer`),
      { code: 'DEVICE_NAME_TOO_LONG' },
    );
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw Object.assign(new Error('Device name cannot contain control characters'), {
      code: 'DEVICE_NAME_INVALID',
    });
  }

  const guards = createSessionMutationGuards(ctx, assertExternalCurrent);
  guards.assertCurrent();
  const api = ctx.agentNetApi ?? (await resolveAgentNetApiForMutation(ctx, guards));

  let v2Updated = false;
  const directory = await api.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS));
  guards.assertCurrent();
  if (directory.some((entry) => entry.certificate.deviceId === id)) {
    try {
      await api.request('PATCH', `/devices/${encodeURIComponent(id)}`, { name: trimmed });
      guards.assertAccountCurrent();
      v2Updated = true;
    } catch (error) {
      guards.assertAccountCurrent();
      if (!isDefinitiveClientRejection(error)) {
        throw Object.assign(new Error('Agent-Net rename outcome uncertain'), {
          code: 'RENAME_UNCERTAIN',
          cause: error,
        });
      }
      throw error;
    }
  }

  let resolvedName = trimmed;
  try {
    const result = await ctx.officialFetch<{ deviceId?: string; name?: string }>(
      'device-link',
      `/api/device-link/devices/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: { name: trimmed },
        assertCurrent: v2Updated ? guards.assertAccountCurrent : guards.assertCurrent,
      },
    );
    guards.assertAccountCurrent();
    if (typeof result?.name === 'string' && result.name.trim()) {
      resolvedName = result.name.trim();
    }
  } catch (error) {
    guards.assertAccountCurrent();
    if (v2Updated && isExplicitNotFound(error)) {
      resolvedName = trimmed;
    } else if (v2Updated) {
      ctx.partialV2Renames.set(id, { name: trimmed, epoch: ++ctx.partialV2RenameEpoch });
      applyCachedDeviceRename(ctx, id, trimmed);
      throw Object.assign(new Error('Device renamed on Agent-Net, but Device Link sync failed'), {
        code: 'RENAME_PARTIAL',
        appliedName: trimmed,
        cause: error,
      });
    } else if (
      error &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === 'SESSION_CHANGED'
    ) {
      throw error;
    } else if (!isDefinitiveClientRejection(error)) {
      throw Object.assign(new Error('Device Link rename outcome uncertain'), {
        code: 'RENAME_UNCERTAIN',
        cause: error,
      });
    } else {
      throw error;
    }
  }

  guards.assertAccountCurrent();
  ctx.partialV2Renames.delete(id);
  applyCachedDeviceRename(ctx, id, resolvedName);
  return { deviceId: id, name: resolvedName };
}

export async function deleteControllerDevice(
  ctx: ControllerContext,
  deviceId: string,
  assertExternalCurrent?: () => void,
): Promise<{ deviceId: string; deleted: boolean }> {
  const id = deviceId.trim();
  if (!id) throw Object.assign(new Error('deviceId is required'), { code: 'INVALID_PARAMS' });
  const guards = createSessionMutationGuards(ctx, assertExternalCurrent);
  guards.assertCurrent();
  const agentNet = ctx.agentNetApi ?? (await resolveAgentNetApiForMutation(ctx, guards));
  const directory = await agentNet.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS));
  guards.assertCurrent();
  const member = directory.find((entry) => entry.certificate.deviceId === id);
  if (member?.online) {
    throw Object.assign(new Error('Device is online'), { code: 'DEVICE_ONLINE' });
  }
  let deleteEncryptedMember = Boolean(member);
  const deleteAgentNetMember = async (): Promise<{ deviceId?: string; deleted?: boolean } | null> => {
    const removed = (await agentNet.request('DELETE', `/devices/${encodeURIComponent(id)}`)) as {
      deviceId?: string;
      deleted?: boolean;
    } | null;
    guards.assertAccountCurrent();
    return removed;
  };

  let result: { deviceId?: string; deleted?: boolean } | null;
  try {
    result = await ctx.officialFetch<{ deviceId?: string; deleted?: boolean }>(
      'device-link',
      `/api/device-link/devices/${encodeURIComponent(id)}`,
      { method: 'DELETE', assertCurrent: guards.assertCurrent },
    );
    guards.assertAccountCurrent();
  } catch (error) {
    guards.assertAccountCurrent();
    const status =
      error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
    if (status === 409) {
      throw Object.assign(new Error('Device is online'), { code: 'DEVICE_ONLINE', cause: error });
    }
    if (!isExplicitNotFound(error)) throw error;
    result = deleteEncryptedMember ? await deleteAgentNetMember() : { deviceId: id, deleted: true };
    deleteEncryptedMember = false;
  }
  const deleted = result?.deleted === true && (result.deviceId ?? id) === id;
  if (!deleted) return { deviceId: id, deleted: false };
  if (deleteEncryptedMember) {
    try {
      await deleteAgentNetMember();
    } catch (error) {
      throw Object.assign(new Error('Device removed from Device Link, but Agent-Net removal failed'), {
        code: 'DELETE_PARTIAL',
        cause: error,
      });
    }
  }

  ctx.recentDeviceDeletes.set(id, ++ctx.deviceDeleteEpoch);
  ctx.partialV2Renames.delete(id);
  ctx.recentDeviceRenames.delete(id);
  ctx.presenceById.delete(id);
  ctx.knownAgentNetPeers.delete(id);
  if (ctx.lastDirectorySnapshot) {
    ctx.lastDirectorySnapshot.runners = ctx.lastDirectorySnapshot.runners.filter(
      (runner) => runner.deviceId !== id,
    );
  }
  await ctx.closeDevice(id);
  return { deviceId: id, deleted: true };
}
