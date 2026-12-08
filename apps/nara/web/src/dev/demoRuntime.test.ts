import { describe, expect, it } from 'vitest';
import { unwrapMessages } from '../messageOrder';
import {
  historyAfterBoundary,
  sideChatCreatedAtOf,
  sideChatHistoryBoundary,
} from '../sideChatHistory';
import { createDemoRuntime, parseDemoScenario } from './demoRuntime';
import { buildTranscriptItems } from '../transcriptModel';
import { buildTranscriptRows } from '../turnFold';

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
    // Offline demo serves seeded threads & transcripts through the cache accessors (#15)
    const cachedOfflineThreads = offline.getCachedThreads('active');
    expect(cachedOfflineThreads && cachedOfflineThreads.threads.length > 0).toBe(true);
    const firstOfflineId = cachedOfflineThreads!.threads[0]!.id;
    const peeked = offline.peekCachedThreadMessages(firstOfflineId);
    expect(Array.isArray(peeked?.messages) && peeked!.messages.length > 0).toBe(true);
    const loaded = await offline.getCachedThreadMessages(firstOfflineId);
    expect(Array.isArray(loaded?.messages) && loaded!.messages.length > 0).toBe(true);

    const login = createDemoRuntime('login');
    const loginState = await login.bootstrap();
    expect(loginState.auth.authenticated).toBe(false);
    expect(loginState.auth.region).toBe('global');
    expect(login.getCachedThreads('active')).toBeNull();
  });

  it('archives a Worker referenced by its session like the host does', async () => {
    const rt = createDemoRuntime('default');
    await rt.bootstrap();
    const leadId = 'runner-studio::sess-orca-lead';
    await rt.archiveOrcaWorker(leadId, 'sess-orca-w-unity');
    const roster = await rt.listOrcaWorkers(leadId);
    expect(roster.some((worker) => worker.sessionId === 'sess-orca-w-unity')).toBe(false);
    const archived = await rt.listThreads('archived');
    expect(archived.threads.some((thread) => thread.id === 'runner-studio::sess-orca-w-unity')).toBe(true);
  });

  it('serves a linked follow-up whose first page still carries the parent history', async () => {
    const rt = createDemoRuntime('default');
    await rt.bootstrap();
    const threadId = 'runner-studio::sess-side-chat-promoted';
    const thread = (await rt.listThreads('active')).threads.find((t) => t.id === threadId);
    const boundary = sideChatHistoryBoundary(thread);
    expect(thread?.sideChatPromoted).toBe(true);
    expect(boundary).toBe(thread?.createdAt);
    expect(boundary).toBeGreaterThan(0);
    const page = await rt.getThreadMessages(threadId);
    expect(sideChatCreatedAtOf(page.session)).toBe(boundary);
    expect(page.hasMoreOlder).toBe(true);
    const visible = historyAfterBoundary(unwrapMessages(page.messages), boundary);
    expect(visible.reachedBoundary).toBe(true);
    expect(visible.messages.map((m) => m.id)).toEqual(['m-side-1', 'm-side-2', 'm-side-3', 'm-side-4']);
  });

  it('seeds plugin rows, MCP App cards and failed attempts', async () => {
    const rt = createDemoRuntime('default');
    await rt.bootstrap();
    const plugin = buildTranscriptItems(unwrapMessages(await rt.getThreadMessages('runner-studio::sess-plugin-rows')));
    expect(plugin.filter((item) => item.kind === 'mcp_app')).toHaveLength(2);
    const verbs = plugin.flatMap((item) => (item.kind === 'activity' ? item.steps.map((step) => step.verb) : []));
    expect(verbs).toEqual(expect.arrayContaining(['Seedance Video', 'Image Tools']));
    const failed = buildTranscriptItems(unwrapMessages(await rt.getThreadMessages('runner-studio::sess-failed-attempts')));
    expect(buildTranscriptRows(failed, false).map((row) => row.kind === 'work' ? 'work' : row.item.key)).toEqual([
      'm-fa-user',
      'work',
      'm-fa-answer',
    ]);
  });
});
