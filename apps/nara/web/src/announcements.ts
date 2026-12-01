/**
 * Release announcement data model, priority ordering, and localStorage persistence for Nara.
 *
 * Ordering policy:
 * 1. Featured announcements (those with a cover image or `featured: true`) sort ahead of plain-text items.
 * 2. Within the same tier, newer `publishedAt` dates sort first (front of stack).
 * 3. Deterministic tie-breaker: `slug` descending.
 *
 * Collapse memory stores the top card's `slug` (not a boolean), so the stack stays collapsed
 * until a newer or higher-priority announcement takes the front slot, at which point it
 * automatically re-expands.
 */

import { DEFAULT_LOCALE, resolveLocaleMatch, type SupportedLocale } from './i18n/locales';

export type LocalizedText = Record<string, string>;
export type AnnouncementText = string | LocalizedText;

export interface NaraAnnouncement {
  slug: string;
  publishedAt: string;
  expiresAt?: string;
  imageUrl?: string;
  featured: boolean;
  href?: string;
  title: AnnouncementText;
  summary: AnnouncementText;
  body?: AnnouncementText;
}

export interface LocalizedAnnouncementContent {
  title: string;
  summary: string;
  body: string | null;
}

export const ANNOUNCEMENTS_DISMISSED_KEY = 'nara_announcements_dismissed_v1';
export const ANNOUNCEMENTS_COLLAPSED_TOP_KEY = 'nara_announcements_collapsed_top_v1';
export const MAX_DISMISSED_ANNOUNCEMENTS = 100;
export const DEFAULT_MAX_ANNOUNCEMENT_AGE_DAYS = 60;
export const DEFAULT_MAX_VISIBLE_ANNOUNCEMENTS = 6;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_HREF_RE = /^(https?:\/\/|\/(?!\/))/i;

export function isFeaturedAnnouncement(item: Pick<NaraAnnouncement, 'featured' | 'imageUrl'>): boolean {
  return Boolean(item.featured || item.imageUrl);
}

export function parseIsoDateToUtcMs(isoDate: string): number | null {
  const match = ISO_DATE_RE.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

export function compareAnnouncements(a: NaraAnnouncement, b: NaraAnnouncement): number {
  const aFeatured = isFeaturedAnnouncement(a) ? 1 : 0;
  const bFeatured = isFeaturedAnnouncement(b) ? 1 : 0;
  if (aFeatured !== bFeatured) return bFeatured - aFeatured;
  if (a.publishedAt !== b.publishedAt) return b.publishedAt.localeCompare(a.publishedAt);
  return b.slug.localeCompare(a.slug);
}

export function sortAnnouncements(items: readonly NaraAnnouncement[]): NaraAnnouncement[] {
  return [...items].sort(compareAnnouncements);
}

export function getAnnouncementAgeDays(publishedAt: string, now = Date.now()): number {
  const publishedMs = parseIsoDateToUtcMs(publishedAt);
  if (publishedMs === null) return 0;
  const nowDate = new Date(now);
  const todayUtcMs = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  return Math.max(0, Math.round((todayUtcMs - publishedMs) / MS_PER_DAY));
}

export function filterUnreadAnnouncements(
  items: readonly NaraAnnouncement[],
  dismissedSlugs: ReadonlySet<string>,
  options?: {
    now?: number;
    maxAgeDays?: number;
    maxVisible?: number;
  },
): NaraAnnouncement[] {
  const now = options?.now ?? Date.now();
  const maxAgeDays = options?.maxAgeDays ?? DEFAULT_MAX_ANNOUNCEMENT_AGE_DAYS;
  const maxVisible = options?.maxVisible ?? DEFAULT_MAX_VISIBLE_ANNOUNCEMENTS;

  const nowDate = new Date(now);
  const todayUtcMs = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());

  const filtered = items.filter((item) => {
    if (dismissedSlugs.has(item.slug)) return false;

    if (item.expiresAt) {
      const expiresMs = parseIsoDateToUtcMs(item.expiresAt);
      if (expiresMs !== null && todayUtcMs > expiresMs) {
        return false;
      }
    }

    const publishedMs = parseIsoDateToUtcMs(item.publishedAt);
    if (publishedMs !== null && maxAgeDays > 0) {
      const ageDays = Math.round((todayUtcMs - publishedMs) / MS_PER_DAY);
      if (ageDays > maxAgeDays) return false;
    }

    return true;
  });

  return sortAnnouncements(filtered).slice(0, maxVisible);
}

function getAvailableLocales(field: AnnouncementText | undefined): string[] {
  if (!field || typeof field === 'string') return [];
  return Object.entries(field)
    .filter(([, val]) => typeof val === 'string' && val.trim().length > 0)
    .map(([key]) => key);
}

export function localizeAnnouncement(
  item: NaraAnnouncement,
  locale: SupportedLocale | string,
): LocalizedAnnouncementContent {
  const available = getAvailableLocales(item.title);
  const matchedLocale =
    available.length > 0
      ? resolveLocaleMatch(locale, available, DEFAULT_LOCALE)
      : null;

  const pickRequired = (field: AnnouncementText): string => {
    if (typeof field === 'string') return field;
    if (matchedLocale && field[matchedLocale]) return field[matchedLocale]!;
    const fallbackLocale = resolveLocaleMatch(locale, getAvailableLocales(field), DEFAULT_LOCALE);
    return (fallbackLocale ? field[fallbackLocale] : undefined) ?? field[DEFAULT_LOCALE] ?? Object.values(field)[0] ?? '';
  };

  let body: string | null = null;
  if (typeof item.body === 'string') {
    body = item.body.trim() ? item.body : null;
  } else if (item.body) {
    // Only pull body from the same matched locale as title/summary to avoid mixed-language modals.
    const bodyLocale =
      matchedLocale ?? resolveLocaleMatch(locale, getAvailableLocales(item.body), DEFAULT_LOCALE);
    const candidate = bodyLocale ? item.body[bodyLocale] : undefined;
    body = candidate && candidate.trim() ? candidate : null;
  }

  return {
    title: pickRequired(item.title),
    summary: pickRequired(item.summary),
    body,
  };
}

