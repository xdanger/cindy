import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { AlertCircle, Check, Download, Pause, Play } from 'lucide-react';
import { api } from '../../api';
import {
  applyBrowserDownloadSizeCap,
  downloadDesktopMedia,
  downloadResolvedUrl,
  lookupSentMediaPreview,
} from '../../desktopMedia';
import { useI18n } from '../../i18n';
import type { DownloadStatus } from './helpers';

const MAX_RETAINED_AUDIO_LEASES = 2;
const activeAudioElements = new Set<HTMLAudioElement>();
let latestPlayRequestId = 0;
let nextAudioLeaseId = 0;

interface RetainedAudioLease {
  isPlaying: () => boolean;
  evict: () => void;
}

const retainedAudioLeases = new Map<number, RetainedAudioLease>();

function touchRetainedAudioLease(id: number, lease: RetainedAudioLease): void {
  retainedAudioLeases.delete(id);
  retainedAudioLeases.set(id, lease);
  if (retainedAudioLeases.size <= MAX_RETAINED_AUDIO_LEASES) return;
  for (const [candidateId, candidate] of retainedAudioLeases) {
    if (retainedAudioLeases.size <= MAX_RETAINED_AUDIO_LEASES) break;
    if (candidateId === id || candidate.isPlaying()) continue;
    retainedAudioLeases.delete(candidateId);
    candidate.evict();
  }
}

function dropRetainedAudioLease(id: number): void {
  retainedAudioLeases.delete(id);
}

function pauseOtherAudio(current: HTMLAudioElement | null): void {
  for (const other of activeAudioElements) {
    if (other !== current && !other.paused) {
      other.pause();
    }
  }
}

let activePendingAudioCancel: (() => void) | null = null;

function cancelActivePendingAudio(): void {
  const cancel = activePendingAudioCancel;
  activePendingAudioCancel = null;
  cancel?.();
}

function claimPlayRequest(current: HTMLAudioElement | null, cancelPending?: () => void): number {
  latestPlayRequestId += 1;
  cancelActivePendingAudio();
  if (cancelPending) activePendingAudioCancel = cancelPending;
  pauseOtherAudio(current);
  return latestPlayRequestId;
}

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

type AudioPhase = 'idle' | 'loading' | 'ready' | 'error';

interface ResolvedAudioEntry {
  url: string;
  mimeType?: string;
  expiresAt?: number;
  seq: number;
}

function isAudioEntryUnexpired(entry: ResolvedAudioEntry | null): boolean {
  return entry !== null && (entry.expiresAt === undefined || Date.now() < entry.expiresAt);
}

