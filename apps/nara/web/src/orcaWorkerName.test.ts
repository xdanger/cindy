import { beforeAll, describe, expect, it } from 'vitest';
import { orcaWorkerSessionTitle } from '@cindy/maker-shared/orca-team';
import { loadAllLocaleCatalogs, translate, type MessageKey, type SupportedLocale } from './i18n';
import { buildRosterWorkerThreads, parseNaraOrcaTeamWorkers } from './orca';
import { formatOrcaWorkerName } from './orcaWorkerName';
import { DEFAULT_THREAD_FILTERS, filterThreads } from './threadFilters';
import type { UnifiedThread } from './types';

const lead = { id: 'dev-a::lead', sessionId: 'lead', executorId: 'dev-a', title: 'Ship it' } as UnifiedThread;

interface Row {
  role: string;
  label: string;
  bot?: unknown;
  title?: string;
}

const hostTitle = ({ role, label, title }: Row) => title ?? orcaWorkerSessionTitle(role, label);

function rosterTeam(rows: Row[]): UnifiedThread[] {
  const workers = parseNaraOrcaTeamWorkers(
    rows.map((row, index) => ({
      id: `w${index}`,
      sessionId: `s${index}`,
      role: row.role,
      label: row.label,
      ...(row.bot !== undefined ? { bot: row.bot } : {}),
      session: { title: hostTitle(row) },
    })),
  );
  return buildRosterWorkerThreads(lead, workers, () => undefined, []);
}

const titleTeam = (rows: Row[]): UnifiedThread[] =>
  rows.map((row, index) => ({ id: `dev-a::s${index}`, title: hostTitle(row) }) as UnifiedThread);

const translator =
  (locale: SupportedLocale) => (key: MessageKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);
const zh = translator('zh-CN');
const names = (team: UnifiedThread[], t = zh) => team.map((worker) => formatOrcaWorkerName(worker, team, t));

