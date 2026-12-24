// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  BotGroupMessageView,
  BotGroupThreadPreviewReply,
} from '@cindy/maker-shared/botGroupChat';
import { I18nProvider } from '../../i18n';
import { BotGroupThreadPreview } from './BotGroupThreadPreview';

let container: HTMLDivElement;
let root: Root;
let cutText: string | null;

const reply = (extra: Partial<BotGroupThreadPreviewReply> = {}): BotGroupThreadPreviewReply => ({
  id: 'r',
  authorKind: 'user',
  authorBotId: null,
  authorName: 'Maya Lin',
  text: 'first line\nsecond line',
  attachments: [],
  createdAt: 1_000,
  ...extra,
});
const render = (value: BotGroupThreadPreviewReply) =>
  act(() => {
    root.render(
      <I18nProvider>
        <BotGroupThreadPreview
          message={{ id: 'm', replyCount: 1, threadPreview: { replies: [value] } } as BotGroupMessageView}
          members={[]}
          executorId={null}
          hostOnline
        />
      </I18nProvider>,
    );
  });
const row = () => container.querySelector<HTMLElement>('.nara-bg-thread-reply')!;
const body = () => row().querySelector<HTMLElement>('.nara-bg-thread-body')!;
const toggle = () => row().querySelector<HTMLButtonElement>('button');
const isOpen = () => toggle()?.getAttribute('aria-expanded') === 'true';
const click = (el: Element) =>
  act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  cutText = null;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return cutText !== null && this.textContent === cutText ? 200 : 100;
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it('offers no control for a reply that fits', () => {
  render(reply());
  expect(toggle()).toBeNull();
  click(row());
  expect(row().classList.contains('is-expanded')).toBe(false);
});

it('opens a cut reply from its button or row and keeps its line breaks', () => {
  cutText = 'first line\nsecond line';
  render(reply());
  expect(isOpen()).toBe(false);
  expect(toggle()!.getAttribute('aria-controls')).toBe(body().id);
  click(toggle()!);
  expect(isOpen()).toBe(true);
  expect(body().textContent).toBe(cutText);
  click(toggle()!);
  expect(isOpen()).toBe(false);
  click(body());
  expect(isOpen()).toBe(true);
  click(row().querySelector('time')!);
  expect(isOpen()).toBe(false);
});

it('stays open while its text is clicked or selected', () => {
  cutText = 'first line\nsecond line';
  render(reply());
  click(toggle()!);
  click(body().firstElementChild!);
  expect(isOpen()).toBe(true);
  window.getSelection()!.selectAllChildren(body());
  click(row());
  expect(isOpen()).toBe(true);
  window.getSelection()!.removeAllRanges();
  click(row());
  expect(isOpen()).toBe(false);
});

it('lists every attachment name when open', () => {
  const attachments: BotGroupThreadPreviewReply['attachments'] = [
    { name: 'a.jpg', category: 'image' },
    { name: 'b.pdf', category: 'pdf' },
  ];
  render(reply({ text: '', attachments }));
  expect(body().textContent).toBe('a.jpg+1');
  click(toggle()!);
  expect(body().textContent).toBe('a.jpgb.pdf');
  render(reply({ id: 'with-text', text: 'see files', attachments }));
  expect(body().textContent).toBe('see files+2');
  click(toggle()!);
  expect(body().textContent).toBe('see filesa.jpgb.pdf');
});

it.each([
  ['a'.repeat(280), `${'a'.repeat(280)}…`],
  ['a'.repeat(279), `${'a'.repeat(279)}…`],
  ['a'.repeat(200), 'a'.repeat(200)],
])('marks only text the Host cut off', (text, shown) => {
  render(reply({ text }));
  expect(body().textContent).toBe(shown);
});

it('keeps plain bot replies intact without running cindy-ui fence reconstruction', () => {
  render(
    reply({
      id: 'bot-json',
      authorKind: 'bot',
      text: 'JSON {"a":1} {"b":2} and **bold** about cindy-ui',
    }),
  );
  expect(body().textContent).toBe('JSON {"a":1} {"b":2} and bold about cindy-ui');

  render(
    reply({
      id: 'bot-unclosed-fence',
      authorKind: 'bot',
      text: '```ts\nconst x = 1;',
    }),
  );
  expect(body().textContent).toBe('```ts\nconst x = 1;');

  render(
    reply({
      id: 'bot-brace-fence',
      authorKind: 'bot',
      text: 'Result {} ```unclosed',
    }),
  );
  expect(body().textContent).toBe('Result {} ```unclosed');

  render(
    reply({
      id: 'bot-code-operators',
      authorKind: 'bot',
      text: 'Use `2 ** 3` and `4 ** 5` and **bold**',
    }),
  );
  expect(body().textContent).toBe('Use 2 ** 3 and 4 ** 5 and bold');
});
