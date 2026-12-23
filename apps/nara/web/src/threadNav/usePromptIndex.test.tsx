// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readMessageNavIndex = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { readMessageNavIndex } }));

import { ViewerAccountContext } from '../viewerAccount';
import { usePromptIndex } from './usePromptIndex';

describe('usePromptIndex', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    readMessageNavIndex.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function mountHarness() {
    let latest: ReturnType<typeof usePromptIndex> | null = null;
    function Harness(props: {
      viewerAccountId: string | null;
      threadId: string;
      online: boolean;
      wanted: boolean;
    }) {
      return (
        <ViewerAccountContext.Provider value={props.viewerAccountId}>
          <Inner threadId={props.threadId} online={props.online} wanted={props.wanted} />
        </ViewerAccountContext.Provider>
      );
    }
    function Inner(props: { threadId: string; online: boolean; wanted: boolean }) {
      latest = usePromptIndex({
        threadId: props.threadId,
        items: [],
        messages: [],
        online: props.online,
        wanted: props.wanted,
      });
      return null;
    }
    const render = async (props: {
      viewerAccountId: string | null;
      threadId: string;
      online: boolean;
      wanted: boolean;
    }) => {
      await act(async () => {
        root.render(<Harness {...props} />);
      });
      return latest!;
    };
    return { render, read: () => latest! };
  }

  it('drops cached prompts when viewerAccountId changes while closed or offline', async () => {
    readMessageNavIndex.mockResolvedValue({
      entries: [
        {
          id: 'p-alice',
          isOwn: false,
          preview: 'Alice question',
          sender: { sharedAuthorName: 'Alice', sharedAuthorAccountId: 'acct-alice' },
        },
        {
          id: 'p-bob',
          isOwn: false,
          preview: 'Bob question',
          sender: { sharedAuthorName: 'Bob', sharedAuthorAccountId: 'acct-bob' },
        },
      ],
      hasMore: true,
      nextCursor: { id: 'p-alice' },
    });

    const harness = mountHarness();
    await harness.render({
      viewerAccountId: 'acct-alice',
      threadId: 'dev::shared-1',
      online: true,
      wanted: true,
    });
    expect(harness.read().prompts.map((entry) => entry.clientId)).toEqual(['p-alice']);
    expect(harness.read().hasEarlier).toBe(true);

    await harness.render({
      viewerAccountId: 'acct-bob',
      threadId: 'dev::shared-1',
      online: true,
      wanted: false,
    });
    expect(harness.read().prompts).toEqual([]);
    expect(harness.read().hasEarlier).toBe(false);

    await harness.render({
      viewerAccountId: 'acct-bob',
      threadId: 'dev::shared-1',
      online: false,
      wanted: true,
    });
    expect(harness.read().prompts).toEqual([]);
    expect(harness.read().hasEarlier).toBe(false);
  });

  it('ignores an in-flight response that resolves after viewerAccountId changes', async () => {
    let resolvePage: (value: unknown) => void = () => undefined;
    readMessageNavIndex.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
    );

    const harness = mountHarness();
    await harness.render({
      viewerAccountId: 'acct-alice',
      threadId: 'dev::shared-2',
      online: true,
      wanted: true,
    });
    expect(harness.read().loading).toBe(true);

    await harness.render({
      viewerAccountId: 'acct-bob',
      threadId: 'dev::shared-2',
      online: false,
      wanted: true,
    });
    expect(harness.read().loading).toBe(false);

    await act(async () => {
      resolvePage({
        entries: [
          {
            id: 'p-alice',
            isOwn: false,
            preview: 'Alice question',
            sender: { sharedAuthorName: 'Alice', sharedAuthorAccountId: 'acct-alice' },
          },
        ],
        hasMore: false,
      });
    });
    expect(harness.read().prompts).toEqual([]);
    expect(harness.read().loading).toBe(false);
  });
});
