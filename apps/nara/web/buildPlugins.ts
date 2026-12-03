import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { Plugin } from 'vite';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, resolveLocaleMatch } from './src/i18n/locales';

export type LocalizedAnnouncementText = Record<string, string>;

export interface CompiledAnnouncement {
  slug: string;
  publishedAt: string;
  expiresAt?: string;
  imageUrl?: string;
  featured: boolean;
  href?: string;
  title: LocalizedAnnouncementText;
  summary: LocalizedAnnouncementText;
  body?: LocalizedAnnouncementText;
}

export interface ResolvedCompiledAnnouncement {
  slug: string;
  publishedAt: string;
  expiresAt?: string;
  imageUrl?: string;
  featured: boolean;
  href?: string;
  title: string;
  summary: string;
  body?: string;
}

export interface CompiledAnnouncementsBundle {
  announcements: CompiledAnnouncement[];
  /** Pre-resolved per-locale announcement lists emitted to `/announcements/<locale>.json`. */
  byLocale: Record<string, ResolvedCompiledAnnouncement[]>;
  /** Relative asset paths (e.g. `<slug>/cover.svg`) to absolute source paths on disk. */
  assetFiles: Array<{ relativePath: string; sourcePath: string }>;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_EXTERNAL_URL_RE = /^https?:\/\//i;
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

function unquoteYamlScalar(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    const inner = value.slice(1, -1);
    if (first === '"') {
      return inner
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    return inner.replace(/''/g, "'");
  }
  // Strip unquoted trailing inline comments preceded by whitespace.
  const commentIdx = value.search(/\s+#/);
  if (commentIdx >= 0) {
    value = value.slice(0, commentIdx).trim();
  }
  return value;
}

type FrontmatterMap = Record<string, string | Record<string, string>>;

function parseSimpleYaml(block: string, filename: string): FrontmatterMap {
  const result: FrontmatterMap = {};
  const lines = block.replace(/\r\n/g, '\n').split('\n');
  let activeParent: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const indentedMatch = /^[ \t]+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (indentedMatch) {
      if (!activeParent) {
        throw new Error(`${filename}: unexpected indented YAML line ${i + 1}`);
      }
      const childKey = indentedMatch[1]!;
      const childVal = unquoteYamlScalar(indentedMatch[2]!);
      const container = result[activeParent];
      if (!container || typeof container === 'string') {
        throw new Error(`${filename}: "${activeParent}" cannot hold nested key "${childKey}"`);
      }
      container[childKey] = childVal;
      continue;
    }

    const topMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!topMatch) {
      throw new Error(`${filename}: invalid YAML syntax at line ${i + 1}: ${line}`);
    }
    const key = topMatch[1]!;
    const rest = topMatch[2]!.trim();
    if (!rest || rest.startsWith('#')) {
      result[key] = {};
      activeParent = key;
    } else {
      result[key] = unquoteYamlScalar(rest);
      activeParent = null;
    }
  }

  return result;
}

function isPathWithinDirectory(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) return false;
  if (!fs.existsSync(resolvedBase) || !fs.existsSync(resolvedTarget)) return false;
  const realBase = fs.realpathSync(resolvedBase);
  const realTarget = fs.realpathSync(resolvedTarget);
  return realTarget.startsWith(realBase + path.sep);
}

