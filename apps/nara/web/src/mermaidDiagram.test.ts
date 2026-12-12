// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  mermaidAPI: {
    getConfig: vi.fn((): { maxTextSize?: number } => ({ maxTextSize: 50_000 })),
    getDiagramFromText: vi.fn(),
  },
  parse: vi.fn(),
  render: vi.fn(),
}));

const repairMock = vi.hoisted(() => vi.fn((source: string) => source));

vi.mock('mermaid', () => ({ default: mermaidMock }));
vi.mock('@cindy/maker-shared/mermaid-autofix', () => ({
  repairMermaidSource: repairMock,
}));

import { inlineFlowchartColors, renderMermaidDiagram, shouldStyleFlowchart } from './mermaidDiagram';

function encodePoints(points: { x: number; y: number }[]): string {
  return btoa(JSON.stringify(points));
}

describe('shouldStyleFlowchart', () => {
  it('returns true for default flowcharts and false for custom themes or other diagram types', () => {
    expect(shouldStyleFlowchart({ diagramType: 'flowchart-v2', config: {} })).toBe(true);
    expect(shouldStyleFlowchart({ diagramType: 'flowchart', config: {} })).toBe(true);
    expect(shouldStyleFlowchart({ diagramType: 'flowchart-elk', config: { flowchart: { padding: 4 } } })).toBe(true);
    expect(shouldStyleFlowchart({ diagramType: 'sequence', config: {} })).toBe(false);
    expect(shouldStyleFlowchart(undefined)).toBe(false);
    expect(shouldStyleFlowchart(false)).toBe(false);
    expect(shouldStyleFlowchart({ diagramType: 'flowchart-v2', config: { theme: 'forest' } })).toBe(false);
    expect(shouldStyleFlowchart({ diagramType: 'flowchart-v2', config: { themeVariables: { primaryColor: '#f00' } } })).toBe(false);
    expect(shouldStyleFlowchart({ diagramType: 'flowchart-v2', config: { themeCSS: '.node { fill: red; }' } })).toBe(false);
    expect(shouldStyleFlowchart({ diagramType: 'flowchart-v2', config: { look: 'handDrawn' } })).toBe(false);
  });
});

