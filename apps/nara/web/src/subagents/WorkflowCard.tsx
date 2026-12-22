import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { api } from '../api';
import { Reveal } from '../components/Reveal';
import { useI18n } from '../i18n';
import { formatActivityDuration } from '../transcriptModel';
import { useDocumentVisible } from '../useDocumentVisible';
import { SubagentStatusDot } from './SubagentStatusDot';
import { parseWorkflowProgress, type WorkflowAgent, type WorkflowProgress } from './subagentModel';

const WORKFLOW_POLL_MS = 3_000;
const LATEST_SETTLED_AGENTS = 2;

function useWorkflowProgress(threadId: string, taskId: string): WorkflowProgress | null {
  const visible = useDocumentVisible();
  const [progress, setProgress] = useState<WorkflowProgress | null>(null);
  const settled = progress !== null && progress.tone !== 'running' && progress.tone !== 'queued';

  useEffect(() => {
    if (!visible || settled) return;
    let current = true;
    let timer: number | undefined;
    const read = async () => {
      try {
        const next = parseWorkflowProgress(await api.readWorkflowProgress(threadId, taskId));
        if (current && next) setProgress(next);
      } catch {
      }
      if (current) timer = window.setTimeout(() => void read(), WORKFLOW_POLL_MS);
    };
    void read();
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [threadId, taskId, visible, settled]);

  return progress;
}

function AgentLine({ agent }: { agent: WorkflowAgent }) {
  const { locale } = useI18n();
  const detail = agent.error ?? (agent.tone === 'running' ? agent.activity : undefined);
  return (
    <li className="nara-workflow-agent">
      <SubagentStatusDot tone={agent.tone} />
      <span className="nara-workflow-agent-name">{agent.label}</span>
      {detail && (
        <span className="nara-workflow-agent-detail" title={detail}>
          {detail}
        </span>
      )}
      {agent.durationMs !== undefined && (
        <span className="nara-agent-time">{formatActivityDuration(agent.durationMs, locale)}</span>
      )}
    </li>
  );
}

export function visibleWorkflowAgents(agents: readonly WorkflowAgent[]): WorkflowAgent[] {
  const settled = agents.filter((agent) => agent.tone !== 'running' && agent.tone !== 'queued');
  const latest = new Set(settled.slice(-LATEST_SETTLED_AGENTS));
  return agents.filter((agent) => agent.tone === 'running' || latest.has(agent));
}

function AgentLines({ agents }: { agents: readonly WorkflowAgent[] }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const shown = all ? agents : visibleWorkflowAgents(agents);
  return (
    <ul className="nara-workflow-agents">
      {shown.map((agent, index) => (
        <AgentLine key={`${agent.label}:${index}`} agent={agent} />
      ))}
      {agents.length > shown.length && (
        <li>
          <button type="button" className="nara-agent-more" onClick={() => setAll(true)}>
            {t('subagents.moreAgents', { count: agents.length - shown.length })}
          </button>
        </li>
      )}
    </ul>
  );
}

export function WorkflowCard({ threadId, taskId }: { threadId: string; taskId: string }) {
  const { t } = useI18n();
  const progress = useWorkflowProgress(threadId, taskId);
  const [toggled, setToggled] = useState<Record<number, boolean>>({});
  if (!progress) return null;
  const livePhase = [...progress.phases]
    .reverse()
    .find((phase) => phase.agents.some((agent) => agent.tone === 'running'));
  return (
    <li className="nara-workflow nara-m-rise">
      <div className="nara-agent-row-head">
        <SubagentStatusDot tone={progress.tone} />
        <span className="nara-agent-row-name">{progress.name ?? t('subagents.workflow')}</span>
        <span className="nara-agent-time">{`${progress.settled}/${progress.total}`}</span>
      </div>
      <div
        className="nara-workflow-bar"
        role="progressbar"
        aria-label={progress.name ?? t('subagents.workflow')}
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.settled}
      >
        <span
          style={{ transform: `scaleX(${progress.total > 0 ? progress.settled / progress.total : 0})` }}
        />
      </div>
      {progress.phases.map((phase) => {
        const open = toggled[phase.index] ?? phase === livePhase;
        const done = phase.agents.filter(
          (agent) => agent.tone !== 'running' && agent.tone !== 'queued',
        ).length;
        return (
          <div key={phase.index} className="nara-workflow-phase">
            <button
              type="button"
              className="nara-workflow-phase-head"
              aria-expanded={open}
              disabled={phase.agents.length === 0}
              title={phase.detail}
              onClick={() => setToggled((known) => ({ ...known, [phase.index]: !open }))}
            >
              <ChevronRight size={12} className="nara-agent-chevron" aria-hidden="true" />
              <span className="nara-workflow-phase-title">{phase.title}</span>
              {phase.agents.length > 0 && (
                <span className="nara-agent-time">{`${done}/${phase.agents.length}`}</span>
              )}
            </button>
            <Reveal open={open && phase.agents.length > 0}>
              <AgentLines agents={phase.agents} />
            </Reveal>
          </div>
        );
      })}
      {progress.loose.length > 0 && <AgentLines agents={progress.loose} />}
    </li>
  );
}
