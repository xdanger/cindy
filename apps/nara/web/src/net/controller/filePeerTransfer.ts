import { raceWithAbort } from '../../browserUtils';
import {
  FILE_PEER_CHANNEL,
  FILE_PEER_PROGRESS_SAMPLE_MS,
  FILE_PEER_WRITE_BATCH_BYTES,
  createFileTransferWatchdog,
  resolveRemoteInvokeTimeoutMs,
  type FilePeerPreview,
  type FilePeerVideoCompat,
} from '@cindy/device-link';
import { resolvePeerVideoCompat } from '../../videoCompat';
import {
  MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
  createMediaExceedsMaxBytesError,
} from '../browserMedia';
import { decodeBase64Into as decodeBase64SliceInto } from '../browserCrypto';
import { sleepWithAbort } from './constants';
import { isOutboundOnAgentNetSession } from './mediaGuard';
import type { ControllerContext, FilePeerCapsResult } from './types';

const STREAM_READS_IN_FLIGHT_DIRECT = 4;
const STREAM_READS_IN_FLIGHT_RELAY = 2;

function createFilePeerWatchdogError(reason: 'stalled' | 'slow'): Error & { code: string } {
  const code = reason === 'slow' ? 'FILE_PEER_SLOW' : 'FILE_PEER_STALLED';
  return Object.assign(new Error(code), { code });
}

export function enqueueFilePeerTransfer<T>(
  ctx: ControllerContext,
  deviceId: string,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return ctx.filePeerQueues.enqueue(deviceId, work, signal);
}

export async function getFilePeerCaps(
  ctx: ControllerContext,
  deviceId: string,
  startGen: number,
  signal?: AbortSignal,
): Promise<FilePeerCapsResult> {
  const epoch = ctx.peerLinkEpochs.get(deviceId) ?? 0;
  const cached = ctx.filePeerCaps.get(deviceId);
  if (cached && cached.epoch === epoch) {
    return {
      supported: cached.supported,
      streamTransport: cached.streamTransport,
      transientError: null,
    };
  }

  let flight = ctx.filePeerCapsInFlight.get(deviceId);
  if (!flight || flight.epoch !== epoch) {
    const created = {
      epoch,
      promise: ctx
        .invoke<{ version?: unknown; streamTransport?: unknown }>(deviceId, FILE_PEER_CHANNEL, [
          { action: 'caps' },
        ])
        .then((caps) => {
          if (ctx.startGeneration !== startGen) {
            return { supported: false, streamTransport: false, transientError: null };
          }
          const supported = Boolean(caps && typeof caps === 'object');
          const streamTransport = caps?.streamTransport === true;
          ctx.filePeerCaps.set(deviceId, {
            epoch: ctx.peerLinkEpochs.get(deviceId) ?? epoch,
            supported,
            streamTransport,
          });
          return { supported, streamTransport, transientError: null };
        })
        .catch((error: unknown) => {
          if (ctx.startGeneration !== startGen) {
            return { supported: false, streamTransport: false, transientError: error };
          }
          const code =
            error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
          if (code === 'CHANNEL_NOT_ALLOWED') {
            ctx.filePeerCaps.set(deviceId, {
              epoch: ctx.peerLinkEpochs.get(deviceId) ?? epoch,
              supported: false,
              streamTransport: false,
            });
            return { supported: false, streamTransport: false, transientError: null };
          }
          return { supported: false, streamTransport: false, transientError: error };
        })
        .finally(() => {
          if (ctx.filePeerCapsInFlight.get(deviceId) === created) {
            ctx.filePeerCapsInFlight.delete(deviceId);
          }
        }),
    };
    ctx.filePeerCapsInFlight.set(deviceId, created);
    flight = created;
  }

  const result = await raceWithAbort(flight.promise, signal);
  signal?.throwIfAborted();
  if (ctx.startGeneration !== startGen) {
    throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
  }
  return result;
}

