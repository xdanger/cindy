// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { buildTranscriptItems, type TranscriptItem } from '../transcriptModel';
import type { RawMessage } from '../types';
import type { WorkFoldRow } from '../turnFold';
import { TranscriptItemRow } from './thread/TranscriptItemRow';
import { TurnFold } from './TurnFold';

vi.mock('./desktopMedia/ToolMediaStrip', () => ({
  ToolMediaStrip: ({ media }: { media: readonly { url: string }[] }) => (
    <div className="strip">{media.map((item) => item.url.slice(22, 23)).join('')}</div>
  ),
}));

type Activity = Extract<TranscriptItem, { kind: 'activity' }>;

const url = (letter: string) => `cindy-media://blobs/${letter.repeat(64)}.png`;
const use = (id: string): RawMessage => ({
  id: `use-${id}`,
  role: 'tool_use',
  toolUseId: id,
  content: { toolName: 'Bash', input: { command: `plot ${id}` } },
});
const result = (id: string, letters = ''): RawMessage => ({
  id: `result-${id}`,
  role: 'tool_result',
  toolUseId: id,
  content: letters
    ? withToolProcessMedia('saved', [...letters].map((letter) => ({ kind: 'image' as const, url: url(letter) })))
    : 'saved',
});
const activityOf = (rows: RawMessage[]) =>
  buildTranscriptItems(rows).find((item): item is Activity => item.kind === 'activity')!;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(() => root.render(<I18nProvider>{node}</I18nProvider>));
const rowOf = (item: TranscriptItem, extra: Record<string, unknown> = {}) => (
  <TranscriptItemRow
    {...({ item, executorId: 'dev', executorOnline: true, visible: true, onPreviewImage: () => {}, ...extra } as any)}
  />
);
const toggle = async () =>
  act(async () => {
    container
      .querySelector<HTMLButtonElement>('.nara-activity-group:not(.nara-fold) > .nara-activity-header')!
      .click();
    await Promise.resolve();
  });
const strips = () =>
  [...container.querySelectorAll('.strip')].map((strip) => [
    strip.closest('[data-step-id]')?.querySelector('.nara-activity-row')?.textContent?.match(/plot (\w+)/)?.[1] ?? null,
    strip.textContent,
  ]);

describe('images under the command that made them', () => {
  it('moves them under their steps when opened and back into one strip when closed', async () => {
    render(rowOf(activityOf([use('one'), use('two'), result('two', 'b'), result('one', 'a')])));
    expect(strips()).toEqual([[null, 'ab']]);
    await toggle();
    expect(strips()).toEqual([
      ['one', 'a'],
      ['two', 'b'],
    ]);
    await toggle();
    expect(strips()).toEqual([[null, 'ab']]);
  });

  it('shows an image that arrives late while the group is open', async () => {
    const rows = [use('one'), use('two'), result('two', 'b')];
    render(rowOf(activityOf([...rows, result('one')])));
    await toggle();
    expect(strips()).toEqual([['two', 'b']]);
    render(rowOf(activityOf([...rows, result('one', 'a')])));
    expect(strips()).toEqual([
      ['one', 'a'],
      ['two', 'b'],
    ]);
  });

  it('keeps the strip of a turn fold free of images shown under an open step', async () => {
    const item = activityOf([use('one'), use('two'), result('one', 'a'), result('two', 'b')]);
    const row = { kind: 'work', key: 'work', children: [{ item }], running: false, openTail: 0 } as unknown as WorkFoldRow;
    const fold = (expanded: boolean) => (
      <TurnFold
        row={row}
        expanded={expanded}
        onToggle={() => {}}
        visible
        renderChild={(child) => rowOf(child.item, { inFold: true })}
        renderMedia={(media, scope) => (
          <div key={scope} className="strip">{media.map((entry) => entry.url.slice(22, 23)).join('')}</div>
        )}
      />
    );
    render(fold(true));
    expect(strips()).toEqual([[null, 'ab']]);
    await toggle();
    expect(strips()).toEqual([
      ['one', 'a'],
      ['two', 'b'],
    ]);
    render(fold(false));
    expect(strips().at(-1)).toEqual([null, 'ab']);
  });

  it('leaves out loaded images that the separate reply already shows', async () => {
    const work: RawMessage = {
      id: 'work',
      role: 'nara_history_work',
      content: {
        kind: 'history_work',
        key: 'w1',
        summary: {
          key: 'w1',
          firstMessageId: 'use-one',
          lastMessageId: 'result-two',
          startedAtMs: 1,
          endedAtMs: 2,
          isStreaming: false,
          messageCount: 4,
          toolCount: 2,
          revision: 'r1',
        },
      },
    };
    const onLoadWorkDetails = vi.fn(async () => ({
      messages: [use('one'), use('two'), result('two', 'bc'), result('one', 'a')],
      complete: true,
      nextCursor: null,
    }));
    const withReply = (text: string) =>
      activityOf([
        { id: 'u', role: 'user', content: 'Plot' },
        work,
        { id: 'a', role: 'assistant', content: text },
      ]);
    render(rowOf(withReply('Done.'), { onLoadWorkDetails }));
    await toggle();
    expect(strips()).toEqual([
      ['one', 'a'],
      ['two', 'bc'],
    ]);
    render(rowOf(withReply(`![chart](${url('b')})`), { onLoadWorkDetails }));
    expect(strips()).toEqual([
      ['one', 'a'],
      ['two', 'c'],
    ]);
    expect(onLoadWorkDetails).toHaveBeenCalledTimes(1);
  });
});
