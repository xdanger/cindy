import { createContext, useContext, useEffect, useState } from 'react';
import { ArrowLeftRight, ChevronRight, RefreshCw, TriangleAlert } from 'lucide-react';
import { messageDispatchRouteLabel } from '@cindy/maker-shared/message-source';
import { formatTurnModelChange } from '@cindy/maker-shared/model-route';
import { useI18n, type MessageKey } from '../i18n';
import {
  displayRouteModel,
  isEnglishSourceHandoff,
  type AgentSwitchDivider,
  type FallbackDispatchRoute,
  type RouteDivider,
  type RouteEngine,
  type RouteProviderNameLookup,
} from '../routeDivider';

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

export const RouteDeviceNameContext = createContext<(deviceId: string) => string | null>(() => null);
export const RouteProviderNameContext = createContext<RouteProviderNameLookup>(() => null);

function engineLabel(engine: RouteEngine, t: TranslateFn): string {
  if (engine.agentKind === 'acp') return engine.engineName ?? t('thread.pluginEngine');
  return engine.agentKind === 'codex' ? 'Codex' : engine.agentKind === 'pi' ? 'Pi' : 'Claude Code';
}

function relocationLabel(divider: AgentSwitchDivider, t: TranslateFn): string | null {
  const relocation = divider.relocation;
  if (!relocation) return null;
  const place = relocation.deviceName
    ? t('thread.agentSwitch.relocatedTo', { device: relocation.deviceName })
    : relocation.deviceId === null
      ? t('thread.agentSwitch.relocatedTaskComputer')
      : t('thread.agentSwitch.relocatedElsewhere');
  return divider.quotaRebalance ? `${place} · ${t('thread.agentSwitch.quotaRebalance')}` : place;
}

function modelChangeLabel(
  divider: AgentSwitchDivider,
  fromModel: string | null,
  toModel: string | null,
  providerName: RouteProviderNameLookup,
): string {
  if (divider.fromProviderId === divider.toProviderId) return formatTurnModelChange({ fromModel, toModel });
  const provider = (id: string | null, deviceId: string | null) => (id && deviceId && providerName(deviceId, id)) || id;
  const fromProvider = provider(divider.fromProviderId, divider.fromProviderDeviceId);
  const toProvider = provider(divider.toProviderId, divider.toProviderDeviceId);
  const distinct = fromProvider !== toProvider;
  return formatTurnModelChange({
    fromModel,
    toModel,
    fromProviderId: distinct ? fromProvider : divider.fromProviderId,
    toProviderId: distinct ? toProvider : divider.toProviderId,
  });
}

function describeDivider(divider: RouteDivider, t: TranslateFn, providerName: RouteProviderNameLookup) {
  if (divider.type === 'context-rebuild') {
    const coverage =
      divider.handoffCoverage === 'complete'
        ? t('thread.handoffCoverage.complete')
        : divider.handoffCoverage === 'condensed'
          ? t('thread.handoffCoverage.condensed')
          : null;
    const labelKey: MessageKey =
      divider.reason === 'timeout'
        ? 'thread.contextRebuild.labelTimeout'
        : divider.reason === 'strip'
          ? 'thread.contextRebuild.labelStrip'
          : divider.reason === 'idle'
            ? 'thread.contextRebuild.labelIdleGap'
            : 'thread.contextRebuild.labelOverflow';
    return {
      label: t(labelKey),
      model: null,
      note: coverage,
      toggleHint: t('thread.contextRebuild.toggleHint'),
      handoffTitle: t(
        coverage
          ? 'thread.handoffCoverage.details'
          : isEnglishSourceHandoff(divider.handoff)
            ? 'thread.contextRebuild.handoffTitleEnglishSource'
            : 'thread.contextRebuild.handoffTitle',
      ),
    };
  }
  const resumedCoverage = divider.badge === 'resumed';
  const coverage =
    divider.handoffCoverage === 'complete'
      ? t(resumedCoverage ? 'thread.agentSwitch.resumedComplete' : 'thread.handoffCoverage.complete')
      : divider.handoffCoverage === 'condensed'
        ? t(resumedCoverage ? 'thread.agentSwitch.resumedCondensed' : 'thread.handoffCoverage.condensed')
        : null;
  const defaultModel = t('thread.pluginEngineDefaultModel');
  const toModel = displayRouteModel(divider.to, divider.toModel, defaultModel);
  let from = engineLabel(divider.from, t);
  let to = engineLabel(divider.to, t);
  if (from === to && divider.fromProviderId !== divider.toProviderId) {
    from = [from, divider.fromProviderId].filter(Boolean).join(' · ');
    to = [to, divider.toProviderId].filter(Boolean).join(' · ');
  }
  const label = divider.modelOnly
    ? modelChangeLabel(divider, displayRouteModel(divider.from, divider.fromModel, defaultModel), toModel, providerName)
    : relocationLabel(divider, t) ?? (from === to ? to : t('thread.agentSwitch.label', { from, to }));
  const badge =
    divider.badge === 'fallback'
      ? t('thread.agentSwitch.fallbackBadge')
      : divider.badge === 'resumed'
        ? t('thread.agentSwitch.resumedBadge')
        : null;
  return {
    label,
    model: divider.modelOnly ? null : toModel,
    note: coverage ?? badge,
    toggleHint: t('thread.agentSwitch.toggleHint'),
    handoffTitle: t(
      coverage
        ? 'thread.handoffCoverage.details'
        : isEnglishSourceHandoff(divider.handoff)
          ? 'thread.agentSwitch.handoffTitleEnglishSource'
          : 'thread.agentSwitch.handoffTitle',
    ),
  };
}

