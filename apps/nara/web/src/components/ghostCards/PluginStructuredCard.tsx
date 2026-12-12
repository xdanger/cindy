import {
  AlertCircle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDot,
  CircleMinus,
  CircleSlash,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  FileText,
  RefreshCw,
  RotateCcw,
  Settings,
  X,
  XCircle,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { parseGhostCardSessionLink } from '@cindy/maker-shared/ghost-card-form';
import { useI18n } from '../../i18n';
import { NaraLink } from '../NaraLink';
import {
  findCardTitleLink,
  linkHost,
  type StructuredAction,
  type StructuredBlock,
  type StructuredIcon,
  type StructuredParts,
  type StructuredRow,
  type StructuredStatus,
} from './ghostCardParser';

export interface PluginStructuredCardProps {
  lines: readonly string[];
  structured: StructuredParts;
  items: readonly StructuredAction[];
  liveStatus?: ReactNode;
  busyAction?: string;
  busyLabel?: string;
  locked: boolean;
  formContent?: ReactNode;
  resolveLinkHref: (url: string) => string | null;
  onTriggerAction: (action: StructuredAction) => void;
}

type DetailUnit =
  | { kind: 'row'; row: StructuredRow; children: StructuredRow[] }
  | { kind: 'text'; text: string }
  | { kind: 'inline'; text: string; action: StructuredAction }
  | { kind: 'buttons'; actions: StructuredAction[] }
  | { kind: 'segment'; label?: string; actions: StructuredAction[]; accessory?: StructuredAction }
  | { kind: 'toggle'; action: StructuredAction; accessory?: StructuredAction }
  | { kind: 'picker'; label?: string; action: StructuredAction; accessory?: StructuredAction };

export function ActionGlyph({
  icon,
  size = 13,
}: {
  icon?: StructuredIcon;
  size?: number;
}) {
  switch (icon) {
    case 'settings':
      return <Settings size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'copy':
      return <Copy size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'rotate-ccw':
      return <RotateCcw size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'refresh-cw':
      return <RefreshCw size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'bell':
      return <Bell size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'file-text':
      return <FileText size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'external-link':
      return <ExternalLink size={size} strokeWidth={1.85} aria-hidden="true" />;
    default:
      return null;
  }
}

export function StatusGlyph({
  status,
  size = 15,
}: {
  status?: StructuredStatus;
  size?: number;
}) {
  switch (status) {
    case 'running':
      return (
        <span className="nara-gcard-tone-glyph is-running" aria-hidden="true">
          <span className="nara-gcard-breathe-ring" />
          <span className="nara-gcard-breathe-core" />
        </span>
      );
    case 'queued':
      return <Clock size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-queued" aria-hidden="true" />;
    case 'waiting':
      return <AlertCircle size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-waiting" aria-hidden="true" />;
    case 'success':
      return <CheckCircle2 size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-success" aria-hidden="true" />;
    case 'failure':
      return <XCircle size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-failure" aria-hidden="true" />;
    case 'cancelled':
      return <CircleSlash size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-cancelled" aria-hidden="true" />;
    case 'skipped':
      return <CircleMinus size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-skipped" aria-hidden="true" />;
    default:
      return <CircleDot size={size} strokeWidth={1.9} className="nara-gcard-tone-svg is-muted" aria-hidden="true" />;
  }
}

function idGroup(id: string): string {
  const at = id.lastIndexOf(':');
  return at > 0 ? id.slice(0, at) : id;
}

function controlUnits(actions: readonly StructuredAction[]): DetailUnit[] {
  const units: DetailUnit[] = [];
  let buttons: StructuredAction[] = [];
  const flush = () => {
    if (buttons.length) units.push({ kind: 'buttons', actions: buttons });
    buttons = [];
  };
  const accessory = (at: number): StructuredAction | undefined =>
    actions[at]?.iconOnly && !actions[at]?.toggle ? actions[at] : undefined;

  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!;
    if (action.toggle || action.modelSelect) {
      flush();
      const extra = accessory(i + 1);
      units.push(
        action.toggle
          ? { kind: 'toggle', action, accessory: extra }
          : { kind: 'picker', action, accessory: extra },
      );
      if (extra) i += 1;
      continue;
    }
    if (!action.url) {
      let j = i;
      while (
        j + 1 < actions.length &&
        !actions[j + 1]!.toggle &&
        !actions[j + 1]!.modelSelect &&
        !actions[j + 1]!.url &&
        idGroup(actions[j + 1]!.id) === idGroup(action.id)
      ) {
        j += 1;
      }
      const run = actions.slice(i, j + 1);
      if (run.length > 1 && run.some((choice) => choice.selected)) {
        flush();
        const extra = accessory(j + 1);
        units.push({ kind: 'segment', actions: run, accessory: extra });
        i = extra ? j + 1 : j;
        continue;
      }
    }
    buttons.push(action);
  }
  flush();
  return units;
}

