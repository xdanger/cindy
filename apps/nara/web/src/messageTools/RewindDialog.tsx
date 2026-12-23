import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { isUncertainDeliveryError } from '../net/uncertainDelivery';
import { ActionModal } from '../components/ActionModal';
import { Spinner } from '../components/Spinner';
import { useI18n, type MessageKey } from '../i18n';
import {
  buildRewindCommitOptions,
  parseRewindPreview,
  readRewindErrorCode,
  rewindErrorKey,
  rewindRestoresFiles,
  type RewindCommitOptions,
  type RewindPreview,
} from '../rewind/rewindModel';

const VISIBLE_FILES = 4;
const STOP_SETTLE_MS = 8_000;
const IDLE_STOP_RETRY_MS = 1_000;

type Phase =
  | { kind: 'loading' }
  | { kind: 'running'; stopping: boolean }
  | { kind: 'ready'; preview: RewindPreview }
  | { kind: 'blocked'; reason: MessageKey };

function splitPath(absolute: string, rootDir = ''): { name: string; dir: string } {
  const inside = rootDir !== '' && /^[\\/]/.test(absolute.slice(rootDir.length));
  const path = inside && absolute.startsWith(rootDir) ? absolute.slice(rootDir.length + 1) : absolute;
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return { name: path.slice(cut + 1), dir: cut > 0 ? path.slice(0, cut) : '' };
}