export function RouteDividerRow({
  itemKey,
  clientId,
  collapsedClientIds,
  divider,
}: {
  itemKey: string;
  clientId?: string;
  collapsedClientIds?: readonly string[];
  divider: RouteDivider;
}) {
  const { t } = useI18n();
  const providerName = useContext(RouteProviderNameContext);
  const [expanded, setExpanded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { label, model, note, toggleHint, handoffTitle } = describeDivider(divider, t, providerName);
  const fullLabel = [label, model, note].filter(Boolean).join(' · ');
  const handoff = divider.handoff;
  const workLogCount =
    divider.type === 'agent-switch' &&
    typeof divider.handoffWorkLedgerCount === 'number' &&
    Number.isSafeInteger(divider.handoffWorkLedgerCount) &&
    divider.handoffWorkLedgerCount > 0
      ? divider.handoffWorkLedgerCount
      : undefined;
  useEffect(() => {
    if (!handoff || workLogCount === undefined) setDetailsOpen(false);
  }, [handoff, workLogCount]);
  const Icon = divider.type === 'context-rebuild' ? RefreshCw : ArrowLeftRight;
  const content = (
    <>
      <span>{label}</span>
      {model && (
        <>
          <span className="nara-route-divider-sep" aria-hidden="true">·</span>
          <span className="nara-route-divider-model">{model}</span>
        </>
      )}
      {note && (
        <>
          <span className="nara-route-divider-sep" aria-hidden="true">·</span>
          <span>{note}</span>
        </>
      )}
    </>
  );
  return (
    <div
      className="nara-route-divider"
      role={handoff ? undefined : 'separator'}
      aria-label={handoff ? undefined : fullLabel}
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
    >
      {collapsedClientIds?.map((id) => (
        <span key={id} className="nara-route-divider-alias" data-message-client-id={id} aria-hidden="true" />
      ))}
      <span className="nara-route-divider-pill">
        <Icon size={12} strokeWidth={1.9} aria-hidden="true" />
        {handoff ? (
          <button
            type="button"
            className="nara-route-divider-label is-toggle"
            title={toggleHint}
            aria-label={fullLabel}
            aria-expanded={expanded}
            onClick={() => {
              if (expanded) setDetailsOpen(false);
              setExpanded((open) => !open);
            }}
          >
            {content}
            <ChevronRight
              size={12}
              strokeWidth={1.9}
              aria-hidden="true"
              className={`nara-route-divider-chevron${expanded ? ' is-open' : ''}`}
            />
          </button>
        ) : (
          <span className="nara-route-divider-label">{content}</span>
        )}
      </span>
      {handoff && expanded && (
        <div className="nara-route-divider-handoff">
          {workLogCount !== undefined ? (
            <>
              <div className="nara-route-divider-work-log">
                {t('thread.agentSwitch.workLogSize', { total: workLogCount })}
              </div>
              <button
                type="button"
                className="nara-route-divider-handoff-toggle"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                <ChevronRight
                  size={12}
                  strokeWidth={1.9}
                  aria-hidden="true"
                  className={`nara-route-divider-chevron${detailsOpen ? ' is-open' : ''}`}
                />
                <span>{handoffTitle}</span>
              </button>
              {detailsOpen && <pre>{handoff}</pre>}
            </>
          ) : (
            <>
              <div className="nara-route-divider-handoff-title">{handoffTitle}</div>
              <pre>{handoff}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function FallbackRouteNotice({ route }: { route: FallbackDispatchRoute }) {
  const { t } = useI18n();
  const deviceName = useContext(RouteDeviceNameContext);
  const [expanded, setExpanded] = useState(false);
  const pluginEngine = t('thread.pluginEngine');
  const defaultModel = t('thread.pluginEngineDefaultModel');
  let actual = messageDispatchRouteLabel(route, pluginEngine, defaultModel);
  let target = messageDispatchRouteLabel(route.selected, pluginEngine, defaultModel);
  if (actual === target && route.providerId !== route.selected.providerId) {
    actual = [actual, route.providerId].filter(Boolean).join(' · ');
    target = [target, route.selected.providerId].filter(Boolean).join(' · ');
  }
  if (actual === target && route.agentDeviceId !== route.selected.agentDeviceId) {
    const place = (deviceId: string | null) =>
      deviceId === null ? null : deviceName(deviceId) ?? t('thread.taskMoveAnotherComputer');
    actual = [actual, place(route.agentDeviceId)].filter(Boolean).join(' · ');
    target = [target, place(route.selected.agentDeviceId)].filter(Boolean).join(' · ');
  }
  const message = t('thread.dispatchRoute.usingPrevious', { actual, target });
  const details = route.switchError;
  return (
    <div className="nara-dispatch-notice" data-testid="dispatch-route-notice">
      {details ? (
        <button
          type="button"
          className="nara-dispatch-notice-head is-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <TriangleAlert size={12} strokeWidth={1.9} aria-hidden="true" />
          <span>{message}</span>
          <ChevronRight
            size={12}
            strokeWidth={1.9}
            aria-hidden="true"
            className={`nara-route-divider-chevron${expanded ? ' is-open' : ''}`}
          />
        </button>
      ) : (
        <span className="nara-dispatch-notice-head">
          <TriangleAlert size={12} strokeWidth={1.9} aria-hidden="true" />
          <span>{message}</span>
        </span>
      )}
      {details && expanded && <pre className="nara-dispatch-notice-details">{details}</pre>}
    </div>
  );
}
