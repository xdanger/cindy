import { useEffect, useRef } from 'react';
import type { DesktopMediaContext } from '../desktopMedia';
import type { FilePreviewTarget } from '../filePreview';
import { FILE_PREVIEW_FOCUSABLE_SELECTOR, FilePreviewPane } from './FilePreviewPane';

/**
 * The file viewer opened over a thread that has no tab bar to put it in (a worker's thread beside
 * the main one). Everywhere else a file opens in a thread tab; both draw the same pane.
 */
export function FilePreviewModal({
  target,
  mediaContext,
  agentRunning = false,
  onClose,
}: {
  target: FilePreviewTarget;
  mediaContext: DesktopMediaContext;
  /** The agent is working: when it stops, the file may have changed and is read again. */
  agentRunning?: boolean;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Escape closes, Tab stays inside, and focus returns to the row that opened the viewer.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const panel = panelRef.current;
      // Only what can be seen: the document outline is in the pane but not shown at this width.
      const focusables = panel
        ? Array.from(panel.querySelectorAll<HTMLElement>(FILE_PREVIEW_FOCUSABLE_SELECTOR)).filter(
            (el) => el.checkVisibility?.() !== false,
          )
        : [];
      if (!panel || focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (!active || !panel.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return (
    <div
      className="nara-file-preview-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={`nara-file-preview ${target.html ? 'is-html' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={target.fileName}
      >
        {/* No image viewer here: it would open above this one and both would answer Escape. */}
        <FilePreviewPane
          target={target}
          mediaContext={mediaContext}
          agentRunning={agentRunning}
          onClose={onClose}
          closeBtnRef={closeBtnRef}
        />
      </div>
    </div>
  );
}
