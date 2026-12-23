// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { useAtMentions, type UseAtMentionsResult } from './useAtMentions';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

let root: Root;
let result: UseAtMentionsResult;

function Probe(props: Parameters<typeof useAtMentions>[0]) {
  result = useAtMentions(props);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const composerRef = { current: null };

async function type(query: string) {
  act(() => result.onTriggerChange({ kind: 'at', query, from: 1, to: 2 + query.length } as never));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
}

it('says so when nothing matches, and leaves Enter to the composer', async () => {
  vi.spyOn(api, 'scanAtResources').mockResolvedValue([
    { type: 'file', name: 'app.ts', relPath: 'src/app.ts' },
  ] as never);
  act(() =>
    root.render(
      <Probe
        enabled
        executorId="dev-1"
        agentKind="claude-code"
        workingDir="/repo"
        composerRef={composerRef}
      />,
    ),
  );
  await type('app');
  expect(result.open).toBe(true);
  expect(result.noMatch).toBe(false);

  await type('zzz');
  expect(result.open).toBe(false);
  expect(result.noMatch).toBe(true);

  const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
  expect(result.onKeyDownIntercept(enter)).toBe(false);
  expect(enter.defaultPrevented).toBe(false);

  act(() => {
    expect(result.onKeyDownIntercept(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true);
  });
  expect(result.noMatch).toBe(false);
});
