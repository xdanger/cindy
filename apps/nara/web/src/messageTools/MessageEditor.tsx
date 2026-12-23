import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, X } from 'lucide-react';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from '../ime';
import {
  batchedEditText,
  parseRewindPreview,
  rewindErrorKey,
  rewindRestoresFiles,
  type RewindPreview,
} from '../rewind/rewindModel';
import { MessageEditContext } from './messageEditContext';
import { MessageToolsContext } from './messageTools';

const MAX_EDITOR_HEIGHT = 320;

export function EditableUserMessage({
  clientId,
  text,
  children,
}: {
  clientId: string | undefined;
  text: string;
  children: ReactNode;
}) {
  const { editingClientId, threadId } = useContext(MessageToolsContext);
  if (!clientId || !threadId || editingClientId !== clientId) return children;
  return <MessageEditor threadId={threadId} clientId={clientId} initialText={text} />;
}

function MessageEditor({
  threadId,
  clientId,
  initialText,
}: {
  threadId: string;
  clientId: string;
  initialText: string;
}) {
  const { t, tp } = useI18n();
  const { submit, cancel, blocked, noteText } = useContext(MessageEditContext);
  const [text, setText] = useState(initialText);
  const [preview, setPreview] = useState<RewindPreview | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [restoreFiles, setRestoreFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    const el = inputRef.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
    el?.scrollIntoView({ block: 'nearest' });
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    api
      .previewRewind(threadId, clientId)
      .then((raw) => {
        if (!current) return;
        const next = parseRewindPreview(raw);
        if (!next.canRewind) {
          setPreviewFailed(true);
          setError(next.error ? rewindErrorKey(next.error) : 'rewind.error.unsupported');
          return;
        }
        setPreview(next);
        setText((typed) => batchedEditText(next, clientId, typed));
      })
      .catch((failure: unknown) => {
        if (!current) return;
        setPreviewFailed(true);
        setError(rewindErrorKey(failure));
      });
    return () => {
      current = false;
    };
  }, [threadId, clientId, attempt]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_EDITOR_HEIGHT)}px`;
  }, [text]);

  const fileCount = preview && rewindRestoresFiles(preview) ? preview.filesChanged.length : 0;
  const canSend = text.trim().length > 0 && !busy && !blocked && (preview !== null || previewFailed);

  const send = async () => {
    if (!canSend) return;
    setError(null);
    if (!preview) {
      setPreviewFailed(false);
      setAttempt((value) => value + 1);
      return;
    }
    setBusy(true);
    const failure = await submit({
      clientId,
      text: text.trim(),
      restoreFiles: fileCount > 0 && restoreFiles,
      batchClientIds: preview.batch.map((entry) => entry.clientId),
    });
    if (!aliveRef.current) return;
    setBusy(false);
    setError(failure);
  };

  return (
    <div className="nara-msg-editor nara-m-pop" aria-busy={busy || undefined}>
      <textarea
        ref={inputRef}
        className="nara-msg-editor-input"
        aria-label={t('messageTools.edit')}
        value={text}
        rows={1}
        readOnly={busy}
        onChange={(event) => {
          setText(event.target.value);
          noteText(event.target.value === initialText ? null : event.target.value);
        }}
        onKeyDown={(event) => {
          if (isImeComposing(event.nativeEvent)) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) cancel();
          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void send();
          }
        }}
      />
      <div className="nara-msg-editor-foot">
        {fileCount > 0 && (
          <button
            type="button"
            className="nara-msg-editor-files"
            role="switch"
            aria-checked={restoreFiles}
            disabled={busy}
            title={preview?.filesChanged.join('\n')}
            onClick={() => setRestoreFiles((value) => !value)}
          >
            <span className={`nara-switch${restoreFiles ? ' on' : ''}`} aria-hidden="true">
              <span className="nara-switch-thumb" />
            </span>
            <span>
              {tp(fileCount, 'rewind.restoreFilesOne', 'rewind.restoreFiles', { count: fileCount })}
            </span>
          </button>
        )}
        <button
          type="button"
          className="nara-msg-editor-btn"
          disabled={busy}
          onClick={cancel}
          title={t('messageTools.cancel')}
          aria-label={t('messageTools.cancel')}
        >
          <X size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="nara-msg-editor-btn is-send"
          disabled={!canSend}
          onClick={() => void send()}
          title={t('messageTools.resend')}
          aria-label={t('messageTools.resend')}
        >
          <ArrowUp size={15} strokeWidth={2.25} aria-hidden="true" />
        </button>
      </div>
      {error && (
        <div className="nara-msg-editor-error" role="alert">
          {t(error)}
        </div>
      )}
    </div>
  );
}
