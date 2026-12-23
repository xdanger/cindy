import type { ToolStepInput } from '../toolStepInput';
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

function buildEditedFiles(input: Exclude<ToolStepInput, { kind: 'command' }>): PatchedFile[] {
  switch (input.kind) {
    case 'fileChange':
      return input.changes.map((change) =>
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
    case 'applyPatch':
      return parseApplyPatch(input.patch);
    case 'replacements':
      return [patchedFile(input.path, 'modified', diffReplacements(input.replacements))];
    case 'newFile':
      return [patchedFile(input.path, 'added', diffNewFile(input.content))];
  }
}

export function resolveToolStepView(
  step: Pick<ActivityStep, 'category' | 'toolInput'>,
): ToolStepView {
  const input = step.toolInput;
  if (!input) return null;
  if (step.category === 'command') {
    return input.kind === 'command'
      ? { kind: 'command', command: input.command, cwd: input.cwd }
      : null;
  }
  if (step.category === 'edit' && input.kind !== 'command') {
    const files = buildEditedFiles(input).filter(
      (file) => file.hunks.length > 0 || file.status === 'deleted' || file.status === 'renamed',
    );
    return files.length > 0 ? { kind: 'edits', files } : null;
  }
  return null;
}
