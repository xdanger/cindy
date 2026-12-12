import { raceWithAbort } from '../../browserUtils';
import { OSS_ATTACHMENT_MAX_BYTES } from '@cindy/device-link';
import { isAgentNetMediaReference, parseAgentNetMediaKey } from '@cindy/agent-net-protocol';
import {
  buildUploadedAttachment,
  extractAttachmentOssKey,
  resolveUploadMimeType,
  uploadExtForName,
  type NaraSerializedAttachment,
} from '../../attachments';
import {
  compressBrowserImageForUpload,
  computeOfficialAgentNetSlot,
  formatMediaUploadError,
  sentMediaPreviewCache,
  sha256BlobHex,
  uploadBrowserEncryptedMedia,
} from '../browserMedia';
import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  diagnosticsReporter,
  sanitizeMediaUploadDiagnosticErrorCode,
} from '../../diagnosticsReporter';
import { applyAgentNetExplicitRefusal } from './agentNetBoot';
import { LEGACY_PROXY_UPLOAD_MAX_BYTES } from './constants';
import {
  deleteLegacyMediaObject,
  uploadLegacyMediaDirect,
  uploadLegacyMediaViaProxy,
} from './legacyMediaUpload';
import type { ControllerContext } from './types';

function registerUploadedImagePreview(
  attachment: NaraSerializedAttachment,
  uploadBlob: Blob,
): void {
  if (attachment.category === 'image') {
    sentMediaPreviewCache.register(
      [attachment.url ?? attachment.path, `sha256:${attachment.sha256}`],
      uploadBlob,
      attachment.mimeType,
    );
  }
}

function recordUploadFailureDiagnostic(
  ctx: ControllerContext,
  params: {
    targetId: string;
    fileSize: number;
    transportTag: 'init' | 'agent-net' | 'legacy-oss';
    uploadStage: 'init' | 'directory' | 'agent-net' | 'legacy-oss';
    uploadStartedAt: number;
    isSameInitiatingSession: () => boolean;
    err: unknown;
  },
): void {
  ctx.log(
    'warn',
    `附件上传失败 [${params.transportTag}]（${params.fileSize} B，peer=${params.targetId.slice(0, 8)}）：${formatMediaUploadError(params.err)}`,
  );
  const errObj =
    typeof params.err === 'object' && params.err !== null
      ? (params.err as { code?: unknown; status?: unknown; upstreamStatus?: unknown })
      : null;
  if (!params.isSameInitiatingSession()) return;
  const diagCode = classifyMediaUploadErrorCode(params.err);
  const safeErrorCode = sanitizeMediaUploadDiagnosticErrorCode(errObj?.code);
  const errStatus =
    typeof errObj?.status === 'number' && Number.isFinite(errObj.status) ? errObj.status : null;
  const upstreamStatus =
    typeof errObj?.upstreamStatus === 'number' && Number.isFinite(errObj.upstreamStatus)
      ? errObj.upstreamStatus
      : null;
  diagnosticsReporter.record({
    level: 'error',
    category: 'media-error',
    code: diagCode,
    message: `Attachment upload failed (${diagCode})`,
    runnerId: params.targetId,
    meta: {
      transport: params.transportTag,
      stage: params.uploadStage,
      status: errStatus,
      ...(upstreamStatus !== null ? { upstreamStatus } : {}),
      ...(safeErrorCode !== null ? { errorCode: safeErrorCode } : {}),
      sizeBucket: bucketMediaSizeBytes(params.fileSize),
      durationMs: Math.max(0, Date.now() - params.uploadStartedAt),
    },
  });
}

