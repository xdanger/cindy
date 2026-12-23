import type { TFunction } from 'i18next';

import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { customMcpServerId } from '@/lib/customMcpServerId';
import { listCustomMcpServers, readCustomMcpToken } from '@/lib/customMcpServers';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { CustomMcpConfig } from '@/../shared/customMcp';
import type { McpImportServer } from '@/../shared/mcpImport';
import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';

interface McpImportPlan {
  action: 'create' | 'update' | 'none';
  config: CustomMcpConfig;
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
  const candidates = servers.filter((server) => sameEndpoint(server, incoming));
  const namesakes = candidates.filter((server) => server.name === incoming.name);
  const current =
    candidates.find((server) => incoming.id !== undefined && server.id === customMcpServerId(incoming.id, new Set())) ??
    (namesakes.length === 1 ? namesakes[0] : undefined);
  if (!current) {
    const id = customMcpServerId(incoming.id ?? incoming.name, new Set(servers.map((server) => server.id)));
    return { action: 'create', config: { ...incoming, id } };
  }
  const replaced = new Set(Object.keys(incoming.headers).map((name) => name.toLowerCase()));
  if (replaced.size === 0) return { action: 'none', config: current };
  const kept = Object.entries(current.headers).filter(([name]) => !replaced.has(name.toLowerCase()));
  return {
    action: 'update',
    config: { ...current, headers: { ...Object.fromEntries(kept), ...incoming.headers } },
  };
}

async function removeStoredToken(id: string): Promise<void> {
  const { success } = await window.electronAPI.safeStorageRemove(customMcpSecretStorageKey(id));
  if (!success && (await readCustomMcpToken(id))) throw new Error('Stored MCP token was not removed');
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
    const supersededToken =
      updating && incoming.headers.Authorization ? await readCustomMcpToken(plan.config.id) : null;
    if (!isOwnerCurrent()) return;
    const latest = planMcpImport(await listCustomMcpServers(), incoming);
    if (!isOwnerCurrent()) return;
    if (latest.action !== plan.action || latest.config.id !== plan.config.id)
      throw new Error('MCP connections changed during confirmation');
    if (!updating) {
      stage = 'prepare';
      await removeStoredToken(latest.config.id);
      if (!isOwnerCurrent()) return;
    }
    stage = 'save';
    if (updating) await window.electronAPI.maker.updateCustomMcpServer(latest.config);
    else await window.electronAPI.maker.createCustomMcpServer(latest.config);
    if (!isOwnerCurrent()) return;
    if (supersededToken && (await readCustomMcpToken(latest.config.id)) === supersededToken && isOwnerCurrent()) {
      await removeStoredToken(latest.config.id)
        .then(() => (isOwnerCurrent() ? window.electronAPI.maker.refreshCustomMcpCodex() : undefined))
        .catch(() => console.warn('[mcpImport] superseded token cleanup failed'));
    }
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