function normalizeAnnouncementImageReference(
  rawImage: string,
  slug: string,
  slugDir: string | null,
  filename: string,
): { imageUrl: string; assetFile?: { relativePath: string; sourcePath: string } } {
  const value = rawImage.trim();
  if (SAFE_EXTERNAL_URL_RE.test(value)) {
    return { imageUrl: value };
  }
  const slugPrefix = `/announcements/${slug}/`;
  let relativeCandidate = value;
  if (value.startsWith(slugPrefix)) {
    relativeCandidate = value.slice(slugPrefix.length);
  } else if (value.startsWith('/')) {
    throw new Error(
      `${filename}: absolute image path must start with "${slugPrefix}" or be relative to the announcement folder`,
    );
  }
  const normalized = path.posix.normalize(relativeCandidate.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('../')) {
    throw new Error(`${filename}: invalid relative image path "${rawImage}"`);
  }
  const relativeAssetPath = `${slug}/${normalized}`;
  if (slugDir) {
    const resolvedFile = path.resolve(slugDir, normalized);
    if (!isPathWithinDirectory(slugDir, resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
      throw new Error(`${filename}: cover image not found at "${resolvedFile}"`);
    }
    return {
      imageUrl: `/announcements/${relativeAssetPath}`,
      assetFile: { relativePath: relativeAssetPath, sourcePath: resolvedFile },
    };
  }
  return { imageUrl: `/announcements/${relativeAssetPath}` };
}

export interface ParsedAnnouncementMeta {
  slug: string;
  publishedAt: string;
  expiresAt?: string;
  imageUrl?: string;
  featured: boolean;
  href?: string;
  assetFile?: { relativePath: string; sourcePath: string };
}

export function parseAnnouncementMetaYaml(
  raw: string,
  slug: string,
  slugDir: string | null = null,
  filename = `${slug}/meta.yaml`,
): ParsedAnnouncementMeta {
  if (!slug || !SLUG_RE.test(slug)) {
    throw new Error(`${filename}: invalid announcement slug "${slug}" (expected lowercase kebab-case)`);
  }

  const normalized = raw.replace(/\r\n/g, '\n').trim();
  const unwrapped = /^---\n([\s\S]*?)\n---$/.exec(normalized)?.[1] ?? normalized;
  const fm = parseSimpleYaml(unwrapped, filename);

  if (fm.title !== undefined || fm.summary !== undefined) {
    throw new Error(`${filename}: "title" and "summary" belong in "<locale>.md", not meta.yaml`);
  }

  const declaredSlug = typeof fm.slug === 'string' ? fm.slug.trim() : '';
  if (declaredSlug && declaredSlug !== slug) {
    throw new Error(`${filename}: meta.yaml slug "${declaredSlug}" must match directory name "${slug}"`);
  }

  const publishedAt = typeof fm.publishedAt === 'string' ? fm.publishedAt.trim() : '';
  if (!isValidIsoDate(publishedAt)) {
    throw new Error(`${filename}: invalid or missing "publishedAt" (expected YYYY-MM-DD)`);
  }

  const expiresAtRaw = typeof fm.expiresAt === 'string' ? fm.expiresAt.trim() : '';
  if (expiresAtRaw && !isValidIsoDate(expiresAtRaw)) {
    throw new Error(`${filename}: invalid "expiresAt" (expected YYYY-MM-DD)`);
  }

  const hrefRaw = typeof fm.href === 'string' ? fm.href.trim() : '';
  if (hrefRaw && !SAFE_EXTERNAL_URL_RE.test(hrefRaw) && !hrefRaw.startsWith('/')) {
    throw new Error(`${filename}: invalid "href" (must be http(s):// or root-relative "/")`);
  }

  const imageRaw = typeof fm.image === 'string' ? fm.image.trim() : '';
  const imageResolved = imageRaw
    ? normalizeAnnouncementImageReference(imageRaw, slug, slugDir, filename)
    : null;

  const featuredRaw = typeof fm.featured === 'string' ? fm.featured.trim().toLowerCase() : '';
  if (featuredRaw && featuredRaw !== 'true' && featuredRaw !== 'false') {
    throw new Error(`${filename}: invalid "featured" value "${fm.featured}" (expected true or false)`);
  }
  const featured =
    featuredRaw === 'true' ? true : featuredRaw === 'false' ? false : Boolean(imageResolved?.imageUrl);

  return {
    slug,
    publishedAt,
    ...(expiresAtRaw ? { expiresAt: expiresAtRaw } : {}),
    ...(imageResolved ? { imageUrl: imageResolved.imageUrl } : {}),
    featured,
    ...(hrefRaw ? { href: hrefRaw } : {}),
    ...(imageResolved?.assetFile ? { assetFile: imageResolved.assetFile } : {}),
  };
}

export interface ParsedLocaleMarkdown {
  title: string;
  summary: string;
  body?: string;
}

export function parseAnnouncementLocaleMarkdown(
  raw: string,
  filename: string,
): ParsedLocaleMarkdown {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    throw new Error(`${filename}: missing YAML frontmatter delimited by "---"`);
  }

  const fm = parseSimpleYaml(match[1]!, filename);
  const title = typeof fm.title === 'string' ? fm.title.trim() : '';
  if (!title) {
    throw new Error(`${filename}: frontmatter requires a non-empty string "title"`);
  }
  const summary = typeof fm.summary === 'string' ? fm.summary.trim() : '';
  if (!summary) {
    throw new Error(`${filename}: frontmatter requires a non-empty string "summary"`);
  }

  const body = (match[2] ?? '').trim();
  return {
    title,
    summary,
    ...(body ? { body } : {}),
  };
}

