import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  compileAnnouncementsDirectory,
  parseAnnouncementMarkdown,
} from '../buildPlugins';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoAnnouncementsDir = path.resolve(__dirname, '..', '..', 'announcements');

describe('buildPlugins announcements compiler', () => {
  it('parses bilingual Markdown announcement files and infers featured from cover image', () => {
    const raw = `---
slug: 2026-11-30-sample
publishedAt: 2026-11-30
image: ./covers/sample.svg
href: https://runcindy.com/docs
title:
  en: Sample Release
  zh-CN: 示例发布
summary:
  en: English summary.
  zh-CN: 中文摘要。
---

<!-- lang: en -->
Hello **world**.

<!-- lang: zh-CN -->
你好，**世界**。
`;
    const parsed = parseAnnouncementMarkdown(raw, 'sample.md');
    expect(parsed.announcement).toEqual({
      slug: '2026-11-30-sample',
      publishedAt: '2026-11-30',
      imageUrl: '/announcements/covers/sample.svg',
      featured: true,
      href: 'https://runcindy.com/docs',
      title: { en: 'Sample Release', 'zh-CN': '示例发布' },
      summary: { en: 'English summary.', 'zh-CN': '中文摘要。' },
      body: { en: 'Hello **world**.', 'zh-CN': '你好，**世界**。' },
    });
  });

  it('rejects missing zh-CN localization, invalid dates, and path traversal in cover images', () => {
    expect(() =>
      parseAnnouncementMarkdown(
        `---
slug: bad-date
publishedAt: 2026-02-30
title:
  en: Title
  zh-CN: 标题
summary:
  en: Summary
  zh-CN: 摘要
---`,
        'bad-date.md',
      ),
    ).toThrow(/publishedAt/);

    expect(() =>
      parseAnnouncementMarkdown(
        `---
slug: bad-image
publishedAt: 2026-11-30
image: ../../etc/passwd
title:
  en: Title
  zh-CN: 标题
summary:
  en: Summary
  zh-CN: 摘要
---`,
        'bad-image.md',
      ),
    ).toThrow(/invalid relative image path/);

    expect(() =>
      parseAnnouncementMarkdown(
        `---
slug: missing-zh
publishedAt: 2026-11-30
title:
  en: English only
summary:
  en: Summary
  zh-CN: 摘要
---`,
        'missing-zh.md',
      ),
    ).toThrow(/zh-CN/);
  });

  it('compiles apps/nara/announcements/ cleanly with cover assets and featured-first ordering', () => {
    const compiled = compileAnnouncementsDirectory(repoAnnouncementsDir);
    expect(compiled.announcements.length).toBeGreaterThanOrEqual(2);
    // Cover-image announcement sorts ahead of plain-text announcements.
    expect(compiled.announcements[0]!.imageUrl).toBeTruthy();
    expect(compiled.assetFiles.length).toBeGreaterThanOrEqual(1);
  });

  it('resolves root-relative /announcements/ cover paths into bundled assetFiles', () => {
    const parsed = parseAnnouncementMarkdown(
      `---
slug: root-rel-cover
publishedAt: 2026-11-30
image: /announcements/covers/attachments-composer.svg
title:
  en: Cover
  zh-CN: 封面
summary:
  en: Summary
  zh-CN: 摘要
---`,
      'root-rel-cover.md',
      repoAnnouncementsDir,
    );
    expect(parsed.announcement.imageUrl).toBe('/announcements/covers/attachments-composer.svg');
    expect(parsed.assetFile?.relativePath).toBe('covers/attachments-composer.svg');
  });
});
