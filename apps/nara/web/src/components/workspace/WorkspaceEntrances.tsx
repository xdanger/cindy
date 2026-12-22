import { FolderOpen, FileDiff } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { ThreadFeatureTab } from '../../threadTabs';
import type { UnifiedThread } from '../../types';
import { readChangesSummary, type ChangesSummary } from '../../workspace/changes';
import { useSilentResource } from '../../workspace/useSilentResource';
import { workspaceToolsFor } from './WorkspacePanels';

export function WorkspaceEntrances({
  thread,
  open,
  onOpen,
}: {
  thread: UnifiedThread;
  open: boolean;
  onOpen: (tab: ThreadFeatureTab) => void;
}) {
  const { t } = useI18n();
  const tools = workspaceToolsFor(thread);
  const summary = useSilentResource<ChangesSummary>({
    key: tools.changes ? `summary:${thread.executorId}:${thread.sessionId}` : null,
    load: () => readChangesSummary(thread.executorId, thread.sessionId),
    enabled: open && tools.changes && thread.executorOnline,
    running: thread.running,
  });
  const showChanges = tools.changes && summary.data?.unavailable !== 'non-git';
  if (!showChanges && !tools.files) return null;
  const count = summary.data?.fileCount ?? 0;
  return (
    <div className="nara-ws-entrances">
      {showChanges && (
        <button
          type="button"
          className="nara-ws-entrance"
          onClick={() => onOpen({ id: 'changes', kind: 'changes' })}
        >
          <FileDiff size={14} aria-hidden="true" />
          <span>{t('workspace.changes.title')}</span>
          {count > 0 && <span className="nara-ws-entrance-count">{count}</span>}
        </button>
      )}
      {tools.files && (
        <button
          type="button"
          className="nara-ws-entrance"
          onClick={() => onOpen({ id: 'files', kind: 'files' })}
        >
          <FolderOpen size={14} aria-hidden="true" />
          <span>{t('thread.tab.files')}</span>
        </button>
      )}
    </div>
  );
}
