# Nara Release Announcements

One Markdown file per announcement. Vite validates and compiles this directory into `/announcements.json` during both `dev` and `build`.

## Format

Create `YYYY-MM-DD-short-slug.md` (cover images go in `covers/`):

```markdown
---
slug: 2026-11-30-feature-name
publishedAt: 2026-11-30
image: ./covers/feature-name.svg
featured: true
href: https://runcindy.com
title:
  en: Short English Title
  zh-CN: 简短中文标题
summary:
  en: Concise one-line English summary.
  zh-CN: 一句话中文摘要。
---

<!-- lang: en -->
Markdown release notes in English.

<!-- lang: zh-CN -->
中文 Markdown 更新说明。
```

## Ordering Rules

1. Announcements with a cover `image` (or `featured: true`) appear ahead of plain-text announcements.
2. Within the same tier, newer `publishedAt` dates appear first.
3. Ties break deterministically by `slug` descending.
