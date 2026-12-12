import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLUGIN_COLLECTION,
  PLUGIN_PAGE_PRIMITIVE,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
} from '@cindy/device-link';
import {
  createGhostCardLoadedRegistry,
  filterGhostCardActivitySteps,
  filterGhostCardToolMedia,
  filterWorkFoldRowForGhostCards,
} from '../../ghostCards/ghostCardRegistry';
import {
  collectRenderedCardMediaUrls,
  hasRenderableGhostCardBlocks,
  stripFrozenMailCountdown,
} from './GhostToolCard';
import { createGhostCardLeaseController } from './ghostCardLease';
import {
  findCardTitleLink,
  ghostCardPlainText,
  parseGhostCardActionsData,
} from './ghostCardParser';

describe('ghostCardParser', () => {
  it('parses Desktop wire-format structured GitHub Actions card parts, items, and title links', () => {
    const parsed = parseGhostCardActionsData({
      pluginId: 'cindy-github',
      revision: 'rev-7',
      live: 'Live',
      items: [
        {
          id: 'link:0',
          label: 'Deploy Staging',
          url: 'https://github.com/makecindy/cindy/actions/runs/912',
          disabled: false,
        },
        {
          id: 'actions:settings',
          label: 'Actions settings',
          disabled: false,
          icon: 'settings',
          iconOnly: true,
          disclosure: 'closed',
        },
        {
          id: 'actions:more',
          label: 'Details',
          disabled: false,
          disclosure: 'open',
        },
        {
          id: 'actions:detailsteps:2',
          label: 'deploy-preview',
          disabled: false,
          disclosure: 'open',
          zone: 'details',
        },
        {
          id: 'actions:refresh',
          label: 'Refresh',
          disabled: false,
          icon: 'refresh-cw',
          zone: 'details',
        },
        {
          id: 'actions:follow',
          label: 'Enable notifications',
          disabled: false,
          primary: true,
          icon: 'bell',
        },
      ],
      structured: {
        status: 'running',
        progress: {
          segments: ['success', 'running', 'queued'],
          lines: ['1 / 3 jobs done · 1 running'],
          end: '1m 24s',
        },
        details: [
          { row: { status: 'success', lines: ['build-web'], end: '42s', level: 1 } },
          {
            row: {
              status: 'running',
              lines: ['deploy-preview', 'Running · Upload'],
              end: '18s',
              level: 1,
              action: 'actions:detailsteps:2',
              open: true,
            },
          },
          { row: { status: 'running', lines: ['Upload assets'], end: '10s', level: 2 } },
          { text: '#912 · c8f41a2' },
          { action: 'actions:refresh' },
        ],
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.pluginId).toBe('cindy-github');
    expect(parsed?.live).toBe('Live');
    expect(parsed?.structured?.status).toBe('running');
    expect(parsed?.structured?.progress?.segments).toEqual(['success', 'running', 'queued']);
    expect(parsed?.structured?.details).toHaveLength(5);
    expect(findCardTitleLink(parsed!.items, 'Deploy Staging')?.action.url).toBe(
      'https://github.com/makecindy/cindy/actions/runs/912',
    );
    expect(ghostCardPlainText('Hello \\*world\\*')).toBe('Hello *world*');
  });
});

describe('ghostCardLease', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens interaction lease, dispatches action, delivers notifications and confirms, and closes cleanly', async () => {
    vi.useFakeTimers();
    const calls: RemoteActionInvokeRequest[] = [];
    const onNotification = vi.fn();
    const onConfirm = vi.fn();
    const onModelPicker = vi.fn();
    let pollCount = 0;

    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      calls.push(req);
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-9' } };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        pollCount += 1;
        return {
          effects: [],
          result: {
            events: [{ sequence: pollCount, channel: 'card', data: {} }],
            notifications: [{ id: 'n-1', text: 'Notifications enabled' }],
            confirms:
              pollCount === 1
                ? [
                    {
                      id: 'c-1',
                      pluginId: 'github',
                      title: 'Cancel workflow?',
                      body: 'This will cancel run #912.',
                      confirmText: 'Cancel run',
                      cancelText: 'Keep running',
                      danger: true,
                      expiresAt: Date.now() + 60_000,
                    },
                  ]
                : [],
          },
        };
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification, onConfirm, onModelPicker },
      transport: { remoteResourceInvoke },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-912',
      actionId: 'actions:follow',
      revision: 'rev-7',
    });

    expect(calls[0]).toMatchObject({
      collectionId: PLUGIN_COLLECTION,
      resourceRef: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: 'github' },
      actionId: 'open-interaction',
      client: { protocolVersion: 1, primitives: [PLUGIN_PAGE_PRIMITIVE] },
    });
    expect(calls[1]).toMatchObject({
      collectionId: 'plugin-results',
      resourceRef: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-1', 'call-912']),
      },
      actionId: 'actions:follow',
      input: { revision: 'rev-7', pageId: 'page-9' },
    });
    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(onNotification).toHaveBeenCalledWith('Notifications enabled');
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-1', danger: true }));

    await controller.answerConfirm('c-1', true);
    expect(
      calls.some(
        (req) =>
          req.actionId === 'answer' && (req.input as { confirmId?: string }).confirmId === 'c-1',
      ),
    ).toBe(true);

    await controller.close();
    expect(
      calls.some(
        (req) => req.actionId === 'close' && (req.input as { pageId?: string }).pageId === 'page-9',
      ),
    ).toBe(true);
    expect(calls[1]?.client?.primitives).not.toContain('plugin-card-forms');
  });

  it('closes idle leases after 30s even while empty polls continue succeeding', async () => {
    vi.useFakeTimers();
    const calls: RemoteActionInvokeRequest[] = [];
    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      calls.push(req);
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-idle' } };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        return { effects: [], result: { events: [], notifications: [], confirms: [] } };
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification: vi.fn(), onConfirm: vi.fn(), onModelPicker: vi.fn() },
      transport: { remoteResourceInvoke },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:refresh',
      revision: 'rev-1',
    });

    await vi.advanceTimersByTimeAsync(31_000);
    expect(
      calls.some(
        (req) =>
          req.actionId === 'close' && (req.input as { pageId?: string }).pageId === 'page-idle',
      ),
    ).toBe(true);
    const pollCountAtClose = calls.filter((req) => req.actionId === 'poll').length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((req) => req.actionId === 'poll').length).toBe(pollCountAtClose);
  });

  it('sends route on answer-model-picker, handles host rejection, and reopens lease after suspend or expiry', async () => {
    vi.useFakeTimers();
    const calls: RemoteActionInvokeRequest[] = [];
    const onConfirm = vi.fn();
    const onModelPicker = vi.fn();
    let pageSeq = 0;
    let pickerReply = { handled: true, accepted: false };
    let expirePoll = false;

    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      calls.push(req);
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        pageSeq += 1;
        return { effects: [], result: { pageId: `page-${pageSeq}` } };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        if (expirePoll) {
          throw Object.assign(new Error('NOT_FOUND: Plugin page closed'), { code: 'NOT_FOUND' });
        }
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [],
            modelPickers:
              pageSeq === 1
                ? [
                    {
                      requestId: 'mp-1',
                      pluginId: 'github',
                      title: 'Choose model',
                      expiresAt: Date.now() + 60_000,
                    },
                  ]
                : [],
          },
        };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'answer-model-picker') {
        return { effects: [], result: pickerReply };
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification: vi.fn(), onConfirm, onModelPicker },
      transport: { remoteResourceInvoke },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:model',
      revision: 'rev-1',
    });
    expect(onModelPicker).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'mp-1' }));

    await expect(
      controller.answerModelPicker('mp-1', {
        agentKind: 'claude-code',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
    ).rejects.toThrow('Model picker selection rejected');
    expect(onModelPicker).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'mp-1' }));
    const rejectedCall = calls.find((req) => req.actionId === 'answer-model-picker');
    expect(rejectedCall?.input).toEqual({
      pageId: 'page-1',
      requestId: 'mp-1',
      route: {
        agentKind: 'claude-code',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
      },
    });

    pickerReply = { handled: true, accepted: true };
    await controller.answerModelPicker('mp-1', null);
    expect(onModelPicker).toHaveBeenLastCalledWith(null);
    const cancelCall = calls.filter((req) => req.actionId === 'answer-model-picker').at(-1);
    expect(cancelCall?.input).toEqual({
      pageId: 'page-1',
      requestId: 'mp-1',
      route: null,
    });

    await controller.suspend();
    expect(
      calls.some(
        (req) => req.actionId === 'close' && (req.input as { pageId?: string }).pageId === 'page-1',
      ),
    ).toBe(true);

    controller.resume();
    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:refresh',
      revision: 'rev-2',
    });
    const secondCardInvoke = calls.filter((req) => req.collectionId === 'plugin-results').at(-1);
    expect((secondCardInvoke?.input as { pageId?: string }).pageId).toBe('page-2');

    expirePoll = true;
    await vi.advanceTimersByTimeAsync(1_100);
    expirePoll = false;
    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:refresh',
      revision: 'rev-3',
    });
    const thirdCardInvoke = calls.filter((req) => req.collectionId === 'plugin-results').at(-1);
    expect((thirdCardInvoke?.input as { pageId?: string }).pageId).toBe('page-3');

    await controller.close();
  });

  it('isolates polling state so an in-flight poll from a suspended lease never blocks a new lease', async () => {
    vi.useFakeTimers();
    const onNotification = vi.fn();
    let pageSeq = 0;
    let resolveSlowPoll!: (value: RemoteActionInvokeResponse | null) => void;
    const slowPoll = new Promise<RemoteActionInvokeResponse | null>((resolve) => {
      resolveSlowPoll = resolve;
    });

    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        pageSeq += 1;
        return { effects: [], result: { pageId: `page-iso-${pageSeq}` } };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        if ((req.input as { pageId?: string }).pageId === 'page-iso-1') {
          return slowPoll;
        }
        return {
          effects: [],
          result: {
            events: [],
            notifications: [{ id: 'n-iso-2', text: 'Lease 2 delivered' }],
            confirms: [],
          },
        };
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification, onConfirm: vi.fn(), onModelPicker: vi.fn() },
      transport: { remoteResourceInvoke },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:one',
      revision: 'rev-1',
    });

    await controller.suspend();
    controller.resume();

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:two',
      revision: 'rev-2',
    });

    expect(onNotification).toHaveBeenCalledWith('Lease 2 delivered');
    resolveSlowPoll({
      effects: [],
      result: {
        events: [],
        notifications: [{ id: 'n-stale-1', text: 'Should be ignored' }],
        confirms: [],
      },
    });
    await Promise.resolve();
    expect(onNotification).not.toHaveBeenCalledWith('Should be ignored');

    await controller.close();
  });

  it('keeps interaction lease open during slow in-flight dispatches and ignores stale polls for answered confirms', async () => {
    vi.useFakeTimers();
    const calls: RemoteActionInvokeRequest[] = [];
    const onConfirm = vi.fn();
    let resolveAction!: () => void;
    let resolveStalePoll!: (resp: RemoteActionInvokeResponse) => void;
    let pollCalls = 0;

    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      calls.push(req);
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-slow' } };
      }
      if (req.collectionId === 'plugin-results' && req.actionId === 'actions:slow') {
        await new Promise<void>((resolve) => {
          resolveAction = resolve;
        });
        return { effects: [] };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        pollCalls += 1;
        if (pollCalls === 1) {
          return {
            effects: [],
            result: {
              events: [],
              notifications: [],
              confirms: [
                {
                  id: 'c-stale',
                  pluginId: 'github',
                  title: 'Proceed?',
                  expiresAt: Date.now() + 60_000,
                },
              ],
            },
          };
        }
        if (pollCalls === 2) {
          return await new Promise<RemoteActionInvokeResponse>((resolve) => {
            resolveStalePoll = resolve;
          });
        }
        return { effects: [], result: { events: [], notifications: [], confirms: [] } };
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification: vi.fn(), onConfirm, onModelPicker: vi.fn() },
      transport: { remoteResourceInvoke },
    });

    const slowPromise = controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-slow',
      actionId: 'actions:slow',
      revision: 'rev-1',
    });

    await vi.advanceTimersByTimeAsync(35_000);
    expect(calls.some((req) => req.actionId === 'close')).toBe(false);

    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-stale' }));
    onConfirm.mockClear();

    const answerPromise = controller.answerConfirm('c-stale', true);
    expect(onConfirm).toHaveBeenCalledWith(null);
    onConfirm.mockClear();

    resolveStalePoll({
      effects: [],
      result: {
        events: [],
        notifications: [],
        confirms: [
          {
            id: 'c-stale',
            pluginId: 'github',
            title: 'Proceed?',
            expiresAt: Date.now() + 60_000,
          },
        ],
      },
    });
    await answerPromise;
    expect(onConfirm).not.toHaveBeenCalled();

    resolveAction();
    await slowPromise;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(calls.some((req) => req.actionId === 'close')).toBe(true);
  });

  it('fences late NOT_FOUND answers from suspended leases so replacement leases stay intact', async () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    let pageSeq = 0;
    let rejectOldAnswer!: (error: Error) => void;

    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        pageSeq += 1;
        return { effects: [], result: { pageId: `page-${pageSeq}` } };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        const pid = (req.input as { pageId?: string }).pageId;
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [
              {
                id: pid === 'page-1' ? 'c-old' : 'c-new',
                pluginId: 'github',
                title: pid === 'page-1' ? 'Old confirm' : 'New confirm',
                expiresAt: Date.now() + 60_000,
              },
            ],
          },
        };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'answer') {
        if ((req.input as { pageId?: string }).pageId === 'page-1') {
          return await new Promise<RemoteActionInvokeResponse>((_resolve, reject) => {
            rejectOldAnswer = reject;
          });
        }
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification: vi.fn(), onConfirm, onModelPicker: vi.fn() },
      transport: { remoteResourceInvoke },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:a',
      revision: 'rev-1',
    });
    const oldAnswer = controller.answerConfirm('c-old', true).catch(() => undefined);
    controller.suspend();

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:b',
      revision: 'rev-2',
    });
    expect(onConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c-new' }));
    onConfirm.mockClear();

    rejectOldAnswer(Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }));
    await oldAnswer;
    expect(onConfirm).not.toHaveBeenCalledWith(null);
    await controller.close();
  });

  it('sends best-effort close when abandoning a lease after repeated transient poll errors', async () => {
    vi.useFakeTimers();
    const calls: RemoteActionInvokeRequest[] = [];
    const remoteResourceInvoke = vi.fn<
      (
        deviceId: string,
        request: RemoteActionInvokeRequest,
      ) => Promise<RemoteActionInvokeResponse | null>
    >(async (_deviceId, req) => {
      calls.push(req);
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-flaky' } };
      }
      if (req.collectionId === PLUGIN_COLLECTION && req.actionId === 'poll') {
        throw new Error('Temporary transport drop');
      }
      return { effects: [] };
    });

    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: { onNotification: vi.fn(), onConfirm: vi.fn(), onModelPicker: vi.fn() },
      transport: { remoteResourceInvoke },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:ping',
      revision: 'rev-1',
    });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(
      calls.some(
        (req) =>
          req.actionId === 'close' &&
          (req.input as { pageId?: string }).pageId === 'page-flaky',
      ),
    ).toBe(true);
  });
});

