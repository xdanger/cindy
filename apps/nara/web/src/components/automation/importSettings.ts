import type { PendingAutomation } from '../../automationHost';

export type ImportChip = 'worktree' | 'quiet' | 'notify' | 'keepOne';

export interface ImportSettings {
  chips: ImportChip[];
  labels: string[];
  timeoutMs: number | null;
  raw: [name: string, value: string][];
}

const AGENT_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

const SWITCHES: Readonly<Record<string, ImportChip>> = {
  useWorktree: 'worktree',
  silentWhenIdle: 'quiet',
  persistentSession: 'keepOne',
};

function notifiesDesktopOnly(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return Object.entries(parsed).every(([name, on]) => on === (name === 'desktop')) && 'desktop' in parsed;
  } catch {
    return false;
  }
}

function isTimingWordless(item: PendingAutomation): boolean {
  if (item.manual || !item.cronExpr) return false;
  return !item.recurring || item.intervalMs !== null;
}

export function readImportSettings(item: PendingAutomation): ImportSettings {
  const settings: ImportSettings = { chips: [], labels: [], timeoutMs: null, raw: [] };
  if (isTimingWordless(item)) settings.raw.push(['cronExpr', item.cronExpr]);
  if (item.intervalMs !== null && (item.manual || !item.recurring || item.intervalMs % 60_000 !== 0)) {
    settings.raw.push(['intervalMs', String(item.intervalMs)]);
  }
  if (item.timezone) settings.labels.push(item.timezone);
  if (item.agentKind) {
    const name = AGENT_NAMES[item.agentKind];
    if (name) settings.labels.push(name);
    else settings.raw.push(['agentKind', item.agentKind]);
  }
  if (item.model) settings.labels.push(item.model);
  for (const [name, value] of item.other) {
    const chip = Object.hasOwn(SWITCHES, name) ? SWITCHES[name] : undefined;
    if (chip && value === 'true') settings.chips.push(chip);
    else if (name === 'notify' && notifiesDesktopOnly(value)) settings.chips.push('notify');
    else if (name === 'preRunHook.timeoutMs' && Number(value) >= 1_000 && Number(value) % 1_000 === 0) {
      settings.timeoutMs = Number(value);
    } else settings.raw.push([name, value]);
  }
  return settings;
}
