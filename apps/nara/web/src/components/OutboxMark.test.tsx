// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { I18nProvider } from '../i18n';
import { SidebarToggleButton } from './MobileDrawerChrome';
import { OutboxCountsContext, OutboxMark } from './OutboxMark';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => act(() => root.unmount()));

const COUNTS = new Map([
  ['lead', { waiting: 2, failed: 0 }],
  ['worker', { waiting: 0, failed: 1 }],
]);

it('marks a row with what it still has to send and lets a failure win', () => {
  const render = (ids: string[]) =>
    act(() =>
      root.render(
        <I18nProvider initialLocale="en">
          <OutboxCountsContext.Provider value={COUNTS}>
            <OutboxMark ids={ids} />
          </OutboxCountsContext.Provider>
        </I18nProvider>,
      ),
    );
  const mark = () => container.querySelector('.nara-outbox-mark');
  render(['other']);
  expect(mark()).toBeNull();
  render(['lead']);
  expect(mark()!.getAttribute('aria-label')).toBe('2 waiting to send');
  expect(mark()!.classList.contains('is-waiting')).toBe(true);
  render(['lead', 'worker']);
  expect(mark()!.getAttribute('aria-label')).toBe('1 not sent · 2 waiting to send');
  expect(mark()!.classList.contains('is-failed')).toBe(true);
});

it('tells the person on a phone about unsent messages behind the closed sidebar', () => {
  const render = (needsYouCount: number, waiting: number, failed: number) =>
    act(() =>
      root.render(
        <I18nProvider initialLocale="en">
          <SidebarToggleButton
            needsYouCount={needsYouCount}
            unsent={{ waiting, failed }}
            shortcutLabel="⌘B"
            onClick={() => undefined}
          />
        </I18nProvider>,
      ),
    );
  const dot = () => container.querySelector('.nara-sidebar-toggle-dot')?.className ?? '';
  render(0, 0, 0);
  expect(dot()).toBe('');
  render(0, 1, 0);
  expect(dot()).toContain('is-waiting');
  expect(container.querySelector('button')!.title).toContain('1 waiting to send');
  render(1, 1, 0);
  expect(dot()).toContain('is-needed');
  render(1, 1, 1);
  expect(dot()).toContain('is-failed');
});
