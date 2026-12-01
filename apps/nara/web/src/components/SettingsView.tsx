import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  AppWindow,
  Bell,
  Check,
  CornerDownLeft,
  Download,
  Globe,
  Keyboard,
  RotateCcw,
  Search,
  Sliders,
  X,
} from 'lucide-react';
import {
  LOCALE_DISPLAY_NAMES,
  useI18n,
  type LocalePreference,
  type MessageKey,
} from '../i18n';
import type { InstallHintKind, NotificationCapability } from '../pwa';
import type { SettingsSection } from '../router';
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  detectIsMac,
  eventToCombo,
  findShortcutConflict,
  formatShortcutForDisplay,
  type ComposerSendMode,
  type ShortcutActionId,
  type ShortcutBindings,
  type ShortcutCategory,
  type ShortcutOverrides,
} from '../shortcuts';

const CATEGORY_LABEL_KEYS: Readonly<Record<ShortcutCategory, MessageKey>> = {
  navigation: 'shortcuts.cat.navigation',
  threads: 'shortcuts.cat.threads',
  composer: 'shortcuts.cat.composer',
  general: 'shortcuts.cat.general',
};

export function SettingsView({
  section,
  bindings,
  overrides,
  sendMode,
  leadingControl,
  notificationsEnabled,
  notificationCapability,
  installHintKind,
  onChangeSendMode,
  onToggleNotifications,
  onTestNotification,
  onInstallApp,
  onSectionChange,
  onUpdateShortcut,
  onResetShortcut,
  onResetAllShortcuts,
  onRecordingChange,
}: {
  section: SettingsSection;
  bindings: ShortcutBindings;
  overrides: ShortcutOverrides;
  sendMode: ComposerSendMode;
  leadingControl?: ReactNode;
  notificationsEnabled: boolean;
  notificationCapability: NotificationCapability;
  installHintKind: InstallHintKind;
  onChangeSendMode: (next: ComposerSendMode) => void;
  onToggleNotifications: (next: boolean) => void | Promise<void>;
  onTestNotification: () => void | Promise<void>;
  onInstallApp: () => void | Promise<void>;
  onSectionChange: (next: SettingsSection) => void;
  onUpdateShortcut: (actionId: ShortcutActionId, combo: string) => void;
  onResetShortcut: (actionId: ShortcutActionId) => void;
  onResetAllShortcuts: () => void;
  onRecordingChange: (recording: boolean) => void;
}) {
  const { t, localePref, browserLocale, setLocalePref } = useI18n();
  const isMac = useMemo(detectIsMac, []);
  const [search, setSearch] = useState('');
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  useEffect(() => {
    onRecordingChange(recordingId !== null);
    return () => onRecordingChange(false);
  }, [recordingId, onRecordingChange]);

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecordingId(null);
        setConflictMsg(null);
        return;
      }
      const combo = eventToCombo(e, isMac, true);
      if (!combo) return;

      const conflictId = findShortcutConflict(bindings, recordingId, combo);
      if (conflictId) {
        const conflictDef = SHORTCUT_DEFINITIONS.find((d) => d.id === conflictId);
        const otherName = conflictDef ? t(conflictDef.labelKey) : conflictId;
        setConflictMsg(t('shortcuts.conflict', { other: otherName }));
        return;
      }
      onUpdateShortcut(recordingId, combo);
      setRecordingId(null);
      setConflictMsg(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingId, bindings, isMac, onUpdateShortcut, t]);

  const hasOverrides = Object.keys(overrides).length > 0;
  const query = search.trim().toLowerCase();

  const sendMessageDescKey: MessageKey =
    sendMode === 'enter'
      ? 'shortcuts.action.sendMessage.descEnter'
      : sendMode === 'mod-enter'
        ? 'shortcuts.action.sendMessage.descModAlways'
        : 'shortcuts.action.sendMessage.desc';

  const sendMessageDisplay =
    sendMode === 'enter'
      ? 'Enter'
      : formatShortcutForDisplay(bindings.sendMessage, isMac);

  const groupedShortcuts = useMemo(() => {
    return SHORTCUT_CATEGORIES.map((category) => {
      const items = SHORTCUT_DEFINITIONS.filter((def) => {
        if (def.category !== category) return false;
        if (!query) return true;
        const label = t(def.labelKey).toLowerCase();
        const desc = t(def.id === 'sendMessage' ? sendMessageDescKey : def.descKey).toLowerCase();
        const combo = (
          def.id === 'sendMessage'
            ? sendMessageDisplay
            : formatShortcutForDisplay(bindings[def.id], isMac)
        ).toLowerCase();
        return label.includes(query) || desc.includes(query) || combo.includes(query);
      });
      return { category, items };
    }).filter((g) => g.items.length > 0);
  }, [query, bindings, isMac, sendMessageDescKey, sendMessageDisplay, t]);

  const modKeyLabel = isMac ? '⌘' : 'Ctrl';
  const sendModeOptions: ReadonlyArray<{ value: ComposerSendMode; label: string }> = [
    { value: 'enter', label: t('settings.general.sendShortcutEnter') },
    {
      value: 'multiline-mod-enter',
      label: t('settings.general.sendShortcutMultiline', { mod: modKeyLabel }),
    },
    {
      value: 'mod-enter',
      label: t('settings.general.sendShortcutModAlways', { mod: modKeyLabel }),
    },
  ];

  const localeOptions: ReadonlyArray<{ value: LocalePreference; label: string }> = [
    {
      value: 'auto',
      label: t('settings.general.languageAuto', { resolved: LOCALE_DISPLAY_NAMES[browserLocale] }),
    },
    { value: 'en', label: LOCALE_DISPLAY_NAMES.en },
    { value: 'zh-CN', label: LOCALE_DISPLAY_NAMES['zh-CN'] },
  ];

  const generalShortcut = formatShortcutForDisplay(bindings.openPreferences, isMac);
  const shortcutsShortcut = formatShortcutForDisplay(bindings.openShortcuts, isMac);

  return (
    <div className="nara-page-scroll">
      <div className="nara-page-inner">
        <div className="nara-page-head">
          <div className="nara-page-head-left">
            {leadingControl}
            <h1 className="nara-page-title">{t('settings.title')}</h1>
          </div>
        </div>

        {/* Section tabs: General first, Shortcuts after (each mapped to /settings/:section) */}
        <div className="nara-status-tabs" role="tablist" aria-label={t('settings.sectionsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'general'}
            className={`nara-status-tab ${section === 'general' ? 'active' : ''}`}
            title={`${t('settings.tab.general')} (${generalShortcut})`}
            onClick={() => {
              setRecordingId(null);
              setConflictMsg(null);
              onSectionChange('general');
            }}
          >
            <Sliders size={13} />
            <span>{t('settings.tab.general')}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={section === 'shortcuts'}
            className={`nara-status-tab ${section === 'shortcuts' ? 'active' : ''}`}
            title={`${t('settings.tab.shortcuts')} (${shortcutsShortcut})`}
            onClick={() => {
              setRecordingId(null);
              setConflictMsg(null);
              onSectionChange('shortcuts');
            }}
          >
            <Keyboard size={13} />
            <span>{t('settings.tab.shortcuts')}</span>
            <span className="nara-status-tab-count">{SHORTCUT_DEFINITIONS.length}</span>
          </button>
        </div>

        {section === 'general' && (
          <div className="nara-settings-stack">
            <section className="nara-settings-card">
              <div className="nara-settings-row">
                <div className="nara-shortcut-info">
                  <div className="nara-shortcut-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Globe size={14} />
                    <span>{t('settings.general.languageTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">{t('settings.general.languageDesc')}</div>
                </div>
                <select
                  className="nara-settings-select"
                  value={localePref}
                  aria-label={t('settings.general.languageTitle')}
                  onChange={(e) => setLocalePref(e.target.value as LocalePreference)}
                >
                  {localeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="nara-settings-row">
                <div className="nara-shortcut-info">
                  <div className="nara-shortcut-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <CornerDownLeft size={14} />
                    <span>{t('settings.general.sendShortcutTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">{t('settings.general.sendShortcutDesc')}</div>
                </div>
                <select
                  className="nara-settings-select"
                  value={sendMode}
                  aria-label={t('settings.general.sendShortcutTitle')}
                  onChange={(e) => onChangeSendMode(e.target.value as ComposerSendMode)}
                >
                  {sendModeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="nara-settings-row">
                <div className="nara-shortcut-info">
                  <div className="nara-shortcut-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Bell size={14} />
                    <span>{t('settings.general.notificationsTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">
                    {notificationCapability === 'ios-install-required'
                      ? t('settings.general.notificationsIosInstall')
                      : notificationCapability === 'denied'
                        ? t('settings.general.notificationsDenied')
                        : notificationCapability === 'unsupported'
                          ? t('settings.general.notificationsUnsupported')
                          : t('settings.general.notificationsDesc')}
                  </div>
                </div>
                <div className="nara-settings-control-group">
                  {notificationsEnabled && notificationCapability === 'granted' && (
                    <button
                      type="button"
                      className="nara-btn-secondary"
                      style={{ height: 28, padding: '0 10px', fontSize: 12 }}
                      onClick={() => void onTestNotification()}
                    >
                      {t('settings.general.notificationsTest')}
                    </button>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={notificationsEnabled && notificationCapability === 'granted'}
                    aria-label={t('settings.general.notificationsTitle')}
                    className={`nara-switch ${notificationsEnabled && notificationCapability === 'granted' ? 'on' : ''}`}
                    disabled={
                      notificationCapability === 'unsupported' ||
                      notificationCapability === 'ios-install-required' ||
                      notificationCapability === 'denied'
                    }
                    onClick={() =>
                      void onToggleNotifications(!(notificationsEnabled && notificationCapability === 'granted'))
                    }
                  >
                    <span className="nara-switch-thumb" />
                  </button>
                </div>
              </div>

              <div className="nara-settings-row">
                <div className="nara-shortcut-info">
                  <div className="nara-shortcut-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <AppWindow size={14} />
                    <span>{t('settings.general.installTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">{t('settings.general.installDesc')}</div>
                </div>
                <div className="nara-settings-control-group">
                  {installHintKind === 'installed' ? (
                    <span className="nara-settings-pill ok">
                      <Check size={12} />
                      <span>{t('settings.general.installInstalled')}</span>
                    </span>
                  ) : installHintKind === 'prompt' ? (
                    <button
                      type="button"
                      className="nara-btn-primary"
                      style={{ height: 30, padding: '0 12px', fontSize: 12.5 }}
                      onClick={() => void onInstallApp()}
                    >
                      <Download size={13} />
                      <span>{t('settings.general.installButton')}</span>
                    </button>
                  ) : (
                    <span className="nara-settings-pill">
                      {installHintKind === 'macos-safari'
                        ? t('settings.general.installHintMacSafari')
                        : installHintKind === 'ios-safari'
                          ? t('settings.general.installHintIosSafari')
                          : t('settings.general.installHintBrowser')}
                    </span>
                  )}
                </div>
              </div>
            </section>
          </div>
        )}

        {section === 'shortcuts' && (
          <div className="nara-settings-stack">
            <div className="nara-shortcuts-toolbar">
              <div className="nara-search-box" style={{ flex: 1, maxWidth: 320 }}>
                <Search size={13} className="nara-search-icon" />
                <input
                  type="text"
                  className="nara-search-input"
                  placeholder={t('shortcuts.searchPlaceholder')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {search && (
                  <button
                    type="button"
                    className="nara-icon-btn"
                    style={{ position: 'absolute', right: 2, width: 24, height: 24 }}
                    onClick={() => setSearch('')}
                    aria-label={t('threads.clearSearch')}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {hasOverrides && (
                <button
                  type="button"
                  className="nara-btn-secondary"
                  style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                  onClick={() => {
                    setRecordingId(null);
                    setConflictMsg(null);
                    onResetAllShortcuts();
                  }}
                >
                  <RotateCcw size={12} />
                  <span>{t('shortcuts.resetAll')}</span>
                </button>
              )}
            </div>

            {conflictMsg && (
              <div className="nara-msg-error" role="alert">
                {conflictMsg}
              </div>
            )}

            {groupedShortcuts.length === 0 ? (
              <div className="nara-empty-muted">{t('shortcuts.emptySearch', { query: search.trim() })}</div>
            ) : (
              groupedShortcuts.map(({ category, items }) => (
                <section key={category} className="nara-settings-card">
                  <div className="nara-settings-card-head">{t(CATEGORY_LABEL_KEYS[category])}</div>
                  <div className="nara-shortcuts-list">
                    {items.map((def) => {
                      const isRecording = recordingId === def.id;
                      const isCustomized = Boolean(overrides[def.id]);
                      const display =
                        def.id === 'sendMessage'
                          ? sendMessageDisplay
                          : formatShortcutForDisplay(bindings[def.id], isMac);
                      const descKey = def.id === 'sendMessage' ? sendMessageDescKey : def.descKey;
                      return (
                        <div key={def.id} className="nara-shortcut-row">
                          <div className="nara-shortcut-info">
                            <div className="nara-shortcut-label">{t(def.labelKey)}</div>
                            <div className="nara-shortcut-desc">{t(descKey)}</div>
                          </div>

                          <div className="nara-shortcut-controls">
                            {isCustomized && (
                              <button
                                type="button"
                                className="nara-icon-btn"
                                style={{ width: 26, height: 26 }}
                                title={t('shortcuts.reset')}
                                aria-label={t('shortcuts.reset')}
                                onClick={() => {
                                  if (recordingId === def.id) setRecordingId(null);
                                  const conflictId = findShortcutConflict(bindings, def.id, def.defaultCombo);
                                  if (conflictId) {
                                    const conflictDef = SHORTCUT_DEFINITIONS.find((d) => d.id === conflictId);
                                    const otherName = conflictDef ? t(conflictDef.labelKey) : conflictId;
                                    setConflictMsg(t('shortcuts.conflict', { other: otherName }));
                                    return;
                                  }
                                  setConflictMsg(null);
                                  onResetShortcut(def.id);
                                }}
                              >
                                <RotateCcw size={12} />
                              </button>
                            )}
                            {def.editable ? (
                              <button
                                type="button"
                                className={`nara-shortcut-cap ${isRecording ? 'recording' : ''} ${isCustomized ? 'customized' : ''}`}
                                onClick={() => {
                                  setConflictMsg(null);
                                  setRecordingId((cur) => (cur === def.id ? null : def.id));
                                }}
                                title={t('shortcuts.clickToEdit')}
                              >
                                {isRecording ? t('shortcuts.recordHint') : display}
                              </button>
                            ) : (
                              <span
                                className="nara-shortcut-cap fixed"
                                title={t('shortcuts.fixedHint')}
                              >
                                {display}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
