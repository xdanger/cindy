import { describe, expect, it } from 'vitest';
import {
  buildHostProjectKey,
  parseHostProjectAliases,
  projectComparisonKey,
  resolveRunnerProjectNames,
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
});
