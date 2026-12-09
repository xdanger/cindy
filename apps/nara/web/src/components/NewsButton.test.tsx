// @vitest-environment jsdom
import { act, useState } from 'react';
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

import type { NaraAnnouncement } from '../announcements';
import { I18nProvider } from '../i18n';
import { NewsButton } from './NewsButton';

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function makeCard(slug: string, title: string, publishedAt = daysAgo(0)): NaraAnnouncement {
  return { slug, publishedAt, featured: false, title, summary: `${title} summary` };
}

const CARDS = [makeCard('a', 'First', daysAgo(1)), makeCard('b', 'Second', daysAgo(2)), makeCard('c', 'Third', daysAgo(3))];

function Harness({
  cards,
  initialSeen,
  onOpen,
}: {
  cards: NaraAnnouncement[];
  initialSeen: string[];
  onOpen: (card: NaraAnnouncement) => void;
}) {
  const [seen, setSeen] = useState(() => new Set(initialSeen));
  return (
    <I18nProvider>
      <NewsButton
        announcements={cards}
        seenSlugs={seen}
        placement="rail"
        onSeen={(slug) => setSeen((prev) => new Set([...prev, slug]))}
        onOpen={onOpen}
      />
    </I18nProvider>
  );
}

describe('NewsButton', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (cards: NaraAnnouncement[], initialSeen: string[] = [], onOpen = vi.fn()) => {
    act(() => {
      root.render(<Harness cards={cards} initialSeen={initialSeen} onOpen={onOpen} />);
    });
    return onOpen;
  };

  const button = () => container.querySelector<HTMLButtonElement>('[data-testid="nara-news-button"]')!;
  const panel = () => container.querySelector('[data-testid="nara-news-panel"]');
  const title = () => container.querySelector('.nara-news-card-title')?.textContent;
  const click = (el: Element) => act(() => (el as HTMLElement).click());

  it('renders nothing without announcements', () => {
    render([]);
    expect(container.innerHTML).toBe('');
  });

  it('leaves out announcements that have aged past the visibility window', () => {
    render([makeCard('old', 'Old', '2020-01-01')]);
    expect(container.innerHTML).toBe('');
  });

  it('starts closed again when announcements return after the list emptied', () => {
    render(CARDS);
    click(button());
    render([]);
    render(CARDS);

    expect(panel()).toBeNull();
  });

  it('starts collapsed with an unseen marker and opens on the first unseen card', () => {
    render(CARDS, ['a']);

    expect(panel()).toBeNull();
    expect(button().getAttribute('aria-expanded')).toBe('false');
    expect(button().getAttribute('aria-label')).toBe('What’s new (2 unread)');
    expect(container.querySelector('.nara-news-unseen-dot')).not.toBeNull();

    click(button());

    expect(panel()).not.toBeNull();
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(title()).toBe('Second');
    expect(button().getAttribute('aria-label')).toBe('What’s new (1 unread)');
  });

  it('pages through cards with the dots and arrow keys and clears the marker once all are seen', () => {
    render(CARDS, ['a']);
    click(button());

    const dots = container.querySelectorAll('.nara-news-dot');
    expect(dots).toHaveLength(3);
    click(dots[2]!);
    expect(title()).toBe('Third');
    expect(dots[2]!.getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('.nara-news-unseen-dot')).toBeNull();

    container.querySelector<HTMLElement>('.nara-news-card')!.scrollTop = 120;
    act(() => {
      panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(title()).toBe('First');
    expect(container.querySelector<HTMLElement>('.nara-news-card')!.scrollTop).toBe(0);

    act(() => {
      panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(title()).toBe('Third');

    act(() => {
      panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));
    });
    expect(title()).toBe('Third');
  });

  it('closes on Escape and on an outside press', () => {
    render(CARDS);
    click(button());
    expect(document.activeElement).toBe(container.querySelector('[data-testid="nara-news-read"]'));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button());

    click(button());
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(panel()).toBeNull();
  });

  it('hands the active card to the reader and folds the deck away', () => {
    const onOpen = render(CARDS);
    click(button());
    click(container.querySelectorAll('.nara-news-dot')[1]!);

    click(container.querySelector('[data-testid="nara-news-read"]')!);

    expect(onOpen).toHaveBeenCalledWith(CARDS[1]);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it('folds away when focus moves to another surface and leaves its Escape alone', () => {
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    const onOutsideEscape = vi.fn();
    outside.addEventListener('keydown', onOutsideEscape);
    render(CARDS);
    click(button());

    act(() => outside.focus());
    expect(panel()).toBeNull();

    act(() => {
      outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onOutsideEscape).toHaveBeenCalledTimes(1);
    outside.remove();
  });
});
