import { useEffect, useMemo, useState } from 'react';
import type {
  SvgSourceInfo,
  SvgToRichVectorOptions,
  SvgToRichVectorResult,
} from '@cindy/maker-shared/svg-to-rich-vector';
import type { Processor } from 'unified';
import { useDarkTheme } from './mermaidDiagram';

export const RAW_NARA_SVG_OPEN_PROP = 'data-nara-svg-open';

const SVG_MAX_SOURCE_BYTES = 128 * 1024;

export interface SvgTools {
  svgToRichVector: (source: string, options?: SvgToRichVectorOptions) => SvgToRichVectorResult;
  svgSourceInfo: (source: string) => SvgSourceInfo;
  svgDataUrl: (source: string) => string;
}

let loadedTools: SvgTools | null = null;
let toolsLoading: Promise<SvgTools> | null = null;

export function loadSvgTools(): Promise<SvgTools> {
  if (loadedTools) return Promise.resolve(loadedTools);
  if (!toolsLoading) {
    const started = import('@cindy/maker-shared/svg-to-rich-vector').then((mod) => {
      const resolved: SvgTools = {
        svgToRichVector: mod.svgToRichVector,
        svgSourceInfo: mod.svgSourceInfo,
        svgDataUrl: mod.svgDataUrl,
      };
      loadedTools = resolved;
      return resolved;
    });
    toolsLoading = started;
    started.catch(() => {
      if (toolsLoading === started) toolsLoading = null;
    });
  }
  return toolsLoading;
}

export interface SvgVectorState {
  result: SvgToRichVectorResult | null;
  info: SvgSourceInfo | null;
  tools: SvgTools | null;
  dark: boolean;
  busy: boolean;
}

export function useSvgVector(source: string, open: boolean): SvgVectorState {
  const dark = useDarkTheme();
  const [tools, setTools] = useState<SvgTools | null>(() => loadedTools);
  const [loadFailed, setLoadFailed] = useState(false);
  const oversizedBeforeLoad = !open && !tools && source.length > SVG_MAX_SOURCE_BYTES;
  const emptyBeforeLoad = !open && !tools && source.trim().length === 0;
  const needsLoad = !open && !tools && !loadFailed && !oversizedBeforeLoad && !emptyBeforeLoad;

  useEffect(() => {
    if (!needsLoad) return;
    let alive = true;
    void loadSvgTools().then(
      (resolved) => {
        if (alive) setTools(resolved);
      },
      () => {
        if (alive) setLoadFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [needsLoad]);

  const scheme = dark ? 'dark' : 'light';
  const result = useMemo<SvgToRichVectorResult | null>(() => {
    if (open) return null;
    if (oversizedBeforeLoad) return { ok: false, reason: 'too-large' };
    if (emptyBeforeLoad) return { ok: false, reason: 'empty' };
    if (!tools) return null;
    return tools.svgToRichVector(source, { colorScheme: scheme });
  }, [open, oversizedBeforeLoad, emptyBeforeLoad, tools, source, scheme]);

  const info = useMemo<SvgSourceInfo | null>(
    () => (open || !tools ? null : tools.svgSourceInfo(source)),
    [open, tools, source],
  );

  return { result, info, tools, dark, busy: needsLoad };
}

interface FenceCompileContext {
  stack: Array<{ type: string }>;
}

interface MdastLikeNode {
  type: string;
  lang?: string | null;
  data?: { hProperties?: Record<string, string> };
  children?: MdastLikeNode[];
}

const openedFences = new WeakSet<object>();
const closedFences = new WeakSet<object>();

function walkNodes(node: MdastLikeNode, visitNode: (entry: MdastLikeNode) => void): void {
  visitNode(node);
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) {
    walkNodes(child, visitNode);
  }
}

export function remarkMarkOpenSvgFences(this: Processor) {
  const data = this.data() as {
    fromMarkdownExtensions?: Array<{
      enter?: {
        codeFencedFence?: (this: FenceCompileContext) => void;
      };
    }>;
  };
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      codeFencedFence() {
        for (let index = this.stack.length - 1; index >= 0; index -= 1) {
          const node = this.stack[index];
          if (!node || node.type !== 'code') continue;
          if (openedFences.has(node)) closedFences.add(node);
          else openedFences.add(node);
          return;
        }
      },
    },
  });
  return (tree: MdastLikeNode) => {
    walkNodes(tree, (node) => {
      if (node.type !== 'code' || typeof node.lang !== 'string') return;
      if (node.lang.toLowerCase() !== 'svg' || closedFences.has(node)) return;
      const nodeData = (node.data ??= {});
      const hProperties = (nodeData.hProperties ??= {});
      hProperties[RAW_NARA_SVG_OPEN_PROP] = 'true';
    });
  };
}
