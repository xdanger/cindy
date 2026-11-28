import { SquarePen, Server } from 'lucide-react';

export function HomeView({
  onlineRunnerCount,
  onNewThread,
  onOpenRunners,
}: {
  onlineRunnerCount: number;
  onNewThread: () => void;
  onOpenRunners: () => void;
}) {
  return (
    <div className="nara-home">
      <div className="nara-home-actions">
        <button
          type="button"
          className="nara-pill-cta"
          onClick={onNewThread}
          disabled={onlineRunnerCount === 0}
          title={onlineRunnerCount === 0 ? '暂无在线的远控 Runner' : '新建对话 (⌘K)'}
        >
          <SquarePen size={15} />
          <span>New Thread</span>
        </button>
        <button type="button" className="nara-pill-secondary" onClick={onOpenRunners}>
          <Server size={14} />
          <span>{onlineRunnerCount} Online</span>
        </button>
      </div>
      <div style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }}>
        按 <span className="nara-kbd">⌘K</span> 快速新建对话，或在左侧直接切换任意 Thread
      </div>
    </div>
  );
}
