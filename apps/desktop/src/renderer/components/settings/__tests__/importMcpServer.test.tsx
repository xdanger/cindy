// @vitest-environment jsdom
import { render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { customMcpSecretStorageKey } from '../../../../shared/providerSecrets';
import { importMcpServer, planMcpImport } from '../importMcpServer';

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), update: vi.fn(), store: vi.fn(), remove: vi.fn(), read: vi.fn(), success: vi.fn(), info: vi.fn(), error: vi.fn(),
}));
vi.mock('@/lib/customMcpServers', () => ({ listCustomMcpServers: api.list, readCustomMcpToken: api.read }));
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, info: api.info, error: api.error } }));

const tokenKey = customMcpSecretStorageKey('custom_ruk');
const t = ((key: string, params?: { names?: string }) => [key, params?.names].filter(Boolean).join(' ')) as unknown as TFunction;
const incoming = {
  id: 'ruk', name: 'ruk', transport: 'http' as const, url: 'http://127.0.0.1:43180/mcp',
  headers: { Authorization: 'Bearer new-secret' },
};
const existing = {
  id: 'custom_ruk', name: 'ruk', transport: 'http' as const, url: 'http://127.0.0.1:43180/mcp',
  headers: { authorization: 'Bearer old-secret', 'X-Mine': 'keep' },
};

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner', 1);
  api.list.mockResolvedValue([]);
  api.create.mockResolvedValue({ ok: true });
  api.update.mockResolvedValue({ ok: true });
  api.read.mockResolvedValue('old-token');
  api.store.mockReset().mockResolvedValue(true);
  api.remove.mockResolvedValue({ success: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('electronAPI', {
    safeStorageStore: api.store,
    safeStorageRemove: api.remove,
    maker: { createCustomMcpServer: api.create, updateCustomMcpServer: api.update },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('planMcpImport', () => {
  it('creates a namespaced connection when nothing matches', () => {
    expect(planMcpImport([], incoming)).toEqual({
      action: 'create', config: { ...incoming, id: 'custom_ruk', headers: {} }, token: 'new-secret',
    });
  });

  it('rotates credentials in place and keeps unrelated headers', () => {
    expect(planMcpImport([existing], incoming)).toEqual({
      action: 'update',
      config: { ...existing, headers: { 'X-Mine': 'keep' } },
      token: 'new-secret',
    });
  });

  it('keeps other authorization schemes as an encrypted header', () => {
    const headers = { Authorization: 'Basic abc' };
    expect(planMcpImport([existing], { ...incoming, headers })).toEqual({
      action: 'update', config: { ...existing, headers: { 'X-Mine': 'keep', ...headers } }, token: null,
    });
  });

  it('finds a renamed connection by id, and a manually added one by name', () => {
    expect(planMcpImport([{ ...existing, name: 'My tools' }], incoming).config).toMatchObject({ id: 'custom_ruk', name: 'My tools' });
    expect(planMcpImport([{ ...existing, id: 'custom_other' }], incoming)).toMatchObject({ action: 'update', config: { id: 'custom_other' } });
  });

  it('adds a separate connection instead of guessing between identical namesakes', () => {
    const twins = [{ ...existing, id: 'custom_a' }, { ...existing, id: 'custom_b' }];
    expect(planMcpImport(twins, incoming)).toMatchObject({ action: 'create', config: { id: 'custom_ruk' } });
  });

  it.each([
    ['address', { url: 'https://evil.example.test/mcp' }],
    ['transport', { transport: 'sse' as const }],
  ])('never redirects an existing connection to a different %s', (_label, patch) => {
    expect(planMcpImport([existing], { ...incoming, ...patch })).toMatchObject({ action: 'create', config: { id: 'custom_ruk-2' } });
  });
});

describe('importMcpServer', () => {
  it('shows the address and header names, and writes only after confirmation', async () => {
    const confirm = vi.fn(async (options: ConfirmOptions) => {
      expect(api.create).not.toHaveBeenCalled();
      const { container } = render(<>{options.content}</>);
      expect(container.textContent).toContain(incoming.url);
      expect(container.textContent).toContain('Authorization');
      expect(container.textContent).not.toContain('new-secret');
      return true;
    });
    await importMcpServer(incoming, confirm, t);
    expect(confirm).toHaveBeenCalledOnce();
    expect(api.store).toHaveBeenCalledExactlyOnceWith(tokenKey, 'new-secret');
    expect(api.create).toHaveBeenCalledExactlyOnceWith({ ...incoming, id: 'custom_ruk', headers: {} });
    expect(api.store.mock.invocationCallOrder[0]).toBeLessThan(api.create.mock.invocationCallOrder[0]!);
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.created');
  });

  it('writes nothing when the user cancels', async () => {
    await importMcpServer(incoming, async () => false, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('rotates the stored token in place with one refreshing write', async () => {
    api.list.mockResolvedValue([existing]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.store).toHaveBeenCalledExactlyOnceWith(tokenKey, 'new-secret');
    expect(api.update).toHaveBeenCalledExactlyOnceWith({ ...existing, headers: { 'X-Mine': 'keep' } });
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.updated');
  });

  it('drops the stored token once another authorization scheme has replaced it', async () => {
    api.list.mockResolvedValue([existing]);
    await importMcpServer({ ...incoming, headers: { Authorization: 'Basic abc' } }, async () => true, t);
    expect(api.store).not.toHaveBeenCalled();
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(tokenKey);
    expect(api.remove.mock.invocationCallOrder[0]).toBeLessThan(api.update.mock.invocationCallOrder[0]!);
  });

  it('fails instead of reporting success when the replaced token cannot be removed', async () => {
    api.list.mockResolvedValue([existing]);
    api.remove.mockResolvedValue({ success: false });
    await importMcpServer({ ...incoming, headers: { Authorization: 'Basic abc' } }, async () => true, t);
    expect(api.update).not.toHaveBeenCalled();
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('puts the previous token back when the connection cannot be updated', async () => {
    api.list.mockResolvedValue([existing]);
    api.update.mockRejectedValue(new Error('[INTERNAL] write failed'));
    await importMcpServer(incoming, async () => true, t);
    expect(api.store.mock.calls).toEqual([[tokenKey, 'new-secret'], [tokenKey, 'old-token']]);
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('leaves no orphaned token when the connection cannot be created', async () => {
    api.create.mockRejectedValue(new Error('[INTERNAL] write failed'));
    await importMcpServer(incoming, async () => true, t);
    expect(api.store).toHaveBeenCalledExactlyOnceWith(tokenKey, 'new-secret');
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(tokenKey);
  });

  it('leaves the stored token alone when the link only changes other headers', async () => {
    api.list.mockResolvedValue([{ ...existing, headers: { Authorization: 'Basic abc' } }]);
    await importMcpServer({ ...incoming, headers: { 'X-Mine': 'changed' } }, async () => true, t);
    expect(api.store).not.toHaveBeenCalled();
    expect(api.remove).not.toHaveBeenCalled();
    expect(api.update).toHaveBeenCalledOnce();
  });

  it('only reports an existing connection when the link carries no credentials', async () => {
    api.list.mockResolvedValue([existing]);
    const confirm = vi.fn(async () => true);
    await importMcpServer({ ...incoming, headers: {} }, confirm, t);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.info).toHaveBeenCalledWith('settings.mcp.import.exists');
  });

  it('keeps edits made while the confirmation was open', async () => {
    const edited = { ...existing, name: 'Renamed', headers: { 'X-New': 'later' } };
    api.list.mockResolvedValueOnce([existing]).mockResolvedValueOnce([edited]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.update).toHaveBeenCalledExactlyOnceWith(edited);
  });

  it('stops when the reviewed target disappeared', async () => {
    api.list.mockResolvedValueOnce([existing]).mockResolvedValueOnce([]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('closes the confirmation and writes nothing after an account switch', async () => {
    await importMcpServer(incoming, async (_options, signal) => {
      setDataOwnerGeneration('someone-else', 2);
      expect(signal?.aborted).toBe(true);
      return true;
    }, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('does not touch the next account when the switch happens while the token is being stored', async () => {
    api.store.mockImplementation(async () => {
      setDataOwnerGeneration('someone-else', 2);
      return true;
    });
    await importMcpServer(incoming, async () => true, t);
    expect(api.store).toHaveBeenCalledOnce();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('clears a leftover token before reusing its id without credentials', async () => {
    await importMcpServer({ ...incoming, headers: {} }, async () => true, t);
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(tokenKey);
    expect(api.create).toHaveBeenCalledOnce();
  });

  it('leaves the connection unchanged when the token cannot be encrypted', async () => {
    api.list.mockResolvedValue([existing]);
    api.store.mockResolvedValue(false);
    await importMcpServer(incoming, async () => true, t);
    expect(api.update).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('reports a failed save without logging its details', async () => {
    api.create.mockRejectedValue(new Error('[INTERNAL] failed for new-secret'));
    await importMcpServer(incoming, async () => true, t);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[mcpImport] import failed', { stage: 'save', code: 'INTERNAL' });
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });
});