describe('ghost card media deduplication', () => {
  it('preserves tool attachments not displayed by the loaded card and deduplicates displayed assets', () => {
    const registry = createGhostCardLoadedRegistry();
    const textOnlyUrls = collectRenderedCardMediaUrls([
      {
        id: 'text',
        primitive: 'markdown',
        fallbackMarkdown: 'Deploy Staging\nRunning',
        data: {},
      },
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: { pluginId: 'github', revision: 'rev-1', items: [] },
      },
    ]);
    registry.report('call-anchored', 'rendered', textOnlyUrls);

    const demoVideoUrl = `cindy-media://blobs/${'a'.repeat(64)}.mp4`;
    const generatedVideoUrl = `cindy-media://blobs/${'b'.repeat(64)}.mp4`;
    const extraImageUrl = 'xdt-image://session/extra.png';

    const cardWithVideoUrls = collectRenderedCardMediaUrls([
      {
        id: 'video-1',
        primitive: 'video',
        fallbackMarkdown: '',
        data: { url: demoVideoUrl },
      },
    ]);
    registry.report('call-media', 'rendered', cardWithVideoUrls);
    registry.report('call-superseded', 'superseded', []);

    const filtered = filterGhostCardToolMedia(
      [
        { kind: 'video', url: generatedVideoUrl, ghostCardId: 'call-anchored' },
        { kind: 'video', url: demoVideoUrl, ghostCardId: 'call-media' },
        { kind: 'image', url: extraImageUrl, ghostCardId: 'call-media' },
        { kind: 'image', url: 'xdt-image://session/old-mail.png', ghostCardId: 'call-superseded' },
      ],
      {
        'call-anchored': registry.getRecord('call-anchored'),
        'call-media': registry.getRecord('call-media'),
        'call-superseded': registry.getRecord('call-superseded'),
      },
    );

    expect(filtered.map((item) => item.url)).toEqual([generatedVideoUrl, extraImageUrl]);
  });

  it('validates renderable card content before suppressing tool fallbacks and handles polled intents', async () => {
    expect(
      hasRenderableGhostCardBlocks([
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: { broken: true },
        },
      ]),
    ).toBe(false);
    expect(
      hasRenderableGhostCardBlocks([
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: { pluginId: 'github', revision: 'rev-empty', items: [] },
        },
      ]),
    ).toBe(false);
    expect(
      hasRenderableGhostCardBlocks([
        {
          id: 'text',
          primitive: 'markdown',
          fallbackMarkdown: 'Fallback text retained',
          data: {},
        },
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: { broken: true },
        },
      ]),
    ).toBe(true);

    const onIntent = vi.fn();
    const onDirectoryRequest = vi.fn();
    const ackCalls: RemoteActionInvokeRequest[] = [];
    const dirCalls: RemoteActionInvokeRequest[] = [];
    const controller = createGhostCardLeaseController({
      deviceId: 'dev-1',
      pluginId: 'github',
      callbacks: {
        onNotification: vi.fn(),
        onConfirm: vi.fn(),
        onModelPicker: vi.fn(),
        onIntent,
        onDirectoryRequest,
      },
      transport: {
        remoteResourceInvoke: vi.fn(async (_deviceId, req) => {
          if (req.actionId === 'open-interaction') {
            return { effects: [], result: { pageId: 'page-intent' } };
          }
          if (req.actionId === 'poll') {
            return {
              effects: [],
              result: {
                events: [],
                notifications: [],
                confirms: [],
                intents: [
                  {
                    id: 'int-1',
                    pluginId: 'github',
                    ghostName: 'GitHub',
                    kind: 'task',
                    taskId: 'sess-next',
                  },
                ],
                directories: [
                  {
                    id: 'dir-1',
                    pluginId: 'github',
                    ghostName: 'GitHub',
                    purpose: 'Choose repo folder',
                    expiresAt: Date.now() + 60_000,
                  },
                ],
              },
            };
          }
          if (req.actionId === 'intent:ack') {
            ackCalls.push(req);
          }
          if (req.actionId === 'answer-directory') {
            dirCalls.push(req);
          }
          return { effects: [] };
        }),
      },
    });

    await controller.dispatchAction({
      sessionId: 'sess-1',
      callId: 'call-1',
      actionId: 'actions:open',
      revision: 'rev-1',
    });
    expect(onIntent).toHaveBeenCalledTimes(1);
    expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({ id: 'int-1', taskId: 'sess-next' }));
    expect(onDirectoryRequest).toHaveBeenCalledTimes(1);
    expect(onDirectoryRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'dir-1' }));
    await controller.ackIntent('int-1');
    await controller.answerDirectory('dir-1', null);
    expect(ackCalls).toHaveLength(1);
    expect(ackCalls[0]?.input).toEqual({ pageId: 'page-intent', intentId: 'int-1' });
    expect(dirCalls).toHaveLength(1);
    expect(dirCalls[0]?.input).toEqual({ pageId: 'page-intent', requestId: 'dir-1', path: null });
    await controller.close();
  });

  it('collects only rendered markdown media destinations and filters hidden card steps from work folds', () => {
    const renderedUrl = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const codeUrl = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const plainUrl = `cindy-media://blobs/${'3'.repeat(64)}.png`;
    const escapedUrl = `cindy-media://blobs/${'4'.repeat(64)}.png`;

    const collected = collectRenderedCardMediaUrls([
      {
        id: 'body',
        primitive: 'markdown',
        fallbackMarkdown: [
          `![Rendered](${renderedUrl})`,
          '```txt',
          `![InCode](${codeUrl})`,
          '```',
          `Raw mention ${plainUrl}`,
          `\\!\\[Escaped](${escapedUrl})`,
        ].join('\n'),
        data: {},
      },
    ]);
    expect(collected).toEqual([renderedUrl]);

    const registry = createGhostCardLoadedRegistry();
    registry.report('card-hidden', 'rendered', []);
    const records = { 'card-hidden': registry.getRecord('card-hidden') };

    const foldWithOnlyCard = filterWorkFoldRowForGhostCards(
      {
        kind: 'work',
        key: 'fold-1',
        openTail: 1,
        running: false,
        children: [
          {
            index: 0,
            item: {
              kind: 'activity',
              key: 'act-1',
              running: false,
              steps: [
                {
                  id: 's1',
                  category: 'other',
                  verb: 'Run',
                  target: 'github',
                  monoTarget: false,
                  ghostCardIds: ['card-hidden'],
                },
              ],
            },
          },
        ],
      },
      records,
    );
    expect(foldWithOnlyCard).toBeNull();

    const mixedFold = filterWorkFoldRowForGhostCards(
      {
        kind: 'work',
        key: 'fold-2',
        openTail: 1,
        running: false,
        children: [
          {
            index: 0,
            item: {
              kind: 'activity',
              key: 'act-card',
              running: false,
              steps: [
                {
                  id: 's-card',
                  category: 'other',
                  verb: 'Run',
                  target: 'github',
                  monoTarget: false,
                  ghostCardIds: ['card-hidden'],
                },
              ],
            },
          },
          {
            index: 1,
            item: {
              kind: 'activity',
              key: 'act-visible',
              running: false,
              steps: [
                {
                  id: 's-vis',
                  category: 'read',
                  verb: 'Read',
                  target: 'README.md',
                  monoTarget: true,
                },
              ],
            },
          },
        ],
      },
      records,
    );
    expect(mixedFold?.children).toHaveLength(1);
    expect(mixedFold?.children[0]?.item.key).toBe('act-visible');
    expect(mixedFold?.openTail).toBe(1);

    const projectedMailMarkdown = [
      'Subject',
      'Status update',
      'From: sender@example\\.com',
      'Sending in 5sCancelSend now',
    ].join('\n');
    expect(
      stripFrozenMailCountdown(projectedMailMarkdown, {
        accountId: 'acc-1',
        draftId: 'draft-1',
        key: '11111111-1111-1111-1111-111111111111',
        state: 'sending',
        status: 'Sending…',
        sendLabel: 'Send',
        fromLabel: 'From',
        from: 'sender@example.com',
        attachments: [],
        fields: [],
        pendingSend: {
          deadline: Date.now() + 5_000,
          label: 'Sending in {seconds}s',
          cancelLabel: 'Cancel',
          sendNowLabel: 'Send now',
        },
      }),
    ).toBe(['Subject', 'Status update', 'From: sender@example\\.com'].join('\n'));

    const mediaUrl = `cindy-media://blobs/${'6'.repeat(64)}.mp4`;
    const mediaOnlyBlocks = [
      {
        id: 'video-1',
        primitive: 'video',
        fallbackMarkdown: '',
        data: { url: mediaUrl },
      },
    ];
    expect(hasRenderableGhostCardBlocks(mediaOnlyBlocks)).toBe(true);
    expect(hasRenderableGhostCardBlocks(mediaOnlyBlocks, new Set([mediaUrl]))).toBe(false);

    const pendingFeedbackBlocks = [
      ...mediaOnlyBlocks,
      {
        id: 'actions-pending',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          pluginId: 'video',
          revision: 'rev-pending-only',
          items: [],
          pending: {
            clickId: 'click-pending-1',
            actionId: 'video:retry',
            phase: 'rejected',
            note: 'Failed to queue render',
          },
        },
      },
    ];
    expect(hasRenderableGhostCardBlocks(pendingFeedbackBlocks, new Set([mediaUrl]))).toBe(true);

    const quotedCodeUrl = `cindy-media://blobs/${'5'.repeat(64)}.png`;
    expect(
      collectRenderedCardMediaUrls([
        {
          id: 'quoted-code',
          primitive: 'text',
          fallbackMarkdown: `>     ![preview](${quotedCodeUrl})`,
        },
      ]),
    ).toEqual([]);

    const dedupeRegistry = createGhostCardLoadedRegistry();
    dedupeRegistry.report('card-deduped', null, [mediaUrl]);
    const dedupeRecords = { 'card-deduped': dedupeRegistry.getRecord('card-deduped') };
    expect(
      filterGhostCardToolMedia([{ kind: 'video', url: mediaUrl, ghostCardId: 'card-deduped' }], dedupeRecords),
    ).toEqual([]);
    expect(
      filterGhostCardActivitySteps(
        [
          {
            id: 's-deduped',
            category: 'other',
            verb: 'Run',
            target: 'video',
            monoTarget: false,
            ghostCardIds: ['card-deduped'],
          },
        ],
        dedupeRecords,
      ),
    ).toHaveLength(1);
  });
});
