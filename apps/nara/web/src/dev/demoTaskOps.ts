import { MACHINE_STATUS_CHANNEL, PEER_APP_UPDATE_CHANNEL } from '@cindy/device-link';
import type { QueuedMessagePayload } from '../net/runtime/helpers';
import type { UnifiedThread } from '../types';

export const DEMO_TASK_OPS_CHANNELS: ReadonlySet<string> = new Set([
  'worktree:detect-cwd',
  'worktree:list-branches',
  'worktree:removal-preview',
  'worktree:restore-status',
  'worktree:restore-for-session',
  'maker:session:create-and-enqueue',
  'local-db:sessions:project-archive',
  MACHINE_STATUS_CHANNEL,
  PEER_APP_UPDATE_CHANNEL,
]);

const FALLBACK_REPO = '/workspace/design-system';
const PLAIN_FOLDERS = new Set(['/workspace/runcindy-docs']);
const DIRTY_SESSIONS = new Set(['sess-orca-checkout', 'sess-long', 'sess-weekly-notes']);
const BRANCHES = [
  'main',
  'nara',
  'release/0.19',
  'cindy/nara-ui-polish',
  'cindy/ws-reconnect',
  'feat/voice-dictation',
  'fix/safari-composer-focus',
  'origin/main',
  'origin/feat/device-vitals',
  'origin/fix/relay-backoff',
];
const GB = 1024 ** 3;

interface MachineShape {
  cores: number;
  cpu: number;
  sway: number;
  memory: [free: number, total: number];
  disk: [free: number, total: number];
  idleSeconds: number;
}

const MACHINES: Readonly<Record<string, MachineShape>> = {
  'runner-studio': {
    cores: 14,
    cpu: 46,
    sway: 18,
    memory: [15.2 * GB, 48 * GB],
    disk: [412 * GB, 994 * GB],
    idleSeconds: 12,
  },
  'runner-linux': {
    cores: 32,
    cpu: 91,
    sway: 5,
    memory: [38 * GB, 128 * GB],
    disk: [71 * GB, 1900 * GB],
    idleSeconds: 3 * 3600,
  },
  'runner-office': {
    cores: 8,
    cpu: 7,
    sway: 4,
    memory: [9.4 * GB, 16 * GB],
    disk: [205 * GB, 512 * GB],
    idleSeconds: 47 * 60,
  },
};

const UPDATES: Readonly<Record<string, { state: string; targetVersion?: string }>> = {
  'runner-studio': { state: 'up-to-date' },
  'runner-linux': { state: 'ready', targetVersion: '0.20.0' },
  'runner-office': { state: 'available', targetVersion: '0.20.0' },
};

