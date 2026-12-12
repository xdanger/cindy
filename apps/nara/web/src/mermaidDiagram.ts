import type { MermaidConfig, ParseResult } from 'mermaid';
import { useEffect, useId, useRef, useState } from 'react';

type Mermaid = (typeof import('mermaid'))['default'];
type Repair = (typeof import('@cindy/maker-shared/mermaid-autofix'))['repairMermaidSource'];

interface MermaidTools {
  mermaid: Mermaid;
  repair: Repair;
}

interface FlowVertexLike {
  id: string;
  type?: string;
  icon?: unknown;
  img?: unknown;
}

interface ParsedDiagram {
  db?: {
    getData?: () => { nodes?: readonly ({ img?: unknown } | undefined)[] };
    getActors?: () => Map<string, { properties?: { icon?: unknown } }>;
    getVertices?: () => Map<string, FlowVertexLike>;
  };
}

class PictureBlockedError extends Error {
  constructor() {
    super('picture');
  }
}

const NODE_FONT_SIZE = '15px';
const BRANCH_FONT_SIZE = '13px';
const DATABASE_CLASS = 'cindyDatabaseCard';
const RANK_SPACING = 52;
const MERMAID_MAX_SOURCE_CHARS = 50_000;

const LABEL_FORBIDDEN_TAGS = [
  'style',
  'img',
  'image',
  'picture',
  'source',
  'video',
  'audio',
  'object',
  'embed',
  'iframe',
  'link',
];

const DATABASE_CSS = `
  .node.${DATABASE_CLASS} .label > * > div {
    box-sizing: border-box;
    padding-left: 24px;
  }
  .node rect.label-container.database {
    fill: color-mix(in srgb, var(--nara-blue) 4%, var(--nara-elevated));
    stroke: color-mix(in srgb, var(--nara-blue) 30%, var(--nara-elevated));
  }
  .node .database-icon path {
    fill: none;
    stroke: color-mix(in srgb, var(--nara-blue) 80%, var(--nara-fg));
    stroke-width: 1.6px;
    stroke-linejoin: round;
  }
`;

const FLOWCHART_CSS = `
  .node :is(.label-container, .outer-path),
  .node :is(.label-container, .outer-path) :is(rect, circle, ellipse, polygon, path) {
    fill: color-mix(in srgb, var(--nara-fg) 4%, var(--nara-elevated));
    stroke: color-mix(in srgb, var(--nara-fg) 24%, var(--nara-elevated));
  }
  .node :is(.label-container, .outer-path) :is(rect, circle, ellipse, polygon, path)[fill="none"] {
    fill: none;
  }
  .node :is(.label-container, .outer-path) :is(rect, circle, ellipse, polygon, path)[stroke="none"] {
    stroke: none;
  }
  .node rect.basic.label-container:not([rx]), .cluster rect {
    rx: 14px;
    ry: 14px;
  }
  .node .nodeLabel p {
    text-align: center;
  }
  .node .label > :has(> div) {
    overflow: visible;
  }
  .node .label-container.decision {
    fill: color-mix(in srgb, var(--nara-blue) 8%, var(--nara-elevated));
    stroke: color-mix(in srgb, var(--nara-blue) 50%, var(--nara-elevated));
    stroke-linejoin: round;
  }
  .cluster rect {
    fill: var(--nara-elevated);
    stroke: var(--nara-border);
  }
  .node .label, .cluster-label, .flowchartTitleText {
    font-weight: 500;
  }
  .label text, .label span, .cluster-label span, .cluster-label text, .flowchartTitleText {
    color: var(--nara-fg);
    fill: var(--nara-fg);
  }
  .flowchart-link, .marker {
    stroke: color-mix(in srgb, var(--nara-fg) 52%, var(--nara-elevated));
  }
  .flowchart-link { stroke-linejoin: round; stroke-linecap: round; }
  .flowchart-link.edge-thickness-normal:not(.edge-thickness-thick) {
    stroke-width: 1.5px;
  }
  .marker {
    fill: color-mix(in srgb, var(--nara-fg) 52%, var(--nara-elevated));
  }
  .marker[id$="-pointEnd"] .arrowMarkerPath, .marker[id$="-pointStart"] .arrowMarkerPath {
    stroke: none;
  }
  .edgeLabel, .edgeLabel p, .labelBkg {
    background-color: transparent;
  }
  .edgeLabel .labelBkg:has(.edgeLabel:not(:empty)) {
    padding: 3px 8px;
    border-radius: 12px;
    background-color: var(--nara-elevated);
    font-size: ${BRANCH_FONT_SIZE};
    font-weight: 500;
  }
  .edgeLabel rect {
    opacity: 1;
    fill: var(--nara-elevated);
  }
  .edgeLabel span, .edgeLabel text {
    fill: var(--nara-fg-secondary);
    color: var(--nara-fg-secondary);
  }
`;

