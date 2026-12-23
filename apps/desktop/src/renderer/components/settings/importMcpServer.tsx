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
  token: string | null;
}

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
  const token = /^Bearer +(\S+)$/i.exec(authorization ?? '')?.[1] ?? null;
  const headers = token ? otherHeaders : incoming.headers;
  const candidates = servers.filter((server) => sameEndpoint(server, incoming));
  const namesakes = candidates.filter((server) => server.name === incoming.name);
  const current =
    candidates.find((server) => incoming.id !== undefined && server.id === customMcpServerId(incoming.id, new Set())) ??
    (namesakes.length === 1 ? namesakes[0] : undefined);
  if (!current) {
    const id = customMcpServerId(incoming.id ?? incoming.name, new Set(servers.map((server) => server.id)));
    return { action: 'create', config: { ...incoming, id, headers }, token };
  }
  const replaced = new Set(Object.keys(incoming.headers).map((name) => name.toLowerCase()));
  if (replaced.size === 0) return { action: 'none', config: current, token };
  const kept = Object.entries(current.headers).filter(([name]) => !replaced.has(name.toLowerCase()));
  return {
    action: 'update',
    config: { ...current, headers: { ...Object.fromEntries(kept), ...headers } },
    token,
  };
}

async function saveMcpImport({ action, config, token }: McpImportPlan, assertOwner: () => void): Promise<void> {
  const key = customMcpSecretStorageKey(config.id);
  if (token) {
    if (!(await window.electronAPI.safeStorageStore(key, token))) throw new Error('MCP token was not stored');
  } else if (action === 'create' && !(await window.electronAPI.safeStorageRemove(key)).success) {
    throw new Error('Stale MCP token was not removed');
  }
  assertOwner();
  if (action === 'create') await window.electronAPI.maker.createCustomMcpServer(config);
  else await window.electronAPI.maker.updateCustomMcpServer(config);
  if (action === 'update' && !token && config.headers.Authorization) {
    assertOwner();
    await window.electronAPI.safeStorageRemove(key);
  }
}

export async function importMcpServer(
  incoming: McpImportServer,
  confirm: (options: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>,
  t: TFunction,
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const assertOwner = () => {
    if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Account changed during MCP import');
  };
  let stage = 'list';
  const ownerChanged = new AbortController();
  const unsubscribe = subscribeDataOwnerGeneration(() => ownerChanged.abort());
  try {
    const plan = planMcpImport(await listCustomMcpServers(), incoming);
    assertOwner();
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
    assertOwner();
    if (latest.action !== plan.action || latest.config.id !== plan.config.id)
      throw new Error('MCP connections changed during confirmation');
    stage = 'save';
    await saveMcpImport(latest, assertOwner);
    assertOwner();
    toast.success(t(updating ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.created'));
  } catch (error) {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    console.warn('[mcpImport] import failed', { stage, code: extractIpcError(error)?.code ?? 'UNKNOWN' });
    toast.error(t('settings.mcp.toast.saveFailed'));
  } finally {
    unsubscribe();
  }
}
