// @vitest-environment jsdom
// Basis: the latest worker exchanges stay in view and earlier ones fold, but an exchange whose steps
//   the reader opened must not fold away while they read it.
// Coverage gap: relayFold.test.ts decides which exchanges fold; nothing drew them.
// Minimal failing input: three exchanges with the oldest folded and its work fold opened. Before,
//   the oldest exchange left the page; it must stay drawn.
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
  item: { kind: 'user', key, text: key, sender: { kind: 'worker', role: 'a' } },
});
const work = (key: string): TranscriptRow => ({ kind: 'work', key, children: [], openTail: 0, running: false });

const row: RelayFoldRow = {
  kind: 'relay',
  key: 'relay-w1',
  turnKeys: ['relay-w1', 'relay-w2', 'relay-w3'],
  rounds: [[message('w1'), work('work-w1-0')], [message('w2')], [message('w3')]],
  openTail: 2,
  senders: [{ kind: 'worker', role: 'a' }],
  messages: 1,
};

const renderRow = (inner: TranscriptRow) => (
  <div key={inner.kind === 'work' ? inner.key : inner.item.key} data-row={inner.kind === 'work' ? inner.key : inner.item.key} />
);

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

const draw = (openWorkKeys: ReadonlySet<string>, expanded = false) =>
  act(() =>
    root.render(
      <I18nProvider>
        <RelayFold row={row} expanded={expanded} openWorkKeys={openWorkKeys} onToggle={() => {}} renderRow={renderRow} />
      </I18nProvider>,
    ),
  );

const drawn = () => [...host.querySelectorAll<HTMLElement>('[data-row]')].map((el) => el.dataset.row);

describe('RelayFold', () => {
  it('draws the latest exchanges under the line and leaves the folded one out', () => {
    draw(new Set());
    expect(host.querySelector('.nara-relay-fold-head')).not.toBeNull();
    expect(drawn()).toEqual(['w2', 'w3']);
  });

  it('keeps a folded exchange drawn while the reader has its steps open', () => {
    draw(new Set(['work-w1-0']));
    expect(drawn()).toEqual(['w1', 'work-w1-0', 'w2', 'w3']);
  });

  it('draws no line while nothing is folded', () => {
    act(() =>
      root.render(
        <I18nProvider>
          <RelayFold row={{ ...row, openTail: 3 }} expanded={false} openWorkKeys={new Set()} onToggle={() => {}} renderRow={renderRow} />
        </I18nProvider>,
      ),
    );
    expect(host.querySelector('.nara-relay-fold-head')).toBeNull();
    expect(drawn()).toEqual(['w1', 'work-w1-0', 'w2', 'w3']);
  });
});