export async function uploadControllerAttachment(
  ctx: ControllerContext,
  deviceId: string,
  file: File,
  opts?: {
    signal?: AbortSignal;
    onProgress?: (loadedBytes: number, totalBytes: number) => void;
    preserveOriginal?: boolean;
  },
): Promise<NaraSerializedAttachment> {
  const targetId = deviceId.trim();
  if (!targetId) throw new Error('Target device is required');
  if (!Number.isSafeInteger(file.size) || file.size <= 0) {
    throw new Error('Cannot upload an empty file');
  }
  if (file.size > OSS_ATTACHMENT_MAX_BYTES) {
    throw new Error('File exceeds the 2 GB attachment limit');
  }

  let transportTag: 'init' | 'agent-net' | 'legacy-oss' = 'init';
  let uploadStage: 'init' | 'directory' | 'agent-net' | 'legacy-oss' = 'init';
  const uploadStartedAt = Date.now();
  const startGen = ctx.startGeneration;
  const startRegion = ctx.auth.getRegion();
  const startUserId = ctx.auth.getUserId();
  const isSameInitiatingSession = () =>
    ctx.startGeneration === startGen &&
    ctx.auth.getRegion() === startRegion &&
    ctx.auth.getUserId() === startUserId;
  const assertSameSession = () => {
    if (!isSameInitiatingSession()) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
  };
  const assertCurrent = () => {
    opts?.signal?.throwIfAborted();
    assertSameSession();
  };

  try {
    assertCurrent();
    if (ctx.startInFlight) {
      await raceWithAbort(ctx.startInFlight.catch(() => undefined), opts?.signal);
    }
    assertCurrent();
    const inferredMime = resolveUploadMimeType(file.name, file.type || undefined);
    const compressed = opts?.preserveOriginal
      ? null
      : await compressBrowserImageForUpload(file, inferredMime, {
          signal: opts?.signal,
        });
    assertCurrent();
    const uploadBlob: Blob = compressed?.blob ?? file;
    const contentType = compressed?.mimeType ?? inferredMime;
    const peerFallbackAuthenticated = ctx.isPeerAgentNetFallbackAuthenticated(targetId);

    if (
      !peerFallbackAuthenticated &&
      !ctx.agentNetRefused &&
      (!ctx.agentNetApi || !ctx.agentNetIdentity) &&
      startUserId &&
      (ctx.agentNetMemberInFlight !== null || ctx.client !== null)
    ) {
      try {
        await raceWithAbort(
          ctx.ensureAgentNetMemberSingleFlight(startRegion, startUserId, startGen),
          opts?.signal,
        );
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        assertSameSession();
        const msg = err instanceof Error ? err.message : String(err);
        if (applyAgentNetExplicitRefusal(ctx, err)) {
          ctx.log('warn', `Agent-Net 拒绝此设备 (${msg})，附件上传回退到 Device Link`);
        } else {
          throw err;
        }
      }
      assertCurrent();
    }

    uploadStage = 'directory';
    const { cert: peerCert, directoryUnavailable } = peerFallbackAuthenticated
      ? { cert: null, directoryUnavailable: false }
      : await ctx.resolvePeerAgentNetCertificate(targetId, assertCurrent, opts?.signal);
    assertCurrent();

    if (
      !peerCert &&
      !peerFallbackAuthenticated &&
      !ctx.agentNetRefused &&
      (ctx.isKnownAgentNetPeer(targetId) || directoryUnavailable)
    ) {
      throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    }

    if (peerCert && ctx.agentNetApi && ctx.agentNetIdentity) {
      transportTag = 'agent-net';
      uploadStage = 'agent-net';
      const slot = computeOfficialAgentNetSlot(
        startRegion,
        ctx.auth.getPublicEndpoints().agentNetApiBaseUrl,
      );
      const uploaded = await uploadBrowserEncryptedMedia({
        api: ctx.agentNetApi,
        identity: ctx.agentNetIdentity,
        slot,
        recipientDeviceId: targetId,
        recipientTransportKey: peerCert.transportKey,
        size: uploadBlob.size,
        contentType,
        read: async (offset, length) =>
          new Uint8Array(await uploadBlob.slice(offset, offset + length).arrayBuffer()),
        signal: opts?.signal,
        onProgress: (loaded) => opts?.onProgress?.(loaded, uploadBlob.size),
        assertCurrent,
        chunkRetryDelayMs: ctx.mediaRetryDelayMs,
        onChunkRetry: (err) => {
          ctx.log(
            'warn',
            `附件分片上传瞬时失败，正在重试 [agent-net]（${uploadBlob.size} B，peer=${targetId.slice(0, 8)}）：${formatMediaUploadError(err)}`,
          );
        },
      });
      assertCurrent();
      const attachment = buildUploadedAttachment({
        ossKey: uploaded.key,
        name: file.name,
        size: uploadBlob.size,
        sha256: uploaded.sha256,
        mimeType: contentType,
      });
      registerUploadedImagePreview(attachment, uploadBlob);
      return attachment;
    }

    transportTag = 'legacy-oss';
    uploadStage = 'legacy-oss';
    const sha256 = await sha256BlobHex(uploadBlob, { signal: opts?.signal });
    assertCurrent();
    const ext = uploadExtForName(file.name, contentType);
    const key =
      uploadBlob.size <= LEGACY_PROXY_UPLOAD_MAX_BYTES
        ? await uploadLegacyMediaViaProxy(ctx, uploadBlob, contentType, ext, {
            signal: opts?.signal,
            assertCurrent,
            assertSameSession,
          })
        : await uploadLegacyMediaDirect(ctx, uploadBlob, contentType, ext, {
            signal: opts?.signal,
            assertCurrent,
            assertSameSession,
          });
    try {
      assertCurrent();
      opts?.onProgress?.(uploadBlob.size, uploadBlob.size);
      const attachment = buildUploadedAttachment({
        ossKey: key,
        name: file.name,
        size: uploadBlob.size,
        sha256,
        mimeType: contentType,
      });
      registerUploadedImagePreview(attachment, uploadBlob);
      return attachment;
    } catch (err) {
      await deleteLegacyMediaObject(ctx, key, assertSameSession);
      throw err;
    }
  } catch (err) {
    if (!opts?.signal?.aborted) {
      recordUploadFailureDiagnostic(ctx, {
        targetId,
        fileSize: file.size,
        transportTag,
        uploadStage,
        uploadStartedAt,
        isSameInitiatingSession,
        err,
      });
    }
    throw err;
  }
}

export async function discardControllerUploadedAttachment(
  ctx: ControllerContext,
  attachment: { path: string },
): Promise<void> {
  const ossKey = extractAttachmentOssKey(attachment.path);
  if (!ossKey) return;
  if (isAgentNetMediaReference(ossKey)) {
    const parsed = parseAgentNetMediaKey(ossKey);
    if (parsed && ctx.agentNetApi) {
      await ctx.agentNetApi
        .request('DELETE', `/media/${encodeURIComponent(parsed.id)}`, undefined, {
          signal: AbortSignal.timeout(3_000),
        })
        .catch(() => undefined);
    }
    return;
  }
  await deleteLegacyMediaObject(ctx, ossKey);
}

