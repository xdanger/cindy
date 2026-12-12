import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Code2, Download, Minus, Orbit, Plus, RotateCcw } from 'lucide-react';
import { api } from '../../api';
import {
  applyBrowserDownloadSizeCap,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from '../../desktopMedia';
import { MODEL_PREVIEW_MAX_BYTES } from '../../filePreview';
import { useI18n } from '../../i18n';
import { LAZY_VIEW_RETRY_DELAY_MS, swapToLiveUiBundleWhileWanted } from '../../lazyView';
import { isModuleLoadError } from '../../moduleLoadRecovery';
import { parseMediaExceedsMaxBytesError } from '../../net/browserMedia';
import { FileGlyph } from '../FileGlyph';

const MAX_GLTF_EXTERNAL_RESOURCES = 32;
const EXTERNAL_URI_SCHEME_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK_TYPE = 0x4e4f534a;
const UTF8_DECODER = new TextDecoder('utf-8');
const UTF8_ENCODER = new TextEncoder();

class PermanentModelResourceError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'PermanentModelResourceError';
  }
}

function isPermanentModelError(error: unknown): boolean {
  if (error instanceof PermanentModelResourceError || error instanceof SyntaxError) return true;
  if (parseMediaExceedsMaxBytesError(error)) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\[MEDIA_SOURCE_MISSING\]|\[PERMISSION_DENIED\]|TOO_LARGE|取件大小上限|不存在或不可读|已阻止远程取件/.test(
    message,
  );
}

let modelViewerPromise: Promise<void> | null = null;

function isModelViewerDefined(): boolean {
  return typeof customElements !== 'undefined' && customElements.get('model-viewer') !== undefined;
}

function configureModelViewerCache(): void {
  if (typeof customElements === 'undefined') return;
  const ctor = customElements.get('model-viewer') as { modelCacheSize?: number } | undefined;
  if (ctor && 'modelCacheSize' in ctor) {
    ctor.modelCacheSize = 0;
  }
}

async function loadModelViewer(isWanted: () => boolean): Promise<void> {
  if (isModelViewerDefined()) {
    configureModelViewerCache();
    return;
  }
  if (!modelViewerPromise) {
    const started = (async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await import('@google/model-viewer');
        } catch (error) {
          if (!isModuleLoadError(error)) throw error;
        }
        if (isModelViewerDefined()) {
          configureModelViewerCache();
          return;
        }
        const swapped = await swapToLiveUiBundleWhileWanted(isWanted);
        if (swapped) return new Promise<void>(() => undefined);
        if (attempt >= 1) throw new Error('MODEL_VIEWER_LOAD_FAILED');
        await new Promise((resolve) => setTimeout(resolve, LAZY_VIEW_RETRY_DELAY_MS));
      }
    })().catch((err: unknown) => {
      if (modelViewerPromise === started) modelViewerPromise = null;
      throw err;
    });
    modelViewerPromise = started;
  }
  await modelViewerPromise;
  if (!isModelViewerDefined()) {
    modelViewerPromise = null;
    throw new Error('MODEL_VIEWER_LOAD_FAILED');
  }
  configureModelViewerCache();
}

