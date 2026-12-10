import { raceWithAbort as racePromiseWithAbort } from './browserUtils';
import { isRecord } from './record';
import { isSafeUiBundleManifest } from './shellHost';
import type { VersionManifest } from './versionUpdateStorage';

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return racePromiseWithAbort(promise, signal, () => new Error('aborted'));
}

export async function raceBooleanWithTimeout(
  work: Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function extractAssetUrlsFromHtml(html: string): string[] {
  const urls = new Set<string>();
  const attrRe = /(?:src|href)\s*=\s*["'](\/assets\/[^"'?#\s]+\.(?:js|css|wasm)(?:\?[^"'\s]*)?)["']/gi;
  for (const match of html.matchAll(attrRe)) {
    const candidate = match[1];
    if (candidate && !candidate.includes('..') && !candidate.startsWith('//')) {
      urls.add(candidate);
    }
  }
  return [...urls];
}

export function extractBootVersionFromHtml(html: string): string | null {
  const match = /__NARA_BOOT__\s*=\s*\{[^<]*?"version"\s*:\s*"([^"]+)"/.exec(html);
  const version = match?.[1]?.trim();
  return version || null;
}

export async function fetchVersionManifest(
  fetchImpl: typeof fetch = fetch,
  url = '/version.json',
): Promise<VersionManifest | null> {
  try {
    const res = await fetchImpl(url, {
      cache: 'no-cache',
      headers: { 'cache-control': 'no-cache' },
      credentials: 'same-origin',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (!isRecord(data)) return null;
    if (typeof data.version !== 'string' || !data.version.trim()) return null;
    const runtimeVersion =
      typeof data.runtimeVersion === 'string' && data.runtimeVersion.trim()
        ? data.runtimeVersion.trim()
        : undefined;
    const uiVersion =
      typeof data.uiVersion === 'string' && data.uiVersion.trim()
        ? data.uiVersion.trim()
        : undefined;
    const ui = isSafeUiBundleManifest(data.ui)
      ? { entry: data.ui.entry, css: [...data.ui.css] }
      : undefined;
    return {
      version: data.version.trim(),
      ...(runtimeVersion ? { runtimeVersion } : {}),
      ...(uiVersion ? { uiVersion } : {}),
      ...(ui ? { ui } : {}),
      ...(typeof data.builtAt === 'string' ? { builtAt: data.builtAt } : {}),
    };
  } catch {
    return null;
  }
}

async function consumeResponseStream<T>(
  res: Response,
  signal: AbortSignal | undefined,
  onProgress: (() => void) | undefined,
  handlers: {
    onChunk: (chunk: Uint8Array) => void;
    finish: () => T;
    fallback: () => Promise<T>;
  },
): Promise<T> {
  onProgress?.();
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const value = await raceWithAbort(handlers.fallback(), signal);
    onProgress?.();
    return value;
  }
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        onProgress?.();
        handlers.onChunk(value);
      }
    }
    return handlers.finish();
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
}

function readTextWithProgress(
  res: Response,
  signal: AbortSignal | undefined,
  onProgress?: () => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let html = '';
  return consumeResponseStream(res, signal, onProgress, {
    onChunk: (chunk) => {
      html += decoder.decode(chunk, { stream: true });
    },
    finish: () => html + decoder.decode(),
    fallback: () => res.text(),
  });
}

function drainBodyWithProgress(
  res: Response,
  signal: AbortSignal | undefined,
  onProgress?: () => void,
): Promise<void> {
  return consumeResponseStream(res, signal, onProgress, {
    onChunk: () => undefined,
    finish: () => undefined,
    fallback: async () => {
      await res.arrayBuffer();
    },
  });
}

