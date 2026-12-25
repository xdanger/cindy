// @vitest-environment jsdom
import { ORCA_AUTO_BRIDGE_FAILURE_MARKER } from '@cindy/maker-shared/message-sender';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThreadQueuedInputsStrip } from './components/thread/ThreadQueueStrip';
import { TranscriptItemRow } from './components/thread/TranscriptItemRow';
import { collectSentPrompts } from './components/thread/usePromptHistory';
import { I18nProvider } from './i18n';
import { normalizeInputProjection } from './inputProjection';
import {
  MessageToolsContext,
  NO_MESSAGE_TOOLS,
  resolveMessageToolActions,
} from './messageTools/messageTools';
import { isOtherMember, otherMemberName, readSharedAuthor } from './sharedAuthor';
import { loadedPrompts } from './threadNav/promptIndex';
import { ThreadNavLayer } from './threadNav/ThreadNavLayer';
import { buildTranscriptItems } from './transcriptModel';
import type { RawMessage } from './types';
import { unsentTimelineRow } from './unsentInputs';
import { ViewerAccountContext } from './viewerAccount';

const IDS = {
  sharedTaskId: 'task',
  sessionId: 's',
  memberId: 'synthetic-member',
  accountId: 'synthetic-account',
};
const authored = (fields: Record<string, unknown>) => ({ sharedTaskAuthor: { ...IDS, ...fields } });
const MEI = authored({ displayName: 'Mei Lin' });
const message = (clientId: string, agentMeta?: Record<string, unknown>): RawMessage =>
  ({ id: clientId, clientId, role: 'user', content: `text ${clientId}`, createdAt: 1, agentMeta }) as RawMessage;
const queued = (clientId: string, extra: Record<string, unknown> = {}) => ({
  clientId,
  text: `text ${clientId}`,
  ...extra,
});

describe('readSharedAuthor', () => {
  it.each([
    ['synthetic-account'],
    ['synthetic-member'],
    ['  synthetic-account\n'],
    ['\u200Bsynthetic-account\u200D'],
    ['\u200B\u200C'],
    ['   '],
    [7],
  ])('never offers an identifier or an invisible name: %j', (displayName) => {
    expect(readSharedAuthor(authored({ displayName }))).toEqual({ accountId: 'synthetic-account' });
  });

  it.each([[undefined], ['synthetic-member']])(
    'still marks a member known only by member id, without a name: %j',
    (displayName) => {
      const author = readSharedAuthor(authored({ accountId: undefined, displayName }));
      expect(author).toEqual({});
      expect(isOtherMember(author, 'me')).toBe(true);
      expect(otherMemberName(author, 'me')).toBeUndefined();
    },
  );

  it('keeps real names and hides the name on your own account only', () => {
    const author = readSharedAuthor(authored({ displayName: ' Mei  Lin ' }));
    expect(author).toEqual({ accountId: 'synthetic-account', name: 'Mei Lin' });
    expect(otherMemberName(author, 'someone-else')).toBe('Mei Lin');
    expect(otherMemberName(author, null)).toBe('Mei Lin');
    expect(otherMemberName(author, 'synthetic-account')).toBeUndefined();
    expect(readSharedAuthor({})).toBeUndefined();
    expect(readSharedAuthor(undefined)).toBeUndefined();
  });
});

