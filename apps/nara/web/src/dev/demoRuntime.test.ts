import { describe, expect, it } from 'vitest';
import { createDemoRuntime, parseDemoScenario } from './demoRuntime';

describe('demoRuntime', () => {
  it('parses ?demo query scenarios and ignores falsy values', () => {
    expect(parseDemoScenario('')).toBeNull();
    expect(parseDemoScenario('?demo=0')).toBeNull();
    expect(parseDemoScenario('?demo=false')).toBeNull();
    expect(parseDemoScenario('?demo=off')).toBeNull();
    expect(parseDemoScenario('?demo=1')).toBe('default');
    expect(parseDemoScenario('?demo=empty')).toBe('empty');
    expect(parseDemoScenario('?demo=offline')).toBe('offline');
    expect(parseDemoScenario('?demo=login')).toBe('login');
  });

  it('provides rich active/archived threads, resolves interactions, and creates threads', async () => {
    const rt = createDemoRuntime('default');
    const state = await rt.bootstrap();
    expect(state.auth.authenticated).toBe(true);
    expect(state.controller.status).toBe('online');

    const active = await rt.listThreads('active');
    expect(active.threads.length).toBeGreaterThanOrEqual(7);
    expect(active.counts.running).toBeGreaterThanOrEqual(1);
    expect(active.counts.needsYou).toBeGreaterThanOrEqual(2);

    const archived = await rt.listThreads('archived');
    expect(archived.threads.length).toBeGreaterThanOrEqual(1);

    // Resolve both pending interactions on the approval thread and verify needsYou clears.
    const approvalThreadId = 'runner-studio::sess-approval';
    const before = await rt.getThreadMessages(approvalThreadId);
    expect(before.pendingInteractions).toHaveLength(2);
    await rt.resolveInteraction('runner-studio', 'req-perm-1', { kind: 'permission', behavior: 'allow' });
    await rt.resolveInteraction('runner-studio', 'req-plan-1', { kind: 'plan_review', behavior: 'allow' });
    const after = await rt.getThreadMessages(approvalThreadId);
    expect(after.pendingInteractions).toHaveLength(0);

    const created = await rt.createThread({
      executorId: 'runner-studio',
      workingDir: '/workspace/cindy',
      agentKind: 'codex',
      prompt: 'Polish composer focus ring',
    });
    expect(created.threadId).toBeTruthy();
    const createdMsgs = await rt.getThreadMessages(created.threadId!);
    expect(Array.isArray(createdMsgs.messages) && createdMsgs.messages.length).toBe(2);
  });

  it('supports empty, offline, and login scenarios', async () => {
    const empty = createDemoRuntime('empty');
    expect((await empty.listThreads('active')).threads).toHaveLength(0);

    const offline = createDemoRuntime('offline');
    const offlineState = await offline.bootstrap();
    expect(offlineState.controller.status).toBe('reconnecting');
    expect(offlineState.controller.issue?.kind).toBe('relay_unreachable');
    expect((await offline.listRunners()).runners.every((r) => !r.online)).toBe(true);

    const login = createDemoRuntime('login');
    expect((await login.bootstrap()).auth.authenticated).toBe(false);
  });
});
