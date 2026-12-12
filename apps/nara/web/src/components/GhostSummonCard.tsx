import { useState } from 'react';
import { ChevronRight, Plug, Sparkles } from 'lucide-react';
import {
  commandDirectiveSegments,
  mentionDirectiveSegments,
  type GhostDirectiveSegment,
} from '@cindy/maker-shared/ghost-command';
import { useI18n } from '../i18n';
import {
  hostCapabilityDirectiveSegments,
  type TranscriptGhostDirective,
} from '../transcript/userOrigins';

function directiveSummary(directive: TranscriptGhostDirective): {
  badge: string;
  label: string;
  segments: GhostDirectiveSegment[];
  isHostCapability: boolean;
} {
  if (directive.kind === 'command') {
    return {
      badge: `$${directive.command}`,
      label: directive.name,
      segments: commandDirectiveSegments(directive),
      isHostCapability: false,
    };
  }
  if (directive.kind === 'host-capability') {
    return {
      badge: directive.route,
      label: directive.name,
      segments: hostCapabilityDirectiveSegments(directive),
      isHostCapability: true,
    };
  }
  const names = directive.ghosts.map((g) => g.name).join(' · ');
  return {
    badge: `@${directive.ghosts[0]?.command ?? directive.ghosts[0]?.name ?? 'plugin'}`,
    label: names,
    segments: mentionDirectiveSegments(directive.ghosts),
    isHostCapability: false,
  };
}

export function GhostSummonCard({
  directive,
}: {
  directive: TranscriptGhostDirective;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const { badge, label, segments, isHostCapability } = directiveSummary(directive);

  return (
    <div className="nara-ghost-summon" data-ghost-kind={directive.kind}>
      <button
        type="button"
        className="nara-ghost-pill"
        aria-expanded={expanded}
        title={t('ghostSummon.toggleHint')}
        onClick={() => setExpanded((v) => !v)}
      >
        {isHostCapability ? (
          <Sparkles size={11.5} className="nara-ghost-icon" aria-hidden="true" />
        ) : (
          <Plug size={11.5} className="nara-ghost-icon" aria-hidden="true" />
        )}
        <code className="nara-ghost-badge">{badge}</code>
        {label && label !== badge && <span className="nara-ghost-name">{label}</span>}
        <ChevronRight
          size={11}
          className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
          aria-hidden="true"
        />
      </button>
      {expanded && (
        <div className="nara-ghost-detail">
          <div className="nara-ghost-segments">
            {segments.map((seg, idx) => (
              <span
                key={idx}
                className={seg.injected ? 'nara-ghost-seg is-injected' : 'nara-ghost-seg'}
              >
                {seg.text}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
