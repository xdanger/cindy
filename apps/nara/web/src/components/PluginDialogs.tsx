import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Search } from 'lucide-react';
import {
  isPluginModelSelection,
  type PluginDirectoryRequest,
  type PluginModelPickerRequest,
  type PluginModelSelection,
} from '@cindy/device-link';
import { useI18n } from '../i18n';
import {
  filterModelItems,
  getHarnessLabel,
  type ModelPickerItem,
  type PickerHarnessId,
  type PickerHarnessOption,
} from '../modelPicker';
import {
  extractOauthCallbackFromUrl,
  type NaraPluginAuthorizationPrompt,
} from '../plugins/pluginOauthCrypto';
import { openPluginExternalWindow } from '../plugins/pluginSandboxFrame';
import { useRunnerModelCatalog } from '../useRunnerModelCatalog';
import { ActionModal } from './ActionModal';
import { FolderPathField, useFolderPathBrowser } from './FolderPathField';
import { ModelBrandIcon } from './ModelPicker';

export interface PluginConfirmPrompt {
  id: string;
  title: string;
  body: string;
  confirmText?: string | null;
  cancelText?: string | null;
  danger?: boolean;
}

export function PluginConfirmDialog({
  confirm,
  busy,
  onDecision,
}: {
  confirm: PluginConfirmPrompt;
  busy?: boolean;
  onDecision: (accepted: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <ActionModal
      variant="confirm"
      title={confirm.title}
      titleId="nara-plugin-confirm-title"
      closeDisabled={busy}
      onClose={() => onDecision(false)}
      footer={
        <>
          <button
            type="button"
            className="nara-btn-secondary"
            disabled={busy}
            onClick={() => onDecision(false)}
          >
            {confirm.cancelText || t('common.cancel')}
          </button>
          <button
            type="button"
            className={confirm.danger ? 'nara-btn-danger' : 'nara-btn-primary'}
            disabled={busy}
            onClick={() => onDecision(true)}
          >
            {confirm.confirmText || t('plugins.confirm.continue')}
          </button>
        </>
      }
    >
      <p className="nara-confirm-dialog-body">{confirm.body}</p>
    </ActionModal>
  );
}

export function PluginExternalLinkDialog({
  url,
  onClose,
  onConfirm,
}: {
  url: string;
  onClose: () => void;
  onConfirm: (url: string) => void;
}) {
  const { t } = useI18n();
  return (
    <ActionModal
      variant="confirm"
      title={t('plugins.link.confirmTitle')}
      titleId="nara-plugin-link-title"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="nara-btn-secondary" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="nara-btn-primary"
            onClick={() => onConfirm(url)}
          >
            <ExternalLink size={13} aria-hidden="true" />
            <span>{t('plugins.link.open')}</span>
          </button>
        </>
      }
    >
      <p className="nara-confirm-dialog-body">{t('plugins.link.confirmDesc')}</p>
      <div className="nara-plugin-url-box">{url}</div>
    </ActionModal>
  );
}

