import { useId, useMemo, useRef, useState } from 'react';
import { Check, Cpu } from 'lucide-react';
import type {
  PluginModelPickerRequest,
  PluginModelSelection,
  PluginPageConfirm,
} from '@cindy/device-link';
import { useI18n, type MessageKey } from '../../i18n';
import { isImeComposing } from '../../ime';
import { reconcileEffortForHarness, reconcileSpeedForHarness } from '../../modelPicker/items';
import { useRunnerModelCatalog } from '../../useRunnerModelCatalog';
import { ActionModal } from '../ActionModal';

export function GhostCardConfirmModal({
  confirm,
  busy,
  onAnswer,
}: {
  confirm: PluginPageConfirm;
  busy?: boolean;
  onAnswer: (confirmed: boolean) => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const bodyId = useId();
  return (
    <ActionModal
      variant="confirm"
      title={confirm.title || t('ghostCard.confirmTitle')}
      titleId={titleId}
      describedBy={confirm.body ? bodyId : undefined}
      closeDisabled={busy}
      onClose={() => onAnswer(false)}
      footer={
        <>
          <button
            type="button"
            className="nara-btn-secondary"
            disabled={busy}
            onClick={() => onAnswer(false)}
          >
            {confirm.cancelText || t('common.cancel')}
          </button>
          <button
            type="button"
            className={confirm.danger ? 'nara-btn-danger' : 'nara-btn-primary'}
            disabled={busy}
            onClick={() => onAnswer(true)}
          >
            {confirm.confirmText || t('ghostCard.confirm')}
          </button>
        </>
      }
    >
      {confirm.body && (
        <p id={bodyId} className="nara-confirm-dialog-body">
          {confirm.body}
        </p>
      )}
    </ActionModal>
  );
}

export function GhostCardPromptModal({
  title,
  placeholder,
  initialValue = '',
  busy,
  onDraftChange,
  onSubmit,
  onCancel,
}: {
  title: string;
  placeholder?: string;
  initialValue?: string;
  busy?: boolean;
  onDraftChange?: (value: string) => void;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState(initialValue);
  const trimmed = value.trim();

  const submit = () => {
    if (!trimmed || busy) return;
    onSubmit(trimmed);
  };

  return (
    <ActionModal
      title={title}
      titleId={titleId}
      closeLabel={t('ghostCard.close')}
      closeTitle={t('ghostCard.close')}
      closeDisabled={busy}
      closeOnBackdrop
      initialFocusRef={inputRef}
      onClose={onCancel}
      footer={
        <>
          <button
            type="button"
            className="nara-btn-secondary"
            disabled={busy}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={!trimmed || busy}
            onClick={submit}
          >
            {t('ghostCard.confirm')}
          </button>
        </>
      }
    >
      <div className="nara-gcard-prompt-form">
        <input
          ref={inputRef}
          type="text"
          className="nara-gcard-prompt-input"
          value={value}
          maxLength={2000}
          placeholder={placeholder || t('ghostCard.promptPlaceholder')}
          disabled={busy}
          onChange={(e) => {
            setValue(e.target.value);
            onDraftChange?.(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposing(e)) {
              e.preventDefault();
              submit();
            }
          }}
        />
      </div>
    </ActionModal>
  );
}

function normalizeAgentKind(agentKind: string): PluginModelSelection['agentKind'] {
  if (agentKind === 'claude-code' || agentKind === 'cc') return 'cc';
  if (agentKind === 'codex') return 'codex';
  if (agentKind === 'pi') return 'pi';
  return 'acp';
}

function localizedEffortLabel(effort: string, t: (key: MessageKey) => string): string {
  switch (effort) {
    case 'minimal':
      return t('newThread.effort.minimal');
    case 'low':
      return t('newThread.effort.low');
    case 'medium':
      return t('newThread.effort.medium');
    case 'high':
      return t('newThread.effort.high');
    case 'xhigh':
      return t('newThread.effort.xhigh');
    case 'max':
      return t('newThread.effort.max');
    case 'ultra':
      return t('newThread.effort.ultra');
    default:
      return effort ? effort[0]!.toUpperCase() + effort.slice(1) : '';
  }
}

function localizedSpeedLabel(
  speed: PluginModelSelection['fastMode'],
  t: (key: MessageKey) => string,
): string {
  if (speed === 'ultrafast') return t('newThread.speed.ultrafast');
  if (speed === true) return t('newThread.speed.fast');
  return t('newThread.speed.standard');
}

export function GhostCardModelPickerModal({
  deviceId,
  title,
  initial,
  clearLabel,
  allowRemote = true,
  busy,
  onSelect,
  onClear,
  onCancel,
}: {
  deviceId: string;
  title?: string;
  initial?: PluginModelSelection;
  clearLabel?: string;
  allowRemote?: boolean;
  busy?: boolean;
  onSelect: (selection: PluginModelSelection) => void;
  onClear?: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const { catalog, loading } = useRunnerModelCatalog({
    executorId: deviceId,
    enabled: Boolean(deviceId),
    pickerOpen: true,
    refreshPluginsOnPickerOpen: false,
  });

  const { resolvedOptions, routeCounts, displayCounts, routeHasFast } = useMemo(() => {
    const combined = [...catalog.primaryItems, ...catalog.otherItems];
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    const names = new Map<string, number>();
    const fastRoutes = new Set<string>();
    const resolved = [];
    for (const item of combined) {
      if (item.offline || seen.has(item.id)) continue;
      if (!allowRemote && item.agentDeviceId) continue;
      seen.add(item.id);
      const providerId = item.providerId.trim();
      if (!providerId) continue;
      const harness =
        item.harnesses.find((h) => h.id === item.defaultHarness) ?? item.harnesses[0];
      const agentKind = normalizeAgentKind(harness?.id ?? item.defaultHarness);
      const wireModel = harness?.wireModelId || item.modelId;
      const itemDeviceId = item.agentDeviceId?.trim() || '';
      const routeKey = `${itemDeviceId}\0${agentKind}\0${providerId}\0${wireModel}`;
      const displayKey = `${itemDeviceId}\0${providerId}\0${item.displayName}`;
      const itemEffort =
        harness && Array.isArray(harness.efforts)
          ? reconcileEffortForHarness(item.defaultEffort, harness)
          : item.defaultEffort || '';
      const itemFastMode: PluginModelSelection['fastMode'] =
        harness && 'supportsFastMode' in harness
          ? reconcileSpeedForHarness(item.defaultSpeed, harness)
          : item.defaultSpeed === 'ultrafast'
            ? 'ultrafast'
            : Boolean(item.defaultSpeed);
      counts.set(routeKey, (counts.get(routeKey) ?? 0) + 1);
      names.set(displayKey, (names.get(displayKey) ?? 0) + 1);
      if (itemFastMode !== false) fastRoutes.add(routeKey);
      resolved.push({
        item,
        harness,
        agentKind,
        providerId,
        wireModel,
        itemDeviceId,
        routeKey,
        displayKey,
        itemEffort,
        itemFastMode,
      });
    }
    return {
      resolvedOptions: resolved,
      routeCounts: counts,
      displayCounts: names,
      routeHasFast: fastRoutes,
    };
  }, [allowRemote, catalog.otherItems, catalog.primaryItems]);

  return (
    <ActionModal
      title={title || t('ghostCard.modelPickerTitle')}
      titleId={titleId}
      closeLabel={t('ghostCard.close')}
      closeTitle={t('ghostCard.close')}
      closeDisabled={busy}
      closeOnBackdrop
      onClose={onCancel}
      footer={
        <>
          {busy && (
            <span className="nara-gcard-modal-busy" role="status" aria-live="polite">
              <span className="nara-gcard-breathe-dot is-tone-running" aria-hidden="true" />
              <span>{t('ghostCard.status.running')}</span>
            </span>
          )}
          {onClear && (
            <button
              type="button"
              className="nara-btn-secondary"
              disabled={busy}
              onClick={onClear}
            >
              {clearLabel || t('ghostCard.clearModel')}
            </button>
          )}
          <button
            type="button"
            className="nara-btn-secondary"
            disabled={busy}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </button>
        </>
      }
    >
      <div className="nara-gcard-model-list" role="listbox" aria-label={title || t('ghostCard.modelPickerTitle')}>
        {loading && resolvedOptions.length === 0 && (
          <div className="nara-gcard-model-empty is-loading" role="status" aria-live="polite">
            <span className="nara-gcard-breathe-dot is-tone-running" aria-hidden="true" />
            <span>{t('ghostCard.loadingModels')}</span>
          </div>
        )}
        {!loading && resolvedOptions.length === 0 && (
          <div className="nara-gcard-model-empty">{t('ghostCard.noModels')}</div>
        )}
        {resolvedOptions.map((entry) => {
          const {
            item,
            harness,
            agentKind,
            providerId,
            wireModel,
            itemDeviceId,
            routeKey,
            displayKey,
            itemEffort,
            itemFastMode,
          } = entry;
          const initialDeviceId = initial?.agentDeviceId?.trim() || '';
          const routeMatches =
            initial !== undefined &&
            initial.model === wireModel &&
            initial.providerId === providerId &&
            initial.agentKind === agentKind &&
            initialDeviceId === itemDeviceId;
          const needsPresetMatch =
            Boolean(item.favoriteUid) || (routeCounts.get(routeKey) ?? 0) > 1;
          const needsDisplayDisambiguation =
            needsPresetMatch || (displayCounts.get(displayKey) ?? 0) > 1;
          const initialEffort =
            initial && harness && Array.isArray(harness.efforts)
              ? reconcileEffortForHarness(initial.effort, harness)
              : (initial?.effort ?? '');
          const initialFastMode: PluginModelSelection['fastMode'] =
            initial && harness && 'supportsFastMode' in harness
              ? reconcileSpeedForHarness(initial.fastMode, harness)
              : initial?.fastMode === 'ultrafast'
                ? 'ultrafast'
                : Boolean(initial?.fastMode);
          const selected =
            routeMatches &&
            (!needsPresetMatch ||
              (itemEffort === initialEffort && itemFastMode === initialFastMode));
          const secondaryParts: string[] = [];
          if (item.agentDeviceName) secondaryParts.push(item.agentDeviceName);
          if (item.providerName) secondaryParts.push(item.providerName);
          if (needsDisplayDisambiguation) {
            if (harness?.label && (item.harnesses.length > 1 || (displayCounts.get(displayKey) ?? 0) > 1)) {
              secondaryParts.push(harness.label);
            }
            if (itemEffort) {
              secondaryParts.push(localizedEffortLabel(itemEffort, t));
            }
            if (itemFastMode !== false || (needsPresetMatch && routeHasFast.has(routeKey))) {
              secondaryParts.push(localizedSpeedLabel(itemFastMode, t));
            }
          }
          const secondaryLabel = secondaryParts.join(' · ');
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={selected}
              disabled={busy}
              className={`nara-gcard-model-option ${selected ? 'is-selected' : ''}`}
              onClick={() =>
                onSelect({
                  agentKind,
                  providerId,
                  model: wireModel,
                  effort: itemEffort,
                  fastMode: itemFastMode,
                  ...(item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}),
                })
              }
            >
              <span className="nara-gcard-model-option-main">
                <Cpu size={14} strokeWidth={1.8} aria-hidden="true" />
                <span className="nara-gcard-model-option-name">{item.displayName}</span>
                {secondaryLabel && (
                  <span className="nara-gcard-model-option-provider">{secondaryLabel}</span>
                )}
              </span>
              {selected && <Check size={14} strokeWidth={2.2} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </ActionModal>
  );
}

export function GhostCardPolledModelPicker({
  deviceId,
  request,
  busy,
  onAnswer,
}: {
  deviceId: string;
  request: PluginModelPickerRequest;
  busy?: boolean;
  onAnswer: (selection: PluginModelSelection | null) => void;
}) {
  return (
    <GhostCardModelPickerModal
      deviceId={deviceId}
      title={request.ghostName || undefined}
      initial={request.initial}
      allowRemote={request.allowRemote === true}
      busy={busy}
      onSelect={(selection) => onAnswer(selection)}
      onCancel={() => onAnswer(null)}
    />
  );
}
