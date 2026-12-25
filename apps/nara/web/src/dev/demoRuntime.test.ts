import { describe, expect, it, vi } from 'vitest';
import { parseHistoryWorkMessage } from '../historyView';
import { buildDemoHistoryView, buildDemoWorkDetailsMessages } from './demoWorkFold';
import { unwrapMessages } from '../messageOrder';
import { BrowserNaraRuntime } from '../net/browserRuntime';
import { applyDemoQueueMove } from './demoQueue';
import {
  historyAfterBoundary,
  sideChatCreatedAtOf,
  sideChatHistoryBoundary,
} from '../sideChatHistory';
import { loadBuddySettings, runBuddyLifecycle } from '../net/buddySettings';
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
    expect(parseDemoScenario('?demo=legacy')).toBe('legacy');
  });

  it('withdraws an async question and accepts the draft as a late reply', async () => {
    const rt = createDemoRuntime('default');
    await rt.bootstrap();
    const threadId = 'runner-studio::sess-async-questions';
    const events: unknown[] = [];
    rt.onEvent((event) => events.push(event));
    expect(rt.withdrawQuestion('req-async-1', 'Found the setting')).toBe(true);
    expect(rt.withdrawQuestion('req-async-1', 'again')).toBe(false);
    expect((await rt.getThreadMessages(threadId)).pendingInteractions).toHaveLength(1);
    expect(events).toContainEqual({
      type: 'remote-push',
      data: expect.objectContaining({
        payload: {
          sessionId: 'sess-async-questions',
          requestId: 'req-async-1',
          reason: 'question_withdrawn',
          withdrawalReason: 'Found the setting',
        },
      }),
    });
    await rt.sendQuestionSupplement(threadId, {
      requestId: 'req-async-1',
      persistId: 'm-async-ask-1',
      questions: [{ id: 'req-async-1', question: 'Format?' }],
      answers: { 'req-async-1': 'CSV' },
    });
    const messages = unwrapMessages((await rt.getThreadMessages(threadId)).messages);
    expect(messages.some((m) => m.clientId?.startsWith('question-reply:req-async-1:'))).toBe(true);
    rt.dispose();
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

  it('runs on top of BrowserNaraRuntime and exercises host endpoints, live push emit, and mutations', async () => {
    const rt = createDemoRuntime('default');
    try {
      expect(rt).toBeInstanceOf(BrowserNaraRuntime);
      await rt.bootstrap();

      const seen: string[] = [];
      const unsub = rt.onEvent((event) => {
        seen.push(event.type);
      });
      const threadId = 'runner-studio::sess-approval';
      rt.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: 'maker:event',
          payload: {
            sessionId: 'sess-approval',
            persistId: 'demo-emit-1',
            event: { type: 'text', data: { text: 'streamed via emit' } },
          },
        },
      });
      unsub();
      expect(seen).toContain('thread-live-state');
      expect(seen).toContain('remote-push');
      expect(rt.peekThreadLiveState(threadId)?.streaming.text).toContain('streamed via emit');

      const studioUsage = await rt.readProviderUsage('runner-studio');
      expect(studioUsage.accounts.length).toBeGreaterThan(0);
      expect(studioUsage.failedProviderIds).toEqual([]);
      const linuxUsage = await rt.readProviderUsage('runner-linux');
      expect(linuxUsage.accounts.length).toBeGreaterThan(0);
      expect(linuxUsage.failedProviderIds).toEqual([]);
      expect(await rt.readUsageOverview('runner-studio')).not.toBeNull();

      const schedules = await rt.listSchedules();
      expect(schedules.schedules.length).toBeGreaterThan(0);
      const firstSchedId = schedules.schedules[0]!.id;
      await rt.pauseSchedule(firstSchedId);
      expect((await rt.getSchedule(firstSchedId))?.status).toBe('paused');
      await rt.resumeSchedule(firstSchedId);
      expect((await rt.getSchedule(firstSchedId))?.status).toBe('active');
      await rt.runScheduleNow(firstSchedId);
      expect((await rt.listScheduleRuns(firstSchedId))[0]?.resultText).toContain('Triggered manually');

      const meta = await rt.getRunnerMeta('runner-studio');
      expect(meta.agents.length).toBe(3);
      expect(meta.providers.length).toBeGreaterThanOrEqual(2);
      expect(meta.pluginEngines?.length).toBe(1);
      expect(meta.favorites?.length).toBe(2);

      const newDir = await rt.createRunnerDirectory('runner-studio', '/workspace/demo-new');
      expect(newDir).toBe('/workspace/demo-new');
      const listing = await rt.listRunnerDirectory('runner-studio', '/workspace');
      expect(listing.entries.some((entry) => entry.path === '/workspace/demo-new')).toBe(true);
      await rt.saveRunnerProject('runner-studio', { dir: newDir, create: true, name: 'Demo New' });
      const catalog = await rt.getRunnerProjectCatalog('runner-studio');
      expect(catalog.directories.some((entry) => entry.path === newDir)).toBe(true);

      const switched = await rt.switchThreadModel(threadId, {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      });
      expect(switched.deferred).toBe(true);
      expect((await rt.getThreadModelSwitchIntent(threadId))?.model).toBe('claude-opus-5-5');

      const renamed = await rt.renameRunner('runner-studio', 'Studio Renamed');
      expect(renamed.name).toBe('Studio Renamed');
      const deleted = await rt.deleteRunner('runner-mini', { region: 'global', userId: 'demo-user-01' });
      expect(deleted.deleted).toBe(true);

      const bg = (await rt.listBackgroundCommands('runner-studio::sess-stream')) as { tasks: unknown[] };
      expect(bg.tasks).toHaveLength(2);
      const pluginRes = await rt.callAnswerPlugin(
        threadId,
        { tool: 'capture_frames', args: { scene: 'night' } } as never,
        'receipt-1',
      );
      expect(pluginRes.ok).toBe(true);

      const remoteCardsThread = await rt.getThreadMessages('runner-studio::sess-remote-cards');
      expect(remoteCardsThread.pendingInteractions).toHaveLength(4);
      const remoteCardItems = buildTranscriptItems(unwrapMessages(remoteCardsThread.messages));
      expect(remoteCardItems.some((item) => item.kind === 'input_handoff_record')).toBe(true);
      const oauthIdentity = await rt.pluginOauthRequest('runner-studio', { op: 'identity' });
      expect(oauthIdentity).toMatchObject({ version: 1, deviceId: 'runner-studio', realm: 'global' });
      await rt.resolveInteraction('runner-studio', 'req-handoff-demo-1', {
        kind: 'input_handoff',
        action: 'picture',
        expectedRevision: 1,
      });
      const afterPicture = await rt.getThreadMessages('runner-studio::sess-remote-cards');
      const updatedHandoff = afterPicture.pendingInteractions.find(
        (entry) => (entry.request?.requestId ?? entry.requestId) === 'req-handoff-demo-1',
      )?.request;
      expect(updatedHandoff).toMatchObject({ picture: true, revision: 2 });
    } finally {
      rt.dispose();
    }
  });

  it('serves folded work whose contentRevision outlives writes elsewhere in the task', async () => {
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const threadId = 'runner-studio::sess-work-details';
      const firstGroup = async () => {
        const page = await rt.getThreadMessages(threadId);
        return unwrapMessages(page.messages).flatMap((message) => parseHistoryWorkMessage(message)?.summary ?? [])[0]!;
      };
      const before = await firstGroup();
      expect(before.toolCount).toBe(8);
      expect(before.contentRevision).toBeTruthy();
      const details = await rt.loadThreadWorkDetails(threadId, before);
      expect(details.messages).toHaveLength(before.messageCount);

      await rt.sendMessage(threadId, 'continue');
      const after = await firstGroup();
      expect(after.revision).not.toBe(before.revision);
      expect(after.contentRevision).toBe(before.contentRevision);
    } finally {
      rt.dispose();
    }
  });

  it('names the running tools in folded work', () => {
    const messages = buildDemoWorkDetailsMessages(Date.now()).slice(0, -1);
    const work = buildDemoHistoryView(messages, true).items.flatMap((item) => (item.type === 'work' ? [item.summary] : []));
    expect(work.at(-1)).toMatchObject({ isStreaming: true });
    expect(work.at(-1)!.lines!.length).toBeGreaterThan(0);
    expect(work[0]!.lines).toBeUndefined();
  });

  it('exposes legacy Device Link transport and login sign-in flow', async () => {
    const legacy = createDemoRuntime('legacy');
    const login = createDemoRuntime('login');
    try {
      await legacy.bootstrap();
      const runners = (await legacy.listRunners()).runners;
      expect(runners.find((r) => r.deviceId === 'runner-studio')?.transport).toBe('device-link');

      expect((await login.bootstrap()).auth.authenticated).toBe(false);
      await login.startSocial('google');
      expect((await login.bootstrap()).auth.authenticated).toBe(true);
      await login.logout();
      expect((await login.bootstrap()).auth.authenticated).toBe(false);
    } finally {
      legacy.dispose();
      login.dispose();
    }
  });

  it('serves PR details, remote catalogs, forks, non-duplicating queued steers, scoped Orca worker lookup, and offline schedules', async () => {
    const rt = createDemoRuntime('default');
    const offline = createDemoRuntime('offline');
    try {
      await rt.bootstrap();

      const workFoldId = 'runner-studio::sess-work-fold';
      const prEntries = await rt.getThreadPrStatus(workFoldId);
      const prDetails = await rt.getPrDetails(workFoldId, prEntries[0]!.ref, ['checks', 'reviews']);
      expect(prDetails.checks).not.toBeNull();
      expect(prDetails.reviewers).not.toBeNull();

      const remoteCatalogs = await rt.getRunnerRemoteCatalogs('runner-studio');
      expect(remoteCatalogs.remoteCatalogs.some((entry) => entry.deviceId === 'runner-linux')).toBe(true);

      const created = await rt.createThread({
        executorId: 'runner-studio',
        prompt: 'Start forkable thread',
        cwd: '/workspace/cindy',
      });
      const forked = await rt.forkThread(created.threadId);
      expect(forked.threadId).toContain('runner-studio::demo-fork-');

      const queueThreadId = 'runner-studio::sess-queue';
      const beforeQueue = await rt.getThreadMessages(queueThreadId);
      const beforeCount = unwrapMessages(beforeQueue.messages).length;
      const queuedItem = (await rt.getThreadInputProjection(queueThreadId))?.pendingQueue[0];
      expect(queuedItem).toBeDefined();
      const steerResult = await rt.steerQueuedInput(queueThreadId, {
        clientId: queuedItem!.clientId,
        text: queuedItem!.text,
      });
      expect(steerResult.steered).toBe(false);
      const afterQueue = await rt.getThreadMessages(queueThreadId);
      expect(unwrapMessages(afterQueue.messages).length).toBe(beforeCount);

      const leadId = 'runner-studio::sess-orca-lead';
      const localWorker = await rt.createOrcaWorker(leadId, { agent: 'codex', role: 'local-check' });
      expect(await rt.getOrcaLeadByWorkerThread(`runner-studio::${localWorker.workerSessionId}`)).toBe(leadId);
      const remoteWorker = await rt.createOrcaWorker(leadId, {
        agent: 'codex',
        role: 'remote-check',
        executionDeviceId: 'runner-linux',
      });
      expect(await rt.getOrcaLeadByWorkerThread(`runner-linux::${remoteWorker.workerSessionId}`)).toBeNull();

      const rosterEvents: string[] = [];
      const stopRoster = rt.onEvent((event) => {
        if (event.type === 'orca-workers-changed') rosterEvents.push(event.data.leadThreadId);
      });
      await rt.acknowledgeOrcaWorkerDone(leadId, 'w-art');
      await rt.acknowledgeOrcaWorkerDone(leadId, 'w-art');
      await rt.switchOrcaWorkerFocus(leadId, localWorker.workerId);
      stopRoster();
      expect(rosterEvents).toEqual([leadId, leadId]);
      const workers = await rt.listOrcaWorkers(leadId);
      expect(workers.find((w) => w.workerId === 'w-art')?.status).toBe('idle');

      await offline.bootstrap();
      const offlineSchedules = await offline.listSchedules();
      expect(offlineSchedules.schedules).toHaveLength(5);
      expect(offlineSchedules.schedules.every((item) => !item.executorOnline)).toBe(true);
    } finally {
      rt.dispose();
      offline.dispose();
    }
  });

  it('applies queue move anchors and enforces stale and hold boundaries in demoQueue', () => {
    const base = (
      items: Array<string | { clientId: string; held?: boolean }>,
      extra: Record<string, unknown> = {},
    ) => ({
      pendingQueue: items.map((entry) => (typeof entry === 'string' ? { clientId: entry } : entry)),
      queueSnapshot: { host: 'demo', sequence: 1 },
      ...extra,
    });
    const idsOf = (proj: Record<string, unknown>) =>
      (proj.pendingQueue as Array<{ clientId: string }>).map((item) => item.clientId);

    const movedBefore = applyDemoQueueMove(base(['q-3', 'q-4', 'q-5']), 'q-5', 2, { beforeClientId: 'q-4' });
    expect(idsOf(movedBefore)).toEqual(['q-3', 'q-5', 'q-4']);
    expect(movedBefore.queueSnapshot).toEqual({ host: 'demo', sequence: 2 });

    const movedAfter = applyDemoQueueMove(base(['q-3', 'q-5', 'q-4', 'q-6']), 'q-3', 2, { afterClientId: 'q-4' });
    expect(idsOf(movedAfter)).toEqual(['q-5', 'q-4', 'q-3', 'q-6']);

    expect(() => applyDemoQueueMove(base(['q-3', 'q-4']), 'q-4', 0, { beforeClientId: 'q-2' })).toThrow(
      /PRECONDITION_FAILED.*QUEUE_MOVE_ANCHOR_STALE/,
    );
    expect(() => applyDemoQueueMove(base(['q-3', 'q-4']), 'q-4', 0, { afterClientId: 'q-4' })).toThrow(
      /INVALID_PARAMS/,
    );
    expect(() =>
      applyDemoQueueMove(base(['q-3', 'q-4']), 'q-4', 0, { beforeClientId: 'q-3', afterClientId: 'q-3' }),
    ).toThrow(/INVALID_PARAMS/);
    expect(() => applyDemoQueueMove(base(['q-3', 'q-4']), 'q-4', 0, { beforeClientId: 'bad id' })).toThrow(
      /INVALID_PARAMS/,
    );

    const held = base(['q-2', 'q-3', { clientId: 'q-4', held: true }, 'q-5']);
    expect(() => applyDemoQueueMove(held, 'q-2', 4, { afterClientId: 'q-5' })).toThrow(
      /PRECONDITION_FAILED.*QUEUE_MOVE_ANCHOR_STALE/,
    );
    expect(() => applyDemoQueueMove(held, 'q-5', 0, { beforeClientId: 'q-2' })).toThrow(
      /PRECONDITION_FAILED.*QUEUE_MOVE_ANCHOR_STALE/,
    );
    expect(idsOf(held)).toEqual(['q-2', 'q-3', 'q-4', 'q-5']);
    expect(idsOf(applyDemoQueueMove(held, 'q-2', 4))).toEqual(['q-3', 'q-2', 'q-4', 'q-5']);
    expect(idsOf(applyDemoQueueMove(held, 'q-5', 0))).toEqual(['q-2', 'q-3', 'q-4', 'q-5']);

    const steering = base(['q-1', 'q-2'], { steeringQueueClientIds: ['q-1'] });
    expect(applyDemoQueueMove(steering, 'q-1', 2, { afterClientId: 'q-2' })).toBe(steering);
  });

  it('forwards the move anchor argument through demoRuntime', async () => {
    vi.useFakeTimers();
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const threadId = 'runner-studio::sess-queue';
      const initial = await rt.getThreadInputProjection(threadId);
      const [first, second, third, ...rest] = initial?.pendingQueue ?? [];
      expect(first && second && third).toBeTruthy();
      const controller = (rt as unknown as BrowserNaraRuntime).controller;
      const pending = controller.invoke<Record<string, unknown>>('runner-studio', 'maker:input:move', [
        'sess-queue',
        third!.clientId,
        99,
        { beforeClientId: first!.clientId },
      ]);
      await vi.advanceTimersByTimeAsync(700);
      const updated = await pending;
      const visibleIds = (updated.pendingQueue as Array<{ clientId: string }>)
        .map((item) => item.clientId)
        .filter((id) => !id.startsWith('remote-exec-bg:'));
      expect(visibleIds).toEqual([third!, first!, second!, ...rest].map((item) => item.clientId));

      const stale = controller.invoke<Record<string, unknown>>('runner-studio', 'maker:input:move', [
        'sess-queue',
        second!.clientId,
        0,
        { beforeClientId: 'missing-client-id' },
      ]);
      const staleAssertion = expect(stale).rejects.toThrow(/PRECONDITION_FAILED.*QUEUE_MOVE_ANCHOR_STALE/);
      await vi.advanceTimersByTimeAsync(700);
      await staleAssertion;
    } finally {
      rt.dispose();
      vi.useRealTimers();
    }
  });

  it('guards demo retry and clear input error RPCs with expectedTailRecoveryId', async () => {
    const rt = createDemoRuntime('default');
    const threadId = 'runner-studio::sess-queue';
    const pushProjection = (projection: Record<string, unknown>) => {
      rt.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: 'maker:input:projection',
          payload: projection,
        },
      });
    };
    try {
      await rt.bootstrap();
      pushProjection({
        sessionId: 'sess-queue',
        pendingQueue: [],
        queuePaused: true,
        error: 'Rate limit',
        errorReason: 'provider-safety-refusal',
        errorRetryText: 'Retry prompt',
        errorPersistId: 'err-1',
        errorInstanceId: 'inst-1',
        autoResumePending: { recoveryAction: 'retry', attempt: 1, maxAttempts: 3 },
        recovery: {
          kind: 'active-turn',
          item: { clientId: 'c-1', text: 'Retry prompt' },
        },
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'c-1' },
        queueSnapshot: { host: 'demo', sequence: 10 },
      });

      const staleRetry = await rt.retryThreadInputError(threadId, 'c-1', 'tr-stale');
      expect(staleRetry).toMatchObject({
        pendingQueue: [],
        error: 'Rate limit',
        queuePaused: true,
        autoResumeRecovery: { recoveryAction: 'retry', attempt: 1, maxAttempts: 3 },
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'c-1' },
        queueSnapshot: { host: 'demo', sequence: 10 },
      });

      const staleClear = await rt.clearThreadInputError(threadId, 'tr-stale');
      expect(staleClear).toMatchObject({
        pendingQueue: [],
        error: 'Rate limit',
        autoResumeRecovery: { recoveryAction: 'retry', attempt: 1, maxAttempts: 3 },
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'c-1' },
        queueSnapshot: { host: 'demo', sequence: 10 },
      });

      await expect(rt.retryThreadInputError(threadId, null, '')).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });
      await expect(rt.clearThreadInputError(threadId, '')).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });

      const retried = await rt.retryThreadInputError(threadId, 'c-1', 'tr-1');
      expect(retried).toMatchObject({
        pendingQueue: [{ clientId: 'c-1-retry-11', text: 'Retry prompt' }],
        error: null,
        errorRetryText: null,
        queuePaused: true,
        queueSnapshot: { host: 'demo', sequence: 11 },
      });
      expect(retried?.pendingQueue[0]?.clientId).not.toBe('c-1');
      expect(retried).not.toHaveProperty('errorReason');
      expect(retried).not.toHaveProperty('errorInstanceId');
      expect(retried).not.toHaveProperty('errorPersistId');
      expect(retried).not.toHaveProperty('tailRecovery');
      expect(retried).not.toHaveProperty('autoResumeRecovery');

      pushProjection({
        sessionId: 'sess-queue',
        pendingQueue: [],
        queuePaused: true,
        error: 'Configuration required',
        errorReason: 'provider-safety-refusal',
        errorRetryText: null,
        errorInstanceId: 'inst-2',
        autoResumePending: { recoveryAction: 'retry', attempt: 2, maxAttempts: 3 },
        usageLimitWait: { resumeAt: Date.now() + 60_000 },
        networkRecoveryWait: { expiresAt: Date.now() + 60_000, reason: 'network' },
        tailRecovery: { id: 'tr-2', action: 'dismiss' },
        queueSnapshot: { host: 'demo', sequence: 12 },
      });
      const nonRetryable = await rt.retryThreadInputError(threadId, null, 'tr-2');
      expect(nonRetryable).toMatchObject({
        error: 'Configuration required',
        autoResumeRecovery: { recoveryAction: 'retry', attempt: 2, maxAttempts: 3 },
        tailRecovery: { id: 'tr-2', action: 'dismiss' },
        queueSnapshot: { host: 'demo', sequence: 12 },
      });
      expect(nonRetryable?.usageLimitWait).toBeDefined();
      expect(nonRetryable?.networkRecoveryWait).toBeDefined();
      const cleared = await rt.clearThreadInputError(threadId, 'tr-2');
      expect(cleared).toMatchObject({
        error: null,
        errorRetryText: null,
        queuePaused: true,
        queueSnapshot: { host: 'demo', sequence: 13 },
      });
      expect(cleared).not.toHaveProperty('errorReason');
      expect(cleared).not.toHaveProperty('errorInstanceId');
      expect(cleared).not.toHaveProperty('tailRecovery');
      expect(cleared).not.toHaveProperty('autoResumeRecovery');
      expect(cleared).not.toHaveProperty('usageLimitWait');
      expect(cleared).not.toHaveProperty('networkRecoveryWait');

      pushProjection({
        sessionId: 'sess-queue',
        pendingQueue: [],
        queuePaused: false,
        error: 'Legacy failure',
        errorRetryText: null,
        queueSnapshot: { host: 'demo', sequence: 14 },
      });
      const legacyCleared = await rt.clearThreadInputError(threadId);
      expect(legacyCleared).toMatchObject({
        error: null,
        queueSnapshot: { host: 'demo', sequence: 15 },
      });

      pushProjection({
        sessionId: 'sess-queue',
        pendingQueue: [{ clientId: 'qh-1', text: 'Queued prompt' }],
        queuePaused: true,
        error: 'Head failure',
        errorRetryText: 'Queued prompt',
        recovery: { kind: 'queue-head', clientId: 'qh-1' },
        tailRecovery: { id: 'tr-qh', action: 'retry', targetClientId: 'qh-1' },
        queueSnapshot: { host: 'demo', sequence: 16 },
      });
      const clearedHead = await rt.clearThreadInputError(threadId, 'tr-qh');
      expect(clearedHead).toMatchObject({
        error: null,
        errorRetryText: 'Queued prompt',
        recoveryClientId: 'qh-1',
        queueSnapshot: { host: 'demo', sequence: 17 },
      });
      const retriedHead = await rt.retryThreadInputError(threadId, 'qh-1');
      expect(retriedHead).toMatchObject({
        pendingQueue: [{ clientId: 'qh-1', text: 'Queued prompt' }],
        error: null,
        errorRetryText: null,
        queueSnapshot: { host: 'demo', sequence: 18 },
      });
      expect(retriedHead).not.toHaveProperty('recoveryClientId');

      pushProjection({
        sessionId: 'sess-queue',
        pendingQueue: [
          { clientId: 'qh-2', text: 'Second item' },
          { clientId: 'qh-1', text: 'Displaced head' },
        ],
        queuePaused: true,
        error: 'Head failure',
        errorRetryText: 'Displaced head',
        recovery: { kind: 'queue-head', clientId: 'qh-1' },
        tailRecovery: { id: 'tr-qh-moved', action: 'retry', targetClientId: 'qh-1' },
        queueSnapshot: { host: 'demo', sequence: 19 },
      });
      const displacedRetry = await rt.retryThreadInputError(threadId, 'qh-1', 'tr-qh-moved');
      expect(displacedRetry).toMatchObject({
        error: 'Head failure',
        tailRecovery: { id: 'tr-qh-moved', action: 'retry', targetClientId: 'qh-1' },
        queueSnapshot: { host: 'demo', sequence: 19 },
      });
    } finally {
      rt.dispose();
    }
  });

  it('appends a synthetic input-handoff transcript record via live message push when completing a demo handoff', async () => {
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const threadId = 'runner-studio::sess-remote-cards';
      const createdPushes: unknown[] = [];
      const unsub = rt.onEvent((event) => {
        if (
          event.type === 'remote-push' &&
          event.data.channel === 'local-db:messages:created'
        ) {
          createdPushes.push(event.data.payload);
        }
      });
      await rt.resolveInteraction('runner-studio', 'req-handoff-demo-1', {
        kind: 'input_handoff',
        action: 'done',
        expectedRevision: 1,
      });
      unsub();
      expect(
        createdPushes.some(
          (payload) =>
            (payload as { message?: { clientId?: string } })?.message?.clientId ===
            'input-handoff-result:req-handoff-demo-1',
        ),
      ).toBe(true);
      const msgs = unwrapMessages(await rt.getThreadMessages(threadId));
      const appended = msgs.find((m) => m.clientId === 'input-handoff-result:req-handoff-demo-1');
      expect(appended).toBeDefined();
      const items = buildTranscriptItems(msgs);
      expect(items.filter((item) => item.kind === 'input_handoff_record')).toHaveLength(2);
    } finally {
      rt.dispose();
    }
  });

  it('restores an archived demo thread to active on host-side send so sessions:get confirms unarchiving', async () => {
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const archived = await rt.listThreads('archived');
      const target = archived.threads.find(
        (t) => t.status === 'archived' && !t.isBuddyThread && t.orcaRole !== 'worker',
      );
      expect(target).toBeDefined();

      await rt.sendMessage(target!.id, 'Resume archived demo task', 'send', [], {
        clientId: 'cid-unarchive-demo',
      });
      const lookup = await rt.getThreadSession(target!.id);
      expect(lookup.status).toBe('found');
      if (lookup.status === 'found') {
        expect(lookup.session.status).toBe('active');
        expect(lookup.session.archivedAt).toBeNull();
      }

      await rt.archiveThread(target!.id, 'archived');
      await rt.mutateUnsentInput(target!.id, 'retry-last-error', 'stale-recovery-id');
      const afterStaleRetry = await rt.getThreadSession(target!.id);
      expect(afterStaleRetry.status).toBe('found');
      if (afterStaleRetry.status === 'found') {
        expect(afterStaleRetry.session.status).toBe('archived');
      }
    } finally {
      rt.dispose();
    }
  });

  it('allocates a non-colliding retained project path and rewrites archived buddy threads on keepLocalProject delete', async () => {
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const cindySnap = await loadBuddySettings('runner-studio', 'bot-cindy', 'en', rt);
      expect(cindySnap.capabilities.canKeepLocalProjectOnDelete).toBe(true);

      await runBuddyLifecycle(
        'runner-studio',
        'bot-cindy',
        { action: 'delete', keepLocalProject: true },
        cindySnap,
        'en',
        rt,
      );

      const archived = await rt.listThreads('archived');
      const retainedThread = archived.threads.find(
        (thread) => thread.id === 'runner-studio::sess-buddy-cindy-main',
      );
      expect(retainedThread).toBeDefined();
      expect(retainedThread!.projectDir).toBe('/workspace/cindy-2');
      expect(retainedThread!.workingDir).toBe('/workspace/cindy-2');
      expect(retainedThread!.isBuddyThread).toBe(false);

      const claraSnap = await loadBuddySettings('runner-studio', 'bot-clara', 'en', rt);
      await runBuddyLifecycle(
        'runner-studio',
        'bot-clara',
        { action: 'delete', keepLocalProject: false },
        claraSnap,
        'en',
        rt,
      );
      const allAfterPurge = [
        ...(await rt.listThreads('active')).threads,
        ...(await rt.listThreads('archived')).threads,
      ];
      expect(allAfterPurge.some((thread) => thread.id === 'runner-studio::sess-buddy-clara-main')).toBe(false);
    } finally {
      rt.dispose();
    }

    const legacy = createDemoRuntime('legacy');
    try {
      await legacy.bootstrap();
      const legacyClara = await loadBuddySettings('runner-studio', 'bot-clara', 'en', legacy);
      expect(legacyClara.capabilities.mode).toBe('resource');
      expect(legacyClara.capabilities.canKeepLocalProjectOnDelete).toBe(false);
      await runBuddyLifecycle(
        'runner-studio',
        'bot-clara',
        { action: 'delete' },
        legacyClara,
        'en',
        legacy,
      );
      const legacyArchived = await legacy.listThreads('archived');
      const retainedLegacyThread = legacyArchived.threads.find(
        (thread) => thread.id === 'runner-studio::sess-buddy-clara-main',
      );
      expect(retainedLegacyThread).toBeDefined();
      expect(retainedLegacyThread!.isBuddyThread).toBe(false);
    } finally {
      legacy.dispose();
    }
  });

  it('reports each demo computer its own platform to the remote desktop', async () => {
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const platformOf = async (deviceId: string) =>
        ((await rt.remoteDesktopRequest(deviceId, { op: 'capabilities' })) as { platform: string }).platform;
      expect(await platformOf('runner-studio')).toBe('darwin');
      expect(await platformOf('runner-linux')).toBe('linux');
      expect(await platformOf('runner-office')).toBe('win32');
    } finally {
      rt.dispose();
    }
  });

  it('matches host windowDisplay semantics in demo remote desktop without synthesizing hints on manual switch', async () => {
    const rt = createDemoRuntime('default');
    try {
      await rt.bootstrap();
      const started = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'start',
        displayId: 'demo-1',
      })) as { lease: string; display: { id: string } };
      expect(started.display.id).toBe('demo-1');

      const switched = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'switchDisplay',
        lease: started.lease,
        displayId: 'demo-2',
      })) as { display: { id: string } } | null;
      expect(switched?.display.id).toBe('demo-2');

      const heartbeatAfterManual = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'heartbeat',
        lease: started.lease,
      })) as { controlling: boolean; windowDisplay?: { id: string; serial: number } };
      expect(heartbeatAfterManual.windowDisplay).toBeUndefined();

      const focused = rt.focusDemoWindowDisplay('demo-1');
      expect(focused).toEqual({ id: 'demo-1', serial: 1 });

      const heartbeatAfterFocus = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'heartbeat',
        lease: started.lease,
      })) as { controlling: boolean; windowDisplay?: { id: string; serial: number } };
      expect(heartbeatAfterFocus.windowDisplay).toEqual({ id: 'demo-1', serial: 1 });

      const rejectedStale = await rt.remoteDesktopRequest('runner-studio', {
        op: 'switchDisplay',
        lease: started.lease,
        displayId: 'demo-1',
        serial: 99,
      });
      expect(rejectedStale).toBeNull();

      const moved = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'moveWindowHere',
        lease: started.lease,
      })) as { moved: boolean };
      expect(moved.moved).toBe(true);

      const heartbeatAfterMove = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'heartbeat',
        lease: started.lease,
      })) as { controlling: boolean; windowDisplay?: { id: string; serial: number } };
      expect(heartbeatAfterMove.windowDisplay).toBeUndefined();

      const focusedAgain = rt.focusDemoWindowDisplay('demo-1');
      expect(focusedAgain).toEqual({ id: 'demo-1', serial: 2 });
      await rt.remoteDesktopRequest('runner-studio', {
        op: 'input',
        lease: started.lease,
        sequence: 1,
        events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
      });
      const heartbeatAfterInput = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'heartbeat',
        lease: started.lease,
      })) as { controlling: boolean; windowDisplay?: { id: string; serial: number } };
      expect(heartbeatAfterInput.windowDisplay).toBeUndefined();

      const focusedThird = rt.focusDemoWindowDisplay('demo-1');
      expect(focusedThird).toEqual({ id: 'demo-1', serial: 3 });
      const autoSwitched = (await rt.remoteDesktopRequest('runner-studio', {
        op: 'switchDisplay',
        lease: started.lease,
        displayId: 'demo-1',
        serial: 3,
      })) as { display: { id: string } } | null;
      expect(autoSwitched?.display.id).toBe('demo-1');
    } finally {
      rt.dispose();
    }
  });

  it('searches demo conversation titles and messages and rejects legacy hosts', async () => {
    const rt = createDemoRuntime('default');
    await rt.bootstrap();
    const res = await rt.searchRunnerConversations('runner-studio', {
      query: 'WebSocket',
      limit: 10,
    });
    expect(res.results.length).toBeGreaterThan(0);
    const firstHit = res.results.find((item) => item.contentHits.length > 0)?.contentHits[0];
    expect(firstHit?.snippet).toContain('<mark>');
    expect(firstHit?.snippet).not.toContain('":"');

    const legacy = createDemoRuntime('legacy');
    await legacy.bootstrap();
    await expect(
      legacy.searchRunnerConversations('runner-studio', { query: 'WebSocket', limit: 10 }),
    ).rejects.toThrow();
    rt.dispose();
    legacy.dispose();
  });
});