export function PluginDirectoryModal({
  deviceId,
  platform,
  request,
  busy,
  onSubmit,
}: {
  deviceId: string;
  platform?: string | null;
  request: Pick<PluginDirectoryRequest, 'id' | 'ghostName' | 'purpose'>;
  busy?: boolean;
  onSubmit: (path: string | null) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const browser = useFolderPathBrowser({
    deviceId,
    platform,
    inputRef,
    disabled: Boolean(busy),
    allowCreate: false,
    onError: setError,
  });

  const handleConfirm = () => {
    if (!browser.choice || busy) return;
    onSubmit(browser.choice.path);
  };

  return (
    <ActionModal
      title={t('plugins.directory.title')}
      titleId="nara-plugin-dir-title"
      closeLabel={t('overlay.close')}
      closeDisabled={busy}
      className="nara-plugin-picker-modal"
      initialFocusRef={inputRef}
      onClose={() => onSubmit(null)}
      footer={
        <>
          <button
            type="button"
            className="nara-btn-secondary"
            disabled={busy}
            onClick={() => onSubmit(null)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={busy || !browser.choice}
            onClick={handleConfirm}
          >
            {t('plugins.directory.select')}
          </button>
        </>
      }
    >
      {request.purpose && <div className="nara-plugin-dialog-note">{request.purpose}</div>}
      <FolderPathField
        browser={browser}
        idPrefix="nara-plugin-dir"
        onConfirm={handleConfirm}
      />
      {error && <div className="nara-plugin-dialog-error">{error}</div>}
    </ActionModal>
  );
}

function harnessToPluginAgentKind(harness: PickerHarnessId): PluginModelSelection['agentKind'] {
  if (harness === 'claude-code') return 'cc';
  if (harness === 'codex') return 'codex';
  if (harness === 'pi') return 'pi';
  return 'acp';
}

function pluginAgentKindToHarness(kind: PluginModelSelection['agentKind']): PickerHarnessId {
  if (kind === 'cc') return 'claude-code';
  if (kind === 'codex') return 'codex';
  if (kind === 'pi') return 'pi';
  return 'acp';
}

function buildPluginModelSelectionForHarness(
  item: ModelPickerItem,
  harness: PickerHarnessOption,
): PluginModelSelection | null {
  const agentKind = harnessToPluginAgentKind(harness.id);
  const isDefaultHarness = harness.id === item.defaultHarness;
  const effort =
    isDefaultHarness &&
    item.defaultEffort &&
    (harness.efforts.length === 0 || harness.efforts.includes(item.defaultEffort))
      ? item.defaultEffort
      : harness.defaultEffort || harness.efforts[0] || '';
  const fastMode: PluginModelSelection['fastMode'] =
    agentKind === 'acp'
      ? false
      : isDefaultHarness
        ? item.defaultSpeed === 'ultrafast' && harness.supportsUltrafastMode
          ? 'ultrafast'
          : item.defaultSpeed === true && harness.supportsFastMode
            ? true
            : false
        : false;
  const candidate: PluginModelSelection = {
    ...(item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}),
    agentKind,
    providerId: item.providerId,
    model: harness.wireModelId || item.modelId,
    effort,
    fastMode,
  };
  return isPluginModelSelection(candidate) ? candidate : null;
}

export function PluginModelPickerModal({
  deviceId,
  request,
  busy,
  error,
  onSubmit,
}: {
  deviceId: string;
  request: PluginModelPickerRequest;
  busy?: boolean;
  error?: string | null;
  onSubmit: (route: PluginModelSelection | null) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement | null>(null);
  const { catalog, loading } = useRunnerModelCatalog({
    executorId: deviceId,
    enabled: Boolean(deviceId),
    pickerOpen: true,
    refreshPluginsOnPickerOpen: true,
  });

  const rows = useMemo(() => {
    const base = catalog.allItems.filter(
      (item) => !item.offline && (request.allowRemote === true || !item.agentDeviceId),
    );
    const filtered = filterModelItems(base, query);
    const initialHarness = request.initial
      ? pluginAgentKindToHarness(request.initial.agentKind)
      : undefined;
    const out: Array<{
      key: string;
      item: ModelPickerItem;
      harness: PickerHarnessOption;
      route: PluginModelSelection;
      selected: boolean;
    }> = [];
    for (const item of filtered) {
      const harnessesToShow =
        item.section === 'favorite'
          ? [
              item.harnesses.find((h) => h.id === item.defaultHarness) ?? item.harnesses[0],
            ].filter((h): h is PickerHarnessOption => Boolean(h))
          : item.harnesses;
      for (const harness of harnessesToShow) {
        const route = buildPluginModelSelectionForHarness(item, harness);
        if (!route) continue;
        const selected = Boolean(
          request.initial &&
            initialHarness === harness.id &&
            item.providerId === request.initial.providerId &&
            (item.agentDeviceId ?? undefined) === (request.initial.agentDeviceId ?? undefined) &&
            (harness.wireModelId === request.initial.model ||
              item.modelId === request.initial.model),
        );
        out.push({
          key: `${item.id}::${harness.id}`,
          item,
          harness,
          route,
          selected,
        });
      }
    }
    return out;
  }, [catalog.allItems, query, request.allowRemote, request.initial]);

  return (
    <ActionModal
      title={t('plugins.modelPicker.title')}
      titleId="nara-plugin-model-title"
      closeLabel={t('overlay.close')}
      closeDisabled={busy}
      className="nara-plugin-picker-modal"
      initialFocusRef={searchRef}
      onClose={() => onSubmit(null)}
      footer={
        <button
          type="button"
          className="nara-btn-secondary"
          disabled={busy}
          onClick={() => onSubmit(null)}
        >
          {t('common.cancel')}
        </button>
      }
    >
      <div className="nara-search-box nara-plugin-model-search">
        <Search size={13} className="nara-search-icon" aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          className="nara-search-input"
          value={query}
          placeholder={t('plugins.modelPicker.searchPlaceholder')}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {error && (
        <div className="nara-plugin-dialog-error" role="alert">
          {error}
        </div>
      )}

      <div className="nara-plugin-model-list" role="listbox" aria-label={t('plugins.modelPicker.title')}>
        {loading && rows.length === 0 ? (
          <div className="nara-plugin-loading-row">
            <span className="nara-working-light" aria-hidden="true" />
            <span>{t('plugins.loading')}</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="nara-popover-empty">{t('plugins.modelPicker.empty')}</div>
        ) : (
          rows.map(({ key, item, harness, route, selected }) => (
            <button
              key={key}
              type="button"
              role="option"
              aria-selected={selected}
              className={`nara-popover-row${selected ? ' is-selected' : ''}`}
              disabled={busy}
              onClick={() => onSubmit(route)}
            >
              <span className="nara-popover-row-icon">
                <ModelBrandIcon kind={item.iconKind} size={15} />
              </span>
              <span className="nara-popover-row-body">
                <span className="nara-popover-row-title">{item.displayName}</span>
                <span className="nara-popover-row-meta">
                  {[
                    item.providerName,
                    getHarnessLabel(harness.id),
                    item.agentDeviceName,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
              {selected && <Check size={14} className="nara-plugin-row-check" aria-hidden="true" />}
            </button>
          ))
        )}
      </div>
    </ActionModal>
  );
}

export function PluginAuthorizationDialog({
  prompt,
  onConfirmExternal,
  onSubmitLoopback,
  onCancel,
}: {
  prompt: NaraPluginAuthorizationPrompt;
  onConfirmExternal?: () => void;
  onSubmitLoopback?: (callback: { state: string; code: string } | { state: string; error: string }) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [opened, setOpened] = useState(false);
  const [copied, setCopied] = useState(false);
  const [callbackInput, setCallbackInput] = useState('');
  const [callbackError, setCallbackError] = useState<string | null>(null);

  useEffect(() => {
    setOpened(false);
    setCopied(false);
    setCallbackInput('');
    setCallbackError(null);
  }, [prompt.url, prompt.userCode, prompt.state]);

  const handleOpen = () => {
    const ok = openPluginExternalWindow(prompt.url);
    if (ok) {
      setOpened(true);
      if (prompt.kind === 'external') {
        onConfirmExternal?.();
      }
    }
  };

  const handleCopyCode = () => {
    if (!prompt.userCode) return;
    void navigator.clipboard?.writeText(prompt.userCode).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1_600);
      },
      () => undefined,
    );
  };

  const handleSubmitCallback = () => {
    if (!prompt.state || !onSubmitLoopback) return;
    const parsed = extractOauthCallbackFromUrl(
      callbackInput,
      prompt.state,
      prompt.stateMode ?? 'authorization',
    );
    if (!parsed) {
      setCallbackError(t('plugins.oauth.invalidCallback'));
      return;
    }
    setCallbackError(null);
    onSubmitLoopback(parsed);
  };

  return (
    <ActionModal
      title={t('plugins.oauth.title')}
      titleId="nara-plugin-oauth-title"
      closeLabel={t('overlay.close')}
      className="nara-plugin-oauth-modal"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="nara-btn-secondary" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="button" className="nara-btn-primary" onClick={handleOpen}>
            <ExternalLink size={13} aria-hidden="true" />
            <span>{t('plugins.oauth.openBrowser')}</span>
          </button>
        </>
      }
    >
      <div className="nara-plugin-oauth-stack">
        {prompt.userCode && (
          <div className="nara-plugin-oauth-code-row">
            <code className="nara-plugin-oauth-code">{prompt.userCode}</code>
            <button
              type="button"
              className="nara-icon-btn"
              title={t('plugins.oauth.copyCode')}
              aria-label={t('plugins.oauth.copyCode')}
              onClick={handleCopyCode}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
        )}
        <div className="nara-plugin-url-box">{prompt.url}</div>
        {opened && (
          <div className="nara-plugin-loading-row">
            <span className="nara-working-light" aria-hidden="true" />
            <span>{t('plugins.oauth.waiting')}</span>
          </div>
        )}
        {prompt.kind === 'loopback' && (
          <div className="nara-plugin-oauth-callback">
            <input
              type="url"
              className="nara-input"
              value={callbackInput}
              placeholder={t('plugins.oauth.callbackPlaceholder')}
              aria-label={t('plugins.oauth.callbackPlaceholder')}
              onChange={(e) => {
                setCallbackInput(e.target.value);
                if (callbackError) setCallbackError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && callbackInput.trim()) {
                  e.preventDefault();
                  handleSubmitCallback();
                }
              }}
            />
            <button
              type="button"
              className="nara-btn-secondary"
              disabled={!callbackInput.trim()}
              onClick={handleSubmitCallback}
            >
              {t('plugins.oauth.submitCallback')}
            </button>
            {callbackError && <div className="nara-plugin-dialog-error">{callbackError}</div>}
          </div>
        )}
      </div>
    </ActionModal>
  );
}