export function DesktopAudioCard({
  executorId,
  executorOnline,
  fetchUrl,
  fileName,
  visible = true,
}: {
  executorId: string;
  executorOnline: boolean;
  fetchUrl: string;
  fileName: string;
  visible?: boolean;
}) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cancelPendingRef = useRef<(() => void) | null>(null);
  const revokeRef = useRef<(() => void) | null>(null);
  const leaseIdRef = useRef<number | null>(null);
  if (leaseIdRef.current === null) {
    nextAudioLeaseId += 1;
    leaseIdRef.current = nextAudioLeaseId;
  }
  const downloadAbortRef = useRef<AbortController | null>(null);
  const downloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoPlayRef = useRef(false);
  const pendingPlayRequestRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const needsReloadRef = useRef(false);
  const resumeTimeRef = useRef<number | null>(null);

  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden,
  );
  const effectivelyVisible = visible && pageVisible;
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [phase, setPhase] = useState<AudioPhase>('idle');
  const [mediaEntry, setMediaEntry] = useState<ResolvedAudioEntry | null>(null);
  const [playing, setPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const playingRef = useRef(false);
  playingRef.current = playing;
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [downloadStatus, setDownloadStatus] = useState<DownloadStatus>('idle');
  const blobUrl = mediaEntry?.url ?? null;

  const releaseBlob = useCallback(() => {
    if (leaseIdRef.current !== null) dropRetainedAudioLease(leaseIdRef.current);
    const revoke = revokeRef.current;
    revokeRef.current = null;
    revoke?.();
  }, []);

  const evictRetainedBlob = useCallback(() => {
    const el = audioRef.current;
    if (el) {
      if (!el.ended && Number.isFinite(el.currentTime) && el.currentTime > 0) {
        resumeTimeRef.current = el.currentTime;
        setCurrentTime(el.currentTime);
      }
      el.pause();
    }
    autoPlayRef.current = false;
    pendingPlayRequestRef.current = 0;
    releaseBlob();
    setMediaEntry(null);
    setPlaying(false);
    setAutoplayBlocked(false);
    setPhase((prev) => (prev === 'ready' ? 'idle' : prev));
  }, [releaseBlob]);

  const evictRetainedBlobRef = useRef(evictRetainedBlob);
  evictRetainedBlobRef.current = evictRetainedBlob;

  const registerBlobLease = useCallback(() => {
    if (!revokeRef.current || leaseIdRef.current === null) return;
    touchRetainedAudioLease(leaseIdRef.current, {
      isPlaying: () =>
        playingRef.current || (autoPlayRef.current && pendingPlayRequestRef.current === latestPlayRequestId),
      evict: () => evictRetainedBlobRef.current(),
    });
  }, []);

  const clearPendingCancel = useCallback(() => {
    const cancel = cancelPendingRef.current;
    cancelPendingRef.current = null;
    if (cancel && activePendingAudioCancel === cancel) {
      activePendingAudioCancel = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPendingCancel();
      abortRef.current?.abort();
      abortRef.current = null;
      downloadAbortRef.current?.abort();
      if (downloadTimerRef.current !== null) clearTimeout(downloadTimerRef.current);
      releaseBlob();
    };
  }, [clearPendingCancel, releaseBlob]);

  useEffect(() => {
    clearPendingCancel();
    abortRef.current?.abort();
    abortRef.current = null;
    autoPlayRef.current = false;
    pendingPlayRequestRef.current = 0;
    resumeTimeRef.current = null;
    audioRef.current?.pause();
    releaseBlob();
    setMediaEntry(null);
    setPhase('idle');
    setPlaying(false);
    setAutoplayBlocked(false);
    setCurrentTime(0);
    setDuration(0);
  }, [executorId, fetchUrl, clearPendingCancel, releaseBlob]);

  const suspendForHidden = useCallback(() => {
    if (abortRef.current) {
      clearPendingCancel();
      abortRef.current.abort();
      abortRef.current = null;
      autoPlayRef.current = false;
      pendingPlayRequestRef.current = 0;
      setPhase((prev) => (prev === 'loading' ? 'idle' : prev));
    }
    if (revokeRef.current) {
      evictRetainedBlob();
    } else {
      autoPlayRef.current = false;
      pendingPlayRequestRef.current = 0;
      audioRef.current?.pause();
    }
  }, [clearPendingCancel, evictRetainedBlob]);

  useEffect(() => {
    if (effectivelyVisible) return;
    suspendForHidden();
  }, [effectivelyVisible, suspendForHidden]);

  useEffect(() => {
    if (!effectivelyVisible) {
      if (typeof IntersectionObserver !== 'undefined') setInView(false);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (latest) setInView(latest.isIntersecting);
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [effectivelyVisible]);

  useEffect(() => {
    if (inView || playing || !revokeRef.current) return;
    evictRetainedBlob();
  }, [inView, playing, evictRetainedBlob]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.hidden) {
        suspendForHidden();
      }
      setPageVisible(!document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [suspendForHidden]);

  const mediaSeq = mediaEntry?.seq ?? 0;

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !blobUrl) return;
    activeAudioElements.add(el);
    const onPlay = () => {
      pauseOtherAudio(el);
      registerBlobLease();
      setAutoplayBlocked(false);
      setPlaying(true);
    };
    const onPause = () => setPlaying(false);
    const onEnded = () => {
      resumeTimeRef.current = null;
      setPlaying(false);
      setCurrentTime(0);
    };
    const applyPendingResume = () => {
      const pendingResume = resumeTimeRef.current;
      if (pendingResume === null || pendingResume <= 0) return;
      resumeTimeRef.current = null;
      const clamped =
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.min(pendingResume, Math.max(0, el.duration - 0.1))
          : pendingResume;
      if (clamped > 0) {
        try {
          el.currentTime = clamped;
          setCurrentTime(clamped);
        } catch {
          resumeTimeRef.current = pendingResume;
        }
      }
    };
    const onTime = () => {
      if (resumeTimeRef.current !== null && el.currentTime === 0) return;
      setCurrentTime(el.currentTime);
    };
    const onMeta = (event: Event) => {
      const hasFiniteDuration = Number.isFinite(el.duration) && el.duration > 0;
      if (hasFiniteDuration) setDuration(el.duration);
      if (event.type === 'loadedmetadata' || el.readyState >= 1 || hasFiniteDuration) {
        applyPendingResume();
      }
    };
    const onError = () => {
      needsReloadRef.current = true;
      setPlaying(false);
      setPhase('error');
    };
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('loadedmetadata', onMeta);
    el.addEventListener('durationchange', onMeta);
    el.addEventListener('error', onError);
    if (needsReloadRef.current) {
      needsReloadRef.current = false;
      el.load?.();
    } else if (el.readyState >= 1) {
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
      applyPendingResume();
    }
    if (autoPlayRef.current) {
      const requestId = pendingPlayRequestRef.current;
      autoPlayRef.current = false;
      pendingPlayRequestRef.current = 0;
      const pageHidden = typeof document !== 'undefined' && document.hidden;
      if (requestId > 0 && requestId === latestPlayRequestId && !pageHidden) {
        pauseOtherAudio(el);
        void el.play().catch((err: unknown) => {
          setPlaying(false);
          const name = err instanceof Error ? err.name : '';
          if (name === 'NotAllowedError') {
            setAutoplayBlocked(true);
          } else if (name && name !== 'AbortError') {
            needsReloadRef.current = true;
            setPhase('error');
          }
        });
      }
    }
    return () => {
      activeAudioElements.delete(el);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('loadedmetadata', onMeta);
      el.removeEventListener('durationchange', onMeta);
      el.removeEventListener('error', onError);
    };
  }, [blobUrl, mediaSeq, registerBlobLease]);

  const handleTogglePlay = useCallback(() => {
    if (phase === 'loading') {
      clearPendingCancel();
      abortRef.current?.abort();
      abortRef.current = null;
      autoPlayRef.current = false;
      pendingPlayRequestRef.current = 0;
      setPhase('idle');
      return;
    }
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
      return;
    }
    if (phase === 'ready' && isAudioEntryUnexpired(mediaEntry) && audioRef.current) {
      const el = audioRef.current;
      setAutoplayBlocked(false);
      claimPlayRequest(el);
      void el.play().catch((err: unknown) => {
        setPlaying(false);
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError') {
          setAutoplayBlocked(true);
        } else if (name && name !== 'AbortError') {
          needsReloadRef.current = true;
          setPhase('error');
        }
      });
      return;
    }
    const localHit = lookupSentMediaPreview(fetchUrl);
    if (!executorOnline && !localHit) return;

    const existingEl = audioRef.current;
    if (existingEl && !existingEl.ended && existingEl.currentTime > 0) {
      resumeTimeRef.current = existingEl.currentTime;
    } else if (currentTime > 0 && (duration <= 0 || currentTime < duration)) {
      resumeTimeRef.current = currentTime;
    } else if (
      !(
        resumeTimeRef.current !== null &&
        resumeTimeRef.current > 0 &&
        (duration <= 0 || resumeTimeRef.current < duration)
      )
    ) {
      resumeTimeRef.current = null;
    }

    clearPendingCancel();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const cancelPending = () => {
      if (cancelPendingRef.current === cancelPending) cancelPendingRef.current = null;
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
      autoPlayRef.current = false;
      pendingPlayRequestRef.current = 0;
      setPhase((prev) => (prev === 'loading' ? 'idle' : prev));
    };
    cancelPendingRef.current = cancelPending;
    const requestId = claimPlayRequest(null, cancelPending);
    pendingPlayRequestRef.current = requestId;
    autoPlayRef.current = true;
    setAutoplayBlocked(false);
    setPhase('loading');

    void api
      .fetchRemoteMedia(executorId, applyBrowserDownloadSizeCap(fetchUrl), {
        thumbnail: false,
        signal: controller.signal,
      })
      .then((fetched) => {
        const hiddenNow = typeof document !== 'undefined' && document.hidden;
        if (controller.signal.aborted || hiddenNow || requestId !== latestPlayRequestId) {
          fetched.revoke?.();
          if (pendingPlayRequestRef.current === requestId) {
            autoPlayRef.current = false;
            pendingPlayRequestRef.current = 0;
            setPhase((prev) => (prev === 'loading' ? 'idle' : prev));
          }
          return;
        }
        releaseBlob();
        revokeRef.current = fetched.revoke ?? null;
        registerBlobLease();
        fetchSeqRef.current += 1;
        setMediaEntry({
          url: fetched.url,
          mimeType: fetched.mimeType,
          expiresAt: fetched.expiresAt,
          seq: fetchSeqRef.current,
        });
        setPhase('ready');
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        autoPlayRef.current = false;
        pendingPlayRequestRef.current = 0;
        setPhase('error');
      })
      .finally(() => {
        if (cancelPendingRef.current === cancelPending) clearPendingCancel();
        if (abortRef.current === controller) abortRef.current = null;
      });
  }, [
    phase,
    mediaEntry,
    executorId,
    executorOnline,
    fetchUrl,
    clearPendingCancel,
    releaseBlob,
    registerBlobLease,
    currentTime,
    duration,
  ]);

  const handleDownload = useCallback(() => {
    if (downloadStatus === 'downloading') return;
    const entryUsable = isAudioEntryUnexpired(mediaEntry);
    const localHit = lookupSentMediaPreview(fetchUrl);
    if (!entryUsable && !executorOnline && !localHit) return;

    downloadAbortRef.current?.abort();
    if (downloadTimerRef.current !== null) {
      clearTimeout(downloadTimerRef.current);
      downloadTimerRef.current = null;
    }
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadStatus('downloading');

    const freshDownload = () =>
      downloadDesktopMedia({
        executorId,
        fetchUrl,
        fileName,
        signal: controller.signal,
      });

    const runDownload = async (): Promise<void> => {
      if (mediaEntry && entryUsable) {
        try {
          await downloadResolvedUrl(mediaEntry.url, fileName, {
            mimeType: mediaEntry.mimeType,
            signal: controller.signal,
          });
          return;
        } catch (err) {
          if (
            controller.signal.aborted ||
            !executorOnline ||
            mediaEntry.url.startsWith('blob:') ||
            mediaEntry.url.startsWith('data:')
          ) {
            throw err;
          }
          await freshDownload();
          return;
        }
      }
      await freshDownload();
    };

    void runDownload().then(
      () => {
        if (controller.signal.aborted) return;
        setDownloadStatus('done');
        downloadTimerRef.current = setTimeout(() => {
          downloadTimerRef.current = null;
          setDownloadStatus('idle');
        }, 1800);
      },
      () => {
        if (controller.signal.aborted) return;
        setDownloadStatus('error');
      },
    );
  }, [downloadStatus, mediaEntry, executorId, executorOnline, fetchUrl, fileName]);

  const hasLocalCached = Boolean(lookupSentMediaPreview(fetchUrl));
  const entryUsable = isAudioEntryUnexpired(mediaEntry);
  const playDisabled = !playing && !entryUsable && !executorOnline && !hasLocalCached;
  const downloadDisabled =
    downloadStatus === 'downloading' || (!entryUsable && !executorOnline && !hasLocalCached);

  const playLabel =
    phase === 'loading'
      ? t('audioCard.loading')
      : playing
        ? t('audioCard.pause')
        : playDisabled
          ? `${fileName} — ${t('composer.attachOffline')}`
          : t('audioCard.play');

  const downloadLabel =
    downloadStatus === 'downloading'
      ? t('composer.attachDownloading')
      : downloadStatus === 'error'
        ? t('composer.attachDownloadFailed')
        : downloadDisabled && !executorOnline
          ? `${fileName} — ${t('composer.attachOffline')}`
          : t('composer.attachDownload', { name: fileName });

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div
      ref={hostRef}
      data-audio-card
      className={`nara-audio-card ${phase === 'error' ? 'is-error' : ''} ${playDisabled ? 'is-offline' : ''}`}
    >
      <button
        type="button"
        className={`nara-audio-play-btn ${phase === 'loading' ? 'is-loading' : ''}`}
        disabled={playDisabled}
        aria-busy={phase === 'loading' || undefined}
        aria-label={playLabel}
        title={playLabel}
        onClick={handleTogglePlay}
      >
        {playing ? (
          <Pause size={13} fill="currentColor" aria-hidden="true" />
        ) : (
          <Play size={13} fill="currentColor" className="nara-audio-play-glyph" aria-hidden="true" />
        )}
      </button>

      <div className="nara-audio-main">
        <div className="nara-audio-meta">
          <span className="nara-audio-name" title={fileName}>
            {fileName}
          </span>
          <span className="nara-audio-time">
            {phase === 'error'
              ? t('audioCard.loadFailed')
              : autoplayBlocked
                ? t('audioCard.tapToPlay')
                : `${formatAudioTime(currentTime)} / ${formatAudioTime(duration)}`}
          </span>
        </div>

        <input
          type="range"
          className="nara-audio-scrubber"
          min={0}
          max={duration > 0 ? duration : 0}
          step={0.1}
          value={duration > 0 ? Math.min(currentTime, duration) : 0}
          disabled={phase !== 'ready' || duration <= 0}
          aria-label={t('audioCard.progress')}
          style={{ ['--nara-audio-progress' as string]: `${progressPct}%` } as CSSProperties}
          onChange={(event) => {
            const nextTime = Number(event.target.value);
            if (!audioRef.current || !Number.isFinite(nextTime)) return;
            resumeTimeRef.current = null;
            audioRef.current.currentTime = nextTime;
            setCurrentTime(nextTime);
          }}
        />
      </div>

      <button
        type="button"
        className={`nara-audio-dl-btn ${downloadStatus === 'done' ? 'is-done' : ''} ${downloadStatus === 'error' ? 'is-error' : ''} ${downloadStatus === 'downloading' ? 'is-loading' : ''}`}
        disabled={downloadDisabled}
        aria-label={downloadLabel}
        title={downloadLabel}
        onClick={handleDownload}
      >
        {downloadStatus === 'done' ? (
          <Check size={14} aria-hidden="true" />
        ) : downloadStatus === 'error' ? (
          <AlertCircle size={14} aria-hidden="true" />
        ) : (
          <Download size={14} aria-hidden="true" />
        )}
      </button>

      {blobUrl && <audio ref={audioRef} src={blobUrl} preload="metadata" className="nara-audio-el" />}
    </div>
  );
}
