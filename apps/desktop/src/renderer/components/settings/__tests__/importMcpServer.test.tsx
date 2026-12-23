// @vitest-environment jsdom
import { render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { customMcpSecretStorageKey } from '../../../../shared/providerSecrets';
import { importMcpServer, planMcpImport } from '../importMcpServer';

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), update: vi.fn(), store: vi.fn(), remove: vi.fn(), refresh: vi.fn(), success: vi.fn(), info: vi.fn(), error: vi.fn(),
}));
vi.mock('@/lib/customMcpServers', () => ({ listCustomMcpServers: api.list }));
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

const saved = { ...existing, headers: { 'X-Mine': 'keep' } };
const order = () => (['create', 'update', 'store', 'remove', 'refresh'] as const)
  .flatMap((name) => api[name].mock.invocationCallOrder.map((at) => [at, name] as const))
  .sort(([a], [b]) => a - b)
  .map(([, name]) => name);

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner', 1);
  api.list.mockResolvedValue([]);
  api.create.mockResolvedValue({ ok: true });
  api.update.mockResolvedValue({ ok: true });
  api.store.mockResolvedValue(true);
  api.refresh.mockResolvedValue({ ok: true });
  api.remove.mockResolvedValue({ success: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('electronAPI', {
    safeStorageStore: api.store,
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
    expect(planMcpImport([], incoming)).toMatchObject({
      action: 'create', config: { ...incoming, id: 'custom_ruk', headers: {} }, token: 'new-secret',
    });
  });

  it('rotates credentials in place and keeps unrelated headers', () => {
    const plan = planMcpImport([existing], incoming);
    expect(plan).toMatchObject({ action: 'update', token: 'new-secret' });
    expect(plan.config).toEqual(saved);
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
    expect(api.create).toHaveBeenCalledExactlyOnceWith({ ...incoming, id: 'custom_ruk', headers: {} });
    expect(api.store).toHaveBeenCalledExactlyOnceWith(tokenKey, 'new-secret');
    expect(order()).toEqual(['remove', 'create', 'store', 'refresh']);
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.created');
  });

  it('writes nothing when the user cancels', async () => {
    await importMcpServer(incoming, async () => false, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('rotates a stored token without rewriting the connection', async () => {
    api.list.mockResolvedValue([saved]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.store).toHaveBeenCalledExactlyOnceWith(tokenKey, 'new-secret');
    expect(order()).toEqual(['store', 'refresh']);
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.updated');
  });

  it('moves a Bearer header into the token slot without a gap in working credentials', async () => {
    api.list.mockResolvedValue([existing]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.update).toHaveBeenCalledExactlyOnceWith(saved);
    expect(order()).toEqual(['store', 'update']);
  });

  it.each([
    ['other headers alongside a token', { ...incoming.headers, 'X-Mine': 'new' }, ['update', 'store', 'refresh']],
    ['another authorization scheme', { Authorization: 'Basic abc' }, ['update', 'remove', 'refresh']],
    ['only other headers', { 'X-Mine': 'new' }, ['update']],
  ])('updates %s', async (_label, headers, steps) => {
    api.list.mockResolvedValue([saved]);
    await importMcpServer({ ...incoming, headers }, async () => true, t);
    expect(order()).toEqual(steps);
  });

  it('keeps working credentials when the token cannot be stored', async () => {
    api.list.mockResolvedValue([existing]);
    api.store.mockResolvedValue(false);
    await importMcpServer(incoming, async () => true, t);
    expect(order()).toEqual(['store']);
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });

  it('leaves the stored token alone when the connection cannot be updated', async () => {
    api.list.mockResolvedValue([saved]);
    api.update.mockRejectedValue(new Error('[INTERNAL] write failed'));
    await importMcpServer({ ...incoming, headers: { ...incoming.headers, 'X-Mine': 'new' } }, async () => true, t);
    expect(order()).toEqual(['update']);
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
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
    const headers = { ...incoming.headers, 'X-Team': 'a' };
    api.list.mockResolvedValueOnce([existing]).mockResolvedValueOnce([edited]);
    await importMcpServer({ ...incoming, headers }, async () => true, t);
    expect(api.update).toHaveBeenCalledExactlyOnceWith({ ...edited, headers: { 'X-New': 'later', 'X-Team': 'a' } });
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

  it.each([
    ['remove', ['remove']],
    ['create', ['remove', 'create']],
    ['store', ['remove', 'create', 'store']],
  ] as const)('does not touch the next account when the switch happens during %s', async (name, steps) => {
    api[name].mockImplementation(async () => {
      setDataOwnerGeneration('someone-else', 2);
      return name === 'store' ? true : { success: true };
    });
    await importMcpServer(incoming, async () => true, t);
    expect(order()).toEqual(steps);
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('does not create a connection that could inherit a leftover token', async () => {
    api.remove.mockResolvedValue({ success: false });
    await importMcpServer({ ...incoming, headers: {} }, async () => true, t);
    expect(order()).toEqual(['remove']);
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
