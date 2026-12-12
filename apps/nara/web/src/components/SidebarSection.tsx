import { useId, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export interface SidebarSectionProps {
  title: string;
  ariaLabel?: string;
  collapsed: boolean;
  onToggle: () => void;
  headerSummary?: ReactNode;
  headerAction?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function SidebarSection({
  title,
  ariaLabel,
  collapsed,
  onToggle,
  headerSummary,
  headerAction,
  className,
  children,
}: SidebarSectionProps) {
  const headingId = useId();
  const bodyId = useId();

  return (
    <section
      className={`nara-rside-section${collapsed ? ' is-collapsed' : ''}${className ? ` ${className}` : ''}`}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : headingId}
    >
      <div className="nara-rside-section-head">
        <h3 id={headingId} className="nara-rside-section-heading">
          <button
            type="button"
            className="nara-rside-section-toggle"
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            onClick={onToggle}
          >
            <ChevronRight
              size={11}
              className="nara-rside-section-chevron"
              aria-hidden="true"
            />
            <span className="nara-rside-section-title">{title}</span>
            {headerSummary !== undefined && headerSummary !== null && (
              <span className="nara-rside-section-summary">{headerSummary}</span>
            )}
          </button>
        </h3>
        {headerAction}
      </div>
      {!collapsed && (
        <div id={bodyId} className="nara-rside-section-body">
          {children}
        </div>
      )}
    </section>
  );
}
