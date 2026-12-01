#!/usr/bin/env node
/**
 * Incremental local puller and error-cluster summarizer for Nara web diagnostics stored in Cloudflare R2.
 *
 * Uses the authenticated `cf` CLI (`cf r2 objects list` / `cf r2 objects get`) so no extra secrets
 * or S3 keys need to be committed or managed separately. Downloads immutable NDJSON batches into
 * `~/.cindy/nara-diagnostics/` (skipping already-downloaded keys) and summarizes clustered errors
 * alongside the local Cindy Desktop log directory for correlation.
 *
 * Examples:
 *   CLOUDFLARE_ACCOUNT_ID=<id> pnpm --filter @cindy/nara diagnostics:pull
 *   CLOUDFLARE_ACCOUNT_ID=<id> node apps/nara/scripts/pull-diagnostics.mjs --days 3 --user <passportId> --json
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_BUCKET = 'nara-diagnostics';
const DEFAULT_DAYS = 2;
const DEFAULT_PRUNE_DAYS = 14;
const LIST_PER_PAGE = 100;
const MAX_LIST_PAGES = 50;
const MAX_LOOKBACK_DAYS = 31;
const DOWNLOAD_CONCURRENCY = 6;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATE_MS = 8_640_000_000_000_000;

export function safeIsoTimestamp(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_MS) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

export function escapeTerminalText(value) {
  return String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

export function parseArgs(argv) {
  const opts = {
    bucket: process.env.NARA_DIAGNOSTICS_BUCKET || DEFAULT_BUCKET,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
    outDir: process.env.NARA_DIAGNOSTICS_DIR || path.join(os.homedir(), '.cindy', 'nara-diagnostics'),
    days: DEFAULT_DAYS,
    since: '',
    region: '',
    user: '',
    startAfter: '',
    errorsOnly: false,
    json: false,
    pruneDays: DEFAULT_PRUNE_DAYS,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--bucket' && next) {
      opts.bucket = next;
      i += 1;
    } else if (arg === '--account-id' && next) {
      opts.accountId = next;
      i += 1;
    } else if (arg === '--out' && next) {
      opts.outDir = next;
      i += 1;
    } else if (arg === '--days' && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 1 && n <= 30) opts.days = Math.floor(n);
      i += 1;
    } else if (arg === '--since' && next) {
      if (!DATE_RE.test(next)) throw new Error(`Invalid --since date "${next}" (expected YYYY-MM-DD)`);
      opts.since = next;
      i += 1;
    } else if (arg === '--region' && next) {
      if (next !== 'cn' && next !== 'global') throw new Error(`Invalid --region "${next}" (expected cn or global)`);
      opts.region = next;
      i += 1;
    } else if (arg === '--user' && next) {
      opts.user = next.trim();
      i += 1;
    } else if (arg === '--start-after' && next) {
      opts.startAfter = next.trim();
      i += 1;
    } else if (arg === '--errors-only') {
      opts.errorsOnly = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--prune-days' && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0 && n <= 365) opts.pruneDays = Math.floor(n);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }
  return opts;
}

export function buildDateList({ since, days }, now = new Date()) {
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dates = [];
  if (since) {
    const start = new Date(`${since}T00:00:00Z`);
    if (Number.isNaN(start.getTime())) throw new Error(`Invalid --since date: ${since}`);
    if (start > todayUtc) {
      throw new Error(`--since date "${since}" cannot be in the future (today UTC is ${todayUtc.toISOString().slice(0, 10)})`);
    }
    const spanDays = Math.floor((todayUtc.getTime() - start.getTime()) / 86_400_000) + 1;
    if (spanDays > MAX_LOOKBACK_DAYS) {
      throw new Error(
        `--since date "${since}" spans ${spanDays} days, exceeding the maximum supported ${MAX_LOOKBACK_DAYS}-day lookback window`,
      );
    }
    for (let d = new Date(start); d <= todayUtc; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(d.toISOString().slice(0, 10));
    }
    return dates;
  }
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const d = new Date(todayUtc);
    d.setUTCDate(d.getUTCDate() - offset);
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

export function buildPrefixes(dates, { region, user }) {
  return dates.map((date) => {
    if (region && user) return `v1/${date}/${region}/${user}/`;
    if (region) return `v1/${date}/${region}/`;
    return `v1/${date}/`;
  });
}

export function matchesKeyFilters(key, { region, user }) {
  // Expected key layout: v1/<YYYY-MM-DD>/<region>/<accountId>/<ts>-<batchId>.ndjson
  const parts = key.split('/');
  if (parts.length !== 5 || parts[0] !== 'v1' || !parts[4]?.endsWith('.ndjson')) return false;
  if (region && parts[2] !== region) return false;
  if (user && parts[3] !== user) return false;
  return true;
}

export function normalizeClusterMessage(message) {
  return String(message || '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d{3,}(?:ms|s)\b/g, '<dur>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

export function clusterDiagnosticEvents(events, { errorsOnly = false } = {}) {
  const clusters = new Map();
  let totalEvents = 0;
  let errorEvents = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    totalEvents += 1;
    const repeat = typeof ev.meta?.repeatCount === 'number' && ev.meta.repeatCount > 1 ? ev.meta.repeatCount : 1;
    const isError = ev.level === 'error';
    if (isError) errorEvents += repeat;
    if (errorsOnly && !isError) continue;

    const category = String(ev.category || 'unknown');
    const code = String(ev.code || '');
    const level = String(ev.level || 'info');
    const normMsg = normalizeClusterMessage(ev.message);
    const sig = `${level}|${category}|${code}|${normMsg}`;
    const rawTs = typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : Date.parse(String(ev.receivedAt || ''));
    const ts = safeIsoTimestamp(rawTs) ? rawTs : 0;

    let entry = clusters.get(sig);
    if (!entry) {
      entry = {
        signature: sig,
        level,
        category,
        code: code || null,
        sampleMessage: String(ev.message || ''),
        sampleStack: typeof ev.stack === 'string' ? ev.stack.slice(0, 600) : null,
        sampleRoute: typeof ev.route === 'string' ? ev.route : null,
        count: 0,
        firstSeen: ts,
        lastSeen: ts,
        accountIds: new Set(),
        runnerIds: new Set(),
        buildVersions: new Set(),
      };
      clusters.set(sig, entry);
    }
    entry.count += repeat;
    if (ts > 0 && (entry.firstSeen === 0 || ts < entry.firstSeen)) entry.firstSeen = ts;
    if (ts > entry.lastSeen) {
      entry.lastSeen = ts;
      if (typeof ev.stack === 'string' && ev.stack) entry.sampleStack = ev.stack.slice(0, 600);
    }
    if (typeof ev.accountId === 'string' && ev.accountId) entry.accountIds.add(ev.accountId);
    if (typeof ev.runnerId === 'string' && ev.runnerId) entry.runnerIds.add(ev.runnerId);
    if (typeof ev.buildVersion === 'string' && ev.buildVersion) entry.buildVersions.add(ev.buildVersion);
  }

  const sorted = [...clusters.values()]
    .sort((a, b) => {
      if (a.level === 'error' && b.level !== 'error') return -1;
      if (b.level === 'error' && a.level !== 'error') return 1;
      if (b.count !== a.count) return b.count - a.count;
      return b.lastSeen - a.lastSeen;
    })
    .map((c) => ({
      level: c.level,
      category: c.category,
      code: c.code,
      count: c.count,
      firstSeen: safeIsoTimestamp(c.firstSeen),
      lastSeen: safeIsoTimestamp(c.lastSeen),
      accountIds: [...c.accountIds],
      runnerIds: [...c.runnerIds],
      buildVersions: [...c.buildVersions],
      sampleRoute: c.sampleRoute,
      sampleMessage: c.sampleMessage,
      ...(c.sampleStack ? { sampleStack: c.sampleStack } : {}),
    }));

  return { totalEvents, errorEvents, clusters: sorted };
}

export function parseNdjsonLines(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line defensively
    }
  }
  return rows;
}

function buildCfEnv(accountId) {
  const env = { ...process.env, CI: '1', NO_COLOR: '1' };
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  return env;
}

async function listObjectsForPrefix({ bucket, accountId, prefix, initialStartAfter = '' }) {
  const keys = [];
  let startAfter = initialStartAfter && initialStartAfter.startsWith(prefix) ? initialStartAfter : '';
  let truncated = false;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const args = [
      'r2',
      'objects',
      'list',
      '--bucket-name',
      bucket,
      '--prefix',
      prefix,
      '--per-page',
      String(LIST_PER_PAGE),
      '-q',
    ];
    if (startAfter) {
      args.push('--start-after', startAfter);
    }
    const { stdout } = await execFileAsync('cf', args, {
      env: buildCfEnv(accountId),
      maxBuffer: 10 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout.trim() || '[]');
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.result) ? parsed.result : [];
    for (const item of items) {
      if (item && typeof item.key === 'string') keys.push(item.key);
    }
    if (items.length < LIST_PER_PAGE) {
      return { keys, truncated: false, nextStartAfter: null };
    }
    const lastKey = items[items.length - 1]?.key;
    if (!lastKey || lastKey === startAfter) {
      return { keys, truncated: false, nextStartAfter: null };
    }
    startAfter = lastKey;
    if (page === MAX_LIST_PAGES - 1) {
      truncated = true;
    }
  }
  return { keys, truncated, nextStartAfter: truncated ? startAfter : null };
}

async function downloadObject({ bucket, accountId, key }) {
  const { stdout } = await execFileAsync(
    'cf',
    ['r2', 'objects', 'get', key, '--bucket-name', bucket, '--text', '-q'],
    {
      env: buildCfEnv(accountId),
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  return stdout;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function pruneOldLocalDays(outDir, pruneDays, now = new Date()) {
  if (pruneDays <= 0) return 0;
  const v1Dir = path.join(outDir, 'v1');
  let entries;
  try {
    entries = await fs.readdir(v1Dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - pruneDays));
  let pruned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !DATE_RE.test(entry.name)) continue;
    const dayDate = new Date(`${entry.name}T00:00:00Z`);
    if (dayDate < cutoff) {
      await fs.rm(path.join(v1Dir, entry.name), { recursive: true, force: true });
      pruned += 1;
    }
  }
  return pruned;
}

async function detectDesktopLogDir() {
  const candidates =
    process.platform === 'darwin'
      ? [path.join(os.homedir(), 'Library', 'Application Support', 'Cindy', 'logs')]
      : process.platform === 'win32'
        ? [path.join(process.env.APPDATA || '', 'Cindy', 'logs')]
        : [path.join(os.homedir(), '.config', 'Cindy', 'logs')];
  for (const dir of candidates) {
    if (dir && (await fileExists(dir))) return dir;
  }
  return null;
}

function safeResolveUnder(rootDir, relativeKey) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativeKey);
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Unsafe R2 object key rejected: ${relativeKey}`);
  }
  return resolvedTarget;
}

async function runWithConcurrency(items, concurrency, worker) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx];
      idx += 1;
      await worker(current);
    }
  });
  await Promise.all(workers);
}

function printHelp() {
  console.log(`Usage: pull-diagnostics.mjs [options]

Incrementally pulls redacted Nara web diagnostics NDJSON batches from Cloudflare R2.

Options:
  --bucket <name>       R2 bucket name (default: nara-diagnostics, env: NARA_DIAGNOSTICS_BUCKET)
  --account-id <id>     Cloudflare account ID (env: CLOUDFLARE_ACCOUNT_ID)
  --out <dir>           Local destination directory (default: ~/.cindy/nara-diagnostics)
  --days <N>            Number of UTC days to scan including today (default: 2)
  --since <YYYY-MM-DD>  Scan from this UTC date through today
  --region <cn|global>  Filter by region
  --user <accountId>    Filter by verified Cindy account ID (passportId)
  --errors-only         Include only error-level events in cluster summary
  --prune-days <N>      Remove local day folders older than N days (default: 14, 0 disables)
  --json                Print machine-readable JSON summary to stdout
  -h, --help            Show this help message
`);
}

async function collectLocalWindowKeys(outDir, dates, filters) {
  const localKeys = [];
  for (const date of dates) {
    const dayDir = path.join(outDir, 'v1', date);
    let regionEntries;
    try {
      regionEntries = await fs.readdir(dayDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const regionEntry of regionEntries) {
      if (!regionEntry.isDirectory()) continue;
      if (filters.region && regionEntry.name !== filters.region) continue;
      const regionDir = path.join(dayDir, regionEntry.name);
      let userEntries;
      try {
        userEntries = await fs.readdir(regionDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const userEntry of userEntries) {
        if (!userEntry.isDirectory()) continue;
        if (filters.user && userEntry.name !== filters.user) continue;
        const userDir = path.join(regionDir, userEntry.name);
        let fileEntries;
        try {
          fileEntries = await fs.readdir(userDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const fileEntry of fileEntries) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.ndjson')) continue;
          const key = `v1/${date}/${regionEntry.name}/${userEntry.name}/${fileEntry.name}`;
          if (matchesKeyFilters(key, filters)) {
            localKeys.push(key);
          }
        }
      }
    }
  }
  return localKeys.sort();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const dates = buildDateList(opts);
  const prefixes = buildPrefixes(dates, opts);
  const allKeys = [];
  const incompletePrefixes = [];
  for (const prefix of prefixes) {
    const listed = await listObjectsForPrefix({
      bucket: opts.bucket,
      accountId: opts.accountId,
      prefix,
      initialStartAfter: opts.startAfter,
    });
    if (listed.truncated && listed.nextStartAfter) {
      incompletePrefixes.push({ prefix, nextStartAfter: listed.nextStartAfter });
    }
    for (const key of listed.keys) {
      if (matchesKeyFilters(key, opts)) allKeys.push(key);
    }
  }

  const uniqueKeys = [...new Set(allKeys)].sort();
  let pulledFiles = 0;
  let skippedFiles = 0;
  const newEvents = [];
  const allWindowEvents = [];
  const loadedKeys = new Set();

  await runWithConcurrency(uniqueKeys, DOWNLOAD_CONCURRENCY, async (key) => {
    const localPath = safeResolveUnder(opts.outDir, key);
    if (await fileExists(localPath)) {
      skippedFiles += 1;
      loadedKeys.add(key);
      const existing = await fs.readFile(localPath, 'utf8');
      allWindowEvents.push(...parseNdjsonLines(existing));
      return;
    }
    const content = await downloadObject({
      bucket: opts.bucket,
      accountId: opts.accountId,
      key,
    });
    await writeAtomic(localPath, content);
    pulledFiles += 1;
    loadedKeys.add(key);
    const rows = parseNdjsonLines(content);
    newEvents.push(...rows);
    allWindowEvents.push(...rows);
  });

  // When resuming with --start-after, also include earlier locally cached files for the
  // selected date/region/user window so windowEvents and windowClusters stay complete.
  if (opts.startAfter) {
    const localCachedKeys = await collectLocalWindowKeys(opts.outDir, dates, opts);
    for (const key of localCachedKeys) {
      if (loadedKeys.has(key)) continue;
      loadedKeys.add(key);
      const localPath = safeResolveUnder(opts.outDir, key);
      const existing = await fs.readFile(localPath, 'utf8').catch(() => '');
      allWindowEvents.push(...parseNdjsonLines(existing));
    }
  }

  const prunedDayDirs = await pruneOldLocalDays(opts.outDir, opts.pruneDays);
  const desktopLogDir = await detectDesktopLogDir();
  const newSummary = clusterDiagnosticEvents(newEvents, { errorsOnly: opts.errorsOnly });
  const windowSummary = clusterDiagnosticEvents(allWindowEvents, { errorsOnly: opts.errorsOnly });

  const report = {
    bucket: opts.bucket,
    dates,
    outDir: opts.outDir,
    desktopLogDir,
    startAfter: opts.startAfter || null,
    remoteMatchedFiles: uniqueKeys.length,
    windowLocalFiles: loadedKeys.size,
    truncated: incompletePrefixes.length > 0,
    incompletePrefixes,
    pulledFiles,
    skippedFiles,
    prunedDayDirs,
    newEvents: newSummary.totalEvents,
    newErrorEvents: newSummary.errorEvents,
    windowEvents: windowSummary.totalEvents,
    windowErrorEvents: windowSummary.errorEvents,
    newClusters: newSummary.clusters.slice(0, 25),
    windowClusters: windowSummary.clusters.slice(0, 25),
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `Nara diagnostics synced (${dates[0]}..${dates[dates.length - 1]}): ` +
      `pulled ${pulledFiles} new files (${skippedFiles} cached), ` +
      `${report.newEvents} new events (${report.newErrorEvents} errors), ` +
      `${report.windowEvents} total events in window (${report.windowErrorEvents} errors).`,
  );
  console.log(`Web diagnostics dir: ${opts.outDir}`);
  if (desktopLogDir) {
    console.log(`Desktop logs dir:    ${desktopLogDir}`);
  }
  if (report.truncated) {
    console.log(
      `WARNING: R2 listing hit the ${MAX_LIST_PAGES}-page scan cap; resume with --start-after <key>:`,
    );
    for (const item of report.incompletePrefixes) {
      console.log(`  prefix=${escapeTerminalText(item.prefix)} nextStartAfter=${escapeTerminalText(item.nextStartAfter)}`);
    }
  }
  const clustersToPrint = report.newClusters.length > 0 ? report.newClusters : report.windowClusters;
  if (clustersToPrint.length === 0) {
    console.log('No diagnostic events found in window.');
    return;
  }
  console.log(`\nTop clusters (${report.newClusters.length > 0 ? 'new' : 'window'}):`);
  for (const c of clustersToPrint.slice(0, 15)) {
    const runners = c.runnerIds.length > 0 ? ` runners=[${escapeTerminalText(c.runnerIds.join(','))}]` : '';
    const code = c.code ? `/${escapeTerminalText(c.code)}` : '';
    const builds = escapeTerminalText(c.buildVersions.join(',') || 'unknown');
    console.log(
      `- [${escapeTerminalText(c.level.toUpperCase())}] x${c.count} ${escapeTerminalText(c.category)}${code} (${builds})` +
        `${runners} last=${escapeTerminalText(c.lastSeen ?? 'unknown')}\n  ${escapeTerminalText(c.sampleMessage)}`,
    );
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[pull-diagnostics] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
