import type { TFunction } from 'i18next';

import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { customMcpServerId } from '@/lib/customMcpServerId';
import { listCustomMcpServers } from '@/lib/customMcpServers';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { CustomMcpConfig } from '@/../shared/customMcp';
import type { McpImportServer } from '@/../shared/mcpImport';
import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';

interface McpImportPlan {
  action: 'create' | 'update' | 'none';
  config: CustomMcpConfig;
  token?: string | null;
  steps: Array<'write' | 'storeToken' | 'removeToken' | 'refresh'>;
}

const hasAuthorization = (headers: Record<string, string>) =>
  Object.keys(headers).some((name) => name.toLowerCase() === 'authorization');

function sameEndpoint(current: CustomMcpConfig, incoming: McpImportServer): boolean {
  if (current.transport !== incoming.transport) return false;
  try {
    return new URL(current.url).href === incoming.url;
  } catch {
    return false;
  }
}

export function planMcpImport(
  servers: readonly CustomMcpConfig[],
  incoming: McpImportServer,
): McpImportPlan {
  const { Authorization: authorization, ...otherHeaders } = incoming.headers;
  const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1] ?? null;
  const headers = token ? otherHeaders : incoming.headers;
  const candidates = servers.filter((server) => sameEndpoint(server, incoming));
  const namesakes = candidates.filter((server) => server.name === incoming.name);
  const current =
    candidates.find((server) => incoming.id !== undefined && server.id === customMcpServerId(incoming.id, new Set())) ??
    (namesakes.length === 1 ? namesakes[0] : undefined);
  if (!current) {
    const id = customMcpServerId(incoming.id ?? incoming.name, new Set(servers.map((server) => server.id)));
    return {
      action: 'create',
      config: { ...incoming, id, headers },
      token,
      steps: ['removeToken', 'write', ...(token ? (['storeToken', 'refresh'] as const) : [])],
    };
  }
  const replaced = new Set(Object.keys(incoming.headers).map((name) => name.toLowerCase()));
  if (replaced.size === 0) return { action: 'none', config: current, steps: [] };
  const kept = Object.entries(current.headers).filter(([name]) => !replaced.has(name.toLowerCase()));
  const config = { ...current, headers: { ...Object.fromEntries(kept), ...headers } };
  if (!authorization) return { action: 'update', config, steps: ['write'] };
  if (!token) return { action: 'update', config, token, steps: ['write', 'removeToken', 'refresh'] };
  if (hasAuthorization(current.headers)) return { action: 'update', config, token, steps: ['storeToken', 'write'] };
  const steps: McpImportPlan['steps'] = ['storeToken', 'refresh'];
  return { action: 'update', config, token, steps: replaced.size > 1 ? ['write', ...steps] : steps };
}

async function saveMcpImport({ action, config, token, steps }: McpImportPlan, isOwnerCurrent: () => boolean): Promise<void> {
  const { maker, safeStorageStore, safeStorageRemove } = window.electronAPI;
  const key = customMcpSecretStorageKey(config.id);
  const run = {
    write: () => (action === 'create' ? maker.createCustomMcpServer(config) : maker.updateCustomMcpServer(config)),
    refresh: () => maker.refreshCustomMcpCodex(),
    storeToken: async () => {
      if (!token || !(await safeStorageStore(key, token))) throw new Error('MCP token was not stored');
    },
    removeToken: async () => {
      if ((await safeStorageRemove(key)).success) return;
      if (action === 'create') throw new Error('Leftover MCP token was not removed');
      console.warn('[mcpImport] superseded token was not removed');
    },
  };
  for (const step of steps) {
    if (!isOwnerCurrent()) return;
    await run[step]();
  }
}

export async function importMcpServer(
  incoming: McpImportServer,
  confirm: (options: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>,
  t: TFunction,
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const isOwnerCurrent = () => isDataOwnerGenerationCurrent(owner);
  let stage = 'list';
  const ownerChanged = new AbortController();
  const unsubscribe = subscribeDataOwnerGeneration(() => ownerChanged.abort());
  try {
    const plan = planMcpImport(await listCustomMcpServers(), incoming);
    if (!isOwnerCurrent()) return;
    if (plan.action === 'none') {
      toast.info(t('settings.mcp.import.exists', { name: plan.config.name }));
      return;
    }
    const updating = plan.action === 'update';
    const action = t(updating ? 'settings.mcp.import.update' : 'settings.mcp.addCustom.title');
    const headerNames = Object.keys(incoming.headers);
    const confirmed = await confirm(
      {
        title: action,
        subject: plan.config.name,
        description: t(updating ? 'settings.mcp.import.updateNote' : 'settings.mcp.import.createNote'),
        contentSelectable: true,
        content: (
          <div className="flex flex-col gap-1 text-13 text-[var(--text-secondary)]">
            <span className="break-all font-mono">{plan.config.url}</span>
            {headerNames.length > 0 && (
              <span className="break-words">
                {t('settings.providers.import.headers', { names: headerNames.join(', ') })}
              </span>
            )}
          </div>
        ),
        confirmText: action,
        cancelText: t('settings.mcp.cancel'),
      },
      ownerChanged.signal,
    );
    if (!confirmed) return;
    stage = 'recheck';
    const latest = planMcpImport(await listCustomMcpServers(), incoming);
    if (!isOwnerCurrent()) return;
    if (latest.action !== plan.action || latest.config.id !== plan.config.id)
      throw new Error('MCP connections changed during confirmation');
    stage = 'save';
    await saveMcpImport(latest, isOwnerCurrent);
    if (!isOwnerCurrent()) return;
    toast.success(t(updating ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.created'));
  } catch (error) {
    if (!isOwnerCurrent()) return;
    console.warn('[mcpImport] import failed', { stage, code: extractIpcError(error)?.code ?? 'UNKNOWN' });
    toast.error(t('settings.mcp.toast.saveFailed'));
  } finally {
    unsubscribe();
  }
}