function detailUnits(
  blocks: readonly StructuredBlock[],
  byId: ReadonlyMap<string, StructuredAction>,
): DetailUnit[] {
  const units: DetailUnit[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if ('row' in block) {
      const last = units[units.length - 1];
      if (block.row.level === 2 && last?.kind === 'row') {
        last.children.push(block.row);
      } else {
        units.push({ kind: 'row', row: block.row, children: [] });
      }
      continue;
    }
    if ('text' in block) {
      units.push({ kind: 'text', text: block.text });
      continue;
    }
    const run: StructuredAction[] = [];
    for (; i < blocks.length && 'action' in blocks[i]!; i += 1) {
      const action = byId.get((blocks[i] as { action: string }).action);
      if (action) run.push(action);
    }
    i -= 1;
    const controls = controlUnits(run);
    const last = units[units.length - 1];
    const first = controls[0];
    if (last?.kind === 'text' && first) {
      if (first.kind === 'segment' || first.kind === 'picker') {
        units.pop();
        first.label = last.text;
      } else if (first.kind === 'buttons' && first.actions.length === 1 && controls.length === 1) {
        units.pop();
        units.push({ kind: 'inline', text: last.text, action: first.actions[0]! });
        continue;
      }
    }
    units.push(...controls);
  }
  return units;
}

function hasTrailingExternalIcon(action: StructuredAction): boolean {
  return action.icon === 'external-link' || (Boolean(action.url) && !action.icon && Boolean(linkHost(action.url!)));
}

function actionDisplayLabel(action: StructuredAction, busyAction?: string, busyLabel?: string): string {
  if (busyAction === action.id && busyLabel) return busyLabel;
  return action.displayParts?.[0] ?? action.label;
}

function modelPickerLabel(action: StructuredAction): { primary: string; secondary?: string } {
  const parts = action.displayParts?.filter(Boolean) ?? [];
  const raw =
    parts[0] ??
    action.label.match(/^.+?(?:（(?:当前|現在)：|\((?:now\s+|현재:\s*))(.+)[）)]$/)?.[1]?.trim() ??
    action.label;
  const sep = raw.indexOf(' · ');
  if (sep > 0) {
    return { primary: raw.slice(0, sep).trim(), secondary: raw.slice(sep + 3).trim() };
  }
  return { primary: raw };
}

