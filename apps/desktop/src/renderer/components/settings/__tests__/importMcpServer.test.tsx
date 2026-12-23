// @vitest-environment jsdom
import { render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { customMcpSecretStorageKey } from '../../../../shared/providerSecrets';
import { importMcpServer, planMcpImport } from '../importMcpServer';

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), read: vi.fn(), refresh: vi.fn(), success: vi.fn(), info: vi.fn(), error: vi.fn(),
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
  api.read.mockResolvedValue(null);
  api.remove.mockResolvedValue({ success: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('electronAPI', {
    safeStorageRemove: api.remove,
    maker: { createCustomMcpServer: api.create, updateCustomMcpServer: api.update, refreshCustomMcpCodex: api.refresh },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('planMcpImport', () => {
  it('creates a namespaced connection when nothing matches', () => {
    expect(planMcpImport([], incoming)).toEqual({
      action: 'create', config: { ...incoming, id: 'custom_ruk' },
    });
  });

  it('rotates credentials in place and keeps unrelated headers', () => {
    expect(planMcpImport([existing], incoming)).toEqual({
      action: 'update',
      config: { ...existing, headers: { 'X-Mine': 'keep', Authorization: 'Bearer new-secret' } },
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
    expect(api.create).toHaveBeenCalledExactlyOnceWith({ ...incoming, id: 'custom_ruk' });
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.created');
  });

  it('writes nothing when the user cancels', async () => {
    await importMcpServer(incoming, async () => false, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('rotates credentials in place with a single write', async () => {
    api.list.mockResolvedValue([existing]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).toHaveBeenCalledExactlyOnceWith(
      { ...existing, headers: { 'X-Mine': 'keep', Authorization: 'Bearer new-secret' } },
    );
    expect(api.remove).not.toHaveBeenCalled();
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.updated');
  });

  it('drops a separately stored token only after the new authorization is saved', async () => {
    api.list.mockResolvedValue([existing]);
    api.read.mockResolvedValue('old-token');
    await importMcpServer(incoming, async () => true, t);
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(tokenKey);
    expect(api.update.mock.invocationCallOrder[0]).toBeLessThan(api.remove.mock.invocationCallOrder[0]!);
    expect(api.remove.mock.invocationCallOrder[0]).toBeLessThan(api.refresh.mock.invocationCallOrder[0]!);
  });

  it.each([
    ['replaced', 'old-token'],
    ['first added', null],
  ])('keeps a token %s elsewhere while the import is saving', async (_label, before) => {
    api.list.mockResolvedValue([existing]);
    api.read.mockResolvedValue(before);
    api.update.mockImplementation(async () => { api.read.mockResolvedValue('newer-token'); });
    await importMcpServer(incoming, async () => true, t);
    expect(api.update).toHaveBeenCalledOnce();
    expect(api.remove).not.toHaveBeenCalled();
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.updated');
  });

  it('does not refresh the next account when the switch happens during token cleanup', async () => {
    api.list.mockResolvedValue([existing]);
    api.read.mockResolvedValue('old-token');
    api.remove.mockImplementation(async () => {
      setDataOwnerGeneration('someone-else', 2);
      return { success: true };
    });
    await importMcpServer(incoming, async () => true, t);
    expect(api.refresh).not.toHaveBeenCalled();
    expect(api.success).not.toHaveBeenCalled();
  });

  it('still reports the saved update when the superseded token cannot be removed', async () => {
    api.list.mockResolvedValue([existing]);
    api.read.mockResolvedValue('old-token');
    api.remove.mockResolvedValue({ success: false });
    await importMcpServer(incoming, async () => true, t);
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.updated');
    expect(api.error).not.toHaveBeenCalled();
  });

  it('leaves stored credentials untouched when the connection cannot be updated', async () => {
    api.list.mockResolvedValue([existing]);
    api.read.mockResolvedValue('old-token');
    api.update.mockRejectedValue(new Error('[INTERNAL] write failed'));
    await importMcpServer(incoming, async () => true, t);
    expect(api.remove).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('leaves the stored token alone when the link only changes other headers', async () => {
    api.list.mockResolvedValue([{ ...existing, headers: { Authorization: 'Basic abc' } }]);
    api.read.mockResolvedValue('old-token');
    await importMcpServer({ ...incoming, headers: { 'X-Mine': 'changed' } }, async () => true, t);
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
    expect(api.update).toHaveBeenCalledExactlyOnceWith(
      { ...edited, headers: { 'X-New': 'later', Authorization: 'Bearer new-secret' } },
    );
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

  it('does not touch the next account when the switch happens during the save', async () => {
    api.list.mockResolvedValue([existing]);
    api.read.mockResolvedValue('next-account-token');
    api.update.mockImplementation(async () => { setDataOwnerGeneration('someone-else', 2); });
    await importMcpServer(incoming, async () => true, t);
    expect(api.remove).not.toHaveBeenCalled();
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('refuses to create a connection that would inherit a token it cannot remove', async () => {
    api.read.mockResolvedValue('leftover');
    api.remove.mockResolvedValue({ success: false });
    await importMcpServer({ ...incoming, headers: {} }, async () => true, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('clears any leftover token before a new connection can use it', async () => {
    await importMcpServer({ ...incoming, headers: {} }, async () => true, t);
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(tokenKey);
    expect(api.remove.mock.invocationCallOrder[0]).toBeLessThan(api.create.mock.invocationCallOrder[0]!);
  });

  it('still connects where this window has no token storage', async () => {
    api.remove.mockResolvedValue({ success: false });
    await importMcpServer({ ...incoming, headers: {} }, async () => true, t);
    await importMcpServer(incoming, async () => true, t);
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.error).not.toHaveBeenCalled();
  });

  it('reports a failed save without logging its details', async () => {
    api.create.mockRejectedValue(new Error('[INTERNAL] failed for new-secret'));
    await importMcpServer(incoming, async () => true, t);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[mcpImport] import failed', { stage: 'save', code: 'INTERNAL' });
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });
});
