/**
 * Slash command model, merging, filtering, caching, and send-time rewriting for Nara.
 *
 * Aligns 1:1 with Desktop's `apps/desktop/src/renderer/lib/slashCommands.ts` and
 * `apps/desktop/src/renderer/features/skillhub/lib/builtInSkillPresentation.ts`.
 */
import { leadingSlashInvocation } from '@cindy/maker-shared/composer-palette';
import { getNaraShellHost } from './shellHost';

export { leadingSlashInvocation };

export type NaraPiRuntimeCommandStatus = 'pending' | 'loaded' | 'failed' | 'unknown';

export interface NaraDesktopSlashCommand {
  kind: 'desktop';
  name: string;
  description: string;
  label?: string;
  meta?: string;
}

export interface NaraAgentBuiltinSlashCommand {
  kind: 'agent-builtin';
  name: string;
  description: string;
}

export interface NaraAgentSkillSlashCommand {
  kind: 'agent-skill';
  name: string;
  description?: string;
  builtIn?: boolean;
  cindyOfficial?: boolean;
  source: 'user' | 'skill';
  path?: string;
  origin?: 'package';
  scope?: string;
  enabled?: boolean;
  runtimeStatus?: string;
  runtimeCommandName?: string;
}

export type NaraSlashCommand =
  | NaraDesktopSlashCommand
  | NaraAgentBuiltinSlashCommand
  | NaraAgentSkillSlashCommand;

export interface ListSlashCommandsParams {
  executorId: string;
  agentKind: string;
  workingDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  pluginEngineActive?: boolean;
  agentDeviceId?: string | null;
  forceReload?: boolean;
}

export interface ListSlashCommandsResult {
  commands: NaraSlashCommand[];
  piRuntimeStatus?: NaraPiRuntimeCommandStatus;
  /** Per-source snapshots & success flags so partial refresh failures keep last-known commands. */
  agentBuiltin?: NaraAgentBuiltinSlashCommand[];
  agentSkill?: NaraAgentSkillSlashCommand[];
  builtinOk?: boolean;
  skillOk?: boolean;
}

export interface SlashCommandRange {
  start: number;
  end: number;
}

export const CINDY_SKILL_CREATOR_NAME = 'cindy-skill-creator';
export const CINDY_LEARN_NAME = 'learn';
export const CINDY_PLUGIN_CREATOR_NAME = 'cindy-plugin-creator';
export const CINDY_THEME_CREATOR_NAME = 'cindy-theme-creator';

const CINDY_BUILT_IN_NAMES = new Set<string>([
  CINDY_SKILL_CREATOR_NAME,
  CINDY_LEARN_NAME,
  CINDY_PLUGIN_CREATOR_NAME,
  CINDY_THEME_CREATOR_NAME,
]);

export const PI_RUNTIME_SKILL_RETRY_DELAYS_MS = [
  100, 250, 500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 10_000,
] as const;

export const EMPTY_SLASH_COMMANDS: NaraSlashCommand[] = [];

const shadowedUnavailableSkillsByCommands = new WeakMap<readonly NaraSlashCommand[], Set<string>>();

export function isCindyBuiltInSkillMetadata(skill: {
  builtIn?: boolean;
  name: string;
}): boolean {
  return skill.builtIn === true && CINDY_BUILT_IN_NAMES.has(skill.name);
}

export function isCindyOfficialSlashCommand(command: NaraSlashCommand): boolean {
  return (
    command.kind === 'agent-skill' &&
    (isCindyBuiltInSkillMetadata(command) || command.cindyOfficial === true)
  );
}

export type BuiltInSkillDescriptionKey =
  | 'commandPalette.builtIn.skillCreator'
  | 'commandPalette.builtIn.learn'
  | 'commandPalette.builtIn.pluginCreator'
  | 'commandPalette.builtIn.themeCreator';

