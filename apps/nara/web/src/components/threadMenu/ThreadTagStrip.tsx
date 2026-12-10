import type { Dispatch, SetStateAction } from 'react';
import { Check, MoreHorizontal, Plus, X } from 'lucide-react';
import type { TaskTag } from '@cindy/maker-shared';
import { useI18n } from '../../i18n';
import { resolveTagDisplayName } from '../../threadContextMenuModel';
import type { UnifiedThread } from '../../types';
import { tagSwatchColor } from './ThreadTagDots';

export interface ThreadTagStripProps {
  thread: UnifiedThread;
  tags: readonly TaskTag[];
  selectedTags: readonly TaskTag[];
  tagsBusy: boolean;
  hoveredTagId: string | null;
  onHoveredTagIdChange: Dispatch<SetStateAction<string | null>>;
  onScheduleSubmenuClose: () => void;
  onToggleTag: (tag: TaskTag) => void;
  onClose: () => void;
  onOpenTagManager: (thread: UnifiedThread) => void;
}

export function ThreadTagStrip({
  thread,
  tags,
  selectedTags,
  tagsBusy,
  hoveredTagId,
  onHoveredTagIdChange,
  onScheduleSubmenuClose,
  onToggleTag,
  onClose,
  onOpenTagManager,
}: ThreadTagStripProps) {
  const { t } = useI18n();
  const hoveredTag = tags.find((tItem) => tItem.id === hoveredTagId) ?? null;
  const tagHeaderText = hoveredTag
    ? t(
        selectedTags.some((s) => s.id === hoveredTag.id) ? 'tags.removeLabel' : 'tags.addLabel',
        { name: resolveTagDisplayName(hoveredTag, t) },
      )
    : t('tags.title');

  return (
    <div
      className="nara-ctx-tags"
      onMouseEnter={() => onScheduleSubmenuClose()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="nara-ctx-tags-header">{tagHeaderText}</div>
      <div className="nara-ctx-tags-row" role="group" aria-label={t('tags.title')}>
        {tags.slice(0, 7).map((tag) => {
          const checked = selectedTags.some((s) => s.id === tag.id);
          const name = resolveTagDisplayName(tag, t);
          const isHovered = hoveredTagId === tag.id;
          return (
            <button
              key={tag.id}
              type="button"
              className="nara-ctx-tag-btn"
              disabled={tagsBusy}
              aria-label={name}
              aria-pressed={checked}
              title={t(checked ? 'tags.removeLabel' : 'tags.addLabel', { name })}
              onPointerEnter={() => onHoveredTagIdChange(tag.id)}
              onPointerLeave={() =>
                onHoveredTagIdChange((cur) => (cur === tag.id ? null : cur))
              }
              onFocus={() => onHoveredTagIdChange(tag.id)}
              onBlur={() => onHoveredTagIdChange((cur) => (cur === tag.id ? null : cur))}
              onClick={() => onToggleTag(tag)}
            >
              <span
                className={`nara-ctx-tag-ball ${tag.color === 'white' || tag.color === 'none' ? 'is-white' : ''}`}
                style={{ backgroundColor: tagSwatchColor(tag.color) }}
              >
                {checked ? (
                  isHovered ? (
                    <X size={10} strokeWidth={2.8} />
                  ) : (
                    <Check size={10} strokeWidth={2.8} />
                  )
                ) : (
                  <Plus size={10} strokeWidth={2.6} className="nara-ctx-tag-plus" />
                )}
              </span>
            </button>
          );
        })}
        <button
          type="button"
          className="nara-ctx-tag-btn"
          aria-label={t('tags.more')}
          title={t('tags.more')}
          onClick={() => {
            onClose();
            onOpenTagManager(thread);
          }}
        >
          <span className="nara-ctx-tag-more">
            <MoreHorizontal size={11} />
          </span>
        </button>
      </div>
    </div>
  );
}
