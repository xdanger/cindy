import { useRef } from 'react';
import type { DesktopMediaContext } from '../desktopMedia';
import type { FilePreviewTarget } from '../filePreview';
import { FilePreviewPane } from './FilePreviewPane';
import { useModalFocusScope } from './useModalFocusScope';

export function FilePreviewModal({
  target,
  mediaContext,
  agentRunning = false,
  onClose,
}: {
  target: FilePreviewTarget;
  mediaContext: DesktopMediaContext;
  agentRunning?: boolean;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useModalFocusScope(panelRef, onClose, closeBtnRef, {
    capture: false,
    stopEscapePropagation: false,
  });

  return (
    <div
      className="nara-file-preview-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={`nara-file-preview ${
          target.html
            ? 'is-html'
            : target.kind === 'pdf'
              ? 'is-pdf'
              : target.kind === 'xlsx' || target.kind === 'drawio' || target.kind === 'model'
                ? 'is-wide'
                : ''
        }`}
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