export function builtInSkillDescriptionKey(
  command: NaraSlashCommand,
): BuiltInSkillDescriptionKey | undefined {
  if (command.kind !== 'agent-skill' || !isCindyBuiltInSkillMetadata(command)) {
    return undefined;
  }
  if (command.name === CINDY_SKILL_CREATOR_NAME) return 'commandPalette.builtIn.skillCreator';
  if (command.name === CINDY_LEARN_NAME) return 'commandPalette.builtIn.learn';
  if (command.name === CINDY_PLUGIN_CREATOR_NAME) return 'commandPalette.builtIn.pluginCreator';
  if (command.name === CINDY_THEME_CREATOR_NAME) return 'commandPalette.builtIn.themeCreator';
  return undefined;
}

export function isSlashCommandUnavailable(command: NaraSlashCommand): boolean {
  return (
    command.kind === 'agent-skill' &&
    ((command.scope === 'repo' && command.runtimeStatus === 'discovered') ||
      command.runtimeStatus === 'unknown' ||
      command.runtimeStatus === 'failed')
  );
}

export function hasAvailableSlashCommand(commands: readonly NaraSlashCommand[]): boolean {
  return commands.some((command) => !isSlashCommandUnavailable(command));
}

export function hasUnavailableProjectSkillPreview(commands: readonly NaraSlashCommand[]): boolean {
  return (
    commands.some(isSlashCommandUnavailable) ||
    (shadowedUnavailableSkillsByCommands.get(commands)?.size ?? 0) > 0
  );
}

export function slashCommandDisplayName(command: NaraSlashCommand): string {
  return command.kind === 'desktop' && command.label ? command.label : command.name;
}

export type SlashCommandSourceLabelKey =
  | 'commandPalette.source.user'
  | 'commandPalette.source.skill'
  | 'commandPalette.source.agentCmd';

export function slashCommandMetaLabelKey(
  command: NaraSlashCommand,
): SlashCommandSourceLabelKey | undefined {
  if (command.kind === 'agent-skill') {
    return command.source === 'user'
      ? 'commandPalette.source.user'
      : 'commandPalette.source.skill';
  }
  if (command.kind === 'agent-builtin') {
    return 'commandPalette.source.agentCmd';
  }
  return undefined;
}

export function slashCommandMetaLabel(command: NaraSlashCommand): string | null {
  if (command.kind === 'agent-skill') return command.source;
  if (command.kind === 'agent-builtin') return 'agent-cmd';
  return command.meta ?? null;
}

export function slashCommandInvocationName(command: NaraSlashCommand): string {
  return command.kind === 'agent-skill' && command.runtimeCommandName
    ? command.runtimeCommandName
    : command.name;
}

export function firstAvailableSlashCommandIndex(commands: readonly NaraSlashCommand[]): number {
  const index = commands.findIndex((command) => !isSlashCommandUnavailable(command));
  return index >= 0 ? index : 0;
}

export function nextAvailableSlashCommandIndex(
  commands: readonly NaraSlashCommand[],
  current: number,
  delta: 1 | -1,
): number {
  if (commands.length === 0) return current;
  let index = current;
  for (let step = 0; step < commands.length; step += 1) {
    index = (index + delta + commands.length) % commands.length;
    if (!isSlashCommandUnavailable(commands[index]!)) return index;
  }
  return current;
}

/**
 * Merge three command tiers with Desktop priority:
 * available agent-skill (Cindy official first) > desktop > agent-builtin > unavailable agent-skill.
 */
export function mergeSlashCommands(
  desktop: readonly NaraSlashCommand[],
  agentBuiltin: readonly NaraSlashCommand[],
  agentSkill: readonly NaraSlashCommand[],
): NaraSlashCommand[] {
  const seen = new Set<string>();
  const result: NaraSlashCommand[] = [];
  const shadowedUnavailableSkills = new Set<string>();
  const availableSkills = agentSkill.filter((command) => !isSlashCommandUnavailable(command));
  const unavailableSkills = agentSkill.filter(isSlashCommandUnavailable);

  const tiers: NaraSlashCommand[][] = [
    [...availableSkills].sort(
      (a, b) =>
        Number(isCindyOfficialSlashCommand(b)) - Number(isCindyOfficialSlashCommand(a)) ||
        a.name.localeCompare(b.name),
    ),
    [...desktop].sort((a, b) => a.name.localeCompare(b.name)),
    [...agentBuiltin].sort((a, b) => a.name.localeCompare(b.name)),
    [...unavailableSkills].sort((a, b) => a.name.localeCompare(b.name)),
  ];

  for (const tier of tiers) {
    for (const command of tier) {
      const key = command.name.toLowerCase();
      if (seen.has(key)) {
        if (isSlashCommandUnavailable(command)) {
          shadowedUnavailableSkills.add(key);
        }
        continue;
      }
      seen.add(key);
      result.push(command);
    }
  }

  if (shadowedUnavailableSkills.size > 0) {
    shadowedUnavailableSkillsByCommands.set(result, shadowedUnavailableSkills);
  }
  return result;
}