function isValidPrewarmAssetResponse(assetUrl: string, res: Response): boolean {
  if (!res.ok) return false;
  const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
  if (!contentType || contentType.includes('text/html')) return false;
  const cleanPath = assetUrl.split(/[?#]/, 1)[0] ?? assetUrl;
  if (/\.m?js$/i.test(cleanPath)) {
    return contentType.includes('javascript') || contentType.includes('ecmascript');
  }
  if (/\.css$/i.test(cleanPath)) return contentType.includes('text/css');
  if (/\.wasm$/i.test(cleanPath)) {
    return contentType.includes('application/wasm') || contentType.includes('application/octet-stream');
  }
  return true;
}

function shouldRetryPrewarmAssetWithReload(res: Response): boolean {
  if (!res.ok) return false;
  const cacheControl = (res.headers?.get?.('cache-control') ?? '').toLowerCase();
  if (cacheControl.includes('no-store')) return false;
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) return false;
  return true;
}

export async function prewarmAssetUrls(
  urls: readonly string[],
  fetchImpl: typeof fetch = fetch,
  prewarmOptions?: { signal?: AbortSignal; onProgress?: () => void },
): Promise<boolean> {
  if (urls.length === 0) return false;
  const signal = prewarmOptions?.signal;
  const onProgress = prewarmOptions?.onProgress;
  try {
    const outcomes = await Promise.all(
      urls.map(async (assetUrl) => {
        try {
          let res = await raceWithAbort(
            fetchImpl(assetUrl, {
              cache: 'default',
              credentials: 'same-origin',
              ...(signal ? { signal } : {}),
            }),
            signal,
          );
          if (!isValidPrewarmAssetResponse(assetUrl, res) && shouldRetryPrewarmAssetWithReload(res)) {
            void res.body?.cancel?.().catch(() => undefined);
            res = await raceWithAbort(
              fetchImpl(assetUrl, {
                cache: 'reload',
                credentials: 'same-origin',
                ...(signal ? { signal } : {}),
              }),
              signal,
            );
          }
          if (!isValidPrewarmAssetResponse(assetUrl, res)) {
            void res.body?.cancel?.().catch(() => undefined);
            return false;
          }
          await drainBodyWithProgress(res, signal, onProgress);
          return true;
        } catch {
          return false;
        }
      }),
    );
    return !signal?.aborted && outcomes.every(Boolean);
  } catch {
    return false;
  }
}

export async function prewarmLatestAssets(
  fetchImpl: typeof fetch = fetch,
  indexUrl = '/',
  prewarmOptions?: { signal?: AbortSignal; onProgress?: () => void; expectedVersion?: string },
): Promise<boolean> {
  const signal = prewarmOptions?.signal;
  const onProgress = prewarmOptions?.onProgress;
  try {
    const htmlRes = await raceWithAbort(
      fetchImpl(indexUrl, {
        cache: 'no-cache',
        credentials: 'same-origin',
        ...(signal ? { signal } : {}),
      }),
      signal,
    );
    if (!htmlRes.ok) return false;
    const html = await readTextWithProgress(htmlRes, signal, onProgress);
    const bootVersion = extractBootVersionFromHtml(html);
    if (prewarmOptions?.expectedVersion && bootVersion !== prewarmOptions.expectedVersion) {
      return false;
    }
    return prewarmAssetUrls(extractAssetUrlsFromHtml(html), fetchImpl, prewarmOptions);
  } catch {
    return false;
  }
}

export interface PrewarmRunner {
  ensure(): Promise<boolean>;
  abort(): void;
  getGeneration(): number;
  isInFlight(): boolean;
}

export function createPrewarmRunner(options: {
  fetchImpl: typeof fetch;
  stallTimeoutMs: number;
  isPrewarmed: () => boolean;
  isDisabled: () => boolean;
  isDisposed: () => boolean;
  getHotSwapUrls: () => readonly string[] | null;
  getExpectedVersion: () => string | null;
  onSuccess: () => void;
  onAttemptComplete: () => void;
}): PrewarmRunner {
  let promise: Promise<boolean> | null = null;
  let abortController: AbortController | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let gen = 0;

  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  return {
    getGeneration: () => gen,
    isInFlight: () => promise !== null,
    abort() {
      clearStallTimer();
      if (abortController) {
        try {
          abortController.abort();
        } catch {
          abortController = null;
        }
        abortController = null;
      }
      promise = null;
      gen += 1;
    },
    ensure(): Promise<boolean> {
      if (options.isPrewarmed()) return Promise.resolve(true);
      if (options.isDisabled()) return Promise.resolve(false);
      if (promise) return promise;

      const currentGen = ++gen;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      abortController = controller;
      const armStallTimer = () => {
        if (!controller || options.stallTimeoutMs <= 0) return;
        if (gen !== currentGen || abortController !== controller) return;
        clearStallTimer();
        stallTimer = setTimeout(() => {
          if (gen === currentGen && abortController === controller) {
            controller.abort();
          }
        }, options.stallTimeoutMs);
      };
      armStallTimer();
      const hotSwapUrls = options.getHotSwapUrls();
      const expectedVersion = options.getExpectedVersion();
      const work = hotSwapUrls
        ? prewarmAssetUrls(hotSwapUrls, options.fetchImpl, {
            signal: controller?.signal,
            onProgress: armStallTimer,
          })
        : prewarmLatestAssets(options.fetchImpl, '/', {
            signal: controller?.signal,
            onProgress: armStallTimer,
            ...(expectedVersion ? { expectedVersion } : {}),
          });
      promise = work
        .then((ok) => {
          const isCurrent = !options.isDisposed() && gen === currentGen;
          if (ok && isCurrent) {
            options.onSuccess();
          }
          if (isCurrent) {
            options.onAttemptComplete();
          }
          return ok && gen === currentGen;
        })
        .finally(() => {
          if (gen !== currentGen) return;
          clearStallTimer();
          if (abortController === controller) {
            abortController = null;
          }
          if (!options.isPrewarmed()) {
            promise = null;
          }
        });
      return promise;
    },
  };
}