export function compareCompiledAnnouncements(a: CompiledAnnouncement, b: CompiledAnnouncement): number {
  const aPriority = a.featured || Boolean(a.imageUrl) ? 1 : 0;
  const bPriority = b.featured || Boolean(b.imageUrl) ? 1 : 0;
  if (aPriority !== bPriority) return bPriority - aPriority;
  if (a.publishedAt !== b.publishedAt) return b.publishedAt.localeCompare(a.publishedAt);
  return b.slug.localeCompare(a.slug);
}

export function buildLegacyAnnouncementsManifest(
  announcements: readonly CompiledAnnouncement[],
): CompiledAnnouncement[] {
  const legacyRequiredLocales = ['en', 'zh-CN'] as const;
  return announcements.map((item) => {
    const available = Object.keys(item.title);
    const title: LocalizedAnnouncementText = { ...item.title };
    const summary: LocalizedAnnouncementText = { ...item.summary };
    const body: LocalizedAnnouncementText | undefined = item.body ? { ...item.body } : undefined;
    for (const loc of legacyRequiredLocales) {
      const matched = resolveLocaleMatch(loc, available, DEFAULT_LOCALE) ?? DEFAULT_LOCALE;
      if (!title[loc]) {
        title[loc] = item.title[matched] ?? item.title[DEFAULT_LOCALE] ?? '';
      }
      if (!summary[loc]) {
        summary[loc] = item.summary[matched] ?? item.summary[DEFAULT_LOCALE] ?? '';
      }
      if (body && body[loc] === undefined) {
        body[loc] = item.body?.[matched] ?? '';
      }
    }
    return {
      ...item,
      title,
      summary,
      ...(body ? { body } : {}),
    };
  });
}

export function resolveAnnouncementsForLocale(
  announcements: readonly CompiledAnnouncement[],
  locale: string,
): ResolvedCompiledAnnouncement[] {
  return announcements.map((item) => {
    const availableLocales = Object.keys(item.title);
    const matched = resolveLocaleMatch(locale, availableLocales, DEFAULT_LOCALE) ?? DEFAULT_LOCALE;
    const title = item.title[matched] ?? item.title[DEFAULT_LOCALE] ?? Object.values(item.title)[0] ?? '';
    const summary =
      item.summary[matched] ?? item.summary[DEFAULT_LOCALE] ?? Object.values(item.summary)[0] ?? '';
    const body = item.body?.[matched];
    return {
      slug: item.slug,
      publishedAt: item.publishedAt,
      ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
      ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
      featured: item.featured,
      ...(item.href ? { href: item.href } : {}),
      title,
      summary,
      ...(body ? { body } : {}),
    };
  });
}

