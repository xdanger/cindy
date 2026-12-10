import type { TaskTag, TaskTagColor } from '@cindy/maker-shared';
import { formatLocalizedList, useI18n } from '../../i18n';
import { resolveTagDisplayName } from '../../threadContextMenuModel';

export function tagSwatchColor(color: TaskTagColor): string {
  const resolved = color === 'none' || color === 'white' ? 'white' : color;
  return `var(--nara-tag-${resolved})`;
}

export function threadTitleTagColor(tags?: readonly TaskTag[]): TaskTagColor | undefined {
  const color = tags?.[0]?.color;
  return color === 'none' ? 'white' : color;
}

export function ThreadTagDots({ tags }: { tags?: readonly TaskTag[] }) {
  const { locale, t } = useI18n();
  if (!tags || tags.length === 0) return null;
  const visible = tags.slice(0, 4);
  const label = formatLocalizedList(
    tags.map((tag) => resolveTagDisplayName(tag, t)),
    locale,
  );
  return (
    <span className="nara-thread-tag-dots" aria-label={label} title={label}>
      {visible.map((tag) => (
        <span
          key={tag.id}
          className={`nara-thread-tag-dot ${tag.color === 'white' || tag.color === 'none' ? 'is-white' : ''}`}
          style={{ backgroundColor: tagSwatchColor(tag.color) }}
        />
      ))}
    </span>
  );
}
