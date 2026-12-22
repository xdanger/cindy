export type ProjectArchiveBlock = 'pinned' | 'attached' | 'running';
export type ProjectArchiveOutcome = 'updated' | 'changed' | ProjectArchiveBlock;

export interface ProjectArchiveCandidate {
  sessionId: string;
  blocked: ProjectArchiveBlock | null;
  hasWorktree: boolean;
}

const BLOCKS: readonly string[] = ['pinned', 'attached', 'running'];

function isBlock(value: unknown): value is ProjectArchiveBlock {
  return typeof value === 'string' && BLOCKS.includes(value);
}

export function parseProjectArchivePreview(raw: unknown): ProjectArchiveCandidate[] {
  if (!Array.isArray(raw)) throw new Error('Invalid project archive preview');
  return raw.flatMap((entry): ProjectArchiveCandidate[] => {
    const row = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
    if (!row || typeof row.id !== 'string' || !row.id) return [];
    return [
      {
        sessionId: row.id,
        blocked: row.blocked === null ? null : isBlock(row.blocked) ? row.blocked : 'attached',
        hasWorktree: row.hasWorktree !== false,
      },
    ];
  });
}

export function parseProjectArchiveOutcome(raw: unknown): ProjectArchiveOutcome {
  if (raw === 'updated' || raw === 'changed' || isBlock(raw)) return raw;
  throw new Error('Invalid project archive result');
}
