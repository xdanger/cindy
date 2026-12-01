import { describe, expect, it, vi } from 'vitest';
import {
  MAX_DISMISSED_ANNOUNCEMENTS,
  fetchAnnouncementsManifest,
  filterUnreadAnnouncements,
  isAnnouncementStackCollapsed,
  loadDismissedAnnouncementSlugs,
  localizeAnnouncement,
  persistDismissedAnnouncementSlug,
  sortAnnouncements,
  type NaraAnnouncement,
} from './announcements';

function makeAnnouncement(overrides: Partial<NaraAnnouncement> & { slug: string; publishedAt: string }): NaraAnnouncement {
  return {
    featured: Boolean(overrides.imageUrl),
    title: { en: overrides.slug, 'zh-CN': overrides.slug },
    summary: { en: 'summary', 'zh-CN': '摘要' },
    ...overrides,
  };
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('announcements', () => {
  it('prioritizes announcements with cover images ahead of newer plain-text announcements, then sorts newest-first', () => {
    const items: NaraAnnouncement[] = [
      makeAnnouncement({ slug: 'plain-newest', publishedAt: '2026-11-30' }),
      makeAnnouncement({ slug: 'cover-older', publishedAt: '2026-11-20', imageUrl: '/announcements/cover-older/cover.svg' }),
      makeAnnouncement({ slug: 'plain-older', publishedAt: '2026-11-25' }),
      makeAnnouncement({ slug: 'cover-newer', publishedAt: '2026-11-28', imageUrl: '/announcements/cover-newer/cover.svg' }),
      makeAnnouncement({ slug: 'featured-text', publishedAt: '2026-11-26', featured: true }),
    ];

    const sorted = sortAnnouncements(items);
    expect(sorted.map((item) => item.slug)).toEqual([
      'cover-newer',
      'featured-text',
      'cover-older',
      'plain-newest',
      'plain-older',
    ]);
  });

  it('filters out dismissed, expired, and stale announcements while capping stack length', () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0); // 2026-11-30
    const items: NaraAnnouncement[] = [
      makeAnnouncement({ slug: 'active-cover', publishedAt: '2026-11-28', imageUrl: '/announcements/active-cover/cover.svg' }),
      makeAnnouncement({ slug: 'dismissed-item', publishedAt: '2026-11-29' }),
      makeAnnouncement({ slug: 'expired-item', publishedAt: '2026-11-25', expiresAt: '2026-11-29' }),
      makeAnnouncement({ slug: 'too-old', publishedAt: '2026-08-01' }),
      makeAnnouncement({ slug: 'active-plain-1', publishedAt: '2026-11-27' }),
      makeAnnouncement({ slug: 'active-plain-2', publishedAt: '2026-11-26' }),
    ];

    const unread = filterUnreadAnnouncements(items, new Set(['dismissed-item']), {
      now,
      maxAgeDays: 60,
      maxVisible: 2,
    });
    expect(unread.map((i) => i.slug)).toEqual(['active-cover', 'active-plain-1']);
  });

  it('localizes both flat per-locale strings and multi-locale maps without mixing languages', () => {
    const flatItem: NaraAnnouncement = {
      slug: 'flat',
      publishedAt: '2026-12-01',
      featured: false,
      title: 'Flat Title',
      summary: 'Flat Summary',
      body: 'Flat Body',
    };
    expect(localizeAnnouncement(flatItem, 'zh-CN')).toEqual({
      title: 'Flat Title',
      summary: 'Flat Summary',
      body: 'Flat Body',
    });

    const mapItem: NaraAnnouncement = {
      slug: 'multi',
      publishedAt: '2026-12-01',
      featured: false,
      title: { en: 'English Title', 'zh-CN': '中文标题', ja: '日本語タイトル' },
      summary: { en: 'English Summary', 'zh-CN': '中文摘要', ja: '日本語サマリー' },
      body: { en: 'English Body', 'zh-CN': '中文正文' },
    };
    expect(localizeAnnouncement(mapItem, 'zh-TW')).toEqual({
      title: '中文标题',
      summary: '中文摘要',
      body: '中文正文',
    });
    // ja matched ja title/summary and intentionally has no body -> must stay null, not fall back to English body.
    expect(localizeAnnouncement(mapItem, 'ja')).toEqual({
      title: '日本語タイトル',
      summary: '日本語サマリー',
      body: null,
    });
    // Unsupported locale falls back completely to en.
    expect(localizeAnnouncement(mapItem, 'de')).toEqual({
      title: 'English Title',
      summary: 'English Summary',
      body: 'English Body',
    });
  });

  it('auto-re-expands a collapsed stack when a newer or higher-priority announcement takes the front slot', () => {
    expect(isAnnouncementStackCollapsed('post-a', 'post-a')).toBe(true);
    expect(isAnnouncementStackCollapsed('post-b', 'post-a')).toBe(false);
    expect(isAnnouncementStackCollapsed(null, 'post-a')).toBe(false);
  });

  it('persists dismissed slugs as a bounded deduplicated ring buffer', () => {
    const storage = createMemoryStorage();
    for (let i = 0; i < MAX_DISMISSED_ANNOUNCEMENTS + 15; i += 1) {
      persistDismissedAnnouncementSlug(storage, `slug-${i}`);
    }
    const loaded = loadDismissedAnnouncementSlugs(storage);
    expect(loaded.size).toBe(MAX_DISMISSED_ANNOUNCEMENTS);
    expect(loaded.has(`slug-${MAX_DISMISSED_ANNOUNCEMENTS + 14}`)).toBe(true);
    expect(loaded.has('slug-0')).toBe(false);
  });

  it('sanitizes unsafe URLs and skips malformed records when loading announcements.json', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          announcements: [
            {
              slug: 'valid-post',
              publishedAt: '2026-11-30',
              imageUrl: 'javascript:alert(1)',
              href: 'javascript:alert(2)',
              featured: false,
              title: { en: 'Valid', 'zh-CN': '有效' },
              summary: { en: 'Desc', 'zh-CN': '描述' },
            },
            {
              slug: 'bad-date',
              publishedAt: '2026-02-31',
              title: { en: 'Bad', 'zh-CN': '错' },
              summary: { en: 'Bad', 'zh-CN': '错' },
            },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const loaded = await fetchAnnouncementsManifest(fetchMock);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.slug).toBe('valid-post');
    expect(loaded[0]!.imageUrl).toBeUndefined();
    expect(loaded[0]!.href).toBeUndefined();
  });

  it('fetches per-locale manifest and falls back past SPA HTML or 404 to en.json', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === '/announcements/ja.json') {
        // Simulate Cloudflare SPA fallback returning index.html for an unbuilt locale
        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url === '/announcements/en.json') {
        return new Response(
          JSON.stringify({
            announcements: [
              {
                slug: 'en-fallback',
                publishedAt: '2026-12-01',
                featured: false,
                title: 'English Fallback',
                summary: 'Fallback summary',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const loaded = await fetchAnnouncementsManifest(fetchMock, { locale: 'ja' });
    expect(requestedUrls).toEqual(['/announcements/ja.json', '/announcements/en.json']);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.title).toBe('English Fallback');
  });
});