describe('another member in a shared task', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function renderMessage(agentMeta: Record<string, unknown> | undefined, viewer: string) {
    const [item] = buildTranscriptItems([message('a', agentMeta)]);
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ViewerAccountContext.Provider value={viewer}>
            <MessageToolsContext.Provider
              value={{ ...NO_MESSAGE_TOOLS, threadId: 't', online: true, canRewind: true, editableClientId: 'a' }}
            >
              <TranscriptItemRow
                item={item!}
                executorId="dev-1"
                executorOnline
                workingDir="/work"
                visible
                showActionBar
                onPreviewImage={() => {}}
              />
            </MessageToolsContext.Provider>
          </ViewerAccountContext.Provider>
        </I18nProvider>,
      );
    });
  }

  const label = () => host.querySelector('.nara-msg-member')?.textContent ?? null;

  it('names the sender above the transcript message, never by identifier', () => {
    renderMessage(MEI, 'me');
    expect(label()).toBe('Mei Lin');
    expect(host.innerHTML).not.toMatch(/synthetic-/);
    renderMessage(authored({ displayName: 'Mei L.' }), 'me');
    expect(label()).toBe('Mei L.');
    renderMessage(authored({ displayName: 'synthetic-account' }), 'me');
    expect(label()).toBeNull();
    expect(host.innerHTML).not.toMatch(/synthetic-/);
  });

  it('leaves your own messages unchanged', () => {
    renderMessage(undefined, 'me');
    const plain = host.innerHTML;
    renderMessage(MEI, 'synthetic-account');
    expect(host.innerHTML).toBe(plain);
  });

  it('keeps edit and rewind available to the task host, as on desktop', () => {
    const actions = resolveMessageToolActions(
      { ...NO_MESSAGE_TOOLS, canRewind: true, editableClientId: 'a' },
      { clientId: 'a', author: 'user', text: 'text a' },
    );
    expect(Object.keys(actions).sort()).toEqual(['edit', 'rewind']);
    renderMessage(undefined, 'me');
    const plainButtons = host.querySelectorAll('button').length;
    renderMessage(MEI, 'me');
    expect(host.querySelectorAll('button').length).toBe(plainButtons);
  });

  it('reads a Worker report from its saved body when the origin carries no display text', () => {
    const report = (persistedContent: string) =>
      normalizeInputProjection({
        pendingQueue: [
          {
            ...queued('report'),
            text: '[From Orca Worker tester] summary',
            persistedContent,
            origin: { kind: 'orca', senderLabel: 'tester', autoBridge: true },
          },
        ],
      })!.pendingQueue[0]!;
    const content = `${ORCA_AUTO_BRIDGE_FAILURE_MARKER}\n\nBuild broke`;
    expect(report(JSON.stringify({ orcaSource: 'worker', content }))).toMatchObject({
      text: 'Build broke',
      reportFailed: true,
    });
    expect(report('{broken').text).toBe('[From Orca Worker tester] summary');
  });

  it('names the sender on queued and unsent rows', () => {
    const projection = normalizeInputProjection({
      pendingQueue: [
        queued('mine'),
        queued('hers', MEI),
        queued('ids', authored({})),
        { ...queued('letter'), origin: { kind: 'session', senderSessionTitle: 'Artwork', senderBotName: 'Clara' } },
        {
          ...queued('worker'),
          text: '[From Orca Worker tester] raw prompt',
          origin: {
            kind: 'orca',
            senderLabel: 'tester',
            autoBridge: true,
            displayText: `${ORCA_AUTO_BRIDGE_FAILURE_MARKER}\n\nBuild broke`,
          },
        },
        { ...queued('nightly'), origin: { kind: 'scheduler', scheduleName: 'Nightly check' } },
        { ...queued('guest'), origin: { kind: 'scheduler' } },
      ],
      unsentInputs: [{ generation: 'g', item: queued('unsent', MEI) }],
    })!;
    const noop = async () => undefined;
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ViewerAccountContext.Provider value="me">
            <ThreadQueuedInputsStrip
              inputProjection={projection}
              queuedPendingSends={[]}
              queuePause={{ paused: false, executionPaused: false, rowsLocked: false, showPausedStrip: false } as never}
              isStreaming={false}
              acceptsInput
              executorOnline
              sending={false}
              withdrawingEditClientId={null}
              removingClientId={null}
              steeringClientId={null}
              hasUploadingAttachments={false}
              hasFailedAttachments={false}
              canWithdrawQueuedInput
              canSteerQueuedInput
              canRemoveQueuedInput
              useQueueDropdownMenu={false}
              openQueueMenu={null}
              setOpenQueueMenu={() => {}}
              queueMove={{ available: false, pending: null, move: noop }}
              queueHold={{ available: false, pendingId: null, toggle: () => {} } as never}
              onEditQueuedItem={noop}
              onSteerQueuedItem={noop}
              onRemoveQueuedItem={noop}
              setSendError={() => {}}
            />
          </ViewerAccountContext.Provider>
        </I18nProvider>,
      );
    });
    const rows = [...host.querySelectorAll('.nara-input-queue-item')];
    expect(rows.map((row) => row.querySelector('.nara-input-queue-item-member')?.textContent ?? null)).toEqual([
      null,
      'Mei Lin',
      null,
      'Clara · Artwork',
      'tester',
      'Nightly check',
      'Automation',
    ]);
    expect(rows[4]!.querySelector('.nara-input-queue-item-text')?.textContent).toBe('Build broke');
    expect(rows.map((row) => Boolean(row.querySelector('.nara-queue-report-failed-mark')))).toEqual([
      false, false, false, false, true, false, false,
    ]);
    expect(rows.map((row) => row.querySelectorAll('button').length)).toEqual([3, 3, 3, 1, 2, 1, 1]);
    expect(host.innerHTML).not.toMatch(/synthetic-/);
    expect(unsentTimelineRow(projection.unsentInputs![0]!).item.sharedAuthor?.name).toBe('Mei Lin');
  });

  it('keeps their prompts out of your prompt recall and prompt list', () => {
    const items = buildTranscriptItems([message('mine'), message('hers', MEI)]);
    expect(collectSentPrompts(items, 'me')).toEqual(['text mine']);
    expect(collectSentPrompts(items, 'synthetic-account')).toEqual(['text mine', 'text hers']);
    expect(loadedPrompts(items, 'me').map((entry) => entry.clientId)).toEqual(['mine']);
    expect(loadedPrompts(items, 'synthetic-account')).toHaveLength(2);
  });

  it('keeps the prompt rail reachable while only their messages are loaded', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('hover'),
      addEventListener() {},
      removeEventListener() {},
    }));
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1600);
    const messages = [message('hers', MEI)];
    const show = (hasMoreOlder: boolean) =>
      act(() => {
        root.render(
          <I18nProvider initialLocale="en">
            <ViewerAccountContext.Provider value="me">
              <ThreadNavLayer
                threadId="t"
                items={buildTranscriptItems(messages)}
                messages={messages}
                scrollRef={{ current: host }}
                nearBottomRef={{ current: true }}
                active
                online={false}
                hasMoreOlder={hasMoreOlder}
                loadingOlder={false}
                onLoadOlder={() => {}}
                onNavigateHash={() => {}}
              />
            </ViewerAccountContext.Provider>
          </I18nProvider>,
        );
      });
    try {
      show(true);
      expect(host.querySelectorAll('.nara-prompts-tick')).toHaveLength(1);
      show(false);
      expect(host.querySelector('.nara-prompts-rail')).toBeNull();
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
