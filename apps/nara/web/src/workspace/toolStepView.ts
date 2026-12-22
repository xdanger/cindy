import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { asRecord } from '../record';
import type { ActivityStep } from '../transcriptModel';
import {
  diffNewFile,
  diffReplacements,
  parseApplyPatch,
  parsePatchBody,
  patchedFile,
  type PatchedFile,
} from './lineDiff';

export type ToolStepView =
  | { kind: 'edits'; files: PatchedFile[] }
  | { kind: 'command'; command: string; cwd: string | null }
  | null;

const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function firstString(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

function parseInput(inputText: string | undefined): Record<string, unknown> | null {
  if (!inputText?.startsWith('{')) return null;
  try {
    return asRecord(JSON.parse(inputText));
  } catch {
    return null;
  }
}

const BEFORE_KEYS = ['old_string', 'oldString', 'oldText', 'old_text', 'TargetContent'] as const;
const AFTER_KEYS = ['new_string', 'newString', 'newText', 'new_text', 'ReplacementContent'] as const;
const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'TargetFile'] as const;
const CONTENT_KEYS = ['content', 'contents', 'CodeContent', 'file_text'] as const;
const PATCH_KEYS = ['patch', 'input', 'patchText', 'command'] as const;

function readReplacement(raw: unknown): { before: string; after: string } | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const before = firstString(rec, BEFORE_KEYS);
  const after = firstString(rec, AFTER_KEYS);
  return before === null && after === null ? null : { before: before ?? '', after: after ?? '' };
}

function readEditedFiles(input: Record<string, unknown>): PatchedFile[] {
  const described = describeToolUse('file_change', input);
  if (described.kind === 'fileChange') {
    return described.changes.map((change) =>
      patchedFile(
        change.path,
        change.action === 'add'
          ? 'added'
          : change.action === 'delete'
            ? 'deleted'
            : change.action === 'move'
              ? 'renamed'
              : 'modified',
        change.action === 'add' && !/^@@/m.test(change.diff)
          ? diffNewFile(change.diff)
          : parsePatchBody(change.diff),
        change.movePath ?? null,
      ),
    );
  }
  const patch = firstString(input, PATCH_KEYS);
  if (patch?.includes('*** Begin Patch')) return parseApplyPatch(patch);

  const path = firstString(input, PATH_KEYS);
  if (!path) return [];
  const listed = [input.edits, input.ReplacementChunks].find(Array.isArray) as unknown[] | undefined;
  const replacements = (listed ?? [input])
    .map(readReplacement)
    .filter((item): item is { before: string; after: string } => item !== null);
  if (replacements.length > 0) {
    return [patchedFile(path, 'modified', diffReplacements(replacements))];
  }
  const content = firstString(input, CONTENT_KEYS);
  return content === null ? [] : [patchedFile(path, 'added', diffNewFile(content))];
}

export function resolveToolStepView(
  step: Pick<ActivityStep, 'category' | 'inputText'>,
): ToolStepView {
  if (step.category !== 'edit' && step.category !== 'command') return null;
  const input = parseInput(step.inputText);
  if (step.category === 'edit') {
    const patchText = !input && step.inputText?.includes('*** Begin Patch') ? step.inputText : null;
    const files = (patchText ? parseApplyPatch(patchText) : input ? readEditedFiles(input) : []).filter(
      (file) => file.hunks.length > 0 || file.status === 'deleted' || file.status === 'renamed',
    );
    return files.length > 0 ? { kind: 'edits', files } : null;
  }
  const command = input
    ? firstString(input, ['displayCommand', 'command', 'CommandLine', 'cmd'])
    : (step.inputText ?? null);
  if (!command?.trim()) return null;
  return {
    kind: 'command',
    command: command.trim(),
    cwd: input ? firstString(input, ['cwd', 'workdir', 'Cwd']) : null,
  };
}