const FLOWCHART_TOKENS = new Set((FLOWCHART_CSS + DATABASE_CSS).match(/--[a-z0-9-]+/g));

let toolsLoading: Promise<MermaidTools> | null = null;

function loadMermaid(): Promise<MermaidTools> {
  if (!toolsLoading) {
    const started = Promise.all([import('mermaid'), import('@cindy/maker-shared/mermaid-autofix')]).then(
      ([mod, fix]) => ({ mermaid: mod.default, repair: fix.repairMermaidSource }),
    );
    toolsLoading = started;
    started.catch(() => {
      if (toolsLoading === started) toolsLoading = null;
    });
  }
  return toolsLoading;
}

const systemDark = (): MediaQueryList | null =>
  typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function isDark(): boolean {
  const chosen = document.documentElement.getAttribute('data-theme');
  return chosen ? chosen === 'dark' : Boolean(systemDark()?.matches);
}

export function useDarkTheme(): boolean {
  const [dark, setDark] = useState(isDark);
  useEffect(() => {
    const update = () => setDark(isDark());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const system = systemDark();
    system?.addEventListener('change', update);
    return () => {
      observer.disconnect();
      system?.removeEventListener('change', update);
    };
  }, []);
  return dark;
}

export function inlineFlowchartColors(
  svg: SVGSVGElement,
  sourceElement?: Element | null,
  fallbackTokens?: Readonly<Record<string, string>>,
): void {
  if (!svg.classList.contains('flowchart')) return;
  const sourceStyle = sourceElement ? getComputedStyle(sourceElement) : null;
  const rootStyle = getComputedStyle(document.documentElement);
  const resolved = new Map<string, string>();
  for (const token of FLOWCHART_TOKENS) {
    const value =
      sourceStyle?.getPropertyValue(token).trim() ||
      fallbackTokens?.[token]?.trim() ||
      rootStyle.getPropertyValue(token).trim();
    if (!value) continue;
    svg.style.setProperty(token, value);
    resolved.set(token, value);
  }
  if (resolved.size === 0) return;
  for (const styleEl of svg.querySelectorAll('style')) {
    const css = styleEl.textContent;
    if (!css || !css.includes('var(--')) continue;
    styleEl.textContent = css.replace(/var\(\s*(--[a-z0-9-]+)\s*\)/g, (match, name: string) => {
      return resolved.get(name) ?? match;
    });
  }
}

export function shouldStyleFlowchart(parsed: ParseResult | false | void): boolean {
  if (!parsed) return false;
  const { diagramType, config } = parsed;
  return (
    (diagramType === 'flowchart-v2' ||
      diagramType === 'flowchart' ||
      diagramType === 'flowchart-elk') &&
    !config?.theme &&
    !config?.themeVariables &&
    !config?.themeCSS &&
    !config?.look
  );
}