export function CardActionControl({
  action,
  busyAction,
  busyLabel,
  locked,
  compact = false,
  resolveLinkHref,
  onTrigger,
}: {
  action: StructuredAction;
  busyAction?: string;
  busyLabel?: string;
  locked: boolean;
  compact?: boolean;
  resolveLinkHref: (url: string) => string | null;
  onTrigger: (action: StructuredAction) => void;
}) {
  const busy = busyAction === action.id;
  const resolvedHref = action.url && !action.disabled ? resolveLinkHref(action.url) : null;
  const isLocalAction = Boolean(action.url) || action.copy !== undefined;
  const disabled =
    action.disabled || (Boolean(action.url) && !resolvedHref) || (!isLocalAction && locked) || busy;
  const label = actionDisplayLabel(action, busyAction, busyLabel);
  const trailingExt = hasTrailingExternalIcon(action);

  if (resolvedHref) {
    if (action.iconOnly) {
      return (
        <NaraLink
          href={resolvedHref}
          className="nara-gcard-icon-btn"
          title={action.label}
          aria-label={action.label}
        >
          <ActionGlyph icon={action.icon ?? 'external-link'} size={14} />
        </NaraLink>
      );
    }
    return (
      <NaraLink
        href={resolvedHref}
        className={`nara-gcard-btn ${action.primary ? 'is-primary' : 'is-secondary'} ${compact ? 'is-compact' : ''}`}
        title={action.label}
      >
        {!trailingExt && action.icon && <ActionGlyph icon={action.icon} size={13} />}
        <span className="nara-gcard-btn-label">{label}</span>
        {trailingExt && <ExternalLink size={12} strokeWidth={1.9} aria-hidden="true" />}
      </NaraLink>
    );
  }

  if (action.iconOnly) {
    return (
      <button
        type="button"
        data-ghost-card-submit={action.submit ? 'true' : undefined}
        className={`nara-gcard-icon-btn ${action.danger ? 'is-danger' : ''} ${action.selected || action.disclosure === 'open' ? 'is-selected' : ''} ${busy ? 'is-busy' : ''}`}
        disabled={disabled}
        aria-label={action.label}
        aria-busy={busy || undefined}
        aria-expanded={
          action.disclosure ? action.disclosure === 'open' : undefined
        }
        title={action.label}
        onMouseDown={action.submit ? (e) => e.preventDefault() : undefined}
        onClick={action.url ? undefined : () => onTrigger(action)}
      >
        <ActionGlyph icon={action.icon ?? 'settings'} size={14} />
      </button>
    );
  }

  const variantClass = action.primary
    ? 'is-primary'
    : action.danger
      ? 'is-danger'
      : action.selected
        ? 'is-selected'
        : 'is-secondary';

  return (
    <button
      type="button"
      data-ghost-card-submit={action.submit ? 'true' : undefined}
      className={`nara-gcard-btn ${variantClass} ${compact ? 'is-compact' : ''} ${busy ? 'is-busy' : ''}`}
      disabled={disabled}
      aria-busy={busy || undefined}
      aria-pressed={action.selected !== undefined ? action.selected : undefined}
      title={action.label}
      onMouseDown={action.submit ? (e) => e.preventDefault() : undefined}
      onClick={action.url ? undefined : () => onTrigger(action)}
    >
      {!trailingExt && action.icon && <ActionGlyph icon={action.icon} size={13} />}
      <span className="nara-gcard-btn-label">{label}</span>
      {trailingExt && <ExternalLink size={12} strokeWidth={1.9} aria-hidden="true" />}
    </button>
  );
}

function buildStructuredCardLayout(
  structured: StructuredParts,
  items: readonly StructuredAction[],
  lines: readonly string[],
) {
  const byId = new Map<string, StructuredAction>(items.map((action) => [action.id, action]));
  const placed = new Set<string>();
  for (const block of structured.details ?? []) {
    if ('action' in block) placed.add(block.action);
    if ('row' in block && block.row.action) placed.add(block.row.action);
  }

  const outsideDetails = items.filter(
    (action) => action.zone !== 'details' && !placed.has(action.id),
  );
  const title = lines[0];
  const subLines = lines.slice(1);
  const titleLink = findCardTitleLink(outsideDetails, title);
  const outside = outsideDetails.filter((action) => action !== titleLink?.action);
  const settings = outside.find((action) => action.iconOnly && action.icon === 'settings');
  const disclosure = outside.find((action) => action.disclosure && !action.iconOnly);
  const loose = outside.filter((action) => action !== settings && action !== disclosure);
  const iconButtons = loose.filter(
    (action) => action.iconOnly && !action.toggle && !action.modelSelect,
  );
  const looseSettings = loose.filter((action) => action.toggle || action.modelSelect);
  const buttons = loose
    .filter((action) => !action.iconOnly && !action.toggle && !action.modelSelect)
    .sort((a, b) => Number(Boolean(a.primary)) - Number(Boolean(b.primary)));
  const footerLeftButtons = buttons.filter((action) => !action.primary && !action.danger);
  const footerRightButtons = buttons.filter((action) => action.primary || action.danger);

  const units = structured.details ? detailUnits(structured.details, byId) : [];
  const unplaced = items.filter((action) => action.zone === 'details' && !placed.has(action.id));
  if (unplaced.length) units.push(...controlUnits(unplaced));
  if (looseSettings.length) units.push(...controlUnits(looseSettings));

  return {
    byId,
    title,
    subLines,
    titleLink,
    settings,
    disclosure,
    iconButtons,
    footerLeftButtons,
    footerRightButtons,
    units,
  };
}