export function RewindDialog({
  threadId,
  rootDir,
  clientId,
  running,
  onStop,
  onCommit,
  onClose,
}: {
  threadId: string;
  rootDir?: string;
  clientId: string;
  running: boolean;
  onStop: () => Promise<void>;
  onCommit: (preview: RewindPreview, opts: RewindCommitOptions) => Promise<void>;
  onClose: () => void;
}) {
  const { t, tp } = useI18n();
  const [phase, setPhase] = useState<Phase>(
    running ? { kind: 'running', stopping: false } : { kind: 'loading' },
  );
  const [restoreFiles, setRestoreFiles] = useState(true);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const requestRef = useRef(0);
  const runningRef = useRef(running);
  runningRef.current = running;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const aliveRef = useRef(false);
  const stopTimerRef = useRef<number | undefined>(undefined);

  const loadPreview = useCallback(async () => {
    const request = ++requestRef.current;
    setPhase({ kind: 'loading' });
    try {
      const preview = parseRewindPreview(await api.previewRewind(threadId, clientId));
      if (requestRef.current !== request) return;
      setPhase(
        preview.canRewind
          ? { kind: 'ready', preview }
          : {
              kind: 'blocked',
              reason: preview.error ? rewindErrorKey(preview.error) : 'rewind.error.unsupported',
            },
      );
    } catch (err) {
      if (requestRef.current !== request) return;
      setPhase(
        readRewindErrorCode(err) === 'SESSION_RUNNING'
          ? { kind: 'running', stopping: false }
          : { kind: 'blocked', reason: rewindErrorKey(err) },
      );
    }
  }, [threadId, clientId]);

  useEffect(() => {
    if (!running) void loadPreview();
  }, [running, loadPreview]);

  useEffect(() => {
    if (!running || committing) return;
    requestRef.current += 1;
    setPhase((current) =>
      current.kind === 'running' ? current : { kind: 'running', stopping: false },
    );
  }, [running, committing]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      requestRef.current += 1;
      window.clearTimeout(stopTimerRef.current);
    };
  }, []);

  const stop = async () => {
    setPhase({ kind: 'running', stopping: true });
    await onStop();
    if (!aliveRef.current) return;
    window.clearTimeout(stopTimerRef.current);
    const allowStopAgain = () => {
      stopTimerRef.current = window.setTimeout(
        () =>
          setPhase((current) =>
            current.kind === 'running' ? { kind: 'running', stopping: false } : current,
          ),
        STOP_SETTLE_MS,
      );
    };
    if (runningRef.current) return allowStopAgain();
    stopTimerRef.current = window.setTimeout(() => {
      if (runningRef.current) allowStopAgain();
      else if (phaseRef.current.kind === 'running') void loadPreview();
    }, IDLE_STOP_RETRY_MS);
  };

  const commit = async (preview: RewindPreview) => {
    if (committing) return;
    setCommitting(true);
    setError(null);
    try {
      await onCommit(preview, buildRewindCommitOptions(preview, restoreFiles));
      onClose();
    } catch (err) {
      setCommitting(false);
      setError(rewindErrorKey(err));
      if (isUncertainDeliveryError(err)) void loadPreview();
    }
  };

  const preview = phase.kind === 'ready' ? phase.preview : null;
  const files = preview && rewindRestoresFiles(preview) ? preview.filesChanged : [];
  const shownFiles = showAllFiles ? files : files.slice(0, VISIBLE_FILES);
  const stopping = phase.kind === 'running' && phase.stopping;

  return (
    <ActionModal
      variant="confirm"
      className="nara-rewind-dialog"
      title={t('rewind.title')}
      titleId="nara-rewind-title"
      onClose={onClose}
      closeDisabled={committing}
      initialFocusRef={cancelRef}
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            className="nara-confirm-pill-cancel"
            disabled={committing}
            onClick={onClose}
          >
            {t('rewind.cancel')}
          </button>
          {phase.kind === 'running' ? (
            <button
              type="button"
              className="nara-confirm-pill-primary"
              disabled={stopping}
              onClick={() => void stop()}
            >
              {t(stopping ? 'rewind.stopping' : 'rewind.stop')}
            </button>
          ) : (
            <button
              type="button"
              className="nara-confirm-pill-danger"
              disabled={!preview || committing}
              onClick={() => preview && void commit(preview)}
            >
              {committing && <Spinner size={13} />}
              <span>{t('rewind.confirm')}</span>
            </button>
          )}
        </>
      }
    >
      <p className="nara-confirm-dialog-desc">
        {t(phase.kind === 'running' ? 'rewind.running' : 'rewind.desc')}
      </p>
      <div className="nara-rewind-body" aria-busy={phase.kind === 'loading' || undefined}>
        {phase.kind === 'loading' && <div className="nara-rewind-loading" aria-hidden="true" />}
        {phase.kind === 'blocked' && (
          <div className="nara-action-modal-err" role="alert">
            {t(phase.reason)}
          </div>
        )}
        {preview && preview.batch.length > 1 && (
          <div className="nara-rewind-batch nara-m-rise">
            <span className="nara-rewind-caption">{t('rewind.batch')}</span>
            <ul>
              {preview.batch.map((entry) => (
                <li key={entry.clientId}>{entry.content}</li>
              ))}
            </ul>
          </div>
        )}
        {preview && files.length > 0 && (
          <div className="nara-rewind-files nara-m-rise">
            <button
              type="button"
              className="nara-rewind-choice"
              role="switch"
              aria-checked={restoreFiles}
              disabled={committing}
              onClick={() => setRestoreFiles((value) => !value)}
            >
              <span className="nara-rewind-choice-label">
                {tp(files.length, 'rewind.restoreFilesOne', 'rewind.restoreFiles', {
                  count: files.length,
                })}
              </span>
              <span className="nara-rewind-stat">
                <span className="is-added">+{preview.insertions}</span>
                <span className="is-removed">−{preview.deletions}</span>
              </span>
              <span className={`nara-switch${restoreFiles ? ' on' : ''}`} aria-hidden="true">
                <span className="nara-switch-thumb" />
              </span>
            </button>
            <ul className={restoreFiles ? '' : 'is-kept'}>
              {shownFiles.map((path) => {
                const { name, dir } = splitPath(path, rootDir);
                return (
                  <li key={path} title={path}>
                    <span className="nara-rewind-file-name">{name}</span>
                    {dir && <span className="nara-rewind-file-dir">{dir}</span>}
                  </li>
                );
              })}
            </ul>
            {files.length > shownFiles.length && (
              <button
                type="button"
                className="nara-rewind-more"
                onClick={() => setShowAllFiles(true)}
              >
                {t('rewind.moreFiles', { count: files.length - shownFiles.length })}
              </button>
            )}
          </div>
        )}
        {preview && files.length === 0 && (
          <p className="nara-rewind-note nara-m-rise">{t('rewind.filesKept')}</p>
        )}
      </div>
      {error && (
        <div className="nara-action-modal-err" role="alert">
          {t(error)}
        </div>
      )}
    </ActionModal>
  );
}