function namesPicture(source: string): boolean {
  return (
    /<\s*(?:img|image|picture|source|video|audio|object|embed|iframe|link)\b/i.test(source) ||
    /^\s*(?:style|classDef|linkStyle)\b.*\burl\s*\(/im.test(source) ||
    /\bstyle\s*=[^>]*\burl\s*\(/i.test(source) ||
    /\$sprite\s*=/i.test(source)
  );
}

function hasPicture(diagram: ParsedDiagram): boolean {
  try {
    const { db } = diagram;
    if (db?.getData?.().nodes?.some((node) => Boolean(node?.img))) return true;
    for (const actor of db?.getActors?.().values() ?? []) {
      const icon = actor?.properties?.icon;
      if (typeof icon === 'string' && !icon.trim().startsWith('@')) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function databaseLayout(
  mermaid: Mermaid,
  source: string,
  config: MermaidConfig | undefined,
  diagram: ParsedDiagram,
): string {
  if (
    (!source.includes('[(') && !source.includes('@{')) ||
    config?.htmlLabels === false ||
    config?.flowchart?.htmlLabels === false ||
    source.includes(DATABASE_CLASS)
  ) {
    return source;
  }
  try {
    const vertices = diagram.db?.getVertices?.();
    if (!vertices) return source;
    const ids = Array.from(vertices.values())
      .filter(
        ({ type, id, icon, img }) =>
          type &&
          ['cylinder', 'cyl', 'db', 'database'].includes(type) &&
          !icon &&
          !img &&
          /^[\p{L}\p{N}\p{M}_.-]+$/u.test(id),
      )
      .map(({ id }) => id);
    if (!ids.length) return source;
    const layout = [
      source,
      ...ids.map((id) => `${id}@{ shape: rect }`),
      `class ${ids.join(',')} ${DATABASE_CLASS}`,
    ].join('\n');
    const maxTextSize = Math.min(
      mermaid.mermaidAPI.getConfig?.()?.maxTextSize ?? MERMAID_MAX_SOURCE_CHARS,
      MERMAID_MAX_SOURCE_CHARS,
    );
    return layout.length <= maxTextSize ? layout : source;
  } catch {
    return source;
  }
}

function addDatabaseIcons(root: DocumentFragment): void {
  for (const rect of root.querySelectorAll<SVGRectElement>(
    `.node.${DATABASE_CLASS} rect.label-container`,
  )) {
    rect.classList.add('database');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    icon.setAttribute('class', 'database-icon');
    icon.setAttribute('aria-hidden', 'true');
    const label = rect.closest('.node')?.querySelector('.label foreignObject');
    const labelWidth = Number(label?.getAttribute('width'));
    const offsetX = Number.isFinite(labelWidth) ? -labelWidth / 2 : 0;
    icon.setAttribute('transform', `translate(${offsetX}, -10)`);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute(
      'd',
      'M0 4.25a7.5 2.5 0 1 0 15 0a7.5 2.5 0 1 0 -15 0v11.5a7.5 2.5 0 0 0 15 0V4.25M0 10a7.5 2.5 0 0 0 15 0',
    );
    icon.append(path);
    rect.after(icon);
  }
}

function polygonPoints(polygon: SVGPolygonElement): { x: number; y: number }[] | null {
  if (polygon.points && typeof polygon.points.length === 'number') {
    return Array.from(polygon.points, (point) => ({ x: point.x, y: point.y }));
  }
  const raw = polygon.getAttribute('points')?.trim();
  if (!raw) return null;
  const values = raw.split(/[\s,]+/).map(Number);
  if (values.length % 2 !== 0 || values.some((value) => !Number.isFinite(value))) return null;
  const points: { x: number; y: number }[] = [];
  for (let index = 0; index < values.length; index += 2) {
    points.push({ x: values[index]!, y: values[index + 1]! });
  }
  return points;
}

const BUILTIN_NODE_CLASSES = new Set(['node', 'default', 'flowchart-label', 'clickable']);

function hasAuthoredNodeClass(element: Element | null): boolean {
  if (!element) return false;
  for (const cls of element.classList) {
    if (!BUILTIN_NODE_CLASSES.has(cls)) return true;
  }
  return false;
}

function styleDecisionNodes(root: DocumentFragment): void {
  const polygons = root.querySelectorAll<SVGPolygonElement>('.node polygon.label-container');
  for (const polygon of polygons) {
    const points = polygonPoints(polygon);
    if (!points || points.length !== 4) continue;
    const [bottom, right, top, left] = points;
    const r = bottom!.x;
    if (
      r <= 0 ||
      bottom!.y !== 0 ||
      right!.x !== 2 * r ||
      right!.y !== -r ||
      top!.x !== r ||
      top!.y !== -2 * r ||
      left!.x !== 0 ||
      left!.y !== -r
    ) {
      continue;
    }

    polygon.classList.add('decision');
    if (
      !polygon.matches('.node.default > polygon:not([style])') ||
      hasAuthoredNodeClass(polygon.parentElement)
    ) {
      continue;
    }

    const radius = Math.min(14, r * 0.32);
    const side = (r - radius) * Math.SQRT2 + 2 * radius;
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('class', polygon.getAttribute('class') ?? '');
    rect.setAttribute('rx', String(radius));
    rect.setAttribute('x', String(-side / 2));
    rect.setAttribute('y', String(-side / 2));
    rect.setAttribute('width', String(side));
    rect.setAttribute('height', String(side));
    rect.setAttribute(
      'transform',
      `${polygon.getAttribute('transform') ?? ''} translate(${r} ${-r}) rotate(45)`,
    );
    polygon.replaceWith(rect);
  }
}

function edgePoints(encoded: string | undefined): { x: number; y: number }[] | undefined {
  if (!encoded) return;
  try {
    const points = JSON.parse(atob(encoded));
    if (
      Array.isArray(points) &&
      points.length === 3 &&
      points.every((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y))
    ) {
      return points;
    }
  } catch {
    return;
  }
}

function smoothStepLinks(root: DocumentFragment): void {
  if (root.querySelector('.cluster, .node .label-container:not(rect.basic)')) return;
  const labels = new Set(
    Array.from(root.querySelectorAll<SVGGElement>('.edgeLabels .label[data-id]'))
      .filter((label) => label.textContent?.trim())
      .map((label) => label.dataset.id),
  );
  for (const edge of root.querySelectorAll<SVGPathElement>(
    '.edgePaths > path.flowchart-link[data-points][marker-end]:not([marker-start])',
  )) {
    if (labels.has(edge.dataset.id) || !edge.getAttribute('marker-end')?.endsWith('pointEnd)')) {
      continue;
    }
    const points = edgePoints(edge.dataset.points);
    if (!points) continue;
    const [start, mid, end] = points;
    if (
      end!.y - start!.y !== RANK_SPACING ||
      start!.x === end!.x ||
      (mid!.x - start!.x) * (end!.x - mid!.x) < 0
    ) {
      continue;
    }
    const y = end!.y - 5;
    if (Math.abs(end!.x - start!.x) <= 6) {
      edge.setAttribute('d', `M${mid!.x},${start!.y}V${y}`);
      continue;
    }
    const bend = (y - start!.y) * 0.57;
    edge.setAttribute(
      'd',
      `M${start!.x},${start!.y}C${start!.x},${start!.y + bend} ${end!.x},${y - bend} ${end!.x},${y}`,
    );
  }
}

function styleFlowchart(svg: string, cards: boolean, smooth: boolean): string {
  if (!cards && !svg.includes('<polygon') && !(smooth && svg.includes('data-points='))) return svg;
  const template = document.createElement('template');
  template.innerHTML = svg;
  if (cards) addDatabaseIcons(template.content);
  if (smooth) smoothStepLinks(template.content);
  styleDecisionNodes(template.content);
  return template.innerHTML;
}

export function mermaidNaturalWidth(svg: string): number | null {
  const width = /^<svg\b[^>]*\bstyle="[^"]*\bmax-width:\s*([\d.]+)px/.exec(svg)?.[1];
  const value = width ? Number(width) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

let mermaidQueue: Promise<unknown> = Promise.resolve();
let drawings = 0;

async function drawMermaid(
  mermaid: Mermaid,
  id: string,
  source: string,
  dark: boolean,
  isCancelled: () => boolean,
): Promise<string | null> {
  if (isCancelled()) return null;
  const base: MermaidConfig = {
    startOnLoad: false,
    maxTextSize: MERMAID_MAX_SOURCE_CHARS,
    securityLevel: 'strict',
    fontFamily: 'inherit',
    theme: dark ? 'dark' : 'default',
    suppressErrorRendering: true,
    dompurifyConfig: { FORBID_TAGS: LABEL_FORBIDDEN_TAGS },
  };
  mermaid.initialize(base);
  const parsed = await mermaid.parse(source);
  if (isCancelled()) return null;
  const diagram = (await mermaid.mermaidAPI.getDiagramFromText(source)) as ParsedDiagram;
  if (isCancelled()) return null;
  if (hasPicture(diagram)) throw new PictureBlockedError();
  const styled = shouldStyleFlowchart(parsed);
  const parsedConfig = parsed ? parsed.config : undefined;
  let layout = styled ? databaseLayout(mermaid, source, parsedConfig, diagram) : source;
  const horizontal = /^\s*(?:graph|flowchart(?:-elk)?)\s+(?:LR|RL)\b/im.test(source);
  const styledConfig: MermaidConfig | null = styled
    ? {
        ...base,
        themeCSS: layout === source ? FLOWCHART_CSS : FLOWCHART_CSS + DATABASE_CSS,
        themeVariables: { fontSize: NODE_FONT_SIZE },
        flowchart: {
          curve: horizontal ? 'monotoneX' : 'monotoneY',
          wrappingWidth: 240,
          padding: 10,
          nodeSpacing: 40,
          rankSpacing: RANK_SPACING,
        },
      }
    : null;
  if (styledConfig) {
    mermaid.initialize(styledConfig);
  }
  if (isCancelled()) return null;
  const stagingId = `staging-${id}`;
  let svg: string;
  try {
    svg = (await mermaid.render(stagingId, layout)).svg;
  } catch (error) {
    if (isCancelled()) return null;
    if (layout === source) throw error;
    layout = source;
    if (styledConfig) {
      mermaid.initialize({ ...styledConfig, themeCSS: FLOWCHART_CSS });
    }
    svg = (await mermaid.render(stagingId, source)).svg;
  }
  if (isCancelled()) return null;
  if (!styled) return svg.replaceAll(stagingId, id);
  const smooth =
    !horizontal &&
    !parsedConfig?.flowchart?.curve &&
    parsedConfig?.flowchart?.padding == null &&
    !/\blinkStyle\b|\bcurve\s*:/i.test(source);
  return styleFlowchart(svg, layout !== source, smooth).replaceAll(stagingId, id);
}

export function renderMermaidDiagram(
  id: string,
  source: string,
  dark: boolean,
  isCancelled: () => boolean,
): Promise<string | null> {
  const trimmed = source.trim();
  if (!trimmed || trimmed.length > MERMAID_MAX_SOURCE_CHARS || namesPicture(trimmed)) {
    return Promise.resolve(null);
  }
  const task = mermaidQueue.then(async (): Promise<string | null> => {
    if (isCancelled()) return null;
    let tools: MermaidTools;
    try {
      tools = await loadMermaid();
    } catch {
      return null;
    }
    if (isCancelled()) return null;
    const { mermaid, repair } = tools;
    try {
      return await drawMermaid(mermaid, id, trimmed, dark, isCancelled);
    } catch (error) {
      if (isCancelled() || error instanceof PictureBlockedError) return null;
      const repaired = repair(trimmed);
      if (
        !repaired ||
        repaired === trimmed ||
        repaired.length > MERMAID_MAX_SOURCE_CHARS ||
        namesPicture(repaired)
      ) {
        return null;
      }
      if (isCancelled()) return null;
      try {
        return await drawMermaid(mermaid, id, repaired, dark, isCancelled);
      } catch {
        return null;
      }
    }
  });
  mermaidQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export interface MermaidDrawing {
  svg: string | null;
  busy: boolean;
}

export function useMermaidSvg(text: string, settleMs = 0): MermaidDrawing {
  const baseId = `nara-mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const dark = useDarkTheme();
  const [drawn, setDrawn] = useState<{ text: string; dark: boolean; svg: string | null } | null>(null);
  const settleRef = useRef(settleMs);
  settleRef.current = settleMs;
  useEffect(() => {
    let alive = true;
    const source = text.trim();
    const done = (svg: string | null) => {
      if (alive) setDrawn({ text, dark, svg });
    };
    if (!source || source.length > MERMAID_MAX_SOURCE_CHARS || namesPicture(source)) {
      done(null);
      return;
    }
    const draw = () => {
      const id = `${baseId}-${(drawings += 1)}`;
      void renderMermaidDiagram(id, source, dark, () => !alive).then(done, () => done(null));
    };
    const wait = settleRef.current;
    if (wait <= 0) {
      draw();
      return () => {
        alive = false;
      };
    }
    const timer = setTimeout(draw, wait);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [baseId, text, dark]);
  const sameText = drawn?.text === text;
  return { svg: sameText ? drawn.svg : null, busy: !(sameText && drawn.dark === dark) };
}
