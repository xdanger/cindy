// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cardForm from '@cindy/maker-shared/ghost-card-form';
import {
  INPUT_RETAINED_UNSENT_ERROR_CODE,
  INTERACTION_NOT_ACCEPTED_ERROR_CODE,
} from '../runtimeErrorCodes';
import { resetThrottledWarningsForTest } from '../throttledWarning';
import { BrowserNaraRuntime } from './browserRuntime';

const THREAD = 'dev-1::s-1';
const supplement = {
  requestId: 'q-1',
  persistId: 'row-1',
  questions: [{ id: 'q-1', question: 'Which format?' }],
  answers: { 'q-1': 'CSV' },
};

vi.mock('@cindy/maker-shared/ghost-card-form', { spy: true });

describe('question answers the computer no longer waits for', () => {
  let runtime: BrowserNaraRuntime;
  let replies: Record<string, unknown>;
  let calls: { channel: string; args: readonly unknown[] }[];

  const sent = (channel: string) => calls.filter((call) => call.channel === channel);
  const emptyQueue = { sessionId: 's-1', pendingQueue: [], queuePaused: false };

  beforeEach(() => {
    runtime = new BrowserNaraRuntime();
    calls = [];
    replies = {
      'local-db:sessions:get': { id: 's-1', agentKind: 'claude-code', workingDir: '/w' },
      'maker:resolve-interaction': { accepted: false },
      'local-db:messages:around-client-id': [
        { clientId: 'row-1', role: 'ask_user', content: JSON.stringify({ requestId: 'q-1', status: 'cancelled' }) },
      ],
      'maker:input:enqueue': emptyQueue,
      'maker:input:steer': true,
    };
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_device, channel, args) => {
      calls.push({ channel, args: args ?? [] });
      const reply = replies[channel];
      if (reply instanceof Error) throw reply;
      return reply as never;
    });
  });
  afterEach(() => runtime.dispose());

  function setLive(state: { inTurn: boolean; queuePaused?: boolean }) {
    vi.spyOn(runtime.liveThreads, 'getSnapshot').mockReturnValue({
      inTurn: state.inTurn,
      inputProjection: { pendingQueue: [], queuePaused: state.queuePaused === true },
      pendingInteractions: [],
    } as never);
  }

  it('offers the answer first, then queues it as a late reply with a stable id', async () => {
    await runtime.sendQuestionSupplement(THREAD, supplement);
    await runtime.sendQuestionSupplement(THREAD, supplement);

    expect(sent('maker:resolve-interaction')[0]?.args).toEqual([
      'q-1',
      { kind: 'ask_user_question', answers: { 'q-1': 'CSV' } },
    ]);
    const queued = sent('maker:input:enqueue').map((call) => call.args[1] as Record<string, unknown>);
    expect(queued).toHaveLength(2);
    expect(queued[0]!.clientId).toMatch(/^question-reply:q-1:[0-9a-f]{64}$/);
    expect(queued[1]!.clientId).toBe(queued[0]!.clientId);
    expect(queued[0]!.text).toContain('> Which format?\n\nCSV');
    expect(queued[0]!.text).toContain('<cindy_question_context>');
    expect(queued[0]!.chatMessage).toMatchObject({ content: '> Which format?\n\nCSV' });
    expect(queued[0]!.persistedContent).not.toContain('cindy_question_context');
    expect(queued[0]!.createOpts).toMatchObject({ planMode: false });
  });

  it('steers a running task and falls back to the queue when steering is refused', async () => {
    setLive({ inTurn: true });
    await runtime.sendQuestionSupplement(THREAD, supplement);
    expect(sent('maker:input:enqueue')).toHaveLength(0);
    expect((sent('maker:input:steer')[0]?.args[1] as { text: string }).text).toBe('> Which format?\n\nCSV');

    replies['maker:input:steer'] = false;
    await runtime.sendQuestionSupplement(THREAD, supplement);
    expect(sent('maker:input:enqueue')).toHaveLength(1);
  });

  it('queues and resumes when the user had stopped the task', async () => {
    setLive({ inTurn: true, queuePaused: true });
    replies['maker:input:enqueue'] = { ...emptyQueue, queuePaused: true };
    await runtime.sendQuestionSupplement(THREAD, supplement);
    expect(sent('maker:input:steer')).toHaveLength(0);
    expect(sent('maker:input:resume')[0]?.args).toEqual(['s-1', { resumeExecution: false }]);
  });

  it('sends nothing more when the computer took the answer after all', async () => {
    replies['maker:resolve-interaction'] = { accepted: true };
    await runtime.sendQuestionSupplement(THREAD, supplement);
    expect(calls.map((call) => call.channel)).toEqual(['maker:resolve-interaction']);
  });

  it('works with an older computer that returns no receipt', async () => {
    replies['maker:resolve-interaction'] = undefined;
    await runtime.sendQuestionSupplement(THREAD, supplement);
    expect(sent('maker:input:enqueue')).toHaveLength(1);
  });

  it('fails without sending when the withdrawal cannot be confirmed', async () => {
    replies['local-db:messages:around-client-id'] = new Error('offline');
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).rejects.toThrow();
    replies['local-db:messages:around-client-id'] = [
      { clientId: 'row-1', role: 'ask_user', content: { requestId: 'q-1', status: 'pending' } },
    ];
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).rejects.toThrow();
    await expect(
      runtime.sendQuestionSupplement(THREAD, { ...supplement, persistId: undefined }),
    ).rejects.toThrow();
    expect(sent('maker:input:enqueue')).toHaveLength(0);
  });

  it('does not send into another account', async () => {
    vi.mocked(runtime.controller.invoke).mockImplementation(async (_device, channel, args) => {
      calls.push({ channel, args: args ?? [] });
      if (channel === 'local-db:messages:around-client-id') runtime.state.scopeGeneration += 1;
      return replies[channel] as never;
    });
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).rejects.toMatchObject({
      code: 'ACCOUNT_SCOPE_CHANGED',
    });
    expect(sent('maker:input:enqueue')).toHaveLength(0);
  });

  it('does not dispatch when the account changes while the task details load', async () => {
    vi.mocked(runtime.controller.invoke).mockImplementation(async (_device, channel, args, opts) => {
      (opts as { beforeDispatch?: () => void } | undefined)?.beforeDispatch?.();
      calls.push({ channel, args: args ?? [] });
      if (channel === 'local-db:sessions:get') runtime.state.scopeGeneration += 1;
      return replies[channel] as never;
    });
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).rejects.toMatchObject({
      code: 'ACCOUNT_SCOPE_CHANGED',
    });
    expect(sent('maker:input:enqueue')).toHaveLength(0);
  });

  it('does not send when the account changes while a plugin form is saved', async () => {
    let saved: (ok: boolean) => void = () => {};
    const delivery = vi
      .spyOn(cardForm, 'pendingGhostCardFormDelivery')
      .mockReturnValue(new Promise((resolve) => (saved = resolve)));
    const sending = runtime.sendQuestionSupplement(THREAD, supplement);
    runtime.state.scopeGeneration += 1;
    saved(true);
    await expect(sending).rejects.toMatchObject({ code: 'ACCOUNT_SCOPE_CHANGED' });
    delivery.mockRestore();
    expect(calls).toEqual([]);
  });

  it('records which stage failed without the answer text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetThrottledWarningsForTest();
    replies['maker:input:enqueue'] = new Error('timeout sending CSV');
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).rejects.toThrow();
    replies['maker:input:enqueue'] = { ...emptyQueue, queuePaused: true };
    replies['maker:input:resume'] = new Error('offline');
    setLive({ inTurn: false, queuePaused: true });
    await runtime.sendQuestionSupplement(THREAD, supplement);
    const logged = warn.mock.calls.filter(([label]) => label === '[nara-question] request failed');
    expect(logged.map(([, detail]) => (detail as { stage: string }).stage)).toEqual(['send', 'resume']);
    expect(JSON.stringify(logged)).not.toContain('CSV');
    warn.mockRestore();
  });

  it('reports a refused answer even when the question is no longer tracked here', async () => {
    await expect(
      runtime.resolveInteraction('dev-1', 'q-1', { kind: 'ask_user_question', answers: { 'q-1': 'CSV' } }),
    ).rejects.toMatchObject({ code: INTERACTION_NOT_ACCEPTED_ERROR_CODE });
  });

  it('leaves the queue paused when Stop is pressed while sending', async () => {
    setLive({ inTurn: false, queuePaused: true });
    vi.mocked(runtime.controller.invoke).mockImplementation(async (_device, channel, args) => {
      calls.push({ channel, args: args ?? [] });
      if (channel === 'maker:input:enqueue') {
        runtime.state.threadStopGeneration.set(THREAD, 1);
        return { ...emptyQueue, queuePaused: true } as never;
      }
      return replies[channel] as never;
    });
    await runtime.sendQuestionSupplement(THREAD, supplement);
    expect(sent('maker:input:enqueue')).toHaveLength(1);
    expect(sent('maker:input:resume')).toHaveLength(0);
  });

  it('keeps the draft unsent when a plugin form cannot be saved', async () => {
    const delivery = vi.spyOn(cardForm, 'pendingGhostCardFormDelivery').mockReturnValue(Promise.resolve(false));
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).rejects.toThrow();
    delivery.mockRestore();
    expect(calls).toEqual([]);
  });

  it('counts text the computer holds as unsent as handed over', async () => {
    vi.mocked(runtime.controller.invoke).mockImplementation(async (_device, channel, args) => {
      calls.push({ channel, args: args ?? [] });
      if (channel === 'maker:input:enqueue') {
        throw Object.assign(new Error('kept'), { code: INPUT_RETAINED_UNSENT_ERROR_CODE });
      }
      return replies[channel] as never;
    });
    await expect(runtime.sendQuestionSupplement(THREAD, supplement)).resolves.toBeUndefined();
  });

  it('keeps a pending async question when the computer refuses the answer', async () => {
    runtime.liveThreads.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-1',
      persistId: 'row-1',
      request: { requestId: 'q-1', kind: 'ask_user_question', delivery: 'async', questions: supplement.questions },
    });
    await expect(
      runtime.resolveInteraction('dev-1', 'q-1', { kind: 'ask_user_question', answers: { 'q-1': 'CSV' } }),
    ).rejects.toMatchObject({ code: INTERACTION_NOT_ACCEPTED_ERROR_CODE });
    expect(runtime.liveThreads.getSnapshot(THREAD)?.pendingInteractions).toMatchObject([{ persistId: 'row-1' }]);

    await runtime.resolveInteraction('dev-1', 'q-1', { kind: 'ask_user_question', answers: {} });
    expect(runtime.liveThreads.getSnapshot(THREAD)?.pendingInteractions).toEqual([]);
  });
});
