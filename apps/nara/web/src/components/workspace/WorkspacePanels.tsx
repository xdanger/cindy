import { useMemo, type ReactNode } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { lazyView } from '../../lazyView';
import { fileTabForTarget, type FilePreviewTarget } from '../../filePreview';
import type { ThreadFeatureTab } from '../../threadTabs';
import type { UnifiedThread } from '../../types';
import { WorkspaceLoading } from './WorkspaceNotice';

export const ChangesPane = lazyView(
  () => import('./ChangesPane'),
  (mod) => mod.ChangesPane,
  { fallback: <WorkspaceLoading label="" /> },
);

export const FilesPane = lazyView(
  () => import('./FilesPane'),
  (mod) => mod.FilesPane,
  { fallback: <WorkspaceLoading label="" /> },
);

export interface WorkspaceTools {
  changes: boolean;
  files: boolean;
}

export function workspaceToolsFor(
  thread: Pick<UnifiedThread, 'executorId' | 'workingDir' | 'remoteHostId'>,
): WorkspaceTools {
  const reachable = Boolean(thread.workingDir?.trim()) && !isSharedTaskPeer(thread.executorId);
  return { changes: reachable, files: reachable && !thread.remoteHostId?.trim() };
}

export function SideFilePreview({
  target,
  render,
}: {
  target: FilePreviewTarget;
  render: (tab: ThreadFeatureTab) => ReactNode;
}) {
  const tab = useMemo(
    () => fileTabForTarget(target, target.line),
    [target.fetchUrl, target.fileName, target.kind, target.line],
  );
  return render(tab);
}