describe('renderMermaidDiagram', () => {
  beforeEach(() => {
    mermaidMock.initialize.mockReset();
    mermaidMock.mermaidAPI.getConfig.mockReset().mockReturnValue({ maxTextSize: 50_000 });
    mermaidMock.mermaidAPI.getDiagramFromText.mockReset().mockResolvedValue({ db: {} });
    mermaidMock.parse.mockReset().mockResolvedValue({ diagramType: 'flowchart-v2', config: {} });
    mermaidMock.render.mockReset().mockImplementation(async (id: string) => ({
      svg: `<svg id="${id}" class="flowchart"></svg>`,
    }));
    repairMock.mockReset().mockImplementation((source: string) => source);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies Nara flowchart themeCSS, curve direction, layout spacing, and security config', async () => {
    const lrSvg = await renderMermaidDiagram('lr-1', 'flowchart LR\n  A --> B', false, () => false);
    expect(lrSvg).toBe('<svg id="lr-1" class="flowchart"></svg>');
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2);
    const [baseInit, styledInit] = mermaidMock.initialize.mock.calls.map(([cfg]) => cfg);
    expect(baseInit).toMatchObject({
      startOnLoad: false,
      maxTextSize: 50_000,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'default',
      dompurifyConfig: { FORBID_TAGS: expect.arrayContaining(['img', 'style', 'iframe', 'link']) },
    });
    expect(styledInit).toMatchObject({
      securityLevel: 'strict',
      suppressErrorRendering: true,
      maxTextSize: 50_000,
      themeVariables: { fontSize: '15px' },
      flowchart: {
        curve: 'monotoneX',
        wrappingWidth: 240,
        padding: 10,
        nodeSpacing: 40,
        rankSpacing: 52,
      },
    });
    expect(styledInit.themeCSS).toContain('--nara-fg');
    expect(styledInit.themeCSS).toContain('--nara-elevated');
    expect(styledInit.themeCSS).toContain('--nara-blue');
    expect(styledInit.themeCSS).toContain('--nara-border');
    expect(styledInit.themeCSS).toContain('--nara-fg-secondary');
    expect(styledInit.themeCSS).toContain(
      '.node :is(.label-container, .outer-path) :is(rect, circle, ellipse, polygon, path)',
    );
    expect(styledInit.themeCSS).toContain('[fill="none"]');
    expect(styledInit.themeCSS).toContain('[stroke="none"]');
    expect(styledInit.themeCSS).toContain('.flowchart-link.edge-thickness-normal:not(.edge-thickness-thick)');

    mermaidMock.initialize.mockClear();
    await renderMermaidDiagram('td-1', 'flowchart TD\n  A --> B', true, () => false);
    const styledDarkInit = mermaidMock.initialize.mock.calls[1]![0];
    expect(styledDarkInit.theme).toBe('dark');
    expect(styledDarkInit.flowchart.curve).toBe('monotoneY');
  });

  it('skips custom flowchart themeCSS when diagram defines a custom theme', async () => {
    mermaidMock.parse.mockResolvedValue({ diagramType: 'flowchart-v2', config: { theme: 'forest' } });
    mermaidMock.render.mockResolvedValue({
      svg: '<svg id="staging-custom" class="flowchart"><g class="node default"><polygon class="label-container" points="50,0 100,-50 50,-100 0,-50"></polygon></g></svg>',
    });

    const svg = await renderMermaidDiagram('custom', '%%{init: {"theme": "forest"}}%%\nflowchart TD\n  A{Check}', false, () => false);
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);
    expect(svg).toContain('<polygon');
    expect(svg).not.toContain('decision');
  });

  it('rounds default decision diamonds while preserving custom styles, custom classes, links, and non-diamond polygons', async () => {
    mermaidMock.render.mockResolvedValue({
      svg: [
        '<svg id="staging-dec" class="flowchart">',
        '<g class="node default"><polygon class="label-container" points="50,0 100,-50 50,-100 0,-50" transform="translate(-50, 50)"></polygon></g>',
        '<g class="node default"><polygon class="label-container" style="fill:gold" points="50,0 100,-50 50,-100 0,-50"></polygon></g>',
        '<g class="node default accent"><polygon class="label-container" points="50,0 100,-50 50,-100 0,-50"></polygon></g>',
        '<g class="node default clickable"><a href="https://example.org/"><polygon class="label-container" points="50,0 100,-50 50,-100 0,-50"></polygon></a></g>',
        '<g class="node default"><polygon class="label-container" points="10,0 90,0 100,-40 90,-80 10,-80 0,-40"></polygon></g>',
        '</svg>',
      ].join(''),
    });

    const svg = await renderMermaidDiagram('dec', 'flowchart LR\n  A{Ready?}', false, () => false);
    expect(svg).not.toBeNull();
    const doc = new DOMParser().parseFromString(svg!, 'image/svg+xml');
    const rounded = doc.querySelectorAll('rect.label-container.decision');
    expect(rounded).toHaveLength(1);
    expect(rounded[0]!.getAttribute('rx')).toBe('14');
    expect(rounded[0]!.getAttribute('transform')).toContain('translate(50 -50) rotate(45)');

    const styledPolygons = doc.querySelectorAll('polygon.label-container.decision');
    expect(styledPolygons).toHaveLength(3);
    expect(styledPolygons[0]!.getAttribute('style')).toBe('fill:gold');
    expect(doc.querySelector('.node.default.accent > polygon.decision')).not.toBeNull();
    expect(doc.querySelector('a > polygon.decision')).not.toBeNull();

    const hexPolygon = doc.querySelector('polygon[points="10,0 90,0 100,-40 90,-80 10,-80 0,-40"]');
    expect(hexPolygon).not.toBeNull();
    expect(hexPolygon!.classList.contains('decision')).toBe(false);
  });

  it('rewrites database cylinders into rounded icon cards and inserts database icons', async () => {
    const source = 'flowchart TD\n  D[(PostgreSQL)]\n  E@{ shape: db, label: "Archive" }';
    mermaidMock.mermaidAPI.getDiagramFromText.mockResolvedValue({
      db: {
        getVertices: () =>
          new Map([
            ['D', { id: 'D', type: 'cylinder' }],
            ['E', { id: 'E', type: 'db' }],
          ]),
      },
    });
    mermaidMock.render.mockResolvedValue({
      svg: [
        '<svg id="staging-db" class="flowchart">',
        '<g class="node default cindyDatabaseCard"><rect class="basic label-container" x="-60" y="-20" width="120" height="40"></rect><g class="label"><foreignObject width="100" height="24"></foreignObject></g></g>',
        '<g class="node default cindyDatabaseCard"><rect class="basic label-container" x="-50" y="-20" width="100" height="40"></rect><g class="label"><foreignObject width="80" height="24"></foreignObject></g></g>',
        '</svg>',
      ].join(''),
    });

    const svg = await renderMermaidDiagram('db', source, false, () => false);
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
    const renderedSource = mermaidMock.render.mock.calls[0]![1] as string;
    expect(renderedSource).toContain('D@{ shape: rect }');
    expect(renderedSource).toContain('E@{ shape: rect }');
    expect(renderedSource).toContain('class D,E cindyDatabaseCard');

    const styledInit = mermaidMock.initialize.mock.calls[1]![0];
    expect(styledInit.themeCSS).toContain('.database-icon path');
    expect(styledInit.themeCSS).toContain('padding-left: 24px');

    const doc = new DOMParser().parseFromString(svg!, 'image/svg+xml');
    expect(doc.querySelectorAll('rect.label-container.database')).toHaveLength(2);
    const icons = doc.querySelectorAll('g.database-icon');
    expect(icons).toHaveLength(2);
    expect(icons[0]!.getAttribute('aria-hidden')).toBe('true');
    expect(icons[0]!.getAttribute('transform')).toBe('translate(-50, -10)');
    expect(icons[1]!.getAttribute('transform')).toBe('translate(-40, -10)');
    expect(icons[0]!.querySelector('path')?.getAttribute('d')).toContain('M0 4.25');
  });

  it('falls back to original source without database CSS when Mermaid rejects the database card layout', async () => {
    const source = 'flowchart TD\n  D[(Storage)]';
    mermaidMock.mermaidAPI.getDiagramFromText.mockResolvedValue({
      db: { getVertices: () => new Map([['D', { id: 'D', type: 'cylinder' }]]) },
    });
    mermaidMock.render
      .mockRejectedValueOnce(new Error('layout rejected'))
      .mockResolvedValueOnce({ svg: '<svg id="staging-storage" class="flowchart"></svg>' });

    const svg = await renderMermaidDiagram('storage', source, false, () => false);
    expect(svg).toBe('<svg id="storage" class="flowchart"></svg>');
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);
    expect(mermaidMock.render.mock.calls[0]![1]).not.toBe(source);
    expect(mermaidMock.render.mock.calls[1]![1]).toBe(source);
    const fallbackInit = mermaidMock.initialize.mock.calls[2]![0];
    expect(fallbackInit.themeCSS).not.toContain('.database-icon');
  });

  it('skips database card rewrite when htmlLabels is disabled or rewritten layout exceeds maxTextSize', async () => {
    const source = 'flowchart TD\n  D[(Storage)]';
    mermaidMock.parse.mockResolvedValue({
      diagramType: 'flowchart-v2',
      config: { flowchart: { htmlLabels: false } },
    });
    mermaidMock.mermaidAPI.getDiagramFromText.mockResolvedValue({
      db: { getVertices: () => new Map([['D', { id: 'D', type: 'cylinder' }]]) },
    });
    await renderMermaidDiagram('no-html', source, false, () => false);
    expect(mermaidMock.render.mock.calls[0]![1]).toBe(source);

    mermaidMock.parse.mockResolvedValue({ diagramType: 'flowchart-v2', config: {} });
    mermaidMock.mermaidAPI.getConfig.mockReturnValue({ maxTextSize: source.length + 5 });
    mermaidMock.render.mockClear();
    await renderMermaidDiagram('too-long', source, false, () => false);
    expect(mermaidMock.render.mock.calls[0]![1]).toBe(source);
  });

  it('smooths unlabeled vertical step links and skips labeled, non-pointEnd, clustered, or decision graphs', async () => {
    const curvedPts = encodePoints([
      { x: 100, y: 100 },
      { x: 130, y: 126 },
      { x: 160, y: 152 },
    ]);
    const nearStraightPts = encodePoints([
      { x: 100, y: 100 },
      { x: 102, y: 126 },
      { x: 104, y: 152 },
    ]);
    const labeledPts = encodePoints([
      { x: 200, y: 100 },
      { x: 230, y: 126 },
      { x: 260, y: 152 },
    ]);
    const crossPts = encodePoints([
      { x: 300, y: 100 },
      { x: 330, y: 126 },
      { x: 360, y: 152 },
    ]);

    mermaidMock.render.mockResolvedValue({
      svg: [
        '<svg id="staging-sm" xmlns="http://www.w3.org/2000/svg" class="flowchart">',
        '<g class="nodes"><g class="node default"><rect class="basic label-container"></rect></g></g>',
        '<g class="edgeLabels"><g class="label" data-id="e-labeled"><foreignObject><div><span>Yes</span></div></foreignObject></g></g>',
        '<g class="edgePaths">',
        `<path class="flowchart-link" data-id="e-curve" data-points="${curvedPts}" marker-end="url(#staging-sm_flowchart-v2-pointEnd)" d="M0,0"></path>`,
        `<path class="flowchart-link" data-id="e-straight" data-points="${nearStraightPts}" marker-end="url(#staging-sm_flowchart-v2-pointEnd)" d="M0,0"></path>`,
        `<path class="flowchart-link" data-id="e-labeled" data-points="${labeledPts}" marker-end="url(#staging-sm_flowchart-v2-pointEnd)" d="M0,0"></path>`,
        `<path class="flowchart-link" data-id="e-cross" data-points="${crossPts}" marker-end="url(#staging-sm_flowchart-v2-crossEnd)" d="M0,0"></path>`,
        '</g></svg>',
      ].join(''),
    });

    const svg = await renderMermaidDiagram('sm', 'flowchart TD\n  A --> B', false, () => false);
    const doc = new DOMParser().parseFromString(svg!, 'image/svg+xml');
    const bend = (147 - 100) * 0.57;
    expect(doc.querySelector('path[data-id="e-curve"]')?.getAttribute('d')).toBe(
      `M100,100C100,${100 + bend} 160,${147 - bend} 160,147`,
    );
    expect(doc.querySelector('path[data-id="e-straight"]')?.getAttribute('d')).toBe('M102,100V147');
    expect(doc.querySelector('path[data-id="e-labeled"]')?.getAttribute('d')).toBe('M0,0');
    expect(doc.querySelector('path[data-id="e-cross"]')?.getAttribute('d')).toBe('M0,0');

    mermaidMock.render.mockResolvedValue({
      svg: [
        '<svg id="staging-sm-dec" xmlns="http://www.w3.org/2000/svg" class="flowchart">',
        '<g class="nodes"><g class="node default"><a href="https://example.org/"><polygon class="label-container" points="50,0 100,-50 50,-100 0,-50"></polygon></a></g></g>',
        `<g class="edgePaths"><path class="flowchart-link" data-id="e-curve" data-points="${curvedPts}" marker-end="url(#staging-sm-dec_flowchart-v2-pointEnd)" d="M0,0"></path></g>`,
        '</svg>',
      ].join(''),
    });
    const decSvg = await renderMermaidDiagram('sm-dec', 'flowchart TD\n  A --> B{Check}', false, () => false);
    const decDoc = new DOMParser().parseFromString(decSvg!, 'image/svg+xml');
    expect(decDoc.querySelector('path[data-id="e-curve"]')?.getAttribute('d')).toBe('M0,0');

    mermaidMock.render.mockResolvedValue({
      svg: [
        '<svg id="staging-sm-cluster" xmlns="http://www.w3.org/2000/svg" class="flowchart">',
        '<g class="clusters"><g class="cluster"><rect></rect></g></g>',
        '<g class="nodes"><g class="node default"><rect class="basic label-container"></rect></g></g>',
        `<g class="edgePaths"><path class="flowchart-link" data-id="e-curve" data-points="${curvedPts}" marker-end="url(#staging-sm-cluster_flowchart-v2-pointEnd)" d="M0,0"></path></g>`,
        '</svg>',
      ].join(''),
    });
    const clusterSvg = await renderMermaidDiagram('sm-cluster', 'flowchart TD\n  subgraph S\n    A --> B\n  end', false, () => false);
    const clusterDoc = new DOMParser().parseFromString(clusterSvg!, 'image/svg+xml');
    expect(clusterDoc.querySelector('path[data-id="e-curve"]')?.getAttribute('d')).toBe('M0,0');

    mermaidMock.render.mockResolvedValue({
      svg: [
        '<svg id="staging-sm-link" xmlns="http://www.w3.org/2000/svg" class="flowchart">',
        '<g class="nodes"><g class="node default"><rect class="basic label-container"></rect></g></g>',
        `<g class="edgePaths"><path class="flowchart-link" data-id="e-curve" data-points="${curvedPts}" marker-end="url(#staging-sm-link_flowchart-v2-pointEnd)" d="M0,0"></path></g>`,
        '</svg>',
      ].join(''),
    });
    const linkStyleSvg = await renderMermaidDiagram('sm-link', 'flowchart TD\n  A --> B\n  linkStyle 0 stroke:red', false, () => false);
    const linkStyleDoc = new DOMParser().parseFromString(linkStyleSvg!, 'image/svg+xml');
    expect(linkStyleDoc.querySelector('path[data-id="e-curve"]')?.getAttribute('d')).toBe('M0,0');
  });

  it('skips cancelled diagrams in the queue, during parse, during getDiagramFromText, during render, and before repair retry', async () => {
    const parseStarted = Promise.withResolvers<void>();
    const parseResume = Promise.withResolvers<void>();
    const parsed = { diagramType: 'flowchart-v2', config: { theme: 'default' } };
    mermaidMock.parse
      .mockImplementationOnce(async () => {
        parseStarted.resolve();
        await parseResume.promise;
        return parsed;
      })
      .mockResolvedValue(parsed);
    mermaidMock.render.mockResolvedValue({ svg: '<svg id="staging-c"></svg>' });

    let cancelledA = false;
    const parsing = renderMermaidDiagram('a', 'graph TD; A', false, () => cancelledA);
    await parseStarted.promise;
    const queued = renderMermaidDiagram('b', 'graph TD; B', false, () => cancelledA);
    cancelledA = true;
    const current = renderMermaidDiagram('c', 'graph TD; C', false, () => false);
    parseResume.resolve();

    expect(await Promise.all([parsing, queued, current])).toEqual([null, null, '<svg id="c"></svg>']);
    expect(mermaidMock.parse.mock.calls.map(([src]) => src)).toEqual(['graph TD; A', 'graph TD; C']);
    expect(mermaidMock.mermaidAPI.getDiagramFromText.mock.calls.map(([src]) => src)).toEqual(['graph TD; C']);
    expect(mermaidMock.render.mock.calls.map(([, src]) => src)).toEqual(['graph TD; C']);

    mermaidMock.parse.mockReset().mockResolvedValue(parsed);
    mermaidMock.mermaidAPI.getDiagramFromText.mockReset();
    mermaidMock.render.mockReset();
    const diagStarted = Promise.withResolvers<void>();
    const diagResume = Promise.withResolvers<void>();
    mermaidMock.mermaidAPI.getDiagramFromText.mockImplementationOnce(async () => {
      diagStarted.resolve();
      await diagResume.promise;
      return { db: {} };
    });
    let cancelledDiag = false;
    const diagTask = renderMermaidDiagram('d', 'graph TD; D', false, () => cancelledDiag);
    await diagStarted.promise;
    cancelledDiag = true;
    diagResume.resolve();
    expect(await diagTask).toBeNull();
    expect(mermaidMock.render).not.toHaveBeenCalled();

    mermaidMock.parse.mockReset().mockImplementationOnce(async () => {
      cancelledRetry = true;
      throw new Error('syntax');
    });
    repairMock.mockImplementation(() => 'graph TD; Fixed');
    let cancelledRetry = false;
    expect(await renderMermaidDiagram('r', 'graph TD; Broken', false, () => cancelledRetry)).toBeNull();
    expect(repairMock).not.toHaveBeenCalled();

    mermaidMock.parse.mockReset().mockResolvedValue({ diagramType: 'flowchart-v2', config: {} });
    mermaidMock.mermaidAPI.getDiagramFromText.mockReset().mockResolvedValue({
      db: { getVertices: () => new Map([['D', { id: 'D', type: 'cylinder' }]]) },
    });
    let cancelledFallback = false;
    mermaidMock.render.mockReset().mockImplementationOnce(async () => {
      cancelledFallback = true;
      throw new Error('layout rejected');
    });
    expect(
      await renderMermaidDiagram('fb-cancel', 'flowchart TD\n  D[(Storage)]', false, () => cancelledFallback),
    ).toBeNull();
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
  });

  it('repairs syntax errors when still active and re-runs flowchart styling on repaired source', async () => {
    mermaidMock.parse
      .mockRejectedValueOnce(new Error('bad syntax'))
      .mockResolvedValueOnce({ diagramType: 'flowchart-v2', config: {} });
    repairMock.mockReturnValueOnce('flowchart TD\n  A["Fixed"] --> B');
    mermaidMock.render.mockResolvedValueOnce({ svg: '<svg id="staging-fix" class="flowchart"></svg>' });

    const svg = await renderMermaidDiagram('fix', 'flowchart TD\n  A[Unquoted (x)] --> B', false, () => false);
    expect(svg).toBe('<svg id="fix" class="flowchart"></svg>');
    expect(repairMock).toHaveBeenCalledTimes(1);
    expect(mermaidMock.render).toHaveBeenCalledWith('staging-fix', 'flowchart TD\n  A["Fixed"] --> B');
  });

  it('blocks picture-loading diagrams via namesPicture and hasPicture without invoking render or repair', async () => {
    const blockedSources = [
      'flowchart LR\n  A["<img src=https://example.com/a.png>"]',
      'flowchart LR\n  A --> B\n  style A fill:url(https://example.com/p.svg)',
      'flowchart LR\n  A["<span style=background:url(/x.png)>x</span>"]',
      'C4Context\n  System(a, "A", $sprite="https://example.com/s.svg")',
      `flowchart LR\n${'  A --> B\n'.repeat(5_100)}`,
    ];
    for (const src of blockedSources) {
      expect(await renderMermaidDiagram('sec', src, false, () => false)).toBeNull();
    }
    expect(mermaidMock.parse).not.toHaveBeenCalled();
    expect(mermaidMock.render).not.toHaveBeenCalled();

    mermaidMock.mermaidAPI.getDiagramFromText.mockResolvedValueOnce({
      db: { getData: () => ({ nodes: [{ img: 'https://example.com/x.png' }] }) },
    });
    repairMock.mockReturnValue('flowchart LR\n  A --> B');
    expect(await renderMermaidDiagram('img-node', 'flowchart LR\n  A --> B', false, () => false)).toBeNull();
    expect(mermaidMock.render).not.toHaveBeenCalled();
    expect(repairMock).not.toHaveBeenCalled();

    mermaidMock.mermaidAPI.getDiagramFromText.mockResolvedValueOnce({
      db: { getActors: () => new Map([['U', { properties: { icon: 'https://example.com/avatar.png' } }]]) },
    });
    expect(await renderMermaidDiagram('actor-icon', 'sequenceDiagram\n  U->>B: hi', false, () => false)).toBeNull();
    expect(mermaidMock.render).not.toHaveBeenCalled();
    expect(repairMock).not.toHaveBeenCalled();
  });
});

