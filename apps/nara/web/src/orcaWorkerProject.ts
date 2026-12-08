import type { MessageKey } from './i18n/en';
import type {
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
} from './types';

export const ORCA_WORKER_PROJECT_UNSUPPORTED_CODE = 'ORCA_WORKER_PROJECT_UNSUPPORTED';

export const ORCA_WORKER_PROJECT_CONTEXT_CHANNEL = 'maker:worker:project-context';

export interface OrcaWorkerDirectoryFields {
  workingDir?: string;
  projectPath?: string;
  workerDialogue?: true;
}

type ProjectPlacement = OrcaWorkerDirectoryFields & { executionDeviceId?: string };

export type OrcaWorkerDirectoryChoice =
  | { kind: 'lead' }
  | { kind: 'dialogue' }
  | { kind: 'folder'; path: string };

export function hasOrcaWorkerProjectFields(placement: ProjectPlacement): boolean {
  return (
    !placement.executionDeviceId &&
    (placement.workingDir !== undefined ||
      placement.projectPath !== undefined ||
      placement.workerDialogue === true)
  );
}

export function readOrcaWorkerProjectSupport(
  cap: { supportsOrcaWorkerProject?: boolean; supportsOrcaWorkerDialogue?: boolean } | null,
): OrcaWorkerProjectSupport {
  const project = cap?.supportsOrcaWorkerProject === true;
  return { project, dialogue: project && cap?.supportsOrcaWorkerDialogue === true };
}

export function orcaWorkerProjectAllowed(
  support: OrcaWorkerProjectSupport | null,
  placement: ProjectPlacement,
): boolean {
  if (!hasOrcaWorkerProjectFields(placement)) return true;
  if (!support?.project) return false;
  return placement.workerDialogue !== true || support.dialogue;
}

export function orcaWorkerProjectUnsupportedError(): Error {
  return new Error(
    `[${ORCA_WORKER_PROJECT_UNSUPPORTED_CODE}] controlled device could not confirm Worker project support`,
  );
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function parseOrcaWorkerProjectInfo(
  raw: unknown,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): OrcaWorkerProjectInfo {
  const row = raw as Record<string, unknown> | null;
  const directory = typeof row?.directory === 'string' ? row.directory : null;
  if (directory === null || (!directory && !allowEmpty)) throw new Error('Invalid Worker project selection');
  return {
    directory,
    baseRepo: readString(row?.baseRepo),
    exists: Boolean(directory) && row?.exists === true,
  };
}

export function parseOrcaWorkerProjectContext(raw: unknown): OrcaWorkerProjectContext {
  const row = raw as Record<string, unknown> | null;
  if (!row || !Array.isArray(row.projects)) throw new Error('Invalid Worker project context');
  const inherited = parseOrcaWorkerProjectInfo(row.inherited, { allowEmpty: true });
  const projects: OrcaWorkerProjectContext['projects'] = [];
  for (const item of row.projects) {
    const project = item as Record<string, unknown> | null;
    const path = readString(project?.path);
    if (!path) continue;
    projects.push({ path, name: readString(project?.name) ?? path, missing: project?.missing === true });
  }
  return {
    recordedDirectory: readString(row.recordedDirectory) ?? inherited.directory,
    inherited,
    dialogue: row.dialogue === true,
    projects,
  };
}

export function orcaWorkerDirectoryFields(
  choice: OrcaWorkerDirectoryChoice,
  target: {
    executionDeviceId?: string;
    context?: OrcaWorkerProjectContext | null;
    probed?: OrcaWorkerProjectInfo | null;
  },
): OrcaWorkerDirectoryFields {
  if (target.executionDeviceId) return choice.kind === 'folder' ? { workingDir: choice.path } : {};
  if (choice.kind === 'dialogue') return { workerDialogue: true };
  if (!target.context) return {};
  if (choice.kind === 'lead') {
    const { inherited, recordedDirectory } = target.context;
    return inherited.exists && inherited.directory !== recordedDirectory
      ? { workingDir: inherited.directory }
      : {};
  }
  if (!target.probed) return {};
  const { context, probed } = target;
  return {
    ...(probed.directory !== context.inherited.directory
      ? { projectPath: probed.baseRepo ?? probed.directory }
      : {}),
    ...(probed.directory !== context.recordedDirectory ? { workingDir: probed.directory } : {}),
  };
}

export type OrcaWorkerDirectoryRefusal = 'unsupported' | 'directory' | 'deviceUnreachable';

export const ORCA_WORKER_DIRECTORY_REFUSAL_KEYS: Readonly<
  Record<OrcaWorkerDirectoryRefusal, MessageKey>
> = {
  unsupported: 'orca.workerDir.refused.unsupported',
  directory: 'orca.workerDir.refused.directory',
  deviceUnreachable: 'orca.workerDir.refused.deviceUnreachable',
};

const LEAD_DIRECTORY_REJECTIONS = [
  'working_dir is unavailable or collaboration is disabled for that directory; no Worker was started',
  'working_dir must be an existing absolute directory on the Worker host',
  'Absolute workingDir required',
  'Absolute projectPath required',
];
const EXECUTION_DIRECTORY_REJECTIONS = [
  'working_dir must be an absolute directory on the execution device',
  '上找不到这个目录或不允许使用',
];
const EXECUTION_DIRECTORY_CODES = new Set([
  'REMOTE_WORKDIR_NOT_FOUND',
  'REMOTE_WORKDIR_NOT_DIRECTORY',
  'REMOTE_WORKDIR_INVALID',
  'REMOTE_WORKDIR_UNAVAILABLE',
]);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === 'string' ? err : '';
}

function errorCodes(err: unknown): string[] {
  const field =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? [(err as { code: string }).code]
      : [];
  const bracketed = Array.from(errorText(err).matchAll(/\[([A-Z][A-Z0-9_]*)\]/g), (match) => match[1]!);
  return [...field, ...bracketed].map((code) => code.replace(/^DEVICE_LINK_/, ''));
}

export function readOrcaWorkerDirectoryRefusal(
  err: unknown,
  placement: ProjectPlacement,
): OrcaWorkerDirectoryRefusal | null {
  const codes = errorCodes(err);
  if (codes.includes(ORCA_WORKER_PROJECT_UNSUPPORTED_CODE)) return 'unsupported';
  const text = errorText(err);
  if (placement.executionDeviceId) {
    if (codes.includes('REMOTE_AGENT_DEVICE_UNREACHABLE')) return 'deviceUnreachable';
    if (codes.some((code) => EXECUTION_DIRECTORY_CODES.has(code))) return 'directory';
    if (
      placement.workingDir &&
      codes.includes('INVALID_PARAMS') &&
      EXECUTION_DIRECTORY_REJECTIONS.some((message) => text.includes(message))
    ) {
      return 'directory';
    }
    return null;
  }
  if (
    hasOrcaWorkerProjectFields(placement) &&
    codes.includes('INVALID_PARAMS') &&
    LEAD_DIRECTORY_REJECTIONS.some((message) => text.includes(message))
  ) {
    return 'directory';
  }
  return null;
}
