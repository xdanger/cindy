import { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import type { UnifiedThread } from '../../types';
import { Spinner } from '../Spinner';
import { useDismissableLayer } from '../useDismissableLayer';

export function InlineThreadRename({
  thread,
  initialTitle,
  onCommit,
  onCancel,
  onError,
}: {
  thread: UnifiedThread;
  initialTitle: string;
  onCommit: (nextTitle: string) => void;
  onCancel: () => void;
  onError?: (message: string) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initialTitle);
  const [generating, setGenerating] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const committedRef = useRef(false);
  const mountedRef = useRef(true);
  const latestRef = useRef({ value, onCommit });
  latestRef.current = { value, onCommit };

  const commit = useCallback(
    (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      onCommit(raw.trim());
    },
    [onCommit],
  );

  const cancel = useCallback(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel();
  }, [onCancel]);

  useEffect(() => {
    mountedRef.current = true;
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useDismissableLayer({
    refs: [wrapRef],
    pointerTarget: 'document',
    pointerCapture: true,
    onPointerDownOutside: () => commit(latestRef.current.value),
  });

  const handleRegenerate = async () => {
    if (generating || !thread.executorOnline) return;
    setGenerating(true);
    try {
      const res = await api.regenerateThreadTitle(thread.id);
      if (!mountedRef.current || committedRef.current) return;
      if (res.title) {
        setValue(res.title);
        requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else {
        onError?.(t('threadMenu.rename.regenerateFailed'));
      }
    } catch {
      if (mountedRef.current && !committedRef.current) {
        onError?.(t('threadMenu.rename.regenerateFailed'));
      }
    } finally {
      if (mountedRef.current) setGenerating(false);
    }
  };

  return (
    <div
      ref={wrapRef}
      className="nara-inline-rename"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.stopPropagation();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className="nara-inline-rename-input"
        value={value}
        aria-label={t('threadMenu.rename.inputAria')}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            commit(value);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
        onBlur={(e) => {
          const next = e.relatedTarget as Node | null;
          if (next && wrapRef.current?.contains(next)) return;
          commit(value);
        }}
      />
      {thread.executorOnline && (
        <button
          type="button"
          className="nara-inline-rename-magic"
          disabled={generating}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleRegenerate()}
          title={t('threadMenu.rename.regenerate')}
          aria-label={t('threadMenu.rename.regenerate')}
        >
          {generating ? <Spinner size={12} /> : <Sparkles size={12} />}
        </button>
      )}
    </div>
  );
}
