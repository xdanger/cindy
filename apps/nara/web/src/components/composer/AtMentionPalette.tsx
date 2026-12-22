import { useEffect, useRef, type RefObject } from 'react';
import { File, Folder } from 'lucide-react';
import { useI18n } from '../../i18n';
import { atMentionOptionId, type UseAtMentionsResult } from '../../useAtMentions';
import { useDismissableLayer } from '../useDismissableLayer';

function parentPath(relPath: string): string {
  const cut = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  return cut > 0 ? relPath.slice(0, cut) : '';
}

export function AtMentionPalette({
  mentions,
  composerContainerRef,
}: {
  mentions: UseAtMentionsResult;
  composerContainerRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusedRef = useRef<HTMLButtonElement | null>(null);
  const { items, focusedIndex, listboxId, setFocusedIndex, onSelect, onClose } = mentions;

  useDismissableLayer({
    refs: [rootRef, composerContainerRef],
    pointerEvent: 'mousedown',
    pointerTarget: 'document',
    onPointerDownOutside: onClose,
  });

  useEffect(() => {
    focusedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focusedIndex, items]);

  if (mentions.noMatch) {
    return (
      <div ref={rootRef} className="nara-slash-palette-root">
        <div role="status" className="nara-slash-palette-panel nara-at-none">
          {t('threadFind.none')}
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="nara-slash-palette-root">
      <div
        id={listboxId}
        role="listbox"
        aria-label={t('atMention.label')}
        className="nara-slash-palette-panel nara-at-palette"
      >
        {items.map((item, index) => {
          const parent = parentPath(item.relPath);
          const focused = index === focusedIndex;
          const Icon = item.type === 'dir' ? Folder : File;
          return (
            <button
              key={`${item.type}:${item.relPath}`}
              ref={focused ? focusedRef : undefined}
              id={atMentionOptionId(listboxId, index)}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={focused}
              aria-label={item.relPath}
              className={`nara-slash-palette-row nara-at-row ${focused ? 'is-focused' : ''}`}
              onMouseDown={(event) => {
                if (event.button === 0) event.preventDefault();
              }}
              onMouseEnter={() => setFocusedIndex(index)}
              onClick={() => onSelect(item)}
            >
              <Icon size={14} aria-hidden="true" />
              <span className="nara-at-name">{item.name}</span>
              {parent && <span className="nara-at-parent">{parent}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