interface DemoTaskOpsHost {
  threads: () => UnifiedThread[];
  thread: (deviceId: string, sessionId: string) => UnifiedThread | undefined;
  appVersion: (deviceId: string) => string | null;
  call: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'task';

export function createDemoTaskOps(host: DemoTaskOpsHost) {
  const missingWorktrees = new Map([
    ['sess-archived-1', '/workspace/cindy/.worktrees/relay-handshake'],
  ]);

  const projectThreads = (deviceId: string, directory: string) =>
    host
      .threads()
      .filter(
        (thread) =>
          thread.executorId === deviceId &&
          thread.status === 'active' &&
          !thread.isBuddyThread &&
          thread.orcaRole !== 'worker' &&
          (thread.projectDir === directory || thread.workingDir === directory),
      );
  const blockOf = (thread: UnifiedThread) =>
    thread.running ? 'running' : thread.pinned ? 'pinned' : null;

  const createAndEnqueue = async (deviceId: string, request: Record<string, unknown>) => {
    const sessionId = String(request.id ?? '');
    const first = request.firstMessage as QueuedMessagePayload;
    const worktree = asRecord(request.worktree);
    const baseRepo = String(worktree.baseRepo ?? '');
    const fellBack = baseRepo === FALLBACK_REPO;
    if (!host.thread(deviceId, sessionId)) {
      await host.call(deviceId, 'maker:create-session', [request]);
      const thread = host.thread(deviceId, sessionId);
      if (thread && !fellBack) {
        thread.workingDir = `${baseRepo}/.worktrees/${slugOf(first.text ?? '')}`;
        thread.projectDir = baseRepo;
      }
    }
    await host.call(deviceId, 'maker:input:enqueue', [sessionId, first]);
    return {
      sessionId,
      status: 'active',
      ...(fellBack ? { worktreeFallbackToBaseDir: true } : {}),
    };
  };

  return {
    async invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown> {
      switch (channel) {
        case 'worktree:detect-cwd': {
          const cwd = String(asRecord(args[0]).cwd ?? '');
          if (PLAIN_FOLDERS.has(cwd)) return { isGitRepo: false, supportsOnDemand: false };
          return {
            isGitRepo: true,
            supportsOnDemand: true,
            gitInstalled: true,
            isInsideWorktree: cwd.includes('/.worktrees/'),
            repoRoot: cwd,
            currentBranch: cwd === '/workspace/cindy' ? 'nara' : 'main',
          };
        }
        case 'worktree:list-branches': {
          const baseRepo = String(asRecord(args[0]).baseRepo ?? '');
          return {
            branches: BRANCHES,
            current: baseRepo === '/workspace/cindy' ? 'nara' : 'main',
            remoteDefaultBranch: 'refs/remotes/origin/main',
          };
        }
        case 'worktree:removal-preview': {
          const sessionId = String(args[0] ?? '');
          const dirty = DIRTY_SESSIONS.has(sessionId);
          const thread = host.thread(deviceId, sessionId);
          return {
            hasWorktree: dirty || Boolean(thread?.workingDir?.includes('/.worktrees/')),
            dirty,
          };
        }
        case 'worktree:restore-status': {
          const worktreePath = missingWorktrees.get(String(args[0] ?? ''));
          return worktreePath
            ? { state: 'restorable', worktreePath, autoRestoreFailed: true, hasSnapshot: true }
            : { state: 'none' };
        }
        case 'worktree:restore-for-session':
          missingWorktrees.delete(String(args[0] ?? ''));
          return { ok: true, snapshotApplied: true };
        case 'maker:session:create-and-enqueue':
          return createAndEnqueue(deviceId, asRecord(args[0]));
        case 'local-db:sessions:project-archive': {
          const request = asRecord(args[0]);
          const directory = String(request.directory ?? '');
          const threads = projectThreads(deviceId, directory);
          if (request.operation !== 'apply') {
            return threads.map((thread) => ({
              id: thread.sessionId,
              blocked: blockOf(thread),
              hasWorktree: Boolean(thread.workingDir?.includes('/.worktrees/')),
            }));
          }
          const target = threads.find((thread) => thread.sessionId === request.sessionId);
          if (!target) return 'changed';
          const block = blockOf(target);
          if (block) return block;
          await host.call(deviceId, 'local-db:sessions:patch-meta', [
            target.sessionId,
            { status: 'archived' },
          ]);
          return 'updated';
        }
        case MACHINE_STATUS_CHANNEL: {
          const shape = MACHINES[deviceId];
          if (!shape) return null;
          const beat = Math.sin(Date.now() / 24_000 + shape.cores);
          return {
            capturedAt: new Date().toISOString(),
            cpu: {
              logicalCores: shape.cores,
              busyPercent: Math.round(shape.cpu + beat * shape.sway),
              loadAverage1m: null,
            },
            memory: { totalBytes: shape.memory[1], availableBytes: shape.memory[0] },
            disk: { freeBytes: shape.disk[0], totalBytes: shape.disk[1] },
            idleSeconds: shape.idleSeconds,
            onBattery: false,
            runningTasks: host
              .threads()
              .filter((thread) => thread.executorId === deviceId && thread.running).length,
          };
        }
        case PEER_APP_UPDATE_CHANNEL: {
          const update = UPDATES[deviceId];
          return {
            version: 1,
            currentVersion: host.appVersion(deviceId) ?? '0.19.4',
            ...(update ?? { state: 'unsupported' }),
          };
        }
        default:
          return null;
      }
    },
  };
}
