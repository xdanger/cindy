import type { TFunction } from 'i18next';

import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { customMcpServerId } from '@/lib/customMcpServerId';
import {
  createCustomMcpServer,
  listCustomMcpServers,
  updateCustomMcpServer,
} from '@/lib/customMcpServers';
import { toast } from '@/lib/toast';
import type { CustomMcpConfig } from '@/../shared/customMcp';
import type { McpImportServer } from '@/../shared/mcpImport';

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
): { action: 'create' | 'update' | 'none'; config: CustomMcpConfig } {
  const candidates = servers.filter((server) => sameEndpoint(server, incoming));
  const namesakes = candidates.filter((server) => server.name === incoming.name);
  const current =
    candidates.find((server) => incoming.id !== undefined && server.id === customMcpServerId(incoming.id, new Set())) ??
    (namesakes.length === 1 ? namesakes[0] : undefined);
  if (!current) {
    const id = customMcpServerId(incoming.id ?? incoming.name, new Set(servers.map((server) => server.id)));
    return { action: 'create', config: { ...incoming, id } };
  }
  if (Object.keys(incoming.headers).length === 0) return { action: 'none', config: current };
  const replaced = new Set(Object.keys(incoming.headers).map((name) => name.toLowerCase()));
  const kept = Object.entries(current.headers).filter(([name]) => !replaced.has(name.toLowerCase()));
  return {
    action: 'update',
    config: { ...current, headers: { ...Object.fromEntries(kept), ...incoming.headers } },
  };
}

export async function importMcpServer(
  incoming: McpImportServer,
  confirm: (options: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>,
  t: TFunction,
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const ownerChanged = new AbortController();
  const unsubscribe = subscribeDataOwnerGeneration(() => ownerChanged.abort());
  try {
    const plan = planMcpImport(await listCustomMcpServers(), incoming);
    if (!isDataOwnerGenerationCurrent(owner)) return;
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
    const latest = planMcpImport(await listCustomMcpServers(), incoming);
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (latest.action !== plan.action || latest.config.id !== plan.config.id)
      throw new Error('MCP connections changed during confirmation');
    if (updating) await updateCustomMcpServer(latest.config, '', 'Authorization' in incoming.headers);
    else await createCustomMcpServer(latest.config, '');
    toast.success(t(updating ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.created'));
  } catch {
    if (isDataOwnerGenerationCurrent(owner)) toast.error(t('settings.mcp.toast.saveFailed'));
  } finally {
    unsubscribe();
  }
}
