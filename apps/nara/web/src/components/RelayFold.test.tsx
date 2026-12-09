// @vitest-environment jsdom
// Basis: the latest worker exchanges stay in view and earlier ones fold, but an exchange the reader
//   has something open in (a group of steps, a long report) must not fold away while they read it,
//   and the line counts only the exchanges it actually hides.
// Coverage gap: relayFold.test.ts decides which exchanges fold; nothing drew them.
// Minimal failing input: two exchanges in view, a tool group opened in the older one, then a third
//   report. Before, the older exchange left the page; it must stay drawn and the line must not
//   count it.
// Tier: unit (jsdom, the real component)
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { I18nProvider } from '../i18n';
import type { RelayFoldRow } from '../relayFold';
import type { TranscriptRow } from '../turnFold';
import { RelayFold } from './RelayFold';

const message = (key: string): TranscriptRow => ({
  kind: 'item',
  index: 0,
  item: { kind: 'user', key, text: key, sender: { kind: 'worker', role: key } },
});

const runOf = (keys: string[], openTail: number): RelayFoldRow => ({
  kind: 'relay',
  key: `relay-${keys[0]}`,
  turnKeys: keys.map((key) => `relay-${key}`),
  rounds: keys.map((key) => [message(key)]),
  openTail,
});

const opened = new Set<string>();
const renderRow = (inner: TranscriptRow) => {
  const key = inner.kind === 'work' ? inner.key : inner.item.key;
  return (
    <div key={key} data-row={key}>
      <button type="button" aria-expanded={opened.has(key)} />
    </div>
  );
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  opened.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const draw = (row: RelayFoldRow, expanded = false) =>
  act(() =>
    root.render(
      <I18nProvider>
        <RelayFold row={row} expanded={expanded} onToggle={() => {}} renderRow={renderRow} />
      </I18nProvider>,
    ),
  );

const drawn = () =>
  [...host.querySelectorAll<HTMLElement>('[data-row]')]
    .filter((el) => el.closest('.nara-fold-section')?.getAttribute('data-open') !== 'false')
    .map((el) => el.dataset.row);
const line = () => host.querySelector<HTMLElement>('.nara-relay-fold-head')?.textContent ?? null;

describe('RelayFold', () => {
  it('draws no line while nothing is folded', () => {
    draw(runOf(['w1', 'w2'], 2));
    expect(line()).toBeNull();
    expect(drawn()).toEqual(['w1', 'w2']);
  });

  it('folds the oldest exchange away when a new one arrives', () => {
    draw(runOf(['w1', 'w2'], 2));
    draw(runOf(['w1', 'w2', 'w3'], 2));
    expect(line()).toContain('w1');
    expect(line()).toContain('1 update');
    expect(drawn()).toEqual(['w2', 'w3']);
  });

  it('keeps an exchange the reader has something open in, and leaves it out of the line', () => {
    draw(runOf(['w1', 'w2'], 2));
    opened.add('w1');
    draw(runOf(['w1', 'w2'], 2));
    draw(runOf(['w1', 'w2', 'w3'], 2));
    expect(drawn()).toEqual(['w1', 'w2', 'w3']);
    expect(line()).toBeNull();

    draw(runOf(['w1', 'w2', 'w3', 'w4'], 2));
    expect(drawn()).toEqual(['w1', 'w3', 'w4']);
    expect(line()).toContain('w2');
    expect(line()).not.toContain('w1');
  });

  it('waits for the next arrival, not the next update, before folding what the reader closed', () => {
    draw(runOf(['w1', 'w2'], 2));
    opened.add('w1');
    draw(runOf(['w1', 'w2'], 2));
    draw(runOf(['w1', 'w2', 'w3'], 2));
    opened.delete('w1');
    draw(runOf(['w1', 'w2', 'w3'], 2));
    draw(runOf(['w1', 'w2', 'w3'], 2));
    expect(drawn()).toEqual(['w1', 'w2', 'w3']);
  });

  it('keeps the line to close the fold while it is open, even with nothing hidden', () => {
    opened.add('w1');
    draw(runOf(['w1', 'w2', 'w3'], 2), true);
    draw({ ...runOf(['w1', 'w2', 'w3'], 2) }, true);
    expect(line()).toContain('w1');
  });

  it('looks again at the next arrival and folds what the reader closed', () => {
    draw(runOf(['w1', 'w2'], 2));
    opened.add('w1');
    draw(runOf(['w1', 'w2'], 2));
    draw(runOf(['w1', 'w2', 'w3'], 2));
    opened.delete('w1');
    draw(runOf(['w1', 'w2', 'w3'], 2));
    draw(runOf(['w1', 'w2', 'w3', 'w4'], 2));
    expect(line()).toContain('2 updates');
    expect(drawn().slice(-2)).toEqual(['w3', 'w4']);
  });
});
