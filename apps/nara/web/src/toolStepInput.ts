import { describeToolUse, type ToolUseDescriptor } from '@cindy/maker-shared/tool-use-descriptor';
import { asRecord } from './record';

export type ToolFileChange = Extract<ToolUseDescriptor, { kind: 'fileChange' }>['changes'][number];

export interface ToolEditReplacement {
  before: string;
  after: string;
}

export type ToolStepInput =
  | { kind: 'command'; command: string; cwd: string | null }
  | { kind: 'fileChange'; changes: readonly ToolFileChange[] }
  | { kind: 'applyPatch'; patch: string }
  | { kind: 'replacements'; path: string; replacements: readonly ToolEditReplacement[] }
  | { kind: 'newFile'; path: string; content: string };

export interface ApplyPatchEntry {
  action: 'Add' | 'Update' | 'Delete';
  path: string;
  movePath?: string;
}

const COMMAND_KEYS = ['displayCommand', 'command', 'CommandLine', 'cmd'] as const;
const CWD_KEYS = ['cwd', 'workdir', 'Cwd'] as const;
const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'TargetFile'] as const;
const BEFORE_KEYS = ['old_string', 'oldString', 'oldText', 'old_text', 'TargetContent'] as const;
const AFTER_KEYS = ['new_string', 'newString', 'newText', 'new_text', 'ReplacementContent'] as const;
const CONTENT_KEYS = ['content', 'contents', 'CodeContent', 'file_text'] as const;
const PATCH_KEYS = ['patch', 'input', 'patchText', ...COMMAND_KEYS] as const;

const APPLY_PATCH_FILE_RE = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const APPLY_PATCH_MOVE_RE = /^\*\*\* Move to: (.+)$/;
const APPLY_PATCH_BOUNDARY_RE = /^\*\*\* (?:Begin|End) Patch/;
const APPLY_PATCH_HEADER_RE = /^\*\*\* (?:Add|Update|Delete) File: .+/m;

function firstString(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

function firstNonEmptyString(
  rec: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function isApplyPatchText(text: string): boolean {
  return text.includes('*** Begin Patch') || APPLY_PATCH_HEADER_RE.test(text);
}

function readApplyPatchText(rawInput: unknown, inp: Record<string, unknown> | null): string | null {
  if (typeof rawInput === 'string' && isApplyPatchText(rawInput)) {
    return rawInput;
  }
  if (!inp) return null;
  for (const key of PATCH_KEYS) {
    const value = inp[key];
    if (typeof value === 'string' && isApplyPatchText(value)) {
      return value;
    }
  }
  return null;
}

function readReplacement(raw: unknown): ToolEditReplacement | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const before = firstString(rec, BEFORE_KEYS);
  const after = firstString(rec, AFTER_KEYS);
  return before === null && after === null ? null : { before: before ?? '', after: after ?? '' };
}

export function readToolCommandCwd(inp: Record<string, unknown> | null): string | null {
  return firstNonEmptyString(inp, CWD_KEYS);
}

export function readToolCommandInput(
  inp: Record<string, unknown> | null,
): { command: string; cwd: string | null } | null {
  const command = firstNonEmptyString(inp, COMMAND_KEYS);
  if (!command) return null;
  return { command, cwd: readToolCommandCwd(inp) };
}

export function readToolFilePath(inp: Record<string, unknown> | null): string | null {
  return firstNonEmptyString(inp, PATH_KEYS);
}

export function extractApplyPatchEntries(patch: string): ApplyPatchEntry[] {
  const entries: ApplyPatchEntry[] = [];
  let current: ApplyPatchEntry | null = null;
  for (const line of patch.replace(/\r\n?/g, '\n').split('\n')) {
    const fileMatch = APPLY_PATCH_FILE_RE.exec(line);
    if (fileMatch) {
      const path = fileMatch[2]!.trim();
      current = path ? { action: fileMatch[1] as ApplyPatchEntry['action'], path } : null;
      if (current) entries.push(current);
      continue;
    }
    if (APPLY_PATCH_BOUNDARY_RE.test(line)) {
      current = null;
      continue;
    }
    const moveMatch = APPLY_PATCH_MOVE_RE.exec(line);
    if (moveMatch && current) {
      const movePath = moveMatch[1]!.trim();
      if (movePath) current.movePath = movePath;
    }
  }
  return entries;
}

export function parseEditToolInput(
  rawInput: unknown,
  inp: Record<string, unknown> | null,
): ToolStepInput | null {
  if (inp) {
    const described = describeToolUse('file_change', inp);
    if (described.kind === 'fileChange') {
      return { kind: 'fileChange', changes: described.changes };
    }
  }

  const patch = readApplyPatchText(rawInput, inp);
  if (patch) return { kind: 'applyPatch', patch };

  const path = readToolFilePath(inp);
  if (!inp || !path) return null;

  const listed = [inp.edits, inp.ReplacementChunks].find(Array.isArray) as unknown[] | undefined;
  const replacements = (listed ?? [inp])
    .map(readReplacement)
    .filter((item): item is ToolEditReplacement => item !== null);
  if (replacements.length > 0) {
    return { kind: 'replacements', path, replacements };
  }

  const content = firstString(inp, CONTENT_KEYS);
  if (content !== null) {
    return { kind: 'newFile', path, content };
  }

  return null;
}

export function sameToolStepInput(
  a: ToolStepInput | undefined,
  b: ToolStepInput | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'command' && b.kind === 'command') {
    return a.command === b.command && a.cwd === b.cwd;
  }
  if (a.kind === 'applyPatch' && b.kind === 'applyPatch') {
    return a.patch === b.patch;
  }
  if (a.kind === 'newFile' && b.kind === 'newFile') {
    return a.path === b.path && a.content === b.content;
  }
  if (a.kind === 'replacements' && b.kind === 'replacements') {
    return (
      a.path === b.path &&
      a.replacements.length === b.replacements.length &&
      a.replacements.every(
        (item, index) =>
          item.before === b.replacements[index]!.before &&
          item.after === b.replacements[index]!.after,
      )
    );
  }
  if (a.kind === 'fileChange' && b.kind === 'fileChange') {
    return (
      a.changes.length === b.changes.length &&
      a.changes.every((item, index) => {
        const other = b.changes[index]!;
        return (
          item.action === other.action &&
          item.path === other.path &&
          item.movePath === other.movePath &&
          item.diff === other.diff
        );
      })
    );
  }
  return false;
}
