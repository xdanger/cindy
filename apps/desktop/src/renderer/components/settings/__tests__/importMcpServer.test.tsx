// @vitest-environment jsdom
import { render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { importMcpServer, planMcpImport } from '../importMcpServer';

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), update: vi.fn(), success: vi.fn(), info: vi.fn(), error: vi.fn(),
}));
vi.mock('@/lib/customMcpServers', () => ({
  listCustomMcpServers: api.list,
  createCustomMcpServer: api.create,
  updateCustomMcpServer: api.update,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, info: api.info, error: api.error } }));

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
  api.create.mockResolvedValue(undefined);
  api.update.mockResolvedValue(undefined);
});

describe('planMcpImport', () => {
  it('creates a namespaced connection when nothing matches', () => {
    expect(planMcpImport([], incoming)).toEqual({ action: 'create', config: { ...incoming, id: 'custom_ruk' } });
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
    expect(api.create).toHaveBeenCalledExactlyOnceWith({ ...incoming, id: 'custom_ruk' }, '');
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.created');
  });

  it('writes nothing when the user cancels', async () => {
    await importMcpServer(incoming, async () => false, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it('updates in place and drops the separately stored token it supersedes', async () => {
    api.list.mockResolvedValue([existing]);
    await importMcpServer(incoming, async () => true, t);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).toHaveBeenCalledExactlyOnceWith(
      { ...existing, headers: { 'X-Mine': 'keep', Authorization: 'Bearer new-secret' } }, '', true,
    );
    expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.updated');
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
      { ...edited, headers: { 'X-New': 'later', Authorization: 'Bearer new-secret' } }, '', true,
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

  it('reports a failed save', async () => {
    api.create.mockRejectedValue(new Error('encryption unavailable'));
    await importMcpServer(incoming, async () => true, t);
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed');
  });
});
