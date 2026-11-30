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

import type { SupportedLocale } from './i18n';

export interface LocalizedText {
  en: string;
  'zh-CN': string;
}

export interface NaraAnnouncement {
  slug: string;
  publishedAt: string;
  expiresAt?: string;
  imageUrl?: string;
  featured: boolean;
  href?: string;
  title: LocalizedText;
  summary: LocalizedText;
  body?: LocalizedText;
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

export function localizeAnnouncement(
  item: NaraAnnouncement,
  locale: SupportedLocale,
): LocalizedAnnouncementContent {
  const pick = (text: LocalizedText): string =>
    locale === 'zh-CN' ? text['zh-CN'] || text.en : text.en || text['zh-CN'];

  return {
    title: pick(item.title),
    summary: pick(item.summary),
    body: item.body ? pick(item.body) : null,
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

function isLocalizedText(value: unknown): value is LocalizedText {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.en === 'string' && typeof obj['zh-CN'] === 'string';
}

function parseAnnouncementRecord(raw: unknown): NaraAnnouncement | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.slug !== 'string' || !obj.slug.trim()) return null;
  if (typeof obj.publishedAt !== 'string' || parseIsoDateToUtcMs(obj.publishedAt) === null) return null;
  if (!isLocalizedText(obj.title) || !isLocalizedText(obj.summary)) return null;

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
  const body = isLocalizedText(obj.body) ? obj.body : undefined;
  const featured = typeof obj.featured === 'boolean' ? obj.featured : Boolean(imageUrl);

  return {
    slug: obj.slug.trim(),
    publishedAt: obj.publishedAt.trim(),
    ...(expiresAt ? { expiresAt } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    featured,
    ...(href ? { href } : {}),
    title: obj.title,
    summary: obj.summary,
    ...(body ? { body } : {}),
  };
}

export async function fetchAnnouncementsManifest(
  fetchImpl: typeof fetch = fetch,
  url = '/announcements.json',
): Promise<NaraAnnouncement[]> {
  try {
    const res = await fetchImpl(url, {
      cache: 'no-cache',
      headers: { 'cache-control': 'no-cache' },
      credentials: 'same-origin',
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    const list =
      data && typeof data === 'object' && Array.isArray((data as { announcements?: unknown }).announcements)
        ? (data as { announcements: unknown[] }).announcements
        : Array.isArray(data)
          ? data
          : [];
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
    return [];
  }
}