/**
 * Case-insensitive substring filter matching Desktop's `filterSlashCommands`:
 * exact match (0) > prefix match (1) > substring match (2), with Cindy official skills prioritized.
 */
export function filterSlashCommands(
  commands: readonly NaraSlashCommand[],
  query: string,
  limit = 25,
): NaraSlashCommand[] {
  const q = query.trim().toLowerCase();
  const rankOf = (text: string): number => {
    const value = text.toLowerCase();
    return value === q ? 0 : value.startsWith(q) ? 1 : value.includes(q) ? 2 : -1;
  };
  const filtered = commands
    .map((command, index) => {
      const ranks = [rankOf(command.name)];
      if (command.kind === 'agent-skill' && command.runtimeCommandName) {
        ranks.push(rankOf(command.runtimeCommandName));
      }
      if (command.kind === 'desktop' && command.label) {
        ranks.push(rankOf(command.label));
      }
      const matched = ranks.filter((r) => r >= 0);
      const rank = q ? (matched.length > 0 ? Math.min(...matched) : -1) : 0;
      const officialPriority = isCindyOfficialSlashCommand(command) ? 0 : 1;
      return { command, index, rank, officialPriority };
    })
    .filter((entry) => entry.rank >= 0)
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.officialPriority - b.officialPriority ||
        a.index - b.index,
    )
    .map((entry) => entry.command);

  return filtered.length > limit ? filtered.slice(0, limit) : filtered;
}

/**
 * Rewrite leading `/name` to `/${runtimeCommandName}` at dispatch time so Pi (`/skill:name`)
 * and Claude Code managed skills (`/cindy:learn`, `/cindy-plugin-...:pr`) execute reliably
 * while the composer keeps displaying the human name.
 */
export function rewriteAgentSkillInvocationForDispatch(
  message: string,
  command: NaraSlashCommand | undefined,
): string {
  if (
    !command ||
    command.kind !== 'agent-skill' ||
    !command.runtimeCommandName ||
    isSlashCommandUnavailable(command)
  ) {
    return message;
  }
  const leading = leadingSlashInvocation(message);
  if (!leading || leading.name.toLowerCase() !== command.name.toLowerCase()) return message;
  return `${message.slice(0, leading.start)}/${command.runtimeCommandName}${message.slice(leading.end)}`;
}

/** Rewrite `/git` -> `/skill:git` for new Pi threads where project skills are still `discovered`. */
export function rewritePiSkillAliasFromCommand(
  message: string,
  command: NaraSlashCommand | undefined,
): string {
  const leading = leadingSlashInvocation(message);
  if (
    !leading ||
    command?.kind !== 'agent-skill' ||
    !command.runtimeCommandName ||
    leading.name.toLowerCase() !== command.name.toLowerCase()
  ) {
    return rewriteAgentSkillInvocationForDispatch(message, command);
  }
  return `${message.slice(0, leading.start)}/${command.runtimeCommandName}${message.slice(leading.end)}`;
}

