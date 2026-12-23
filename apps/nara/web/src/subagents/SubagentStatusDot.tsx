import type { SubagentRunTone } from './subagentModel';

export function SubagentStatusDot({ tone }: { tone: SubagentRunTone }) {
  return <span className={`nara-agent-dot is-${tone}`} aria-hidden="true" />;
}
