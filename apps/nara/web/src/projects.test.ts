/**
 * 测试价值
 * - 生产入口与可观察结果：`buildProjects` 是「项目」页唯一的数据来源，决定页面上出现哪些项目、
 *   各自的名称、图标、静音状态、任务数与活跃度；`filterProjects` 决定搜索结果。
 * - Bug／规则依据：桌面端没有项目表，项目由「登记目录 + 任务所在目录 + 按项目键存放的设置」
 *   拼成，且工作区（worktree）任务归属主仓库、Windows 路径大小写不敏感；项目链接可分享，
 *   其中不得带出本机路径；目录已不存在的项目仍须可见（否则无从移除）。
 * - 现有覆盖缺口：新模块。
 * - 最小失败输入：见各用例。
 * - tier：unit
 */
import { describe, expect, it } from 'vitest';
import { buildProjects, filterProjects, makeProjectId, projectDeviceId, PROJECT_ACTIVITY_DAYS } from './projects';
import { getThreadRecencyTimestamp } from './threadFilters';
import type { RunnerDevice, RunnerProjectCatalog, UnifiedThread } from './types';

const DAY = 86_400_000;
const NOW = 20_000 * DAY + 12 * 3_600_000;

function runner(deviceId: string, patch: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId,
    name: deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: NOW,
    transport: 'agent-net',
    path: null,
    rttMs: null,
    linked: true,
    isSelf: false,
    ...patch,
  };
}

function thread(id: string, patch: Partial<UnifiedThread>): UnifiedThread {
  return {
    id: `dev-mac::${id}`,
    sessionId: id,
    executorId: 'dev-mac',
    executorName: 'MacBook',
    executorOnline: true,
    title: id,
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: 'claude-code',
    model: null,
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    ...patch,
  };
}

function catalog(deviceId: string, patch: Partial<RunnerProjectCatalog> = {}): RunnerProjectCatalog {
  return {
    deviceId,
    directories: [],
    settings: { platform: 'darwin', aliases: [], settingsSupported: true, settingsVersion: 10, icons: {} },
    ...patch,
  };
}