export function resolveSlashMessageForSend(
  message: string,
  commands: readonly NaraSlashCommand[],
  opts?: { agentKind?: string | null; isNewThread?: boolean; catalogSettled?: boolean },
): { text: string; slashCommandRanges?: SlashCommandRange[] } {
  const leading = leadingSlashInvocation(message);
  if (!leading) {
    return { text: message };
  }
  const hit = commands.find((command) => {
    const lower = leading.name.toLowerCase();
    if (command.name.toLowerCase() === lower) return true;
    if (command.kind === 'agent-skill' && command.runtimeCommandName?.toLowerCase() === lower) {
      return true;
    }
    return false;
  });
  if (!hit) {
    // Emit an explicit empty array when a settled catalog confirms this leading `/...` token
    // (such as `/tmp/build.log`) is ordinary text rather than a slash command.
    return opts?.catalogSettled !== false
      ? { text: message, slashCommandRanges: [] }
      : { text: message };
  }
  const isPiNew = opts?.isNewThread === true && opts?.agentKind === 'pi';
  const rewritten = isPiNew
    ? rewritePiSkillAliasFromCommand(message, hit)
    : rewriteAgentSkillInvocationForDispatch(message, hit);
  const rewrittenLeading = leadingSlashInvocation(rewritten);
  if (!rewrittenLeading) {
    return { text: rewritten, slashCommandRanges: [] };
  }
  return {
    text: rewritten,
    slashCommandRanges: [{ start: rewrittenLeading.start, end: rewrittenLeading.end }],
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizePiRuntimeStatus(raw: unknown): NaraPiRuntimeCommandStatus | undefined {
  return raw === 'pending' || raw === 'loaded' || raw === 'failed' || raw === 'unknown'
    ? raw
    : undefined;
}

export function normalizeAgentBuiltinCommands(raw: unknown): NaraAgentBuiltinSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: NaraAgentBuiltinSlashCommand[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const name = trimString(rec.name);
    if (!name) continue;
    out.push({
      kind: 'agent-builtin',
      name,
      description: typeof rec.description === 'string' ? rec.description : '',
    });
  }
  return out;
}

export function normalizeAgentSkillCommands(raw: unknown): NaraAgentSkillSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: NaraAgentSkillSlashCommand[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const name = trimString(rec.name);
    if (!name) continue;
    const source: 'user' | 'skill' = rec.source === 'user' ? 'user' : 'skill';
    const description = typeof rec.description === 'string' ? rec.description : undefined;
    const path = trimString(rec.path);
    const scope = trimString(rec.scope);
    const runtimeStatus = trimString(rec.runtimeStatus);
    const runtimeCommandName = trimString(rec.runtimeCommandName);
    out.push({
      kind: 'agent-skill',
      name,
      source,
      ...(description !== undefined ? { description } : {}),
      ...(rec.builtIn === true ? { builtIn: true } : {}),
      ...(rec.cindyOfficial === true ? { cindyOfficial: true } : {}),
      ...(path ? { path } : {}),
      ...(rec.origin === 'package' ? { origin: 'package' as const } : {}),
      ...(scope ? { scope } : {}),
      ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {}),
      ...(runtimeStatus ? { runtimeStatus } : {}),
      ...(runtimeCommandName ? { runtimeCommandName } : {}),
    });
  }
  return out;
}

/**
 * Reconcile a fresh `listSlashCommands` response with a previously cached snapshot for the same
 * scope. Any source whose RPC failed (`builtinOk === false` or `skillOk === false`) preserves its
 * last-known entries instead of wiping valid commands on a transient timeout.
 */