describe('formatOrcaWorkerName', () => {
  beforeAll(() => loadAllLocaleCatalogs());

  it.each<[string, Row[], string[]]>([
    [
      'built-in pair',
      [
        { role: 'developer', label: 'developer' },
        { role: 'developer', label: 'developer-2' },
      ],
      ['实现', '实现 2'],
    ],
    [
      'built-in with custom labels',
      [
        { role: 'reviewer', label: 'frontend' },
        { role: 'reviewer', label: 'backend' },
      ],
      ['审查 #frontend', '审查 #backend'],
    ],
    ['custom role on its own', [{ role: '美术', label: 'art' }], ['美术']],
    [
      'custom role used twice',
      [
        { role: '审校', label: 'worker' },
        { role: '审校', label: 'worker-2' },
      ],
      ['审校', '审校 2'],
    ],
    ['label left over from another built-in role', [{ role: 'reviewer', label: 'developer-2' }], ['审查']],
    [
      'custom role spelled like a built-in one',
      [
        { role: 'reviewer', label: 'frontend' },
        { role: '审查', label: 'worker' },
        { role: 'tester', label: 'tester' },
      ],
      ['审查 #frontend', '审查', '测试'],
    ],
    [
      'titles the user wrote',
      [
        { role: 'developer', label: 'developer', title: 'Payment form' },
        { role: 'developer', label: 'developer-2', title: 'Payment form' },
      ],
      ['Payment form', 'Payment form'],
    ],
  ])('names %s the same from the roster and from the titles alone', (_case, rows, expected) => {
    expect(names(rosterTeam(rows))).toEqual(expected);
    expect(names(titleTeam(rows))).toEqual(expected);
  });

  it('tells a custom role apart from the built-in role it is spelled like', () => {
    const rows = [
      { role: 'reviewer', label: 'reviewer' },
      { role: 'Review', label: 'review' },
    ];
    const expected = ['Review #reviewer', 'Review #review'];
    expect(names(rosterTeam(rows), translator('en'))).toEqual(expected);
    expect(names(titleTeam(rows), translator('en'))).toEqual(expected);
  });

  it('names a Buddy Worker after its Buddy, adding the role only to tell teammates apart', () => {
    const mimi = { id: 'b1', name: ' Mimi ' };
    expect(
      names(rosterTeam([{ role: 'developer', label: 'developer', bot: mimi }, { role: 'tester', label: 'tester' }])),
    ).toEqual(['Mimi', '测试']);
    expect(
      names(
        rosterTeam([
          { role: 'developer', label: 'developer', bot: mimi },
          { role: 'reviewer', label: 'reviewer', bot: mimi },
        ]),
      ),
    ).toEqual(['Mimi · 实现', 'Mimi · 审查']);
    expect(
      names(
        rosterTeam([
          { role: 'Mimi', label: 'mimi', bot: mimi },
          { role: 'Mimi', label: 'mimi-2', bot: mimi },
        ]),
      ),
    ).toEqual(['Mimi', 'Mimi 2']);
    expect(
      names(
        rosterTeam([
          { role: 'developer', label: 'developer', bot: mimi },
          { role: 'tester', label: 'tester', title: 'Mimi' },
        ]),
      ),
    ).toEqual(['Mimi · 实现', 'Mimi']);
  });

  it('falls back to the role when the host sends no usable Buddy', () => {
    for (const bot of [undefined, null, 'Mimi', {}, { name: ' ' }]) {
      expect(names(rosterTeam([{ role: 'developer', label: 'developer', bot }]))).toEqual(['实现']);
    }
  });

  it('names a Worker from the roster when the host sends neither a title nor a label', () => {
    const workers = parseNaraOrcaTeamWorkers([
      { id: 'w0', sessionId: 's0', role: '美术' },
      { id: 'w1', sessionId: 's1', role: 'developer' },
      { id: 'w2', sessionId: 's2', role: '策划', bot: { name: 'Mimi' } },
    ]);
    expect(names(buildRosterWorkerThreads(lead, workers, () => undefined, []))).toEqual(['美术', '实现', 'Mimi']);
  });

  it('treats a title that is just the roster role as generated', () => {
    expect(
      names(
        rosterTeam([
          { role: '美术', label: 'art', title: 'Worker · 美术' },
          { role: '策划', label: 'worker', title: 'Worker · 策划', bot: { name: 'Mimi' } },
          { role: '策划', label: 'worker-2', title: 'Worker · 夜战' },
        ]),
      ),
    ).toEqual(['美术', 'Mimi', 'Worker · 夜战']);
  });

  it('appends the label when two names still read the same', () => {
    expect(
      names(
        rosterTeam([
          { role: 'reviewer', label: 'reviewer' },
          { role: 'reviewer', label: 'developer' },
          { role: 'tester', label: 'tester' },
          { role: 'developer', label: 'ship', title: '测试' },
        ]),
      ),
    ).toEqual(['审查 #reviewer', '审查 #developer', '测试 #tester', '测试']);
  });

  it('trusts the roster over a generated title the host did not update, but never over the user\'s own', () => {
    const [stale] = rosterTeam([{ role: 'reviewer', label: 'frontend', title: 'Worker · developer · developer-2' }]);
    expect(formatOrcaWorkerName(stale!, [stale!], zh)).toBe('审查 #frontend');
    expect(stale!.title).toBe('Worker · developer · developer-2');
    for (const title of ['Worker notes', 'Worker · Fix checkout', 'Worker · reviewer · Checkout flow']) {
      const renamed = [{ role: 'reviewer', label: 'frontend', title }];
      expect(names(rosterTeam(renamed))).toEqual([title]);
      expect(names(titleTeam(renamed))).toEqual([title]);
    }
  });

  it('reads a label off the title only when the last part can be one', () => {
    const only = (title: string) => names([{ id: 'w', title } as UnifiedThread]);
    expect(only('Worker · developer · Front_End-1')).toEqual(['实现 #Front_End-1']);
    expect(only('Worker · 前端 · 样式')).toEqual(['Worker · 前端 · 样式']);
    expect(only('Worker · UI · copy · ui-copy')).toEqual(['UI · copy']);
    expect(only('')).toEqual([zh('thread.untitled')]);
  });

  it('keeps the suffix and leaves the Buddy out where the team is unknown', () => {
    const [art, buddy, switched] = rosterTeam([
      { role: '美术', label: 'art' },
      { role: 'developer', label: 'developer-2', bot: { name: 'Mimi' } },
      { role: 'reviewer', label: 'developer' },
    ]);
    expect(formatOrcaWorkerName(art!, null, zh)).toBe('美术 #art');
    expect(formatOrcaWorkerName(buddy!, null, zh)).toBe('实现 2');
    expect(formatOrcaWorkerName(switched!, null, zh)).toBe('审查 #developer');
  });

  it('follows the interface language', () => {
    const team = rosterTeam([{ role: 'developer', label: 'developer-2' }]);
    expect(names(team, translator('en'))).toEqual(['Develop 2']);
    expect(names(team, translator('ja'))).toEqual(['実装 2']);
  });

  it('finds a Lead by its Worker\'s shown name or raw title', () => {
    const listed = {
      ...lead,
      status: 'active',
      orcaWorkers: rosterTeam([
        { role: 'reviewer', label: 'reviewer' },
        { role: 'tester', label: 'tester', bot: { name: 'Mimi' } },
      ]),
    } as UnifiedThread;
    const search = (searchQuery: string) =>
      filterThreads([listed], {
        statusFilter: 'all',
        filters: DEFAULT_THREAD_FILTERS,
        searchQuery,
        resolveWorkerName: (worker, team) => {
          if (!searchQuery) throw new Error('named without a search');
          return formatOrcaWorkerName(worker, team, zh);
        },
      }).length;
    expect(['审查', 'mimi', 'worker · reviewer', '实现', ''].map(search)).toEqual([1, 1, 1, 0, 1]);
  });
});