describe('projects', () => {
  it('joins a device\'s listed directories, their settings, and the threads that ran there', () => {
    const projects = buildProjects({
      now: NOW,
      runners: [runner('dev-mac', { name: 'MacBook' })],
      catalogs: new Map([
        [
          'dev-mac',
          catalog('dev-mac', {
            directories: [
              { path: '/work/app', lastUsedAt: NOW - 5 * DAY, exists: true },
              { path: '/work/idle', lastUsedAt: NOW - 9 * DAY, exists: true },
            ],
            settings: {
              platform: 'darwin',
              settingsSupported: true,
              settingsVersion: 10,
              aliases: [{ projectKey: 'local:/work/app', alias: 'The App' }],
              icons: { 'local:/work/app': 'symbol:Rocket:blue' },
              mutedProjects: ['local:/work/app'],
            },
          }),
        ],
      ]),
      threads: [
        // A task in a worktree counts toward the repository it was cut from.
        thread('t1', { workingDir: '/work/app/.worktrees/feat', projectDir: null, running: true, updatedAt: NOW }),
        thread('t2', { projectDir: '/work/app', needsYou: true, createdAt: NOW - 3 * DAY, updatedAt: NOW - 2 * DAY }),
        // Only its threads say this directory is a project.
        thread('t3', { projectDir: '/work/side', projectName: 'side/quest', updatedAt: NOW - DAY }),
        // None of these belong to a project on the device's own disk.
        thread('chat', { workingDir: '/tmp/chat', workspaceKind: 'dialogue' }),
        thread('buddy', { projectDir: '/work/app', isBuddyThread: true }),
        thread('ssh', { projectDir: '/work/app', remoteHostId: 'box' }),
        thread('worker', { projectDir: '/work/app', orcaRole: 'worker' }),
        thread('old', { projectDir: '/work/app', status: 'archived' }),
      ],
    });

    expect(projects.map((project) => [project.name, project.dir, project.listed, project.threads.length])).toEqual([
      ['The App', '/work/app', true, 2],
      ['side/quest', '/work/side', false, 1],
      ['idle', '/work/idle', true, 0],
    ]);
    const app = projects[0]!;
    expect(app).toMatchObject({
      id: makeProjectId('dev-mac', '/work/app', 'darwin'),
      folderMissing: false,
      deviceName: 'MacBook',
      deviceOnline: true,
      alias: 'The App',
      icon: 'symbol:Rocket:blue',
      muted: true,
      canRename: true,
      canMute: true,
      runningCount: 1,
      needsYouCount: 1,
      lastActiveAt: NOW,
      // Fewer threads came back than were asked for, so none are missing.
      threadsPartial: false,
    });
    expect(app.threads.map((item) => item.sessionId)).toEqual(['t1', 't2']);
    // Today (t1), yesterday (t1 created), two and three days ago (t2 updated, created).
    expect(app.activity).toHaveLength(PROJECT_ACTIVITY_DAYS);
    expect(app.activity.slice(-4)).toEqual([1, 1, 1, 1]);
    expect(projects[2]).toMatchObject({ alias: null, icon: null, muted: false, lastActiveAt: NOW - 9 * DAY });
  });

  it('matches Windows directories whatever their case, and keeps the device\'s spelling', () => {
    const [project, ...rest] = buildProjects({
      now: NOW,
      runners: [runner('dev-win', { platform: 'win32' })],
      catalogs: new Map([
        [
          'dev-win',
          catalog('dev-win', {
            directories: [{ path: 'C:/Work/Game', lastUsedAt: null, exists: true }],
            settings: {
              platform: 'win32',
              settingsSupported: true,
              settingsVersion: 10,
              aliases: [{ projectKey: 'local:c:/work/game', alias: 'Game' }],
              icons: {},
            },
          }),
        ],
      ]),
      threads: [thread('w1', { executorId: 'dev-win', projectDir: 'c:\\work\\game' })],
    });
    expect(rest).toEqual([]);
    expect(project).toMatchObject({ dir: 'C:/Work/Game', name: 'Game' });
    expect(project!.threads).toHaveLength(1);
    // Either spelling of the directory leads to the same link.
    expect(project!.id).toBe(makeProjectId('dev-win', 'c:\\work\\game', 'win32'));
    expect(project!.id).toBe(makeProjectId('dev-win', 'C:/Work/Game', 'win32'));
  });

  it('still shows an unreachable device\'s projects from its threads, without settings to edit', () => {
    const [project] = buildProjects({
      now: NOW,
      runners: [runner('dev-mac', { online: false })],
      catalogs: new Map(),
      threads: [thread('t1', { projectDir: '/work/app', updatedAt: NOW + DAY })],
    });
    expect(project).toMatchObject({
      name: 'app',
      deviceOnline: false,
      listed: false,
      canRename: false,
      canMute: false,
      // A device whose clock runs ahead never makes a project active "in the future".
      lastActiveAt: NOW,
    });
  });

  it('finds projects by name, directory, or device, and round-trips their ids', () => {
    const projects = buildProjects({
      now: NOW,
      runners: [runner('dev-mac', { name: 'MacBook' }), runner('dev-box', { name: 'Build Box' })],
      catalogs: new Map([
        ['dev-mac', catalog('dev-mac', { directories: [{ path: '/work/app', lastUsedAt: 2, exists: true }] })],
        ['dev-box', catalog('dev-box', { directories: [{ path: '/srv/site', lastUsedAt: 1, exists: true }] })],
      ]),
      threads: [],
    });
    expect(filterProjects(projects, '  ').map((project) => project.dir)).toEqual(['/work/app', '/srv/site']);
    expect(filterProjects(projects, 'APP').map((project) => project.dir)).toEqual(['/work/app']);
    expect(filterProjects(projects, '/srv').map((project) => project.dir)).toEqual(['/srv/site']);
    expect(filterProjects(projects, 'build').map((project) => project.dir)).toEqual(['/srv/site']);

    const stored = '/work/Résumé'.normalize('NFD');
    const decomposed = [{ ...projects[0]!, name: 'app', dir: stored }];
    expect(filterProjects(decomposed, 'résumé'.normalize('NFC')).map((project) => project.dir)).toEqual([stored]);
    expect(
      filterProjects([{ ...projects[0]!, dir: stored.normalize('NFC') }], 'résumé'.normalize('NFD')),
    ).toHaveLength(1);
    const cafeNfd = '/work/café'.normalize('NFD');
    expect(
      filterProjects([{ ...projects[0]!, name: 'app', dir: cafeNfd }], 'cafe').map((project) => project.dir),
    ).toEqual([cafeNfd]);
    expect(
      filterProjects(decomposed, stored.slice(0, -1)).map((project) => project.dir),
    ).toEqual([stored]);
  });

  it('gives a project a link that names its device but not its directory', () => {
    const id = makeProjectId('dev-mac', '/Users/someone/Secret Client/app', 'darwin')!;
    expect(projectDeviceId(id)).toBe('dev-mac');
    expect(id).toMatch(/^dev-mac::[a-z0-9]+$/);
    expect(id).toBe(makeProjectId('dev-mac', '/Users/someone/Secret Client/app/', 'darwin'));
    expect(id).not.toBe(makeProjectId('dev-mac', '/Users/someone/Secret Client/api', 'darwin'));
    expect(id).not.toBe(makeProjectId('dev-box', '/Users/someone/Secret Client/app', 'darwin'));
    expect(makeProjectId('dev-mac', '   ', 'darwin')).toBeNull();
    expect(projectDeviceId('nope')).toBeNull();
  });

  it('keeps a listed project whose folder is gone, and drops lists read for devices no longer here', () => {
    const projects = buildProjects({
      now: NOW,
      runners: [runner('dev-mac', { remoteControlEnabled: false })],
      catalogs: new Map([
        ['dev-mac', catalog('dev-mac', { directories: [{ path: '/Volumes/usb/app', lastUsedAt: 1, exists: false }] })],
        // Read under an account that has since signed out.
        ['dev-other', catalog('dev-other', { directories: [{ path: '/work/theirs', lastUsedAt: 2, exists: true }] })],
      ]),
      threads: [],
    });
    expect(projects.map((project) => [project.dir, project.listed, project.folderMissing])).toEqual([
      ['/Volumes/usb/app', true, true],
    ]);
    // A device that is on but not open to remote control cannot be told to change anything.
    expect(projects[0]!.deviceOnline).toBe(false);
  });

  it('uses runningActivityAt for project lastActiveAt and intra-project thread ordering while retaining persisted activity days', () => {
    const projects = buildProjects({
      now: NOW,
      runners: [runner('dev-mac')],
      catalogs: new Map(),
      threads: [
        thread('t-old-run', {
          projectDir: '/work/app',
          running: true,
          createdAt: NOW - 5 * DAY,
          updatedAt: NOW - 3 * DAY,
          runningActivityAt: NOW - 60_000,
        }),
        thread('t-idle', {
          projectDir: '/work/app',
          running: false,
          createdAt: NOW - 2 * DAY,
          updatedAt: NOW - DAY,
        }),
      ],
    });
    expect(projects[0]?.lastActiveAt).toBe(NOW - 60_000);
    expect(projects[0]?.threads.map((item) => item.sessionId)).toEqual(['t-old-run', 't-idle']);
    expect(projects[0]?.activity.slice(-6)).toEqual([1, 0, 1, 1, 1, 1]);
  });

  it('keeps project order and age during a background automatic run while marking today as active', () => {
    const [project] = buildProjects({
      now: NOW,
      runners: [runner('dev-mac')],
      catalogs: new Map(),
      threads: [
        thread('t-auto', {
          projectDir: '/work/app',
          running: true,
          createdAt: NOW - 5 * DAY,
          updatedAt: NOW - 3 * DAY,
          runningActivityAt: NOW - 1_000,
          autoRunStartedAtMs: NOW - 60_000,
        }),
        thread('t-idle', { projectDir: '/work/app', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY }),
      ],
    });
    expect(project?.threads.map((item) => item.sessionId)).toEqual(['t-idle', 't-auto']);
    expect(project).toMatchObject({ lastActiveAt: NOW - DAY, runningCount: 1 });
    expect(project?.activity.slice(-6)).toEqual([1, 0, 1, 1, 1, 1]);
  });

  it('includes bound online Orca worker running progress in buildProjects while preserving counts and worker exclusion', () => {
    const projects = buildProjects({
      now: NOW,
      runners: [runner('dev-mac'), runner('dev-remote')],
      catalogs: new Map(),
      threads: [
        thread('lead-1', {
          projectDir: '/work/app',
          orcaRole: 'lead',
          running: false,
          createdAt: NOW - 5 * DAY,
          updatedAt: NOW - 3 * DAY,
        }),
        thread('worker-local', {
          projectDir: '/work/app',
          orcaRole: 'worker',
          orcaLeadSessionId: 'lead-1',
          running: true,
          createdAt: NOW - 4 * DAY,
          updatedAt: NOW - 3 * DAY,
          runningActivityAt: NOW - 60_000,
        }),
        thread('worker-offline', {
          id: 'dev-remote::worker-offline',
          executorId: 'dev-remote',
          executorOnline: false,
          projectDir: '/work/remote-app',
          orcaRemoteLead: { leadDeviceId: 'dev-mac', leadSessionId: 'lead-1', workerLabel: 'w-off', releasedAt: null },
          running: true,
          createdAt: NOW - 4 * DAY,
          updatedAt: NOW - 3 * DAY,
          runningActivityAt: NOW - 1_000,
        }),
        thread('t-idle', {
          projectDir: '/work/app',
          running: false,
          createdAt: NOW - 2 * DAY,
          updatedAt: NOW - DAY,
        }),
      ],
    });
    const app = projects.find((project) => project.dir === '/work/app');
    expect(app).toBeDefined();
    expect(app?.threads.map((item) => item.sessionId)).toEqual(['lead-1', 't-idle']);
    expect(app?.runningCount).toBe(0);
    expect(app?.lastActiveAt).toBe(NOW - 60_000);
    expect(app?.threads[0]?.updatedAt).toBe(NOW - 3 * DAY);
    expect(getThreadRecencyTimestamp(app!.threads[0]!)).toBe(NOW - 60_000);
    expect(app?.activity.slice(-6)).toEqual([1, 0, 1, 1, 1, 1]);

    const withRemoteOnline = buildProjects({
      now: NOW,
      runners: [runner('dev-mac'), runner('dev-remote')],
      catalogs: new Map(),
      threads: [
        thread('lead-1', {
          projectDir: '/work/app',
          orcaRole: 'lead',
          running: false,
          createdAt: NOW - 5 * DAY,
          updatedAt: NOW - 3 * DAY,
        }),
        thread('worker-remote', {
          id: 'dev-remote::worker-remote',
          executorId: 'dev-remote',
          executorOnline: true,
          projectDir: '/work/remote-app',
          orcaRemoteLead: { leadDeviceId: 'dev-mac', leadSessionId: 'lead-1', workerLabel: 'w-on', releasedAt: null },
          running: true,
          createdAt: NOW - 4 * DAY,
          updatedAt: NOW - 3 * DAY,
          runningActivityAt: NOW - 10_000,
        }),
      ],
    });
    const appWithRemote = withRemoteOnline.find((project) => project.dir === '/work/app');
    expect(appWithRemote?.lastActiveAt).toBe(NOW - 10_000);
    expect(getThreadRecencyTimestamp(appWithRemote!.threads[0]!)).toBe(NOW - 10_000);
  });
});