export function hasWebGlSupport(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return false;
    (gl as WebGL2RenderingContext).getExtension?.('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

interface GltfResourceItem {
  uri?: unknown;
  [key: string]: unknown;
}

interface GltfDocument {
  buffers?: unknown;
  images?: unknown;
  [key: string]: unknown;
}

function collectGltfExternalItems(parsed: GltfDocument): {
  items: GltfResourceItem[];
  externalUris: Set<string>;
} {
  const items: GltfResourceItem[] = [];
  for (const field of ['buffers', 'images'] as const) {
    const list = parsed[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        items.push(entry as GltfResourceItem);
      }
    }
  }
  const externalUris = new Set<string>();
  for (const item of items) {
    if (typeof item.uri !== 'string' || !item.uri.trim()) continue;
    if (item.uri.startsWith('data:')) continue;
    externalUris.add(item.uri);
  }
  return { items, externalUris };
}

async function hashResourceBytes(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    const copy =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes.buffer as ArrayBuffer)
        : bytes.slice().buffer;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    let hex = '';
    for (let i = 0; i < digest.length; i += 1) {
      hex += digest[i]!.toString(16).padStart(2, '0');
    }
    return hex;
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i]!, 0x01000193);
    h2 = Math.imul(h2 ^ (bytes[i]! + (i & 0xff)), 0x01000193);
  }
  return `${bytes.byteLength}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

async function materializeFetchedResource(
  fetched: { url: string; size: number; mimeType?: string },
  maxBytes: number,
  signal: AbortSignal,
): Promise<{
  resolvedUrl: string;
  fingerprint: string;
  byteLength: number;
  revokeExtra?: () => void;
}> {
  const isLocal = fetched.url.startsWith('blob:') || fetched.url.startsWith('data:');
  try {
    const res = await fetch(fetched.url, { signal });
    if (!res.ok) {
      if (!isLocal) {
        if (res.status === 403 || res.status === 404 || res.status === 410) {
          throw new PermanentModelResourceError(`GLTF_RESOURCE_HTTP_${res.status}`);
        }
        throw new Error(`GLTF_RESOURCE_HTTP_${res.status}`);
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new PermanentModelResourceError('GLTF_RESOURCE_BUDGET_EXCEEDED');
      }
      const digest = await hashResourceBytes(buf);
      const fingerprint = `${buf.byteLength}:${digest}`;
      if (!isLocal) {
        const mimeType = fetched.mimeType || res.headers.get('content-type') || 'application/octet-stream';
        const localUrl = URL.createObjectURL(new Blob([buf as BlobPart], { type: mimeType }));
        return {
          resolvedUrl: localUrl,
          fingerprint,
          byteLength: buf.byteLength,
          revokeExtra: () => URL.revokeObjectURL?.(localUrl),
        };
      }
      return {
        resolvedUrl: fetched.url,
        fingerprint,
        byteLength: buf.byteLength,
      };
    }
  } catch (error) {
    if (error instanceof PermanentModelResourceError) throw error;
    signal.throwIfAborted();
    if (!isLocal) throw error;
  }
  return {
    resolvedUrl: fetched.url,
    fingerprint: `url:${fetched.size}:${fetched.mimeType ?? ''}:${fetched.url}`,
    byteLength: fetched.size,
  };
}

async function resolveGltfExternalResources(
  items: readonly GltfResourceItem[],
  externalUris: ReadonlySet<string>,
  baseByteLength: number,
  mediaContext: DesktopMediaContext | undefined,
  absDir: string | undefined,
  signal: AbortSignal,
): Promise<{ revokers: Array<() => void>; depsFingerprint: string }> {
  if (
    externalUris.size > MAX_GLTF_EXTERNAL_RESOURCES ||
    !mediaContext ||
    !mediaContext.executorOnline ||
    !absDir
  ) {
    throw new Error('GLTF_EXTERNAL_RESOURCES_UNAVAILABLE');
  }

  const revokers: Array<() => void> = [];
  const uriMap = new Map<string, string>();
  const fingerprintParts: string[] = [];
  let remainingBudget = Math.max(0, MODEL_PREVIEW_MAX_BYTES - baseByteLength);
  const resourceContext: DesktopMediaContext = {
    ...mediaContext,
    relativeBaseDir: absDir,
  };

  try {
    const sortedUris = Array.from(externalUris).sort();
    for (const rawUri of sortedUris) {
      signal.throwIfAborted();
      if (EXTERNAL_URI_SCHEME_RE.test(rawUri)) {
        throw new PermanentModelResourceError('GLTF_EXTERNAL_SCHEME_DISALLOWED');
      }
      const cleanUri = rawUri.split(/[?#]/, 1)[0] ?? '';
      let decodedUri = cleanUri;
      try {
        decodedUri = decodeURIComponent(cleanUri);
      } catch {
        throw new PermanentModelResourceError('GLTF_INVALID_URI');
      }
      if (!decodedUri || remainingBudget <= 0) {
        throw new PermanentModelResourceError('GLTF_RESOURCE_BUDGET_EXCEEDED');
      }
      const normalizedUri =
        decodedUri.includes('/') || decodedUri.includes('\\') || decodedUri.startsWith('.')
          ? decodedUri
          : `./${decodedUri}`;
      const resolved = resolveDesktopMediaTarget(normalizedUri, resourceContext, { kindHint: 'auto' });
      if (resolved.kind !== 'desktop-file' && resolved.kind !== 'desktop-image') {
        throw new PermanentModelResourceError('GLTF_UNRESOLVABLE_URI');
      }
      const fetched = await api.fetchRemoteMedia(
        mediaContext.executorId,
        applyBrowserDownloadSizeCap(resolved.fetchUrl, remainingBudget),
        { thumbnail: false, maxBytes: remainingBudget, signal },
      );
      if (fetched.revoke) revokers.push(fetched.revoke);
      if (fetched.size > remainingBudget) {
        throw new PermanentModelResourceError('GLTF_RESOURCE_BUDGET_EXCEEDED');
      }
      const materialized = await materializeFetchedResource(fetched, remainingBudget, signal);
      if (materialized.revokeExtra) revokers.push(materialized.revokeExtra);
      remainingBudget -= Math.max(fetched.size, materialized.byteLength);
      if (remainingBudget < 0) {
        throw new PermanentModelResourceError('GLTF_RESOURCE_BUDGET_EXCEEDED');
      }
      fingerprintParts.push(`${rawUri}=${materialized.fingerprint}`);
      uriMap.set(rawUri, materialized.resolvedUrl);
    }

    for (const item of items) {
      if (typeof item.uri === 'string' && uriMap.has(item.uri)) {
        item.uri = uriMap.get(item.uri);
      }
    }
    return { revokers, depsFingerprint: fingerprintParts.join('|') };
  } catch (error) {
    for (const revoke of revokers) revoke();
    throw error;
  }
}

function extractGlbJsonChunk(bytes: Uint8Array): { jsonText: string; tailOffset: number } | null {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) return null;
  const chunkLen = view.getUint32(12, true);
  const chunkType = view.getUint32(16, true);
  if (chunkType !== GLB_JSON_CHUNK_TYPE || 20 + chunkLen > bytes.byteLength) return null;
  const jsonText = UTF8_DECODER.decode(bytes.subarray(20, 20 + chunkLen));
  return { jsonText, tailOffset: 20 + chunkLen };
}

function rebuildGlbWithJson(jsonText: string, originalBytes: Uint8Array, tailOffset: number): Uint8Array {
  const rawJson = UTF8_ENCODER.encode(jsonText);
  const paddedJsonLen = (rawJson.byteLength + 3) & ~3;
  const tail = originalBytes.subarray(tailOffset);
  const totalLen = 20 + paddedJsonLen + tail.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, paddedJsonLen, true);
  view.setUint32(16, GLB_JSON_CHUNK_TYPE, true);
  out.set(rawJson, 20);
  for (let i = rawJson.byteLength; i < paddedJsonLen; i += 1) {
    out[20 + i] = 0x20;
  }
  out.set(tail, 20 + paddedJsonLen);
  return out;
}

type PreparedModelResult =
  | { unchanged: true; depsFingerprint: string }
  | { unchanged: false; url: string; hasExternalDeps: boolean; depsFingerprint?: string; cleanup: () => void };

async function prepareModelBlobUrl(
  bytes: Uint8Array,
  fileName: string,
  mediaContext: DesktopMediaContext | undefined,
  absDir: string | undefined,
  signal: AbortSignal,
  previousDepsFingerprint?: string,
): Promise<PreparedModelResult> {
  const isGltf = fileName.toLowerCase().endsWith('.gltf');
  if (!isGltf) {
    const glbChunk = extractGlbJsonChunk(bytes);
    if (!glbChunk) {
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'model/gltf-binary' }));
      return { unchanged: false, url, hasExternalDeps: false, cleanup: () => URL.revokeObjectURL?.(url) };
    }
    const parsed = JSON.parse(glbChunk.jsonText) as GltfDocument;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('INVALID_GLB');
    }
    const { items, externalUris } = collectGltfExternalItems(parsed);
    if (externalUris.size === 0) {
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'model/gltf-binary' }));
      return { unchanged: false, url, hasExternalDeps: false, cleanup: () => URL.revokeObjectURL?.(url) };
    }
    const { revokers, depsFingerprint } = await resolveGltfExternalResources(
      items,
      externalUris,
      bytes.byteLength,
      mediaContext,
      absDir,
      signal,
    );
    if (previousDepsFingerprint !== undefined && depsFingerprint === previousDepsFingerprint) {
      for (const revoke of revokers) revoke();
      return { unchanged: true, depsFingerprint };
    }
    const rebuilt = rebuildGlbWithJson(JSON.stringify(parsed), bytes, glbChunk.tailOffset);
    const url = URL.createObjectURL(new Blob([rebuilt as BlobPart], { type: 'model/gltf-binary' }));
    return {
      unchanged: false,
      url,
      hasExternalDeps: true,
      depsFingerprint,
      cleanup: () => {
        URL.revokeObjectURL?.(url);
        for (const revoke of revokers) revoke();
      },
    };
  }

  const parsed = JSON.parse(UTF8_DECODER.decode(bytes)) as GltfDocument;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('INVALID_GLTF');
  }

  const { items, externalUris } = collectGltfExternalItems(parsed);
  if (externalUris.size === 0) {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'model/gltf+json' }));
    return { unchanged: false, url, hasExternalDeps: false, cleanup: () => URL.revokeObjectURL?.(url) };
  }

  const { revokers, depsFingerprint } = await resolveGltfExternalResources(
    items,
    externalUris,
    bytes.byteLength,
    mediaContext,
    absDir,
    signal,
  );
  if (previousDepsFingerprint !== undefined && depsFingerprint === previousDepsFingerprint) {
    for (const revoke of revokers) revoke();
    return { unchanged: true, depsFingerprint };
  }
  const rewritten = JSON.stringify(parsed);
  const url = URL.createObjectURL(new Blob([rewritten], { type: 'model/gltf+json' }));
  return {
    unchanged: false,
    url,
    hasExternalDeps: true,
    depsFingerprint,
    cleanup: () => {
      URL.revokeObjectURL?.(url);
      for (const revoke of revokers) revoke();
    },
  };
}

interface ModelViewerElement extends HTMLElement {
  zoom?: (keyPresses: number) => void;
  getCameraOrbit?: () => { theta: number; phi: number; radius: number };
  resetTurntableRotation?: (theta?: number) => void;
}

export interface ModelPreviewPaneProps {
  active?: boolean;
  visible?: boolean;
  bytes: Uint8Array;
  fingerprint: string;
  fileName: string;
  absDir?: string;
  mediaContext?: DesktopMediaContext;
  mediaRevision?: number;
  onExternalDepsChange?: (hasExternalDeps: boolean) => void;
  onViewSource?: () => void;
  onDownload: () => void;
  downloadDisabled: boolean;
}

export default function ModelPreviewPane({
  active = true,
  visible = active,
  bytes,
  fingerprint,
  fileName,
  absDir,
  mediaContext,
  mediaRevision = 0,
  onExternalDepsChange,
  onViewSource,
  onDownload,
  downloadDisabled,
}: ModelPreviewPaneProps) {
  const { t } = useI18n();
  const [webglAvailable] = useState(hasWebGlSupport);
  const [viewerReady, setViewerReady] = useState(isModelViewerDefined);
  const [modelLoaded, setModelLoaded] = useState(false);
  const [viewerImportFailed, setViewerImportFailed] = useState(false);
  const [modelRenderFailed, setModelRenderFailed] = useState(false);
  const [prepareFailed, setPrepareFailed] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const viewerRef = useRef<ModelViewerElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mediaContextRef = useRef(mediaContext);
  mediaContextRef.current = mediaContext;
  const onExternalDepsChangeRef = useRef(onExternalDepsChange);
  onExternalDepsChangeRef.current = onExternalDepsChange;
  const preparedRef = useRef<{
    url: string;
    hasExternalDeps: boolean;
    depsFingerprint?: string;
    sourceKey: string;
    revision: number;
    cleanup: () => void;
  } | null>(null);

  useEffect(
    () => () => {
      preparedRef.current?.cleanup();
      preparedRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!webglAvailable || !visible) return;
    const sourceKey = `${fileName}|${absDir ?? ''}|${fingerprint}|${retryNonce}`;
    const existing = preparedRef.current;
    const sameModelBytes = existing !== null && existing.sourceKey === sourceKey;
    if (sameModelBytes && (!existing.hasExternalDeps || existing.revision === mediaRevision)) {
      return;
    }

    const controller = new AbortController();
    const quietRefresh = sameModelBytes && existing.hasExternalDeps;
    const previousDepsFingerprint = quietRefresh ? existing.depsFingerprint : undefined;
    if (!quietRefresh) {
      existing?.cleanup();
      preparedRef.current = null;
      setBlobUrl(null);
      setPrepareFailed(false);
      setModelRenderFailed(false);
      setModelLoaded(false);
    }

    void prepareModelBlobUrl(
      bytes,
      fileName,
      mediaContextRef.current,
      absDir,
      controller.signal,
      previousDepsFingerprint,
    ).then(
      (prepared) => {
        if (controller.signal.aborted) {
          if (!prepared.unchanged) prepared.cleanup();
          return;
        }
        if (prepared.unchanged) {
          if (preparedRef.current && preparedRef.current.sourceKey === sourceKey) {
            preparedRef.current.revision = mediaRevision;
          }
          return;
        }
        const prev = preparedRef.current;
        preparedRef.current = {
          url: prepared.url,
          hasExternalDeps: prepared.hasExternalDeps,
          depsFingerprint: prepared.depsFingerprint,
          sourceKey,
          revision: mediaRevision,
          cleanup: prepared.cleanup,
        };
        setBlobUrl(prepared.url);
        onExternalDepsChangeRef.current?.(prepared.hasExternalDeps);
        setPrepareFailed(false);
        setModelRenderFailed(false);
        if (!quietRefresh) setModelLoaded(false);
        prev?.cleanup();
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (!quietRefresh || isPermanentModelError(error)) {
          preparedRef.current?.cleanup();
          preparedRef.current = null;
          setBlobUrl(null);
          setPrepareFailed(true);
        }
      },
    );

    return () => {
      controller.abort();
    };
  }, [bytes, fingerprint, fileName, absDir, webglAvailable, visible, retryNonce, mediaRevision]);

  useEffect(() => {
    if (!webglAvailable || !visible) return;
    if (viewerReady) {
      configureModelViewerCache();
      return;
    }
    let alive = true;
    void loadModelViewer(() => alive && activeRef.current).then(
      () => {
        if (alive) {
          setViewerImportFailed(false);
          setViewerReady(true);
        }
      },
      () => {
        if (alive) setViewerImportFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [webglAvailable, visible, viewerReady, retryNonce]);

  useLayoutEffect(() => {
    const el = viewerRef.current;
    if (!el) return;
    const onLoad = () => setModelLoaded(true);
    const onError = () => setModelRenderFailed(true);
    el.addEventListener('load', onLoad);
    el.addEventListener('error', onError);
    return () => {
      el.removeEventListener('load', onLoad);
      el.removeEventListener('error', onError);
    };
  }, [viewerReady, blobUrl, retryNonce]);

  const zoomModel = (steps: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    if (typeof viewer.zoom === 'function') {
      viewer.zoom(steps);
      return;
    }
    const orbit = viewer.getCameraOrbit?.();
    if (!orbit) return;
    const factor = steps > 0 ? 0.8 : 1.25;
    viewer.setAttribute(
      'camera-orbit',
      `${orbit.theta}rad ${orbit.phi}rad ${orbit.radius * factor}m`,
    );
  };

  const resetCamera = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.resetTurntableRotation?.(0);
    viewer.setAttribute('camera-orbit', '0deg 75deg auto');
    viewer.setAttribute('camera-target', 'auto auto auto');
    viewer.setAttribute('field-of-view', 'auto');
  };

  const failed = viewerImportFailed || modelRenderFailed || prepareFailed;
  if (!webglAvailable || failed) {
    return (
      <div className="nara-file-preview-status" role="status">
        <span className="nara-fp-empty-glyph" aria-hidden="true">
          <FileGlyph fileName={fileName} size={26} />
        </span>
        <span className="nara-fp-empty-name">{fileName}</span>
        <span className="nara-fp-empty-reason">
          {!webglAvailable ? t('filePreview.modelWebglUnavailable') : t('filePreview.modelFailed')}
        </span>
        <div className="nara-fp-error-actions">
          {onViewSource && (
            <button type="button" className="nara-btn-secondary" onClick={onViewSource}>
              <Code2 size={14} aria-hidden="true" />
              <span>{t('filePreview.viewSource')}</span>
            </button>
          )}
          {webglAvailable && (
            <button
              type="button"
              className="nara-btn-secondary"
              onClick={() => {
                setViewerImportFailed(false);
                setModelRenderFailed(false);
                setPrepareFailed(false);
                setModelLoaded(false);
                setRetryNonce((n) => n + 1);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>{t('remoteDesktop.retry')}</span>
            </button>
          )}
          <button
            type="button"
            className="nara-btn-secondary"
            onClick={onDownload}
            disabled={downloadDisabled}
            aria-label={t('composer.attachDownload', { name: fileName })}
          >
            <Download size={14} aria-hidden="true" />
            <span>{t('composer.attachDownload', { name: fileName })}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="nara-fp-model">
      <div className="nara-fp-model-stage">
        {viewerReady && blobUrl && (
          <model-viewer
            key={retryNonce}
            ref={(el) => {
              viewerRef.current = el as ModelViewerElement | null;
            }}
            src={blobUrl}
            alt={fileName}
            autoplay
            camera-controls
            {...(autoRotate ? { 'auto-rotate': true, 'auto-rotate-delay': 0 } : {})}
            interaction-prompt="none"
            shadow-intensity={0.8}
            exposure={1}
            loading="eager"
            reveal="auto"
            className="nara-fp-model-canvas"
          />
        )}
        {(!viewerReady || !modelLoaded) && (
          <div className="nara-fp-model-loading" role="status" aria-busy="true">
            <span className="nara-svg-loading-dot" aria-hidden="true" />
            <span>{t('filePreview.modelLoading')}</span>
          </div>
        )}
      </div>

      <div className="nara-fp-viewer-footer">
        <div className="nara-fp-viewer-group">
          <button
            type="button"
            className="nara-fp-viewer-btn"
            onClick={() => zoomModel(-3)}
            aria-label={t('svgBlock.zoomOut')}
            title={t('svgBlock.zoomOut')}
          >
            <Minus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="nara-fp-viewer-btn"
            onClick={resetCamera}
            aria-label={t('filePreview.modelResetView')}
            title={t('filePreview.modelResetView')}
          >
            <RotateCcw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="nara-fp-viewer-btn"
            onClick={() => zoomModel(3)}
            aria-label={t('svgBlock.zoomIn')}
            title={t('svgBlock.zoomIn')}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </div>

        <span className="nara-fp-viewer-sep" aria-hidden="true" />

        <div className="nara-fp-viewer-group">
          <button
            type="button"
            className={`nara-fp-viewer-btn ${autoRotate ? 'is-on' : ''}`}
            aria-pressed={autoRotate}
            onClick={() => setAutoRotate((prev) => !prev)}
            aria-label={t('filePreview.modelAutoRotate')}
            title={t('filePreview.modelAutoRotate')}
          >
            <Orbit size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
