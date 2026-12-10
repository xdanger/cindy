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
  agentBuiltin?: NaraAgentBuiltinSlashCommand[];
  agentSkill?: NaraAgentSkillSlashCommand[];
  builtinOk?: boolean;
  skillOk?: boolean;
}

export interface SlashCommandRange {
  start: number;
  end: number;
}
