import type { Parser, Processor } from 'unified';

interface SourcePoint {
  line: number;
  column: number;
  offset?: number;
}

interface SyntaxNode {
  type: string;
  children?: SyntaxNode[];
  position?: { start: SourcePoint; end: SourcePoint };
}

const BULLET = String.raw`[•◦▪](?=[\t ]+\S)`;
export const unicodeListMarkerAtStart = new RegExp(String.raw`^ *${BULLET}`);
const candidateLine = new RegExp(String.raw`^(?:[\t ]*>)*([\t  ]*)${BULLET}`);

interface Candidate {
  line: number;
  offset: number;
  markerColumn: number;
  prefix: string;
  requiresParent: boolean;
}

function walk(
  node: SyntaxNode,
  visitor: (node: SyntaxNode, parent: SyntaxNode | undefined) => boolean | void,
  parent?: SyntaxNode,
): boolean {
  if (visitor(node, parent) === false) return false;
  for (const child of node.children ?? []) {
    if (!walk(child, visitor, node)) return false;
  }
  return true;
}

function collectCandidates(lines: string[], tree: SyntaxNode, source: string): Candidate[] {
  const candidates: Candidate[] = [];
  let offset = 0;
  for (let index = 0; index < lines.length; index += 2) {
    const match = candidateLine.exec(lines[index]!);
    if (match) {
      const prefix = match[1]!;
      const markerColumn = match[0].length - 1;
      candidates.push({
        line: index / 2,
        offset: offset + markerColumn,
        markerColumn,
        prefix,
        requiresParent: prefix.includes(' '),
      });
    }
    offset += lines[index]!.length + (lines[index + 1]?.length ?? 0);
  }

  const eligible: Candidate[] = [];
  let index = 0;
  walk(tree, (node, parent) => {
    if (index === candidates.length) return false;
    if (node.type !== 'text' && node.type !== 'code') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const indentedCode = node.type === 'code' && !/^(?:```|~~~)/.test(source.slice(start, start + 3));
    if (!indentedCode && !(node.type === 'text' && parent?.type === 'paragraph')) return;
    while (index < candidates.length && candidates[index]!.offset < end) {
      const candidate = candidates[index++]!;
      if (candidate.offset >= start) {
        eligible.push({ ...candidate, requiresParent: candidate.requiresParent || indentedCode });
      }
    }
  });
  return eligible;
}

function normalize(lines: string[], candidates: Candidate[]) {
  const normalized = [...lines];
  const markers = new Map<number, Candidate>();
  const growthBeforeLine: number[] = [];
  const expandedColumns = new Map<number, number[]>();
  let growth = 0;
  let next = 0;

  for (let index = 0; index < lines.length; index += 2) {
    const line = index / 2;
    growthBeforeLine.push(growth);
    const candidate = candidates[next];
    if (candidate?.line !== line) continue;
    next++;

    const { markerColumn } = candidate;
    const prefixColumn = markerColumn - candidate.prefix.length;
    const columns = Array.from(candidate.prefix.matchAll(/ /g), (hit) => prefixColumn + hit.index + 1);
    if (columns.length) expandedColumns.set(line, columns);
    growth += columns.length * 3;
    markers.set(candidate.offset + growth, candidate);
    normalized[index] =
      lines[index]!.slice(0, prefixColumn) +
      candidate.prefix.replaceAll(' ', '    ') +
      '-' +
      lines[index]!.slice(markerColumn + 1);
  }

  const restorePositions = (tree: SyntaxNode) => {
    if (!growth) return;
    const restorePoint = (point: SourcePoint): SourcePoint => {
      const line = point.line - 1;
      let shift = 0;
      for (const column of expandedColumns.get(line) ?? []) {
        if (point.column - shift <= column) break;
        shift += Math.min(3, point.column - shift - column);
      }
      return {
        ...point,
        column: point.column - shift,
        offset: point.offset === undefined ? undefined : point.offset - (growthBeforeLine[line] ?? 0) - shift,
      };
    };
    walk(tree, (node) => {
      if (!node.position) return;
      node.position = { start: restorePoint(node.position.start), end: restorePoint(node.position.end) };
    });
  };

  return { source: normalized.join(''), markers, restorePositions };
}

export function remarkUnicodeListMarkers(this: Processor): undefined {
  const parse = this.parser;
  if (!parse) return;
  const parseTree = (source: string, file: Parameters<Parser>[1]): SyntaxNode => parse(source, file);

  this.parser = (source, file) => {
    const tree = parseTree(source, file);
    if (!/[•◦▪]/.test(source)) return tree;
    const lines = source.split(/(\r\n|\r|\n)/);
    const candidates = collectCandidates(lines, tree, source);
    if (!candidates.length) return tree;

    const probe = normalize(lines, candidates);
    const result = parseTree(probe.source, file);
    const accepted = new Set<Candidate>();
    walk(result, (list, parent) => {
      if (list.type !== 'list') return;
      for (const item of list.children ?? []) {
        const candidate = probe.markers.get(item.position?.start.offset ?? -1);
        if (candidate && (!candidate.requiresParent || parent?.type === 'listItem')) accepted.add(candidate);
      }
    });

    if (!accepted.size) return tree;
    if (accepted.size === candidates.length) {
      probe.restorePositions(result);
      return result;
    }
    const final = normalize(
      lines,
      candidates.filter((candidate) => accepted.has(candidate)),
    );
    const finalTree = parseTree(final.source, file);
    final.restorePositions(finalTree);
    return finalTree;
  };
}
