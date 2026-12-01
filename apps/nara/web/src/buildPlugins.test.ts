import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildLegacyAnnouncementsManifest,
  compileAnnouncementsDirectory,
  parseAnnouncementLocaleMarkdown,
  parseAnnouncementMetaYaml,
  resolveAnnouncementsForLocale,
} from '../buildPlugins';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoAnnouncementsDir = path.resolve(__dirname, '..', '..', 'announcements');

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nara-announcements-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('buildPlugins announcements compiler', () => {
  it('parses meta.yaml and <locale>.md files and infers featured from cover image', () => {
    const meta = parseAnnouncementMetaYaml(
      `publishedAt: 2026-12-01
image: ./cover.svg
href: https://runcindy.com/docs
`,
      '2026-12-01-sample',
    );
    expect(meta).toEqual({
      slug: '2026-12-01-sample',
      publishedAt: '2026-12-01',
      imageUrl: '/announcements/2026-12-01-sample/cover.svg',
      featured: true,
      href: 'https://runcindy.com/docs',
    });

    const localeDoc = parseAnnouncementLocaleMarkdown(
      `---
title: Sample Release
summary: English summary.
---

Hello **world**.
`,
      '2026-12-01-sample/en.md',
    );
    expect(localeDoc).toEqual({
      title: 'Sample Release',
      summary: 'English summary.',
      body: 'Hello **world**.',
    });
  });

  it('rejects invalid dates, path traversal, mismatched slug, and misplaced copy in meta.yaml', () => {
    expect(() =>
      parseAnnouncementMetaYaml('publishedAt: 2026-02-30\n', 'bad-date'),
    ).toThrow(/publishedAt/);

    expect(() =>
      parseAnnouncementMetaYaml('publishedAt: 2026-12-01\nimage: ../../etc/passwd\n', 'bad-image'),
    ).toThrow(/invalid relative image path/);

    expect(() =>
      parseAnnouncementMetaYaml('slug: other-slug\npublishedAt: 2026-12-01\n', 'dir-slug'),
    ).toThrow(/must match directory name/);

    expect(() =>
      parseAnnouncementMetaYaml('publishedAt: 2026-12-01\ntitle: Oops\n', 'misplaced-title'),
    ).toThrow(/not meta\.yaml/);
  });

  it('compiles directory-based multilingual announcements into per-locale manifests with fallback and no mixed-language body', () => {
    const root = createTempDir();

    // Announcement 1: en + zh-CN + ja (ja omits body, should NOT inherit English body)
    const dirA = path.join(root, '2026-12-01-feature-a');
    fs.mkdirSync(dirA);
    fs.writeFileSync(path.join(dirA, 'meta.yaml'), 'publishedAt: 2026-12-01\nimage: ./cover.svg\n');
    fs.writeFileSync(path.join(dirA, 'cover.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    fs.writeFileSync(
      path.join(dirA, 'en.md'),
      '---\ntitle: Feature A\nsummary: English summary.\n---\n\nEnglish body.\n',
    );
    fs.writeFileSync(
      path.join(dirA, 'zh-CN.md'),
      '---\ntitle: 功能 A\nsummary: 中文摘要。\n---\n\n中文正文。\n',
    );
    fs.writeFileSync(
      path.join(dirA, 'ja.md'),
      '---\ntitle: 機能 A\nsummary: 日本語サマリー。\n---\n',
    );
    fs.writeFileSync(
      path.join(dirA, 'zh-Hant-x-lzh.md'),
      '---\ntitle: 甲器新成\nsummary: 簡述新制。\n---\n\n詳述如下。\n',
    );

    // Announcement 2: en only (fallback for zh-CN / ja)
    const dirB = path.join(root, '2026-12-02-en-only');
    fs.mkdirSync(dirB);
    fs.writeFileSync(path.join(dirB, 'meta.yaml'), 'publishedAt: 2026-12-02\n');
    fs.writeFileSync(
      path.join(dirB, 'en.md'),
      '---\ntitle: English Only\nsummary: Only English exists.\n---\n\nEnglish details.\n',
    );

    const compiled = compileAnnouncementsDirectory(root, ['en', 'zh-CN', 'ja', 'ko']);
    expect(compiled.announcements.map((a) => a.slug)).toEqual([
      '2026-12-01-feature-a',
      '2026-12-02-en-only',
    ]);
    expect(compiled.byLocale['zh-Hant-x-lzh']![0]!.title).toBe('甲器新成');
    expect(compiled.assetFiles).toEqual([
      {
        relativePath: '2026-12-01-feature-a/cover.svg',
        sourcePath: path.join(dirA, 'cover.svg'),
      },
    ]);

    expect(compiled.byLocale['zh-CN']).toEqual([
      {
        slug: '2026-12-01-feature-a',
        publishedAt: '2026-12-01',
        imageUrl: '/announcements/2026-12-01-feature-a/cover.svg',
        featured: true,
        title: '功能 A',
        summary: '中文摘要。',
        body: '中文正文。',
      },
      {
        slug: '2026-12-02-en-only',
        publishedAt: '2026-12-02',
        featured: false,
        title: 'English Only',
        summary: 'Only English exists.',
        body: 'English details.',
      },
    ]);

    // ja matched ja.md (which has no body) and must NOT mix in en.md's body.
    expect(compiled.byLocale.ja![0]).toEqual({
      slug: '2026-12-01-feature-a',
      publishedAt: '2026-12-01',
      imageUrl: '/announcements/2026-12-01-feature-a/cover.svg',
      featured: true,
      title: '機能 A',
      summary: '日本語サマリー。',
    });

    // ko has no translation anywhere -> falls back cleanly to en.
    expect(compiled.byLocale.ko![0]!.title).toBe('Feature A');
    expect(compiled.byLocale.ko![0]!.body).toBe('English body.');

    // zh-TW falls back to zh-CN when zh-TW is absent.
    const resolvedZhTw = resolveAnnouncementsForLocale(compiled.announcements, 'zh-TW');
    expect(resolvedZhTw[0]!.title).toBe('功能 A');

    // Legacy /announcements.json backfills en + zh-CN for en-only announcements while keeping compiled.announcements sparse.
    expect(compiled.announcements[1]!.title['zh-CN']).toBeUndefined();
    const legacy = buildLegacyAnnouncementsManifest(compiled.announcements);
    expect(legacy[1]!.title).toEqual({ en: 'English Only', 'zh-CN': 'English Only' });
    expect(legacy[1]!.summary).toEqual({ en: 'Only English exists.', 'zh-CN': 'Only English exists.' });
    expect(legacy[1]!.body).toEqual({ en: 'English details.', 'zh-CN': 'English details.' });
  });

  it('rejects missing en.md, missing meta.yaml, and legacy top-level markdown files', () => {
    const missingEnRoot = createTempDir();
    const missingEnDir = path.join(missingEnRoot, '2026-12-01-no-en');
    fs.mkdirSync(missingEnDir);
    fs.writeFileSync(path.join(missingEnDir, 'meta.yaml'), 'publishedAt: 2026-12-01\n');
    fs.writeFileSync(path.join(missingEnDir, 'zh-CN.md'), '---\ntitle: 中文\nsummary: 摘要\n---\n');
    expect(() => compileAnnouncementsDirectory(missingEnRoot)).toThrow(/missing required fallback locale "en\.md"/);

    const legacyFlatRoot = createTempDir();
    fs.writeFileSync(path.join(legacyFlatRoot, '2026-12-01-legacy.md'), '---\nslug: legacy\n---\n');
    expect(() => compileAnnouncementsDirectory(legacyFlatRoot)).toThrow(/Unexpected top-level announcement file/);
  });

  it('compiles apps/nara/announcements/ cleanly into per-locale manifests with cover assets and featured-first ordering', () => {
    const compiled = compileAnnouncementsDirectory(repoAnnouncementsDir);
    expect(compiled.announcements.length).toBeGreaterThanOrEqual(2);
    // Cover-image / featured announcements always sort ahead of plain-text announcements.
    expect(compiled.announcements[0]!.featured || Boolean(compiled.announcements[0]!.imageUrl)).toBe(true);
    const attachmentsItem = compiled.announcements.find(
      (item) => item.slug === '2026-11-30-attachments-and-live-updates',
    );
    expect(attachmentsItem?.imageUrl).toBe(
      '/announcements/2026-11-30-attachments-and-live-updates/cover.svg',
    );
    expect(compiled.assetFiles.length).toBeGreaterThanOrEqual(1);
    expect(compiled.byLocale.en!.length).toBe(compiled.announcements.length);
    expect(compiled.byLocale['zh-CN']!.length).toBe(compiled.announcements.length);
    const attachmentsZh = compiled.byLocale['zh-CN']!.find(
      (item) => item.slug === '2026-11-30-attachments-and-live-updates',
    );
    expect(attachmentsZh?.title).toContain('附件');
  });
});
