import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { Plugin } from 'vite';

export interface LocalizedAnnouncementText {
  en: string;
  'zh-CN': string;
}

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

export interface CompiledAnnouncementsBundle {
  announcements: CompiledAnnouncement[];
  /** Relative asset paths (e.g. `covers/foo.svg`) to absolute source paths on disk. */
  assetFiles: Array<{ relativePath: string; sourcePath: string }>;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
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

function parseSimpleFrontmatter(block: string, filename: string): FrontmatterMap {
  const result: FrontmatterMap = {};
  const lines = block.replace(/\r\n/g, '\n').split('\n');
  let activeParent: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const indentedMatch = /^[ \t]+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (indentedMatch) {
      if (!activeParent) {
        throw new Error(`${filename}: unexpected indented frontmatter line ${i + 1}`);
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
      throw new Error(`${filename}: invalid frontmatter syntax at line ${i + 1}: ${line}`);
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

function parseLocalizedBody(markdownBody: string): LocalizedAnnouncementText | undefined {
  const trimmed = markdownBody.trim();
  if (!trimmed) return undefined;

  const markerRe = /^<!--\s*lang:\s*(en|zh-CN)\s*-->$/gm;
  const matches = [...trimmed.matchAll(markerRe)];
  if (matches.length === 0) {
    return { en: trimmed, 'zh-CN': trimmed };
  }

  const sections: Partial<LocalizedAnnouncementText> = {};
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const lang = cur[1] as 'en' | 'zh-CN';
    const contentStart = (cur.index ?? 0) + cur[0].length;
    const contentEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? trimmed.length) : trimmed.length;
    const content = trimmed.slice(contentStart, contentEnd).trim();
    if (content) {
      sections[lang] = content;
    }
  }

  if (!sections.en && !sections['zh-CN']) return undefined;
  return {
    en: sections.en ?? sections['zh-CN']!,
    'zh-CN': sections['zh-CN'] ?? sections.en!,
  };
}

function requireLocalizedField(
  fm: FrontmatterMap,
  field: 'title' | 'summary',
  filename: string,
): LocalizedAnnouncementText {
  const raw = fm[field];
  if (!raw || typeof raw === 'string') {
    throw new Error(`${filename}: frontmatter "${field}" must define "en" and "zh-CN"`);
  }
  const en = raw.en?.trim() ?? '';
  const zhCN = raw['zh-CN']?.trim() ?? '';
  if (!en || !zhCN) {
    throw new Error(`${filename}: frontmatter "${field}" requires both non-empty "en" and "zh-CN"`);
  }
  return { en, 'zh-CN': zhCN };
}

function normalizeImageReference(
  rawImage: string,
  announcementsDir: string | null,
  filename: string,
): { imageUrl: string; assetFile?: { relativePath: string; sourcePath: string } } {
  const value = rawImage.trim();
  if (SAFE_EXTERNAL_URL_RE.test(value)) {
    return { imageUrl: value };
  }
  let relativeCandidate = value;
  if (value.startsWith('/announcements/')) {
    relativeCandidate = value.slice('/announcements/'.length);
  } else if (value.startsWith('/')) {
    throw new Error(`${filename}: absolute image path must start with "/announcements/" or be relative`);
  }
  const normalized = path.posix.normalize(relativeCandidate.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('../')) {
    throw new Error(`${filename}: invalid relative image path "${rawImage}"`);
  }
  if (announcementsDir) {
    const resolvedBase = path.resolve(announcementsDir);
    const resolvedFile = path.resolve(announcementsDir, normalized);
    if (!resolvedFile.startsWith(resolvedBase + path.sep) || !fs.existsSync(resolvedFile)) {
      throw new Error(`${filename}: cover image not found at "${resolvedFile}"`);
    }
    return {
      imageUrl: `/announcements/${normalized}`,
      assetFile: { relativePath: normalized, sourcePath: resolvedFile },
    };
  }
  return { imageUrl: `/announcements/${normalized}` };
}

export function parseAnnouncementMarkdown(
  raw: string,
  filename: string,
  announcementsDir: string | null = null,
): { announcement: CompiledAnnouncement; assetFile?: { relativePath: string; sourcePath: string } } {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    throw new Error(`${filename}: missing YAML frontmatter delimited by "---"`);
  }

  const fm = parseSimpleFrontmatter(match[1]!, filename);
  const slug = typeof fm.slug === 'string' ? fm.slug.trim() : '';
  if (!slug || !SLUG_RE.test(slug)) {
    throw new Error(`${filename}: invalid or missing "slug" (expected lowercase kebab-case)`);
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

  const title = requireLocalizedField(fm, 'title', filename);
  const summary = requireLocalizedField(fm, 'summary', filename);

  const imageRaw = typeof fm.image === 'string' ? fm.image.trim() : '';
  const imageResolved = imageRaw ? normalizeImageReference(imageRaw, announcementsDir, filename) : null;

  const featuredRaw = typeof fm.featured === 'string' ? fm.featured.trim().toLowerCase() : '';
  const featured =
    featuredRaw === 'true' ? true : featuredRaw === 'false' ? false : Boolean(imageResolved?.imageUrl);

  const body = parseLocalizedBody(match[2] ?? '');

  return {
    announcement: {
      slug,
      publishedAt,
      ...(expiresAtRaw ? { expiresAt: expiresAtRaw } : {}),
      ...(imageResolved ? { imageUrl: imageResolved.imageUrl } : {}),
      featured,
      ...(hrefRaw ? { href: hrefRaw } : {}),
      title,
      summary,
      ...(body ? { body } : {}),
    },
    ...(imageResolved?.assetFile ? { assetFile: imageResolved.assetFile } : {}),
  };
}

export function compareCompiledAnnouncements(a: CompiledAnnouncement, b: CompiledAnnouncement): number {
  const aPriority = a.featured || Boolean(a.imageUrl) ? 1 : 0;
  const bPriority = b.featured || Boolean(b.imageUrl) ? 1 : 0;
  if (aPriority !== bPriority) return bPriority - aPriority;
  if (a.publishedAt !== b.publishedAt) return b.publishedAt.localeCompare(a.publishedAt);
  return b.slug.localeCompare(a.slug);
}

export function compileAnnouncementsDirectory(announcementsDir: string): CompiledAnnouncementsBundle {
  if (!fs.existsSync(announcementsDir)) {
    return { announcements: [], assetFiles: [] };
  }

  const entries = fs
    .readdirSync(announcementsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.md') &&
        entry.name.toLowerCase() !== 'readme.md' &&
        !entry.name.startsWith('_'),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const seenSlugs = new Set<string>();
  const announcements: CompiledAnnouncement[] = [];
  const assetMap = new Map<string, string>();

  for (const entry of entries) {
    const filePath = path.join(announcementsDir, entry.name);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseAnnouncementMarkdown(raw, entry.name, announcementsDir);
    if (seenSlugs.has(parsed.announcement.slug)) {
      throw new Error(`Duplicate announcement slug "${parsed.announcement.slug}" in ${entry.name}`);
    }
    seenSlugs.add(parsed.announcement.slug);
    announcements.push(parsed.announcement);
    if (parsed.assetFile) {
      assetMap.set(parsed.assetFile.relativePath, parsed.assetFile.sourcePath);
    }
  }

  announcements.sort(compareCompiledAnnouncements);
  const assetFiles = [...assetMap.entries()].map(([relativePath, sourcePath]) => ({
    relativePath,
    sourcePath,
  }));

  return { announcements, assetFiles };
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
}): Plugin {
  const { announcementsDir, outDir, buildVersion } = options;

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
            const compiled = compileAnnouncementsDirectory(announcementsDir);
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.setHeader('cache-control', 'no-cache, must-revalidate');
            res.end(JSON.stringify({ announcements: compiled.announcements }));
          } catch (error) {
            res.statusCode = 500;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          }
          return;
        }

        if (reqPath.startsWith('/announcements/')) {
          const rel = decodeURIComponent(reqPath.slice('/announcements/'.length));
          const resolvedBase = path.resolve(announcementsDir);
          const resolvedFile = path.resolve(announcementsDir, rel);
          if (
            resolvedFile.startsWith(resolvedBase + path.sep) &&
            fs.existsSync(resolvedFile) &&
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

      // 1. Emit /version.json
      const versionPayload = {
        version: buildVersion,
        builtAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(outDir, 'version.json'), JSON.stringify(versionPayload, null, 2) + '\n', 'utf8');

      // 2. Compile and emit /announcements.json + cover assets
      const compiled = compileAnnouncementsDirectory(announcementsDir);
      fs.writeFileSync(
        path.join(outDir, 'announcements.json'),
        JSON.stringify({ announcements: compiled.announcements }, null, 2) + '\n',
        'utf8',
      );
      for (const asset of compiled.assetFiles) {
        const dest = path.join(outDir, 'announcements', asset.relativePath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(asset.sourcePath, dest);
      }
    },
  };
}
