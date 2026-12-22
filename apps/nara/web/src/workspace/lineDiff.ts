import type { TurnChangeKind, TurnDiffHunk, TurnDiffLine } from '../net/gitReview';

export interface PatchedFile {
  path: string;
  movedTo: string | null;
  status: TurnChangeKind;
  additions: number;
  deletions: number;
  hunks: TurnDiffHunk[];
}

const MAX_LCS_CELLS = 1_000_000;
const CONTEXT_LINES = 3;

type EditType = TurnDiffLine['type'];

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function diffMiddle(before: readonly string[], after: readonly string[]): Array<[EditType, string]> {
  const rows = before.length;
  const cols = after.length;
  const replaceAll = (): Array<[EditType, string]> => [
    ...before.map((line): [EditType, string] => ['delete', line]),
    ...after.map((line): [EditType, string] => ['add', line]),
  ];
  if (rows === 0 || cols === 0 || rows * cols > MAX_LCS_CELLS) return replaceAll();
  const width = cols + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        before[i] === after[j]
          ? lengths[(i + 1) * width + j + 1]! + 1
          : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const edits: Array<[EditType, string]> = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      edits.push(['context', before[i]!]);
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
      edits.push(['delete', before[i]!]);
      i += 1;
    } else {
      edits.push(['add', after[j]!]);
      j += 1;
    }
  }
  while (i < rows) edits.push(['delete', before[i++]!]);
  while (j < cols) edits.push(['add', after[j++]!]);
  return edits;
}

function editScript(before: readonly string[], after: readonly string[]): Array<[EditType, string]> {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  return [
    ...before.slice(0, head).map((line): [EditType, string] => ['context', line]),
    ...diffMiddle(
      before.slice(head, before.length - tail),
      after.slice(head, after.length - tail),
    ),
    ...before.slice(before.length - tail).map((line): [EditType, string] => ['context', line]),
  ];
}

function toHunk(
  index: number,
  edits: ReadonlyArray<[EditType, string]>,
  numbered: { oldStart: number; newStart: number } | null,
  header = '',
): TurnDiffHunk {
  let oldLine = numbered?.oldStart ?? 0;
  let newLine = numbered?.newStart ?? 0;
  const lines = edits.map(([type, content], lineIndex): TurnDiffLine => {
    const line: TurnDiffLine = {
      index: lineIndex,
      type,
      content,
      raw: content,
      oldLineNumber: numbered && type !== 'add' ? oldLine : null,
      newLineNumber: numbered && type !== 'delete' ? newLine : null,
    };
    if (type !== 'add') oldLine += 1;
    if (type !== 'delete') newLine += 1;
    return line;
  });
  return {
    index,
    header,
    oldStart: numbered?.oldStart ?? 0,
    oldLines: lines.filter((line) => line.type !== 'add').length,
    newStart: numbered?.newStart ?? 0,
    newLines: lines.filter((line) => line.type !== 'delete').length,
    section: '',
    lines,
  };
}

function trimContext(edits: ReadonlyArray<[EditType, string]>): Array<Array<[EditType, string]>> {
  const keep = new Array<boolean>(edits.length).fill(false);
  edits.forEach(([type], index) => {
    if (type === 'context') return;
    for (
      let near = Math.max(0, index - CONTEXT_LINES);
      near <= Math.min(edits.length - 1, index + CONTEXT_LINES);
      near += 1
    ) {
      keep[near] = true;
    }
  });
  const groups: Array<Array<[EditType, string]>> = [];
  let current: Array<[EditType, string]> | null = null;
  edits.forEach((edit, index) => {
    if (!keep[index]) {
      current = null;
      return;
    }
    if (!current) {
      current = [];
      groups.push(current);
    }
    current.push(edit);
  });
  return groups;
}

export function diffReplacements(
  replacements: ReadonlyArray<{ before: string; after: string }>,
): TurnDiffHunk[] {
  return replacements
    .flatMap(({ before, after }) => trimContext(editScript(splitLines(before), splitLines(after))))
    .map((edits, index) => toHunk(index, edits, null));
}

export function diffNewFile(content: string): TurnDiffHunk[] {
  const lines = splitLines(content);
  if (lines.length === 0) return [];
  return [
    toHunk(
      0,
      lines.map((line): [EditType, string] => ['add', line]),
      { oldStart: 0, newStart: 1 },
    ),
  ];
}

const HUNK_HEADER_RE = /^@@+(?: -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@+)?(.*)$/;

export function parsePatchBody(body: string): TurnDiffHunk[] {
  const hunks: TurnDiffHunk[] = [];
  let edits: Array<[EditType, string]> = [];
  let header = '';
  let numbered: { oldStart: number; newStart: number } | null = null;
  let insideHunk = false;
  const flush = () => {
    if (edits.length > 0) hunks.push(toHunk(hunks.length, edits, numbered, header));
    edits = [];
  };
  for (const line of splitLines(body)) {
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      flush();
      insideHunk = true;
      numbered =
        match[1] && match[2] ? { oldStart: Number(match[1]), newStart: Number(match[2]) } : null;
      header = (match[3] ?? '').trim();
      continue;
    }
    if (!insideHunk && /^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(line)) {
      continue;
    }
    if (line.startsWith('\\') || line === '*** End of File') continue;
    if (line.startsWith('+')) edits.push(['add', line.slice(1)]);
    else if (line.startsWith('-')) edits.push(['delete', line.slice(1)]);
    else edits.push(['context', line.startsWith(' ') ? line.slice(1) : line]);
  }
  flush();
  return hunks;
}

export function patchedFile(
  path: string,
  status: TurnChangeKind,
  hunks: TurnDiffHunk[],
  movedTo: string | null = null,
): PatchedFile {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add') additions += 1;
      else if (line.type === 'delete') deletions += 1;
    }
  }
  return { path, movedTo, status, additions, deletions, hunks };
}

const PATCH_FILE_RE = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const PATCH_MOVE_RE = /^\*\*\* Move to: (.+)$/;

export function parseApplyPatch(patch: string): PatchedFile[] {
  const files: PatchedFile[] = [];
  let open: { action: string; path: string; movedTo: string | null; body: string[] } | null = null;
  const flush = () => {
    if (!open) return;
    const { action, path, movedTo, body } = open;
    const status: TurnChangeKind =
      action === 'Add' ? 'added' : action === 'Delete' ? 'deleted' : movedTo ? 'renamed' : 'modified';
    const hunks =
      action === 'Add'
        ? diffNewFile(body.map((line) => line.replace(/^\+/, '')).join('\n'))
        : parsePatchBody(body.join('\n'));
    files.push(patchedFile(path, status, hunks, movedTo));
    open = null;
  };
  for (const line of patch.replace(/\r\n?/g, '\n').split('\n')) {
    const file = PATCH_FILE_RE.exec(line);
    if (file) {
      flush();
      open = { action: file[1]!, path: file[2]!.trim(), movedTo: null, body: [] };
      continue;
    }
    if (/^\*\*\* (Begin|End) Patch/.test(line)) {
      flush();
      continue;
    }
    const move = PATCH_MOVE_RE.exec(line);
    if (move && open) {
      open.movedTo = move[1]!.trim();
      continue;
    }
    open?.body.push(line);
  }
  flush();
  return files;
}
