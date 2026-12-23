import type { ThreadGoal } from '../sessionControl';
import type { DemoThreadRecord } from './demoSeed';
import { demoWorkspaceFiles } from './demoWorkspace';

type DemoRecord = Record<string, unknown>;

interface DemoSessionControlDeps {
  empty: boolean;
  recordOf: (deviceId: string, sessionId: unknown) => DemoThreadRecord | undefined;
  push: (deviceId: string, channel: string, payload: DemoRecord) => void;
}

const UNSUPPORTED_FOLDERS = new Set(['/workspace/design-system']);

export const DEMO_SESSION_CONTROL_CHANNELS: ReadonlySet<string> = new Set([
  'maker:set-plan-mode',
  'maker:goal:get-status',
  'maker:goal:set',
  'maker:goal:update',
  'maker:goal:pause',
  'maker:goal:resume',
  'maker:goal:clear',
  'maker:input:set-hold',
  'maker:input:clear-session',
  'maker:scan-at-resources',
  'maker:review:start',
]);

const goal = (patch: Partial<ThreadGoal> & Pick<ThreadGoal, 'objective'>): ThreadGoal => ({
  status: 'active',
  turnsUsed: 0,
  maxTurns: null,
  noProgressLimit: 3,
  budgetTokens: null,
  usageResetAt: null,
  lastReason: null,
  waitingSince: null,
  ...patch,
});

function seedGoals(now: number): Array<[string, ThreadGoal]> {
  return [
    [
      'sess-stream',
      goal({
        objective: 'Bring every sidebar and thread surface to WCAG AA contrast in both themes',
        turnsUsed: 7,
        maxTurns: 25,
      }),
    ],
    [
      'sess-long',
      goal({
        objective: 'Reconnect within two seconds of wake on every network change',
        status: 'blocked',
        turnsUsed: 12,
        lastReason: 'A signed build is needed to test the wake path on macOS.',
      }),
    ],
    [
      'sess-queue',
      goal({
        objective: '让端到端测试连续三次全部通过',
        status: 'usageLimited',
        turnsUsed: 4,
        maxTurns: 10,
        usageResetAt: now + 95 * 60 * 1000,
      }),
    ],
  ];
}

export function applyDemoQueueHold(
  projection: DemoRecord,
  clientId: string | null,
  releaseClientId?: string,
): DemoRecord {
  const queue = Array.isArray(projection.pendingQueue)
    ? (projection.pendingQueue as Array<DemoRecord>)
    : [];
  const perMessage = projection.queueHoldPerMessage === true;
  const snapshot = projection.queueSnapshot as { host: string; sequence: number } | undefined;
  return {
    ...projection,
    pendingQueue: queue.map((item) => {
      const { held, ...rest } = item;
      const next = perMessage
        ? item.clientId === clientId || (held === true && item.clientId !== releaseClientId)
        : item.clientId === clientId;
      return next ? { ...rest, held: true } : rest;
    }),
    ...(snapshot ? { queueSnapshot: { ...snapshot, sequence: snapshot.sequence + 1 } } : {}),
  };
}

export function scanDemoAtResources(files: readonly string[], query: string): DemoRecord[] {
  const needle = query.toLowerCase();
  const paths = new Map<string, 'file' | 'dir'>();
  for (const file of files) {
    const parts = file.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      paths.set(parts.slice(0, depth).join('/'), 'dir');
    }
    paths.set(file, 'file');
  }
  return [...paths]
    .filter(([path]) => path.toLowerCase().includes(needle))
    .map(([relPath, type]) => ({ type, name: relPath.split('/').pop(), relPath }));
}

export function createDemoSessionControl({ empty, recordOf, push }: DemoSessionControlDeps) {
  const goals = new Map(empty ? [] : seedGoals(Date.now()));

  const publishGoal = (deviceId: string, sessionId: string, next: ThreadGoal | null) => {
    if (next) goals.set(sessionId, next);
    else goals.delete(sessionId);
    push(deviceId, 'maker:goal:status-changed', { sessionId, goal: next });
    return next;
  };

  const patchGoal = (deviceId: string, sessionId: string, patch: Partial<ThreadGoal>) => {
    const current = goals.get(sessionId);
    return current ? publishGoal(deviceId, sessionId, { ...current, ...patch }) : null;
  };

  const invoke = async (deviceId: string, channel: string, args: unknown[]): Promise<unknown> => {
    const request = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as DemoRecord;
    const sessionId = String(request.sessionId ?? args[0] ?? '');
    const rec = recordOf(deviceId, sessionId);
    switch (channel) {
      case 'maker:set-plan-mode': {
        const planModeEnabled = args[1] === true;
        if (rec) rec.thread.planModeEnabled = planModeEnabled;
        push(deviceId, 'local-db:sessions:patched', { sessionId, patch: { planModeEnabled } });
        return { ok: true };
      }
      case 'maker:goal:get-status':
        return goals.get(sessionId) ?? null;
      case 'maker:goal:set': {
        const limits = request.limits as { maxTurns?: number | null } | undefined;
        return publishGoal(
          deviceId,
          sessionId,
          goal({ objective: String(request.objective ?? ''), maxTurns: limits?.maxTurns ?? null }),
        );
      }
      case 'maker:goal:update':
        return patchGoal(deviceId, sessionId, request.patch as Partial<ThreadGoal>);
      case 'maker:goal:pause':
        return patchGoal(deviceId, sessionId, { status: 'paused' });
      case 'maker:goal:resume':
        return patchGoal(deviceId, sessionId, {
          status: 'active',
          lastReason: null,
          usageResetAt: null,
          waitingSince: null,
        });
      case 'maker:goal:clear':
        publishGoal(deviceId, sessionId, null);
        return { ok: true };
      case 'maker:input:set-hold': {
        if (!rec?.inputProjection) return null;
        const release = (args[2] as { releaseClientId?: string } | undefined)?.releaseClientId;
        rec.inputProjection = applyDemoQueueHold(
          rec.inputProjection,
          typeof args[1] === 'string' ? args[1] : null,
          release,
        );
        return rec.inputProjection;
      }
      case 'maker:input:clear-session': {
        if (!rec) return null;
        rec.messages.splice(0, rec.messages.length);
        rec.thread.preview = '';
        if (rec.usage) rec.usage = { ...rec.usage, contextTokens: 0 };
        if (rec.inputProjection) {
          rec.inputProjection = { ...rec.inputProjection, pendingQueue: [], unsentInputs: [] };
        }
        push(deviceId, 'local-db:sessions:patched', {
          sessionId,
          patch: { clearedAt: new Date().toISOString(), contextTokens: 0, preview: '' },
        });
        return rec.inputProjection ?? null;
      }
      case 'maker:scan-at-resources': {
        const scan = (args[1] ?? {}) as { workingDir?: string; query?: string; cap?: number };
        const workingDir = scan.workingDir ?? '';
        if (UNSUPPORTED_FOLDERS.has(workingDir)) return { success: false, items: [] };
        return {
          success: true,
          items: scanDemoAtResources(demoWorkspaceFiles(workingDir), scan.query ?? '').slice(
            0,
            scan.cap ?? 300,
          ),
        };
      }
      default:
        return { ok: true, runId: `demo-review-${Date.now()}`, reviewerSessionId: null };
    }
  };

  return { invoke };
}
