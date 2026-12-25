import { describe, expect, it } from 'vitest';
import {
  filterWorkdirDirs,
  isPathLikeWorkdirQuery,
  resolveWorkdirEnterSelection,
} from '../components/ComposerPickers';
import {
  buildHostProjectKey,
  parseHostProjectAliases,
  projectComparisonKey,
  resolveRunnerProjectNames,
  resolveWorkdirDisplayName,
  toProjectAliasMap,
} from './projectNaming';
import { BrowserThreadAggregator, type ThreadControllerPort } from './threads';

describe('projectNaming (aligned with Cindy Desktop)', () => {
  it('honors explicit project aliases from sidebar-settings:get-project-aliases before disambiguation', () => {
    const parsed = parseHostProjectAliases({
      platform: 'darwin',
      aliases: [
        { projectKey: 'local:/workspace/xdanger/cindy', alias: 'xdanger/cindy' },
      ],
    });
    const names = resolveRunnerProjectNames({
      platform: parsed.platform,
      aliases: parsed.aliases,
      sessions: [
        { projectDir: '/workspace/xdanger/cindy/.worktrees/nara-ui-polish', createdAt: 1000 },
      ],
    });

    const key = projectComparisonKey(buildHostProjectKey('/workspace/xdanger/cindy'), 'darwin')!;
    expect(names.get(key)).toBe('xdanger/cindy');
  });

  it('disambiguates same-basename projects: earliest keeps basename, later gets parent/basename', () => {
    const names = resolveRunnerProjectNames({
      platform: 'darwin',
      sessions: [
        { projectDir: '/workspace/makecindy/cindy', createdAt: 1000 },
        { projectDir: '/workspace/xdanger/cindy', createdAt: 2000 },
      ],
    });

    const makeKey = projectComparisonKey(buildHostProjectKey('/workspace/makecindy/cindy'), 'darwin')!;
    const forkKey = projectComparisonKey(buildHostProjectKey('/workspace/xdanger/cindy'), 'darwin')!;
    expect(names.get(makeKey)).toBe('cindy');
    expect(names.get(forkKey)).toBe('xdanger/cindy');
  });

  it('uses persistent recent-workdirs to disambiguate even when only one colliding project has active sessions', () => {
    const names = resolveRunnerProjectNames({
      platform: 'darwin',
      persistentDirs: ['/workspace/makecindy/cindy', '/workspace/xdanger/cindy'],
      sessions: [
        { projectDir: '/workspace/makecindy/cindy', createdAt: 1000 },
        { projectDir: '/workspace/xdanger/cindy/.worktrees/nara-ui-polish', createdAt: 2000 },
      ],
    });
    const forkKey = projectComparisonKey(buildHostProjectKey('/workspace/xdanger/cindy'), 'darwin')!;
    expect(names.get(forkKey)).toBe('xdanger/cindy');
  });

  it('applies host aliases and disambiguation inside BrowserThreadAggregator.syncAll', async () => {
    const port: ThreadControllerPort = {
      listDevices: async () => [
        {
          deviceId: 'dev-studio',
          name: 'Studio',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.19.4',
          lastSeenAt: 1000,
          transport: 'agent-net',
          path: 'direct',
          rttMs: 10,
          linked: true,
          isSelf: false,
        },
      ],
      ensureLink: async () => ({}),
      subscribe: async () => undefined,
      invoke: async <T = unknown>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 's-fork',
              title: 'Check git status',
              workingDir: '/workspace/xdanger/cindy',
              createdAt: '2026-11-28T22:00:00.000Z',
              updatedAt: '2026-11-28T22:10:00.000Z',
            },
            {
              id: 's-docs',
              title: 'Write docs',
              workingDir: '/workspace/acme/docs',
              createdAt: '2026-11-28T20:00:00.000Z',
              updatedAt: '2026-11-28T20:10:00.000Z',
            },
          ] as T;
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          return {
            platform: 'darwin',
            aliases: [
              { projectKey: 'local:/workspace/xdanger/cindy', alias: 'xdanger/cindy' },
            ],
          } as T;
        }
        if (channel === 'local-db:recent-workdirs:list') {
          return [
            { path: '/workspace/makecindy/cindy' },
            { path: '/workspace/xdanger/cindy' },
          ] as T;
        }
        return [] as T;
      },
    };

    const agg = new BrowserThreadAggregator(port);
    const snap = await agg.syncAll();
    const forkThread = snap.threads.find((t) => t.sessionId === 's-fork');
    const docsThread = snap.threads.find((t) => t.sessionId === 's-docs');
    expect(forkThread?.projectName).toBe('xdanger/cindy');
    expect(docsThread?.projectName).toBe('docs');
  });

  // Basis: New-thread directory picker must display custom Desktop project aliases and
  // disambiguated names instead of raw folder basenames, and allow searching by custom name.
  // Coverage gap: prior tests only verified BrowserThreadAggregator threads, not workdir picker
  // display-name resolution or custom-name search filtering.
  // Minimal failing input: two dirs sharing basename `cindy`, one with Desktop custom alias.
  // Tier: unit
  it('resolves custom aliases and disambiguation for workdir picker options and filters by alias', () => {
    const { platform, aliases } = toProjectAliasMap({
      platform: 'darwin',
      aliases: [
        ['local:/Users/dev/Work/xdanger/cindy', 'Cindy Personal Fork'],
        ['/Users/dev/Work/ruk', 'Ruk Backend'],
      ],
    });
    const recentDirs = [
      '/Users/dev/Work/xdanger/cindy',
      '/Users/dev/Work/cindy/cindy',
      '/Users/dev/Work/ruk',
    ];
    const resolved = resolveRunnerProjectNames({
      platform,
      aliases,
      persistentDirs: recentDirs,
      sessions: [{ projectDir: '/Users/dev/Work/xdanger/cindy', createdAt: 1000 }],
    });
    const resolveDirName = (dir: string) =>
      resolveWorkdirDisplayName(dir, { resolvedNames: resolved, aliases, platform });

    expect(resolveDirName('/Users/dev/Work/xdanger/cindy')).toBe('Cindy Personal Fork');
    expect(resolveDirName('/Users/dev/Work/xdanger/cindy/.worktrees/fix-aliases')).toBe(
      'Cindy Personal Fork',
    );
    expect(resolveDirName('/Users/dev/Work/cindy/cindy')).toBe('cindy/cindy');
    expect(resolveDirName('/Users/dev/Work/ruk')).toBe('Ruk Backend');

    expect(filterWorkdirDirs(recentDirs, 'Personal Fork', resolveDirName)).toEqual([
      '/Users/dev/Work/xdanger/cindy',
    ]);
    expect(filterWorkdirDirs(recentDirs, 'Ruk Backend', resolveDirName)).toEqual([
      '/Users/dev/Work/ruk',
    ]);
    expect(isPathLikeWorkdirQuery('Personal Fork')).toBe(false);
    expect(isPathLikeWorkdirQuery('~/Work/new-repo')).toBe(true);
    expect(isPathLikeWorkdirQuery('/tmp/demo')).toBe(true);

    // Pressing Enter on a displayed disambiguated label containing `/` selects its directory, not a literal relative path
    const slashFiltered = filterWorkdirDirs(recentDirs, 'cindy/cindy', resolveDirName);
    expect(
      resolveWorkdirEnterSelection({
        query: 'cindy/cindy',
        filteredDirs: slashFiltered,
        showCustomRow: true,
        showNoDirRow: false,
        resolveDirName,
      }),
    ).toBe('/Users/dev/Work/cindy/cindy');

    // Exact label beats an earlier partial match (e.g. `Cindy` vs `Cindy Personal Fork`)
    const exactLabelDirs = ['/Users/dev/Work/xdanger/cindy', '/Users/dev/Work/cindy/cindy'];
    const exactLabelResolver = (dir: string) =>
      dir.endsWith('/xdanger/cindy') ? 'Cindy Personal Fork' : 'Cindy';
    const cindyFiltered = filterWorkdirDirs(exactLabelDirs, 'Cindy', exactLabelResolver);
    expect(cindyFiltered[0]).toBe('/Users/dev/Work/cindy/cindy');
    expect(
      resolveWorkdirEnterSelection({
        query: 'Cindy',
        filteredDirs: cindyFiltered,
        showCustomRow: true,
        showNoDirRow: false,
        resolveDirName: exactLabelResolver,
      }),
    ).toBe('/Users/dev/Work/cindy/cindy');

    const decomposedDir = '/Users/dev/Work/アプリ/プロジェクト'.normalize('NFD');
    const decomposedLabel = () => 'アプリ/プロジェクト'.normalize('NFD');
    const decomposedFiltered = filterWorkdirDirs([decomposedDir], 'アプリ/プロジェクト', decomposedLabel);
    expect(decomposedFiltered).toEqual([decomposedDir]);
    expect(
      resolveWorkdirEnterSelection({
        query: 'アプリ/プロジェクト',
        filteredDirs: decomposedFiltered,
        showCustomRow: true,
        showNoDirRow: false,
        resolveDirName: decomposedLabel,
      }),
    ).toBe(decomposedDir);
    const cafeNfdDir = '/Users/dev/Work/café'.normalize('NFD');
    expect(filterWorkdirDirs([cafeNfdDir], 'cafe')).toEqual([cafeNfdDir]);
    expect(filterWorkdirDirs([cafeNfdDir], 'café'.normalize('NFC'))).toEqual([cafeNfdDir]);

    // Unmatched custom path still selects the literal typed path
    expect(
      resolveWorkdirEnterSelection({
        query: '~/Work/new-repo',
        filteredDirs: [],
        showCustomRow: true,
        showNoDirRow: false,
        resolveDirName,
      }),
    ).toBe('~/Work/new-repo');

    // Explicit absolute and dot-relative paths are never shadowed by another directory's alias
    for (const explicitPath of ['/srv/app', '../repo', './repo', '.\\repo']) {
      const shadowedDirs = ['/srv/other'];
      const shadowedResolver = () => explicitPath;
      const shadowedFiltered = filterWorkdirDirs(shadowedDirs, explicitPath, shadowedResolver);
      expect(
        resolveWorkdirEnterSelection({
          query: explicitPath,
          filteredDirs: shadowedFiltered,
          showCustomRow: true,
          showNoDirRow: false,
          resolveDirName: shadowedResolver,
        }),
      ).toBe(explicitPath);
    }
  });

  it('carries the device project icons, keyed like aliases, through the cached snapshot', () => {
    const parsed = parseHostProjectAliases({
      platform: 'darwin',
      settingsSupported: true,
      aliases: [],
      icons: {
        'local:/workspace/cindy/': 'symbol:Sparkles:purple',
        'local:/workspace/notes': 'not an icon',
        'local:/workspace/horse': '🐎',
      },
    });
    expect([...parsed.icons]).toEqual([
      ['local:/workspace/cindy', 'symbol:Sparkles:purple'],
      ['local:/workspace/horse', '🐎'],
    ]);
    expect(
      parseHostProjectAliases({
        platform: 'darwin',
        aliases: [],
        icons: { 'local:/workspace/cindy': 'symbol:Sparkles:purple' },
      }).icons.size,
    ).toBe(0);
    expect(
      toProjectAliasMap({ platform: 'darwin', aliases: [], icons: [...parsed.icons] }).icons,
    ).toEqual(parsed.icons);
  });

  it('gives each thread the icon of its project, worktrees included', async () => {
    let icons: Record<string, string> = { 'local:/workspace/cindy': 'symbol:Sparkles:purple' };
    const port: ThreadControllerPort = {
      listDevices: async () => [
        {
          deviceId: 'dev-studio',
          name: 'Studio',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.19.4',
          lastSeenAt: 1000,
          transport: 'agent-net',
          path: 'direct',
          rttMs: 10,
          linked: true,
          isSelf: false,
        },
      ],
      ensureLink: async () => ({}),
      subscribe: async () => undefined,
      invoke: async <T = unknown>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 's-tree',
              title: 'Polish',
              workingDir: '/workspace/cindy/.worktrees/polish',
              updatedAt: '2026-11-28T22:10:00.000Z',
            },
            { id: 's-docs', title: 'Docs', workingDir: '/workspace/docs', updatedAt: '2026-11-28T20:10:00.000Z' },
          ] as T;
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          return { platform: 'darwin', settingsSupported: true, aliases: [], icons } as T;
        }
        return [] as T;
      },
    };
    const agg = new BrowserThreadAggregator(port);
    const first = await agg.syncAll();
    expect(first.threads.find((t) => t.sessionId === 's-tree')?.projectIcon).toBe('symbol:Sparkles:purple');
    expect(first.threads.find((t) => t.sessionId === 's-docs')?.projectIcon).toBeNull();
    expect(agg.peekRunnerProjectAliases('dev-studio')?.icons).toEqual([
      ['local:/workspace/cindy', 'symbol:Sparkles:purple'],
    ]);

    icons = {};
    agg.applyRemotePush('dev-studio', 'sidebar-settings:project-aliases-changed', {});
    const second = await agg.syncAll();
    expect(second.threads.find((t) => t.sessionId === 's-tree')?.projectIcon).toBeNull();
  });
});