export function compileAnnouncementsDirectory(
  announcementsDir: string,
  targetLocales: readonly string[] = SUPPORTED_LOCALES,
): CompiledAnnouncementsBundle {
  if (!fs.existsSync(announcementsDir)) {
    const byLocale: Record<string, ResolvedCompiledAnnouncement[]> = {};
    for (const locale of targetLocales) {
      byLocale[locale] = [];
    }
    return { announcements: [], byLocale, assetFiles: [] };
  }

  const rootEntries = fs
    .readdirSync(announcementsDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  const announcements: CompiledAnnouncement[] = [];
  const assetMap = new Map<string, string>();
  const discoveredLocales = new Set<string>(targetLocales);

  for (const entry of rootEntries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;

    if (entry.isFile()) {
      if (entry.name.toLowerCase() === 'readme.md') continue;
      if (entry.name.endsWith('.md')) {
        throw new Error(
          `Unexpected top-level announcement file "${entry.name}": place each announcement in its own "<slug>/" directory with "meta.yaml" and "en.md"`,
        );
      }
      continue;
    }

    if (!entry.isDirectory()) continue;

    const slug = entry.name;
    if (!SLUG_RE.test(slug)) {
      throw new Error(`Invalid announcement directory "${slug}" (expected lowercase kebab-case)`);
    }

    const slugDir = path.join(announcementsDir, slug);
    const metaPath = path.join(slugDir, 'meta.yaml');
    if (!fs.existsSync(metaPath) || !fs.statSync(metaPath).isFile()) {
      throw new Error(`${slug}: missing required "meta.yaml"`);
    }

    const meta = parseAnnouncementMetaYaml(
      fs.readFileSync(metaPath, 'utf8'),
      slug,
      slugDir,
      `${slug}/meta.yaml`,
    );

    const localeEntries = fs
      .readdirSync(slugDir, { withFileTypes: true })
      .filter(
        (child) =>
          child.isFile() &&
          child.name.endsWith('.md') &&
          child.name.toLowerCase() !== 'readme.md' &&
          !child.name.startsWith('_'),
      )
      .sort((a, b) => a.name.localeCompare(b.name));

    const titleMap: LocalizedAnnouncementText = {};
    const summaryMap: LocalizedAnnouncementText = {};
    const bodyMap: LocalizedAnnouncementText = {};
    const seenLowerLocales = new Set<string>();

    for (const localeEntry of localeEntries) {
      const locale = localeEntry.name.slice(0, -'.md'.length);
      if (!LOCALE_TAG_RE.test(locale)) {
        throw new Error(
          `${slug}/${localeEntry.name}: invalid locale filename (expected BCP-47 tag like "en.md" or "zh-CN.md")`,
        );
      }
      const lower = locale.toLowerCase();
      if (seenLowerLocales.has(lower)) {
        throw new Error(`${slug}: duplicate locale file for "${locale}"`);
      }
      seenLowerLocales.add(lower);

      const parsedLocale = parseAnnouncementLocaleMarkdown(
        fs.readFileSync(path.join(slugDir, localeEntry.name), 'utf8'),
        `${slug}/${localeEntry.name}`,
      );
      titleMap[locale] = parsedLocale.title;
      summaryMap[locale] = parsedLocale.summary;
      if (parsedLocale.body) {
        bodyMap[locale] = parsedLocale.body;
      }
      discoveredLocales.add(locale);
    }

    if (!titleMap[DEFAULT_LOCALE]) {
      throw new Error(`${slug}: missing required fallback locale "${DEFAULT_LOCALE}.md"`);
    }

    announcements.push({
      slug: meta.slug,
      publishedAt: meta.publishedAt,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
      featured: meta.featured,
      ...(meta.href ? { href: meta.href } : {}),
      title: titleMap,
      summary: summaryMap,
      ...(Object.keys(bodyMap).length > 0 ? { body: bodyMap } : {}),
    });

    if (meta.assetFile) {
      assetMap.set(meta.assetFile.relativePath, meta.assetFile.sourcePath);
    }
  }

  announcements.sort(compareCompiledAnnouncements);

  const byLocale: Record<string, ResolvedCompiledAnnouncement[]> = {};
  for (const locale of discoveredLocales) {
    byLocale[locale] = resolveAnnouncementsForLocale(announcements, locale);
  }

  const assetFiles = [...assetMap.entries()].map(([relativePath, sourcePath]) => ({
    relativePath,
    sourcePath,
  }));

  return { announcements, byLocale, assetFiles };
}

export function resolveNaraBuildVersion(mode: string, cwd: string): string {
  const override = process.env.NARA_BUILD_VERSION?.trim();
  if (override) return override;
  if (mode === 'development') return 'dev';
  const stamp = String(Date.now());
  try {
    const sha = execSync('git rev-parse --short=10 HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (sha) return `${sha}-${stamp}`;
  } catch {
    // Fallback to timestamp when git metadata is unavailable.
  }
  return stamp;
}

export function naraReleaseArtifactsPlugin(options: {
  announcementsDir: string;
  outDir: string;
  buildVersion: string;
  locales?: readonly string[];
  writeVersionJson?: boolean;
}): Plugin {
  const {
    announcementsDir,
    outDir,
    buildVersion,
    locales = SUPPORTED_LOCALES,
    writeVersionJson = true,
  } = options;

  return {
    name: 'nara-release-artifacts',
    configureServer(server) {
      if (fs.existsSync(announcementsDir)) {
        server.watcher.add(announcementsDir);
        const triggerReload = (changedPath: string) => {
          if (path.resolve(changedPath).startsWith(path.resolve(announcementsDir))) {
            server.ws.send({ type: 'full-reload' });
          }
        };
        server.watcher.on('add', triggerReload);
        server.watcher.on('change', triggerReload);
        server.watcher.on('unlink', triggerReload);
      }

      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0] ?? '';

        if (reqPath === '/version.json') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
          res.end(JSON.stringify({ version: buildVersion, builtAt: new Date().toISOString() }));
          return;
        }

        if (reqPath === '/announcements.json') {
          try {
            const compiled = compileAnnouncementsDirectory(announcementsDir, locales);
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.setHeader('cache-control', 'no-cache, must-revalidate');
            res.end(JSON.stringify({ announcements: buildLegacyAnnouncementsManifest(compiled.announcements) }));
          } catch (error) {
            res.statusCode = 500;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          }
          return;
        }

        const localeManifestMatch = /^\/announcements\/([A-Za-z0-9-]+)\.json$/.exec(reqPath);
        if (localeManifestMatch) {
          const requestedLocale = localeManifestMatch[1]!;
          if (!LOCALE_TAG_RE.test(requestedLocale)) {
            res.statusCode = 404;
            res.end();
            return;
          }
          try {
            const compiled = compileAnnouncementsDirectory(announcementsDir, locales);
            const resolved =
              compiled.byLocale[requestedLocale] ??
              resolveAnnouncementsForLocale(compiled.announcements, requestedLocale);
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.setHeader('cache-control', 'no-cache, must-revalidate');
            res.end(JSON.stringify({ announcements: resolved }));
          } catch (error) {
            res.statusCode = 500;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          }
          return;
        }

        if (reqPath.startsWith('/announcements/')) {
          const rel = decodeURIComponent(reqPath.slice('/announcements/'.length));
          const resolvedFile = path.resolve(announcementsDir, rel);
          if (
            isPathWithinDirectory(announcementsDir, resolvedFile) &&
            fs.statSync(resolvedFile).isFile()
          ) {
            const ext = path.extname(resolvedFile).toLowerCase();
            res.statusCode = 200;
            res.setHeader('content-type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
            res.setHeader('cache-control', 'no-cache');
            res.end(fs.readFileSync(resolvedFile));
            return;
          }
        }

        next();
      });
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;

      // 1. Emit /version.json (unless orchestrated by build-web.mjs with runtimeVersion + ui manifest)
      if (writeVersionJson) {
        const versionPayload = {
          version: buildVersion,
          builtAt: new Date().toISOString(),
        };
        fs.writeFileSync(path.join(outDir, 'version.json'), JSON.stringify(versionPayload, null, 2) + '\n', 'utf8');
      }

      // 2. Compile and emit /announcements.json (legacy compat), /announcements/<locale>.json, and cover assets
      const compiled = compileAnnouncementsDirectory(announcementsDir, locales);
      fs.writeFileSync(
        path.join(outDir, 'announcements.json'),
        JSON.stringify({ announcements: buildLegacyAnnouncementsManifest(compiled.announcements) }, null, 2) + '\n',
        'utf8',
      );
      const announcementsOutDir = path.join(outDir, 'announcements');
      fs.mkdirSync(announcementsOutDir, { recursive: true });
      for (const [locale, resolved] of Object.entries(compiled.byLocale)) {
        fs.writeFileSync(
          path.join(announcementsOutDir, `${locale}.json`),
          JSON.stringify({ announcements: resolved }, null, 2) + '\n',
          'utf8',
        );
      }
      for (const asset of compiled.assetFiles) {
        const dest = path.join(announcementsOutDir, asset.relativePath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(asset.sourcePath, dest);
      }
    },
  };
}
