import { Bot, FileText, FolderOpen, FileDiff, Globe, Layers, Monitor, Terminal } from 'lucide-react';
import type { ThreadFeatureTabKind } from '../../threadTabs';

export function FeatureTabIcon({ kind, size = 12 }: { kind: ThreadFeatureTabKind; size?: number }) {
  const style = { color: 'var(--nara-fg-muted)', flexShrink: 0 } as const;
  switch (kind) {
    case 'portal':
      return <Globe size={size} style={style} />;
    case 'terminal':
      return <Terminal size={size} style={style} />;
    case 'files':
      return <FolderOpen size={size} style={style} />;
    case 'changes':
      return <FileDiff size={size} style={style} />;
    case 'remote-desktop':
      return <Monitor size={size} style={style} />;
    case 'artifacts':
      return <Layers size={size} style={style} />;
    case 'subagent':
      return <Bot size={size} style={style} />;
    case 'file':
      return <FileText size={size} style={style} />;
  }
}