export function hasVisibleStructuredBusyAction(
  structured: StructuredParts,
  items: readonly StructuredAction[],
  lines: readonly string[],
  actionId: string,
): boolean {
  const layout = buildStructuredCardLayout(structured, items, lines);
  const matchesAction = (action: StructuredAction | undefined): boolean =>
    Boolean(action && !action.url && action.id === actionId);
  if (matchesAction(layout.settings) || matchesAction(layout.disclosure)) return true;
  if (
    layout.iconButtons.some(matchesAction) ||
    layout.footerLeftButtons.some(matchesAction) ||
    layout.footerRightButtons.some(matchesAction)
  ) {
    return true;
  }
  for (const unit of layout.units) {
    if (unit.kind === 'text') continue;
    if (unit.kind === 'row') {
      if (unit.row.action && matchesAction(layout.byId.get(unit.row.action))) return true;
      if (unit.children.some((child) => child.action && matchesAction(layout.byId.get(child.action)))) {
        return true;
      }
      continue;
    }
    if (unit.kind === 'inline') {
      if (matchesAction(unit.action)) return true;
      continue;
    }
    if (unit.kind === 'buttons') {
      if (unit.actions.some(matchesAction)) return true;
      continue;
    }
    if (unit.kind === 'segment') {
      if (unit.actions.some(matchesAction) || matchesAction(unit.accessory)) return true;
      continue;
    }
    if (unit.kind === 'toggle') {
      if (matchesAction(unit.action) || matchesAction(unit.accessory)) return true;
      continue;
    }
    if (unit.kind === 'picker') {
      if (matchesAction(unit.action) || matchesAction(unit.accessory)) return true;
      if (
        unit.action.clearAction &&
        !unit.action.clearAction.selected &&
        unit.action.clearAction.id === actionId
      ) {
        return true;
      }
    }
  }
  return false;
}