export function isSafeAnnouncementHref(href: string | undefined): href is string {
  return typeof href === 'string' && SAFE_HREF_RE.test(href.trim());
}

export function isAnnouncementStackCollapsed(
  topSlug: string | null | undefined,
  collapsedTopSlug: string | null | undefined,
): boolean {
  return Boolean(topSlug && collapsedTopSlug && topSlug === collapsedTopSlug);
}

export function loadDismissedAnnouncementSlugs(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): Set<string> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(ANNOUNCEMENTS_DISMISSED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0));
  } catch {
    return new Set();
  }
}

export function persistDismissedAnnouncementSlug(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  slug: string,
): Set<string> {
  const existing = [...loadDismissedAnnouncementSlugs(storage)];
  const next = [slug, ...existing.filter((item) => item !== slug)].slice(0, MAX_DISMISSED_ANNOUNCEMENTS);
  if (storage) {
    try {
      storage.setItem(ANNOUNCEMENTS_DISMISSED_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
  }
  return new Set(next);
}

export function loadCollapsedTopSlug(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(ANNOUNCEMENTS_COLLAPSED_TOP_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveCollapsedTopSlug(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined,
  slug: string | null,
): void {
  if (!storage) return;
  try {
    if (slug && slug.trim()) {
      storage.setItem(ANNOUNCEMENTS_COLLAPSED_TOP_KEY, slug.trim());
    } else {
      storage.removeItem(ANNOUNCEMENTS_COLLAPSED_TOP_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

function parseAnnouncementText(value: unknown): AnnouncementText | null {
  if (typeof value === 'string') {
    return value.trim() ? value : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const cleaned: LocalizedText = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      cleaned[key] = entry;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function parseAnnouncementRecord(raw: unknown): NaraAnnouncement | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.slug !== 'string' || !obj.slug.trim()) return null;
  if (typeof obj.publishedAt !== 'string' || parseIsoDateToUtcMs(obj.publishedAt) === null) return null;
  const title = parseAnnouncementText(obj.title);
  const summary = parseAnnouncementText(obj.summary);
  if (!title || !summary) return null;

  const imageUrl =
    typeof obj.imageUrl === 'string' && isSafeAnnouncementHref(obj.imageUrl)
      ? obj.imageUrl.trim()
      : undefined;
  const href =
    typeof obj.href === 'string' && isSafeAnnouncementHref(obj.href) ? obj.href.trim() : undefined;
  const expiresAt =
    typeof obj.expiresAt === 'string' && parseIsoDateToUtcMs(obj.expiresAt) !== null
      ? obj.expiresAt.trim()
      : undefined;
  const body = parseAnnouncementText(obj.body) ?? undefined;
  const featured = typeof obj.featured === 'boolean' ? obj.featured : Boolean(imageUrl);

  return {
    slug: obj.slug.trim(),
    publishedAt: obj.publishedAt.trim(),
    ...(expiresAt ? { expiresAt } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    featured,
    ...(href ? { href } : {}),
    title,
    summary,
    ...(body ? { body } : {}),
  };
}

export function getAnnouncementManifestUrls(locale?: string): string[] {
  const trimmed = locale?.trim();
  if (!trimmed) return ['/announcements.json'];
  const urls = [`/announcements/${encodeURIComponent(trimmed)}.json`];
  if (trimmed.toLowerCase() !== DEFAULT_LOCALE) {
    urls.push(`/announcements/${DEFAULT_LOCALE}.json`);
  }
  urls.push('/announcements.json');
  return urls;
}

function extractManifestList(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (
    data &&
    typeof data === 'object' &&
    Array.isArray((data as { announcements?: unknown }).announcements)
  ) {
    return (data as { announcements: unknown[] }).announcements;
  }
  return null;
}

export async function fetchAnnouncementsManifest(
  fetchImpl: typeof fetch = fetch,
  urlOrOptions?: string | { locale?: string; url?: string },
): Promise<NaraAnnouncement[]> {
  const candidateUrls =
    typeof urlOrOptions === 'string'
      ? [urlOrOptions]
      : urlOrOptions?.url
        ? [urlOrOptions.url]
        : getAnnouncementManifestUrls(urlOrOptions?.locale);

  for (const url of candidateUrls) {
    try {
      const res = await fetchImpl(url, {
        cache: 'no-cache',
        headers: { 'cache-control': 'no-cache' },
        credentials: 'same-origin',
      });
      if (!res.ok) continue;
      const data = (await res.json()) as unknown;
      const list = extractManifestList(data);
      if (!list) continue;

      const parsed: NaraAnnouncement[] = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const item = parseAnnouncementRecord(entry);
        if (item && !seen.has(item.slug)) {
          seen.add(item.slug);
          parsed.push(item);
        }
      }
      return sortAnnouncements(parsed);
    } catch {
      // Try next fallback manifest URL (e.g. SPA HTML fallback for unbuilt locale)
    }
  }
  return [];
}