export function reconcileSlashCommandsRefresh(
  previous: ListSlashCommandsResult | null,
  incoming: ListSlashCommandsResult,
): ListSlashCommandsResult {
  const builtinFailed = incoming.builtinOk === false;
  const skillFailed = incoming.skillOk === false;
  if (!previous || (!builtinFailed && !skillFailed)) {
    return incoming;
  }
  if (builtinFailed && skillFailed) {
    return previous;
  }
  const prevBuiltin =
    previous.agentBuiltin ??
    previous.commands.filter(
      (c): c is NaraAgentBuiltinSlashCommand => c.kind === 'agent-builtin',
    );
  const prevSkill =
    previous.agentSkill ??
    previous.commands.filter(
      (c): c is NaraAgentSkillSlashCommand => c.kind === 'agent-skill',
    );
  const nextBuiltin = builtinFailed
    ? prevBuiltin
    : (incoming.agentBuiltin ??
        incoming.commands.filter(
          (c): c is NaraAgentBuiltinSlashCommand => c.kind === 'agent-builtin',
        ));
  const nextSkill = skillFailed
    ? prevSkill
    : (incoming.agentSkill ??
        incoming.commands.filter(
          (c): c is NaraAgentSkillSlashCommand => c.kind === 'agent-skill',
        ));
  const piRuntimeStatus = builtinFailed
    ? previous.piRuntimeStatus
    : incoming.piRuntimeStatus;
  return {
    commands: mergeSlashCommands([], nextBuiltin, nextSkill),
    ...(piRuntimeStatus ? { piRuntimeStatus } : {}),
    agentBuiltin: nextBuiltin,
    agentSkill: nextSkill,
    builtinOk: !builtinFailed || previous.builtinOk !== false,
    skillOk: !skillFailed || previous.skillOk !== false,
  };
}

// ─── Cross-view Stale-While-Revalidate Memory Cache ─────────────────────────

const KEY_SEPARATOR = '\u0000';
const MAX_CACHE_ENTRIES = 64;

interface SlashCommandCacheState {
  cache: Map<string, ListSlashCommandsResult>;
  generation: number;
}

const fallbackSlashCommandCacheState: SlashCommandCacheState = {
  cache: new Map<string, ListSlashCommandsResult>(),
  generation: 0,
};

/**
 * Resolves the shared slash-command cache & generation counter from the persistent Thin Shell
 * when running under dual-bundle hot-swap so `BrowserNaraRuntime.logout()` / `setRegion()` /
 * `handleRemoteHubEvent()` invalidations always invalidate the UI bundle's live cache.
 */
function getSlashCommandCacheState(): SlashCommandCacheState {
  const host = getNaraShellHost();
  if (!host) return fallbackSlashCommandCacheState;
  let state = host.singletons.slashCommandCache as SlashCommandCacheState | undefined;
  if (!state) {
    state = {
      cache: new Map<string, ListSlashCommandsResult>(),
      generation: 0,
    };
    host.singletons.slashCommandCache = state;
  }
  return state;
}

export function getSlashCommandCacheGeneration(): number {
  return getSlashCommandCacheState().generation;
}

export function buildSlashCommandCacheKey(params: {
  accountScope?: string | null;
  executorId: string;
  agentKind: string;
  workingDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  pluginEngineActive?: boolean;
  agentDeviceId?: string | null;
}): string {
  return [
    params.accountScope?.trim() ?? '',
    params.executorId.trim(),
    params.agentKind.trim(),
    params.workingDir?.trim() ?? '',
    params.sessionId?.trim() ?? '',
    params.remoteHostId?.trim() ?? '',
    params.pluginEngineActive ? '1' : '0',
    params.agentDeviceId?.trim() ?? '',
  ].join(KEY_SEPARATOR);
}

export function readSlashCommandCache(key: string): ListSlashCommandsResult | null {
  return getSlashCommandCacheState().cache.get(key) ?? null;
}

export function writeSlashCommandCache(
  key: string,
  result: ListSlashCommandsResult,
  expectedGeneration?: number,
): boolean {
  const state = getSlashCommandCacheState();
  if (expectedGeneration !== undefined && expectedGeneration !== state.generation) {
    return false;
  }
  if (state.cache.has(key)) {
    state.cache.delete(key);
  }
  state.cache.set(key, result);
  while (state.cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = state.cache.keys().next().value;
    if (oldestKey === undefined) break;
    state.cache.delete(oldestKey);
  }
  return true;
}

export function evictSlashCommandCacheForDevice(deviceId: string): void {
  const target = deviceId.trim();
  if (!target) return;
  const { cache } = getSlashCommandCacheState();
  for (const key of cache.keys()) {
    const parts = key.split(KEY_SEPARATOR);
    if (parts[1] === target) {
      cache.delete(key);
    }
  }
}

export function resetSlashCommandCache(): void {
  const state = getSlashCommandCacheState();
  state.generation += 1;
  state.cache.clear();
}