export function PluginStructuredCard({
  lines,
  structured,
  items,
  liveStatus,
  busyAction,
  busyLabel,
  locked,
  formContent,
  resolveLinkHref,
  onTriggerAction,
}: PluginStructuredCardProps) {
  const { t } = useI18n();
  const {
    byId,
    title,
    subLines,
    titleLink,
    settings,
    disclosure,
    iconButtons,
    footerLeftButtons,
    footerRightButtons,
    units,
  } = buildStructuredCardLayout(structured, items, lines);

  const titleHref = titleLink?.action.url ? resolveLinkHref(titleLink.action.url) : null;

  const isDisabled = (action: StructuredAction) =>
    action.disabled ||
    (!action.url && action.copy === undefined && locked) ||
    busyAction === action.id;

  const renderToggleUnit = (action: StructuredAction, accessory?: StructuredAction, key?: string) => {
    const busy = busyAction === action.id;
    const checked = action.toggle?.on === true;
    return (
      <div key={key ?? action.id} className="nara-gcard-toggle-row">
        <div className="nara-gcard-toggle-text">
          <span className="nara-gcard-toggle-label">{action.toggle?.title ?? action.label}</span>
          {action.toggle?.hint && (
            <span className="nara-gcard-detail-actions-hint">{action.toggle.hint}</span>
          )}
        </div>
        <div className="nara-gcard-model-row-controls">
          {accessory && (
            <CardActionControl
              action={accessory}
              busyAction={busyAction}
              busyLabel={busyLabel}
              locked={locked}
              compact
              resolveLinkHref={resolveLinkHref}
              onTrigger={onTriggerAction}
            />
          )}
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={action.toggle?.title ?? action.label}
            aria-busy={busy || undefined}
            disabled={isDisabled(action)}
            className={`nara-gcard-switch ${checked ? 'is-on' : ''} ${busy ? 'is-busy' : ''}`}
            onClick={() => onTriggerAction(action)}
          >
            <span className="nara-gcard-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  };

  const renderRow = (row: StructuredRow, key: string) => {
    const rowAction = row.action ? byId.get(row.action) : undefined;
    const busy = rowAction ? busyAction === rowAction.id : false;
    const isLinkRow = Boolean(rowAction?.url);
    const rowHref =
      rowAction?.url && !rowAction.disabled ? resolveLinkHref(rowAction.url) : null;
    const linkExternal = Boolean(
      rowAction?.url && !parseGhostCardSessionLink(rowAction.url) && linkHost(rowAction.url),
    );
    const chevron =
      isLinkRow
        ? rowHref && !linkExternal
          ? 'right'
          : undefined
        : row.open !== undefined
          ? row.open
            ? 'up'
            : 'down'
          : rowAction?.disclosure === 'open'
            ? 'up'
            : rowAction?.disclosure === 'closed'
              ? 'down'
              : rowAction
                ? 'right'
                : undefined;

    const body = (
      <>
        {row.status && (
          <span className="nara-gcard-row-glyph">
            <StatusGlyph status={row.status} size={row.level === 2 ? 12 : 14} />
          </span>
        )}
        <span className="nara-gcard-row-text">
          <span className="nara-gcard-row-label">{row.lines[0]}</span>
          {row.lines.slice(1).map((sub, sIdx) => (
            <span key={sIdx} className="nara-gcard-row-sub">
              {sub}
            </span>
          ))}
        </span>
        {row.end && <span className="nara-gcard-row-meta">{row.end}</span>}
        {linkExternal && (
          <span className="nara-gcard-row-chevron" aria-hidden="true">
            <ExternalLink size={12} strokeWidth={1.9} />
          </span>
        )}
        {chevron && (
          <span className="nara-gcard-row-chevron" aria-hidden="true">
            {chevron === 'up' ? (
              <ChevronUp size={13} strokeWidth={2} />
            ) : chevron === 'down' ? (
              <ChevronDown size={13} strokeWidth={2} />
            ) : (
              <ChevronRight size={13} strokeWidth={2} />
            )}
          </span>
        )}
      </>
    );

    return (
      <div key={key} className={`nara-gcard-row is-level-${row.level}`}>
        {rowAction && rowAction.url ? (
          rowHref ? (
            <NaraLink
              href={rowHref}
              className="nara-gcard-row-btn nara-gcard-row-link"
              title={rowAction.label}
            >
              {body}
            </NaraLink>
          ) : (
            <div className="nara-gcard-row-static is-disabled" aria-disabled="true">
              {body}
            </div>
          )
        ) : rowAction ? (
          <button
            type="button"
            className={`nara-gcard-row-btn ${busy ? 'is-busy' : ''}`}
            disabled={isDisabled(rowAction)}
            aria-expanded={
              chevron === 'up' ? true : chevron === 'down' ? false : undefined
            }
            aria-busy={busy || undefined}
            onClick={() => onTriggerAction(rowAction)}
          >
            {body}
          </button>
        ) : (
          <div className="nara-gcard-row-static">{body}</div>
        )}
      </div>
    );
  };

  const hasFooter =
    iconButtons.length > 0 ||
    footerLeftButtons.length > 0 ||
    footerRightButtons.length > 0 ||
    Boolean(liveStatus);

  return (
    <div className="nara-gcard-structured" data-card-tone={structured.status ?? 'muted'}>
      {(title || subLines.length > 0 || settings || structured.status) && (
        <div className="nara-gcard-head">
          <div className="nara-gcard-head-main">
            {structured.status && (
              <span className="nara-gcard-head-glyph" role="status" aria-live="polite">
                <StatusGlyph status={structured.status} size={16} />
                <span className="nara-sr-only">
                  {t(`ghostCard.status.${structured.status}`)}
                </span>
              </span>
            )}
            <div className="nara-gcard-head-titles">
              {title && (
                <div className="nara-gcard-title-row">
                  <span className="nara-gcard-title">{title}</span>
                  {titleLink && titleHref && (
                    <NaraLink
                      href={titleHref}
                      className="nara-gcard-icon-link"
                      title={`${title} · ${titleLink.host}`}
                      aria-label={`${title} (${titleLink.host})`}
                    >
                      <ExternalLink size={12} strokeWidth={1.9} aria-hidden="true" />
                    </NaraLink>
                  )}
                </div>
              )}
              {subLines.map((sub, idx) => (
                <div key={idx} className="nara-gcard-subtitle">
                  {sub}
                </div>
              ))}
            </div>
          </div>
          {settings && (
            <div className="nara-gcard-head-end">
              <CardActionControl
                action={settings}
                busyAction={busyAction}
                busyLabel={busyLabel}
                locked={locked}
                compact
                resolveLinkHref={resolveLinkHref}
                onTrigger={onTriggerAction}
              />
            </div>
          )}
        </div>
      )}

      {(structured.progress || disclosure) && (
        <div className="nara-gcard-progress">
          {structured.progress && structured.progress.segments.length > 0 && (
            <div className="nara-gcard-progress-bar" role="presentation">
              {structured.progress.segments.map((seg, idx) => (
                <span
                  key={`${seg}-${idx}`}
                  className={`nara-gcard-progress-seg is-tone-${seg}`}
                  style={{ flexGrow: 1 }}
                >
                  {seg === 'running' && (
                    <span className="nara-gcard-progress-sheen" aria-hidden="true" />
                  )}
                </span>
              ))}
            </div>
          )}
          <div className="nara-gcard-progress-meta">
            <div className="nara-gcard-progress-lines">
              {(structured.progress?.lines ?? []).map((line, idx) => (
                <span key={idx} className="nara-gcard-progress-line">
                  {line}
                </span>
              ))}
            </div>
            <div className="nara-gcard-progress-end">
              {structured.progress?.end && (
                <span className="nara-gcard-duration">{structured.progress.end}</span>
              )}
              {disclosure && (
                <button
                  type="button"
                  className={`nara-gcard-disclosure ${busyAction === disclosure.id ? 'is-busy' : ''}`}
                  disabled={isDisabled(disclosure)}
                  aria-expanded={disclosure.disclosure === 'open'}
                  aria-label={disclosure.label}
                  title={disclosure.label}
                  onClick={() => onTriggerAction(disclosure)}
                >
                  <span className="nara-gcard-disclosure-label">
                    {actionDisplayLabel(disclosure, busyAction, busyLabel)}
                  </span>
                  {disclosure.disclosure === 'open' ? (
                    <ChevronUp size={13} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {structured.callout && structured.callout.length > 0 && (
        <div className={`nara-gcard-callout is-tone-${structured.status ?? 'muted'}`}>
          <span className="nara-gcard-callout-glyph">
            <StatusGlyph status={structured.status} size={14} />
          </span>
          <div className="nara-gcard-callout-content">
            <div className="nara-gcard-callout-title">{structured.callout[0]}</div>
            {structured.callout.slice(1).map((line, idx) => (
              <div key={idx} className="nara-gcard-callout-body">
                {line}
              </div>
            ))}
          </div>
        </div>
      )}

      {units.length > 0 && (
        <div className="nara-gcard-details">
          {units.map((unit, idx) => {
            if (unit.kind === 'row') {
              return (
                <div key={`row-${idx}`} className="nara-gcard-row-group">
                  {renderRow(unit.row, `row-${idx}-root`)}
                  {unit.children.map((child, cIdx) => renderRow(child, `row-${idx}-c-${cIdx}`))}
                </div>
              );
            }
            if (unit.kind === 'text') {
              return (
                <div key={`text-${idx}`} className="nara-gcard-detail-text">
                  <span className="nara-gcard-detail-text-body">{unit.text}</span>
                </div>
              );
            }
            if (unit.kind === 'inline') {
              return (
                <div key={`inline-${idx}`} className="nara-gcard-detail-text">
                  <span className="nara-gcard-detail-text-body">{unit.text}</span>
                  <span className="nara-gcard-detail-text-end">
                    <CardActionControl
                      action={unit.action}
                      busyAction={busyAction}
                      busyLabel={busyLabel}
                      locked={locked}
                      compact
                      resolveLinkHref={resolveLinkHref}
                      onTrigger={onTriggerAction}
                    />
                  </span>
                </div>
              );
            }
            if (unit.kind === 'toggle') {
              return renderToggleUnit(unit.action, unit.accessory, `toggle-${idx}`);
            }
            if (unit.kind === 'picker') {
              const display = modelPickerLabel(unit.action);
              const busy = busyAction === unit.action.id;
              return (
                <div key={`picker-${idx}`} className="nara-gcard-model-row">
                  <div className="nara-gcard-toggle-text">
                    <span className="nara-gcard-model-row-label">
                      {unit.label || unit.action.label}
                    </span>
                    {display.secondary && (
                      <span className="nara-gcard-detail-actions-hint">{display.secondary}</span>
                    )}
                  </div>
                  <div className="nara-gcard-model-row-controls">
                    <button
                      type="button"
                      className={`nara-gcard-btn is-secondary is-compact ${busy ? 'is-busy' : ''}`}
                      disabled={isDisabled(unit.action)}
                      aria-busy={busy || undefined}
                      onClick={() => onTriggerAction(unit.action)}
                    >
                      <Cpu size={12} strokeWidth={1.85} aria-hidden="true" />
                      <span className="nara-gcard-btn-label">
                        {display.primary || t('ghostCard.chooseModel')}
                      </span>
                    </button>
                    {unit.accessory && (
                      <CardActionControl
                        action={unit.accessory}
                        busyAction={busyAction}
                        busyLabel={busyLabel}
                        locked={locked}
                        compact
                        resolveLinkHref={resolveLinkHref}
                        onTrigger={onTriggerAction}
                      />
                    )}
                    {unit.action.clearAction && !unit.action.clearAction.selected && (
                      <button
                        type="button"
                        aria-busy={busyAction === unit.action.clearAction.id || undefined}
                        className={`nara-gcard-icon-btn ${busyAction === unit.action.clearAction.id ? 'is-busy' : ''}`}
                        disabled={
                          unit.action.disabled || locked || busyAction === unit.action.clearAction.id
                        }
                        title={unit.action.clearAction.label}
                        aria-label={unit.action.clearAction.label}
                        onClick={() =>
                          onTriggerAction({
                            id: unit.action.clearAction!.id,
                            label: unit.action.clearAction!.label,
                            disabled: false,
                          })
                        }
                      >
                        <X size={13} strokeWidth={2} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              );
            }
            if (unit.kind === 'segment') {
              return (
                <div key={`seg-${idx}`} className="nara-gcard-detail-actions">
                  {unit.label && (
                    <div className="nara-gcard-detail-actions-head">
                      <span className="nara-gcard-detail-actions-label">{unit.label}</span>
                    </div>
                  )}
                  <div className="nara-gcard-action-row">
                    <div className="nara-gcard-segmented" role="group" aria-label={unit.label}>
                      {unit.actions.map((choice) => {
                        const busy = busyAction === choice.id;
                        return (
                          <button
                            key={choice.id}
                            type="button"
                            className={`nara-gcard-seg-btn ${choice.selected ? 'is-selected' : ''} ${busy ? 'is-busy' : ''}`}
                            disabled={isDisabled(choice)}
                            aria-pressed={choice.selected === true}
                            aria-busy={busy || undefined}
                            onClick={() => onTriggerAction(choice)}
                          >
                            {choice.displayParts?.[0] ?? choice.label}
                          </button>
                        );
                      })}
                    </div>
                    {unit.accessory && (
                      <CardActionControl
                        action={unit.accessory}
                        busyAction={busyAction}
                        busyLabel={busyLabel}
                        locked={locked}
                        compact
                        resolveLinkHref={resolveLinkHref}
                        onTrigger={onTriggerAction}
                      />
                    )}
                  </div>
                </div>
              );
            }
            return (
              <div key={`btns-${idx}`} className="nara-gcard-detail-actions">
                <div className="nara-gcard-action-row">
                  {unit.actions.map((action) => (
                    <CardActionControl
                      key={action.id}
                      action={action}
                      busyAction={busyAction}
                      busyLabel={busyLabel}
                      locked={locked}
                      compact
                      resolveLinkHref={resolveLinkHref}
                      onTrigger={onTriggerAction}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {formContent}

      {hasFooter && (
        <div className="nara-gcard-footer">
          <div className="nara-gcard-footer-left">
            {iconButtons.map((action) => (
              <CardActionControl
                key={action.id}
                action={action}
                busyAction={busyAction}
                busyLabel={busyLabel}
                locked={locked}
                compact
                resolveLinkHref={resolveLinkHref}
                onTrigger={onTriggerAction}
              />
            ))}
            {footerLeftButtons.map((action) => (
              <CardActionControl
                key={action.id}
                action={action}
                busyAction={busyAction}
                busyLabel={busyLabel}
                locked={locked}
                compact
                resolveLinkHref={resolveLinkHref}
                onTrigger={onTriggerAction}
              />
            ))}
            {liveStatus}
          </div>
          {footerRightButtons.length > 0 && (
            <div className="nara-gcard-footer-right">
              {footerRightButtons.map((action) => (
                <CardActionControl
                  key={action.id}
                  action={action}
                  busyAction={busyAction}
                  busyLabel={busyLabel}
                  locked={locked}
                  compact
                  resolveLinkHref={resolveLinkHref}
                  onTrigger={onTriggerAction}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