export function fetchMediaViaFilePeer(
  ctx: ControllerContext,
  deviceId: string,
  url: string,
  expectedMimeType: string | undefined,
  maxBytes: number,
  startGen: number,
  signal?: AbortSignal,
  preview?: FilePeerPreview,
  videoCompat?: FilePeerVideoCompat,
): Promise<{ url: string; mimeType: string; size: number; revoke: () => void }> {
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (ctx.startGeneration !== startGen) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
  };

  return enqueueFilePeerTransfer(ctx, deviceId, signal, async () => {
    assertCurrent();
    const sessionLinks = ctx.sessionLinks;
    const pinnedStreamId = sessionLinks?.sessionStreamId?.(deviceId) ?? null;
    const isSameSession = (): boolean => {
      if (ctx.startGeneration !== startGen) return false;
      if (!isOutboundOnAgentNetSession(ctx, deviceId)) return false;
      if (ctx.sessionLinks !== sessionLinks) return false;
      if (pinnedStreamId !== null && sessionLinks?.sessionStreamId?.(deviceId) !== pinnedStreamId) {
        return false;
      }
      return true;
    };
    if (!isSameSession()) {
      throw new Error('FILE_PEER_UNAVAILABLE');
    }

    const invokeOnPinnedSession = async <T = unknown>(
      args: unknown[],
      assertWanted?: () => void,
    ): Promise<T> => {
      if (!isSameSession()) {
        throw new Error('FILE_PEER_UNAVAILABLE');
      }
      if (sessionLinks && typeof sessionLinks.invoke === 'function') {
        const timeoutMs = resolveRemoteInvokeTimeoutMs(FILE_PEER_CHANNEL, args, 'desktop');
        const res = await sessionLinks.invoke(
          deviceId,
          { channel: FILE_PEER_CHANNEL, args },
          timeoutMs,
          {
            preSend: () => {
              if (!isSameSession()) {
                throw new Error('FILE_PEER_UNAVAILABLE');
              }
              assertWanted?.();
            },
          },
        );
        if (!res.ok) {
          const code = res.error?.code ?? 'REMOTE_ERROR';
          const message = res.error?.message ?? 'Remote invocation failed';
          throw Object.assign(new Error(`[${code}] ${message}`), { code, deviceAnswered: true });
        }
        return res.result as T;
      }
      return ctx.invoke<T>(deviceId, FILE_PEER_CHANNEL, args);
    };

    let connection: string | null = null;
    let closeSent = false;
    const closePinnedConnection = (targetConnection: string | null) => {
      if (
        !targetConnection ||
        closeSent ||
        !isSameSession() ||
        ctx.isPeerOutboundExplicitlyClosed?.(deviceId)
      ) {
        return;
      }
      closeSent = true;
      void invokeOnPinnedSession([{ action: 'close', connection: targetConnection }]).catch(
        () => undefined,
      );
    };
    const openStreamConn = async (): Promise<string> => {
      const openPromise = invokeOnPinnedSession<{ connection?: unknown }>([
        { action: 'stream-open' },
      ]);
      openPromise.catch(() => undefined);
      let opened: { connection?: unknown };
      try {
        opened = await raceWithAbort(openPromise, signal);
      } catch (err) {
        void openPromise
          .then((lateOpened) => {
            if (
              typeof lateOpened?.connection === 'string' &&
              lateOpened.connection &&
              isSameSession() &&
              !ctx.isPeerOutboundExplicitlyClosed?.(deviceId)
            ) {
              void invokeOnPinnedSession([
                { action: 'close', connection: lateOpened.connection },
              ]).catch(() => undefined);
            }
          })
          .catch(() => undefined);
        throw err;
      }
      if (typeof opened?.connection !== 'string' || !opened.connection) {
        throw new Error('FILE_PEER_UNAVAILABLE');
      }
      connection = opened.connection;
      assertCurrent();
      return connection;
    };

    try {
      try {
        connection = await openStreamConn();
      } catch (err) {
        if (signal?.aborted || ctx.startGeneration !== startGen || !isSameSession()) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('FILE_PEER_UNAVAILABLE') && !msg.includes('FILE_PEER_BUSY')) throw err;
        await sleepWithAbort(400, signal);
        assertCurrent();
        connection = await openStreamConn();
      }

      const effectiveVideoCompat = resolvePeerVideoCompat(deviceId, videoCompat);
      const openedFile = await raceWithAbort(
        invokeOnPinnedSession<{
          ticket?: unknown;
          size?: unknown;
          mimeType?: unknown;
        }>([
          {
            action: 'open',
            connection,
            url,
            ...(preview ? { preview } : {}),
            ...(effectiveVideoCompat ? { videoCompat: effectiveVideoCompat } : {}),
          },
        ]),
        signal,
      );
      assertCurrent();

      const ticket = typeof openedFile?.ticket === 'string' ? openedFile.ticket : '';
      const size = typeof openedFile?.size === 'number' ? openedFile.size : -1;
      if (!ticket || !Number.isSafeInteger(size) || size < 0) {
        throw new Error('FILE_PEER_UNAVAILABLE');
      }
      if (size > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
        throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
      }
      if (size > maxBytes) {
        throw createMediaExceedsMaxBytesError(size, maxBytes);
      }

      const mimeType =
        typeof openedFile?.mimeType === 'string' && openedFile.mimeType
          ? openedFile.mimeType
          : expectedMimeType || 'application/octet-stream';
      const out = new Uint8Array(size);
      const maxInFlight = () =>
        ctx.agentNetSocket?.pathTo?.(deviceId) === 'direct'
          ? STREAM_READS_IN_FLIGHT_DIRECT
          : STREAM_READS_IN_FLIGHT_RELAY;
      const queue: Array<{ offset: number; bytes: number; data: Promise<unknown> }> = [];
      let next = 0;
      let written = 0;
      let queuedEnd = false;
      const transferAbort = new AbortController();
      const onCallerAbort = () => {
        transferAbort.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (signal) {
        if (signal.aborted) {
          onCallerAbort();
        } else {
          signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
      let receiving = true;
      const assertReceiving = () => {
        transferAbort.signal.throwIfAborted();
        if (!receiving) throw new Error('FILE_PEER_UNAVAILABLE');
      };
      const watch = createFileTransferWatchdog(Date.now, { totalBytes: size });
      let watchdogError: Error | null = null;
      const checkWatchdog = () => {
        if (watchdogError || signal?.aborted || ctx.startGeneration !== startGen) return;
        const reason = watch(written);
        if (reason) {
          watchdogError = createFilePeerWatchdogError(reason);
          transferAbort.abort(watchdogError);
        }
      };
      const watchdogTimer = setInterval(checkWatchdog, FILE_PEER_PROGRESS_SAMPLE_MS);

      const fill = () => {
        const limit = maxInFlight();
        while (
          queue.length < limit &&
          !queuedEnd &&
          !signal?.aborted &&
          !transferAbort.signal.aborted &&
          isSameSession()
        ) {
          const bytes = Math.min(FILE_PEER_WRITE_BATCH_BYTES, size - next);
          const data = invokeOnPinnedSession<unknown>([
            {
              action: 'stream-read',
              connection,
              ticket,
              offset: next,
              maxBytes: Math.max(1, bytes),
            },
          ], assertReceiving);
          data.catch(() => undefined);
          queue.push({ offset: next, bytes, data });
          next += bytes;
          if (bytes === 0) queuedEnd = true;
        }
      };

      try {
        fill();
        while (queue.length > 0) {
          assertCurrent();
          if (watchdogError) {
            throw watchdogError;
          }
          const block = queue.shift()!;
          const base64 = await raceWithAbort(block.data, transferAbort.signal);
          assertCurrent();
          if (watchdogError) {
            throw watchdogError;
          }
          if (typeof base64 !== 'string') {
            throw new Error('FILE_PEER_BLOCK');
          }
          if (block.bytes === 0) {
            if (base64 !== '') {
              throw new Error('FILE_PEER_BLOCK');
            }
            break;
          }
          if (!decodeBase64SliceInto(base64, out, block.offset, block.bytes)) {
            throw new Error('FILE_PEER_BLOCK');
          }
          written += block.bytes;
          checkWatchdog();
          if (watchdogError) {
            throw watchdogError;
          }
          fill();
        }
      } finally {
        receiving = false;
        clearInterval(watchdogTimer);
        signal?.removeEventListener('abort', onCallerAbort);
      }
      if (!queuedEnd) {
        throw new Error('FILE_PEER_UNAVAILABLE');
      }

      assertCurrent();
      const blob = new Blob([out], { type: mimeType });
      const objectUrl = URL.createObjectURL(blob);
      return {
        url: objectUrl,
        mimeType: blob.type || mimeType,
        size,
        revoke: () => URL.revokeObjectURL(objectUrl),
      };
    } finally {
      closePinnedConnection(connection);
    }
  });
}
