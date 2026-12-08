import { AppWindow, Monitor } from 'lucide-react';
import { isExceptionalPluginSource, type McpAppHistory } from '@cindy/maker-shared/mcp-apps';
import { useI18n, type MessageKey } from '../i18n';

const SOURCE_KEYS: Readonly<Record<string, MessageKey>> = {
  'third-party': 'thread.mcpApp.source.third-party',
  local: 'thread.mcpApp.source.local',
  unknown: 'thread.mcpApp.source.unknown',
};

function mcpAppIdentity(app: McpAppHistory): { name?: string; sourceKey?: MessageKey; warning: boolean } {
  const custom = app.customMcp && app.customMcp !== true ? app.customMcp.name : undefined;
  const name = app.plugin?.name || custom || app.title || undefined;
  const source = app.plugin?.source;
  if (source && isExceptionalPluginSource(source)) {
    return { name, sourceKey: SOURCE_KEYS[source.kind] ?? 'thread.mcpApp.source.unknown', warning: true };
  }
  if (!app.plugin && app.customMcp) return { name, sourceKey: 'thread.mcpApp.customMcp', warning: false };
  return { name, warning: false };
}

export function McpAppCard({ app }: { app: McpAppHistory }) {
  const { t } = useI18n();
  const { name, sourceKey, warning } = mcpAppIdentity(app);
  return (
    <div className="nara-tcard nara-mcp-app">
      <div className="nara-tcard-header">
        <span className="nara-tcard-eyebrow">
          <AppWindow size={13} aria-hidden="true" />
          <span className="nara-mcp-app-name">{name ?? t('thread.mcpApp.name')}</span>
          {sourceKey && (
            <span className={`nara-mcp-app-source ${warning ? 'is-warning' : ''}`}>{t(sourceKey)}</span>
          )}
        </span>
        <span className="nara-mcp-app-hint">
          <Monitor size={13} aria-hidden="true" />
          <span>{t('thread.mcpApp.openOnComputer')}</span>
        </span>
      </div>
      {app.text.trim() && <div className="nara-mcp-app-text">{app.text.trim()}</div>}
    </div>
  );
}