describe('inlineFlowchartColors', () => {
  afterEach(() => {
    for (const token of ['--nara-fg', '--nara-elevated', '--nara-blue', '--nara-border', '--nara-fg-secondary']) {
      document.documentElement.style.removeProperty(token);
    }
  });

  it('resolves Nara CSS custom properties onto the SVG and replaces var() references in <style>', () => {
    document.documentElement.style.setProperty('--nara-fg', '#171428');
    document.documentElement.style.setProperty('--nara-elevated', '#fbfafe');
    document.documentElement.style.setProperty('--nara-blue', '#286bbd');
    document.documentElement.style.setProperty('--nara-border', 'rgba(96, 81, 136, 0.13)');
    document.documentElement.style.setProperty('--nara-fg-secondary', '#403a51');

    const host = document.createElement('div');
    host.style.setProperty('--nara-fg', '#d4d2db');
    host.style.setProperty('--nara-elevated', '#14111f');
    host.style.setProperty('--nara-blue', '#6ca0e0');
    host.style.setProperty('--nara-border', 'rgba(165, 146, 229, 0.14)');
    host.style.setProperty('--nara-fg-secondary', '#c4c0ce');
    document.body.appendChild(host);

    try {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'flowchart');
      const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
      style.textContent =
        '.node .label-container { fill: color-mix(in srgb, var(--nara-fg) 4%, var(--nara-elevated)); stroke: var(--nara-border); } .decision { stroke: var(--nara-blue); } .edgeLabel span { color: var(--nara-fg-secondary); }';
      svg.appendChild(style);
      host.appendChild(svg);

      inlineFlowchartColors(svg, svg);
      expect(svg.style.getPropertyValue('--nara-fg')).toBe('#d4d2db');
      expect(svg.style.getPropertyValue('--nara-elevated')).toBe('#14111f');
      expect(svg.style.getPropertyValue('--nara-blue')).toBe('#6ca0e0');
      expect(style.textContent).not.toContain('var(--nara-');
      expect(style.textContent).toContain('#d4d2db');
      expect(style.textContent).toContain('#14111f');
      expect(style.textContent).toContain('#6ca0e0');
      expect(style.textContent).toContain('#c4c0ce');

      const other = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const otherStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style');
      otherStyle.textContent = '.actor { fill: var(--nara-fg); }';
      other.appendChild(otherStyle);
      inlineFlowchartColors(other, other);
      expect(other.style.getPropertyValue('--nara-fg')).toBe('');
      expect(otherStyle.textContent).toContain('var(--nara-fg)');
    } finally {
      host.remove();
    }
  });
});
