/** Dev-only sample reply that exercises the answer components (`?demo=1`). */
type DemoNode = { id: string; kind: string; parent?: string; props?: Record<string, unknown> };

function block(nodes: readonly DemoNode[]): string {
  const lines = nodes.map((node, index) =>
    JSON.stringify({ ...(index === 0 ? { version: 1 } : {}), seq: index + 1, op: 'create', ...node }),
  );
  return `\`\`\`cindy-ui\n${lines.join('\n')}\n\`\`\``;
}

const overview: DemoNode[] = [
  { id: 'budget-header', kind: 'row', props: { style: { height: 56 } } },
  { id: 'budget-title', kind: 'text', parent: 'budget-header', props: { text: '汴水夜战渲染专项 · 季度性能与美术资源预算核对' } },
  { id: 'budget-amount', kind: 'text', parent: 'budget-header', props: { text: '$12,480.00' } },
  { id: 'stats', kind: 'row' },
  { id: 'fps', kind: 'stat', parent: 'stats', props: { label: '单帧耗时', value: 3.99, suffix: ' ms' } },
  { id: 'calls', kind: 'stat', parent: 'stats', props: { label: 'Draw Calls', value: 172 } },
  { id: 'saved', kind: 'stat', parent: 'stats', props: { label: '较优化前', value: -25.7, suffix: '%', style: { color: 'success' } } },
  { id: 'charts', kind: 'row' },
  {
    id: 'trend',
    kind: 'chart',
    parent: 'charts',
    props: {
      label: '单帧耗时（ms）',
      variant: 'line',
      showValues: true,
      data: [
        { label: '周一', value: 5.37 },
        { label: '周二', value: 4.9 },
        { label: '周三', value: 4.4 },
        { label: '周四', value: 4.12 },
        { label: '周五', value: 3.99 },
      ],
    },
  },
  {
    id: 'cost',
    kind: 'chart',
    parent: 'charts',
    props: {
      label: '各阶段耗时（ms）',
      variant: 'bar',
      data: [
        { label: '阴影', value: 1.42 },
        { label: '光照', value: 1.18 },
        { label: '后处理', value: 0.86 },
        { label: '合批', value: 0.53 },
      ],
    },
  },
  {
    id: 'progress',
    kind: 'steps',
    props: {
      label: '收尾进度',
      direction: 'row',
      items: [
        { label: '着色器', status: 'done' },
        { label: '合批', status: 'done' },
        { label: '美术复核', status: 'current', detail: '3 张截图待确认' },
        { label: '合入主干', status: 'pending' },
      ],
    },
  },
];

const decide: DemoNode[] = [
  { id: 'views', kind: 'tabs', props: { label: '明细' } },
  { id: 'scenes', kind: 'stack', parent: 'views', props: { label: '场景' } },
  {
    id: 'scene-table',
    kind: 'table',
    parent: 'scenes',
    props: {
      label: '各场景耗时',
      expand: true,
      columns: [
        { key: 'scene', label: '场景' },
        { key: 'before', label: '优化前' },
        { key: 'after', label: '优化后' },
        { key: 'state', label: '状态' },
      ],
      rows: [
        { scene: '汴水夜战', before: 5.37, after: 3.99, state: '达标' },
        { scene: '桥头伏击', before: 4.81, after: 3.72, state: '达标' },
        { scene: '营地火攻', before: 6.02, after: 4.36, state: '待优化' },
      ],
    },
  },
  { id: 'next', kind: 'stack', parent: 'views', props: { label: '下一步' } },
  { id: 'next-title', kind: 'heading', parent: 'next', props: { text: '营地火攻还差 0.36 ms' } },
  {
    id: 'plan',
    kind: 'select',
    parent: 'next',
    props: {
      label: '处理方式',
      default: '降低粒子上限',
      options: [
        { label: '降低粒子上限', value: '降低粒子上限' },
        { label: '火焰改用序列帧', value: '火焰改用序列帧' },
        { label: '保持现状', value: '保持现状' },
      ],
    },
  },
  { id: 'budget', kind: 'range', parent: 'next', props: { label: '目标耗时', min: 3, max: 5, step: 0.1, default: 4, suffix: ' ms' } },
  { id: 'note', kind: 'input', parent: 'next', props: { label: '补充要求', placeholder: '例如：不要改动美术资源' } },
  { id: 'verify', kind: 'check', parent: 'next', props: { label: '完成后重新截图对比', default: true } },
  {
    id: 'go',
    kind: 'button',
    parent: 'next',
    props: {
      label: '按这个方案继续',
      send: {
        op: 'concat',
        args: ['营地火攻按「', { ref: 'plan' }, '」处理，目标 ', { ref: 'budget' }, ' ms。', { ref: 'note' }],
      },
    },
  },
];

const capture: DemoNode[] = [
  {
    id: 'recapture',
    kind: 'button',
    props: {
      label: '重新采样三帧',
      call: { plugin: 'frame-profiler', tool: 'capture_frames', args: { scene: '营地火攻' } },
      result: 'sample',
    },
  },
  {
    id: 'frames',
    kind: 'table',
    props: {
      label: '采样结果',
      columns: [
        { key: 'name', label: '帧' },
        { key: 'ms', label: '耗时（ms）' },
        { key: 'state', label: '状态' },
      ],
      rows: { ref: 'sample.frames' },
    },
  },
];

const origin = typeof window === 'undefined' ? 'https://runcindy.com' : window.location.origin;

const explain: DemoNode[] = [
  { id: 'formula', kind: 'math', props: { text: 't_{\\text{frame}} = \\frac{1000}{\\text{fps}} \\le 4\\,\\text{ms} \\iff \\text{fps} \\ge 250' } },
  {
    id: 'pipeline',
    kind: 'diagram',
    props: {
      text: 'flowchart LR\n  A[场景提交] --> B{灯光数 > 64?}\n  B -- 是 --> C[Clustered Lighting]\n  B -- 否 --> D[Forward]\n  C --> E[合批]\n  D --> E\n  E --> F[后处理]',
    },
  },
];

const review: DemoNode[] = [
  {
    id: 'marks',
    kind: 'annotate',
    props: { label: '在截图上标出要改的地方', src: `${origin}/app-icon-512.png`, alt: '夜战截图', tools: ['point', 'box', 'arrow'] },
  },
  {
    id: 'send-marks',
    kind: 'button',
    props: { label: '按标注修改', send: { op: 'concat', args: ['请按这些标注修改截图：', { op: 'json', args: [{ ref: 'marks' }] }] } },
  },
];

export const DEMO_RICH_ANSWER = [
  '夜战场景已压到 **4 ms** 以内，三项指标如下。',
  block(overview),
  '营地火攻还没达标，选一个方案我就继续：',
  block(decide),
  '也可以先让插件重新采样：',
  block(capture),
  '预算怎么来的、渲染走哪条路径：',
  block(explain),
  '给美术组的说明写好了，可以直接复制：',
  [
    '```cindy-draft title="给美术组的说明" width=medium',
    '各位好，',
    '',
    '夜战场景的单帧耗时已降到 **3.99 ms**。接下来请优先处理营地火攻：',
    '',
    '- 把实时灯光从 96 盏减到 64 盏以内',
    '- 火焰粒子改用合批材质',
    '',
    '周五前我会再采样一次，谢谢。',
    '```',
  ].join('\n'),
  '最后，在截图上标出问题：',
  block(review),
].join('\n\n');
