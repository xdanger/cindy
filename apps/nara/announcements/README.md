# Nara Release Announcements

One directory per announcement. Vite validates and compiles this directory into per-locale manifests (`/announcements/<locale>.json`), a full fallback manifest (`/announcements.json`), and cover assets during both `dev` and `build`.

## Directory Layout

Create `YYYY-MM-DD-short-slug/` (the directory name is the `slug`, lowercase kebab-case):

```text
2026-12-01-feature-name/
├── meta.yaml       # required: shared non-translatable metadata
├── cover.svg       # optional: cover artwork shared across all locales
├── en.md           # required: fallback locale copy
├── zh-CN.md        # optional: additional BCP-47 locale files (ja.md, zh-TW.md, ...)
```

### `meta.yaml`

```yaml
publishedAt: 2026-12-01
expiresAt: 2027-02-01   # optional YYYY-MM-DD (default visibility window: 60 days)
image: ./cover.svg      # optional: relative to this folder, or https://...
featured: true          # optional: defaults to true when image is set
href: /automations      # optional: root-relative path or https://...
```

### `<locale>.md`

```markdown
---
title: Short Localized Title
summary: Concise one-line localized summary.
---

Optional Markdown release notes in this locale.
```

- `en.md` is required and serves as the fallback locale.
- Add other `<locale>.md` files using BCP-47 tags (e.g., `zh-CN.md`, `zh-TW.md`, `ja.md`, `ko.md`). Missing locales resolve at build time by exact match → script/region family → `en`, without mixing fields across languages.

## Cover Artwork

Covers are **shared across all locales** (not localized):

- Do **not** embed informational copy, UI labels, or feature explanations in cover images; communicate through visual composition, abstract UI shapes, and iconography.
- Purely decorative or artistic lettering (e.g., a short typographic motif, symbol, or brand mark) is fine.
- Prefer lightweight SVG at `640×240` (`viewBox="0 0 640 240"`), placed inside the announcement's own directory as `cover.svg`.
- The card's close button sits over the cover's top-right corner, so keep key artwork out of that corner.

## Ordering & Visibility

1. Announcements with a cover `image` (or `featured: true`) sort ahead of plain-text announcements.
2. Within the same tier, newer `publishedAt` dates sort first; ties break by `slug` descending.
3. The News button lists up to 6 announcements and opens them only when clicked; a dot on it marks announcements the user has not seen yet. Items older than 60 days (or past `expiresAt`) are hidden.
