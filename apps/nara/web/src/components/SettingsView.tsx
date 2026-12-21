import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  AppWindow,
  Bell,
  Bug,
  Check,
  CornerDownLeft,
  Download,
  Globe,
  Keyboard,
  Monitor,
  Moon,
  Palette,
  Plug,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  X,
} from 'lucide-react';
import { McpSettings } from './McpSettings';
import { OverlayPanelModal, type OverlayPanelNavItem } from './OverlayPanelModal';
import { PluginsSettings } from './PluginsSettings';
import { permissionModeLabelKey } from './PermissionPicker';
import {
  SETTINGS_PERMISSION_MODES,
  type DefaultPermissionMode,
} from '../permissionMode';
import {
  COLOR_PALETTES,
  TEXT_SIZES,
  getColorPalette,
  type ColorPaletteId,
  type TextSize,
} from '../appearance';
import {
  AUTO_MATCH_LOCALES,
  CLASSICAL_LOCALE_MENU_LABEL,
  LOCALE_DISPLAY_NAMES,
  isClassicalLocale,
  useI18n,
  type ClassicalLocale,
  type LocalePreference,
  type MessageKey,
} from '../i18n';
import { formatPluginAuthScopeKey, syncPluginCleanupContext } from '../plugins/pluginCleanupScope';
import type { InstallHintKind, NotificationCapability, ThemeMode } from '../pwa';
import type { PluginPageRouteSurface, SettingsSection } from '../router';
import type { DeviceManage } from '../mcpSettings';
import type { AuthState, RunnerDevice } from '../types';
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  detectIsMac,
  eventToCombo,
  findShortcutConflict,
  formatDefinitionShortcut,
  listDefinitionShortcutLabels,
  formatShortcutForDisplay,
  getActivePwaAliasCombos,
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
  selection: 'shortcuts.cat.selection',
  general: 'shortcuts.cat.general',
};

function handleRadioGroupKeyDown<T>(
  e: ReactKeyboardEvent<HTMLButtonElement>,
  items: readonly T[],
  currentIndex: number,
  onSelect: (value: T) => void,
): void {
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  let nextIndex: number | null = null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
    nextIndex = (currentIndex + 1) % items.length;
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    nextIndex = (currentIndex - 1 + items.length) % items.length;
  } else if (e.key === 'Home') {
    nextIndex = 0;
  } else if (e.key === 'End') {
    nextIndex = items.length - 1;
  }
  if (nextIndex === null) return;
  e.preventDefault();
  onSelect(items[nextIndex]!);
  const group = e.currentTarget.closest('[role="radiogroup"]');
  const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  radios?.[nextIndex]?.focus();
}

export function SettingsView({
  section,
  selectedPluginRunnerId,
  selectedPluginId,
  auth,
  runners,
  onManageDevice,
  onSelectPlugin,
  onClearPluginSelection,
  onOpenPluginSurface,
  onToast,
  theme,
  palette,
  textSize,
  colorBlind,
  bindings,
  overrides,
  allowPwaAliases,
  standaloneWindow,
  sendMode,
  defaultPermissionMode,
  notificationsEnabled,
  notificationCapability,
  autoReloadOnUpdate,
  diagnosticsEnabled,
  installHintKind,
  onChangeSendMode,
  onChangeDefaultPermissionMode,
  onThemeChange,
  onPaletteChange,
  onTextSizeChange,
  onColorBlindChange,
  onToggleNotifications,
  onTestNotification,
  onToggleAutoReload,
  onToggleDiagnostics,
  onInstallApp,
  onSectionChange,
  onUpdateShortcut,
  onResetShortcut,
  onResetAllShortcuts,
  onRecordingChange,
  onClose,
}: {
  section: SettingsSection;
  selectedPluginRunnerId?: string;
  selectedPluginId?: string;
  auth: AuthState;
  runners: readonly RunnerDevice[];
  onManageDevice: DeviceManage;
  onSelectPlugin: (runnerId: string, pluginId: string) => void;
  onClearPluginSelection: () => void;
  onOpenPluginSurface: (runnerId: string, pluginId: string, surface: PluginPageRouteSurface) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  theme: ThemeMode;
  palette: ColorPaletteId;
  textSize: TextSize;
  colorBlind: boolean;
  bindings: ShortcutBindings;
  overrides: ShortcutOverrides;
  allowPwaAliases: boolean;
  standaloneWindow: boolean;
  sendMode: ComposerSendMode;
  defaultPermissionMode: DefaultPermissionMode;
  notificationsEnabled: boolean;
  notificationCapability: NotificationCapability;
  autoReloadOnUpdate: boolean;
  diagnosticsEnabled: boolean;
  installHintKind: InstallHintKind;
  onChangeSendMode: (next: ComposerSendMode) => void;
  onChangeDefaultPermissionMode: (next: DefaultPermissionMode) => void;
  onThemeChange: (next: ThemeMode) => void;
  onPaletteChange: (next: ColorPaletteId) => void;
  onTextSizeChange: (next: TextSize) => void;
  onColorBlindChange: (next: boolean) => void;
  onToggleNotifications: (next: boolean) => void | Promise<void>;
  onTestNotification: () => void | Promise<void>;
  onToggleAutoReload: (next: boolean) => void;
  onToggleDiagnostics: (next: boolean) => void;
  onInstallApp: () => void | Promise<void>;
  onSectionChange: (next: SettingsSection) => void;
  onUpdateShortcut: (actionId: ShortcutActionId, combo: string) => void;
  onResetShortcut: (actionId: ShortcutActionId) => void;
  onResetAllShortcuts: () => void;
  onRecordingChange: (recording: boolean) => void;
  onClose: () => void;
}) {
  const authScopeKey = formatPluginAuthScopeKey(auth);
  syncPluginCleanupContext(authScopeKey, runners);
  const {
    t,
    locale,
    localePref,
    pendingLocalePref,
    localeLoadError,
    browserLocale,
    setLocalePref,
    retryLocaleLoad,
  } = useI18n();
  const isMac = useMemo(detectIsMac, []);
  const [search, setSearch] = useState('');
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [hoveredPalette, setHoveredPalette] = useState<ColorPaletteId | null>(null);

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
            : [
                formatDefinitionShortcut(def, bindings[def.id], isMac),
                ...listDefinitionShortcutLabels(def, bindings[def.id], isMac),
              ].join(' ')
        ).toLowerCase();
        const aliasMatch = getActivePwaAliasCombos(def.id, bindings, true).some((alias) =>
          formatShortcutForDisplay(alias, isMac).toLowerCase().includes(query),
        );
        return label.includes(query) || desc.includes(query) || combo.includes(query) || aliasMatch;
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

  const CLASSICAL_MENU_VALUE = 'classical' as const;
  type LanguageMenuValue = LocalePreference | typeof CLASSICAL_MENU_VALUE;
  const displayedLocalePref = pendingLocalePref ?? localePref;
  const activeClassical: ClassicalLocale | null = isClassicalLocale(displayedLocalePref) ? displayedLocalePref : null;

  const localeOptions: ReadonlyArray<{ value: LanguageMenuValue; label: string }> = [
    {
      value: 'auto',
      label: t('settings.general.languageAuto', { resolved: LOCALE_DISPLAY_NAMES[browserLocale] }),
    },
    ...AUTO_MATCH_LOCALES.map((code) => ({
      value: code as LanguageMenuValue,
      label: LOCALE_DISPLAY_NAMES[code],
    })),
    {
      value: CLASSICAL_MENU_VALUE,
      label: CLASSICAL_LOCALE_MENU_LABEL,
    },
  ];

  const handleLanguageSelect = (next: LanguageMenuValue) => {
    if (next === CLASSICAL_MENU_VALUE) {
      if (activeClassical) return;
      setLocalePref(locale === 'zh-TW' ? 'zh-Hant-x-lzh' : 'zh-Hans-x-lzh');
      return;
    }
    setLocalePref(next);
  };

  const generalShortcut = formatShortcutForDisplay(
    bindings.openPreferences ||
      getActivePwaAliasCombos('openPreferences', bindings, allowPwaAliases)[0] ||
      '',
    isMac,
  );
  const shortcutsShortcut = formatShortcutForDisplay(bindings.openShortcuts, isMac);
  const previewPalette = getColorPalette(hoveredPalette ?? palette);

  const schemeOptions: ReadonlyArray<{
    mode: ThemeMode;
    label: string;
    icon: typeof Monitor;
  }> = [
    { mode: 'system', label: t('settings.appearance.scheme.system'), icon: Monitor },
    { mode: 'light', label: t('settings.appearance.scheme.light'), icon: Sun },
    { mode: 'dark', label: t('settings.appearance.scheme.dark'), icon: Moon },
  ];

  const navItems: readonly OverlayPanelNavItem<SettingsSection>[] = [
    {
      id: 'general',
      label: t('settings.tab.general'),
      icon: <SlidersHorizontal size={15} />,
      title: generalShortcut
        ? `${t('settings.tab.general')} (${generalShortcut})`
        : t('settings.tab.general'),
    },
    {
      id: 'appearance',
      label: t('settings.tab.appearance'),
      icon: <Palette size={15} />,
      title: t('settings.tab.appearance'),
    },
    {
      id: 'plugins',
      label: t('settings.tab.plugins'),
      icon: <Puzzle size={15} />,
      title: t('settings.tab.plugins'),
    },
    {
      id: 'mcp',
      label: t('settings.tab.mcp'),
      icon: <Plug size={15} />,
      title: t('settings.tab.mcp'),
    },
    {
      id: 'shortcuts',
      label: t('settings.tab.shortcuts'),
      icon: <Keyboard size={15} />,
      badge: SHORTCUT_DEFINITIONS.length,
      title: shortcutsShortcut
        ? `${t('settings.tab.shortcuts')} (${shortcutsShortcut})`
        : t('settings.tab.shortcuts'),
    },
  ];

  const activeTitle =
    section === 'appearance'
      ? t('settings.tab.appearance')
      : section === 'plugins'
        ? t('settings.tab.plugins')
        : section === 'mcp'
          ? t('settings.tab.mcp')
          : section === 'shortcuts'
            ? t('settings.tab.shortcuts')
            : t('settings.tab.general');

  return (
    <OverlayPanelModal
      title={t('settings.title')}
      titleIcon={<Settings size={16} />}
      navAriaLabel={t('settings.sectionsAria')}
      items={navItems}
      activeId={section}
      activeTitle={activeTitle}
      closeLabel={t('overlay.close')}
      testId="nara-settings-modal"
      onSelect={(nextSection) => {
        setRecordingId(null);
        setConflictMsg(null);
        onSectionChange(nextSection);
      }}
      onClose={onClose}
    >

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
                  {localeLoadError && (
                    <div
                      role="alert"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        marginTop: 4,
                        fontSize: 12,
                        color: 'var(--nara-red)',
                      }}
                    >
                      <span>
                        {t('settings.general.languageLoadFailed', {
                          language: LOCALE_DISPLAY_NAMES[localeLoadError.locale],
                        })}
                      </span>
                      <button
                        type="button"
                        className="nara-btn nara-btn-ghost"
                        style={{ height: 22, padding: '0 8px', fontSize: 12 }}
                        onClick={retryLocaleLoad}
                      >
                        {t('settings.general.languageRetry')}
                      </button>
                    </div>
                  )}
                </div>
                <select
                  className="nara-settings-select"
                  value={activeClassical ? CLASSICAL_MENU_VALUE : displayedLocalePref}
                  aria-label={t('settings.general.languageTitle')}
                  onChange={(e) => handleLanguageSelect(e.target.value as LanguageMenuValue)}
                >
                  {localeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {activeClassical && (
                <div className="nara-settings-row">
                  <div className="nara-shortcut-info">
                    <div className="nara-shortcut-label">{t('settings.general.classicalScriptTitle')}</div>
                    <div className="nara-shortcut-desc">{t('settings.general.classicalScriptDesc')}</div>
                  </div>
                  <select
                    className="nara-settings-select"
                    value={activeClassical}
                    aria-label={t('settings.general.classicalScriptTitle')}
                    onChange={(e) => setLocalePref(e.target.value as ClassicalLocale)}
                  >
                    <option value="zh-Hans-x-lzh">{t('settings.general.classicalScriptHans')}</option>
                    <option value="zh-Hant-x-lzh">{t('settings.general.classicalScriptHant')}</option>
                  </select>
                </div>
              )}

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
                    <ShieldCheck size={14} />
                    <span>{t('settings.general.defaultPermissionTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">{t('settings.general.defaultPermissionDesc')}</div>
                </div>
                <select
                  className="nara-settings-select"
                  value={defaultPermissionMode}
                  aria-label={t('settings.general.defaultPermissionTitle')}
                  onChange={(e) =>
                    onChangeDefaultPermissionMode(e.target.value as DefaultPermissionMode)
                  }
                >
                  {SETTINGS_PERMISSION_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {t(permissionModeLabelKey(mode))}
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
                      style={{ minHeight: 28, padding: '0 10px', fontSize: '0.75rem' }}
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
                    <RefreshCw size={14} />
                    <span>{t('settings.general.autoReloadTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">{t('settings.general.autoReloadDesc')}</div>
                </div>
                <div className="nara-settings-control-group">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoReloadOnUpdate}
                    aria-label={t('settings.general.autoReloadTitle')}
                    className={`nara-switch ${autoReloadOnUpdate ? 'on' : ''}`}
                    onClick={() => onToggleAutoReload(!autoReloadOnUpdate)}
                  >
                    <span className="nara-switch-thumb" />
                  </button>
                </div>
              </div>

              <div className="nara-settings-row">
                <div className="nara-shortcut-info">
                  <div className="nara-shortcut-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Bug size={14} />
                    <span>{t('settings.general.diagnosticsTitle')}</span>
                  </div>
                  <div className="nara-shortcut-desc">{t('settings.general.diagnosticsDesc')}</div>
                </div>
                <div className="nara-settings-control-group">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={diagnosticsEnabled}
                    aria-label={t('settings.general.diagnosticsTitle')}
                    className={`nara-switch ${diagnosticsEnabled ? 'on' : ''}`}
                    onClick={() => onToggleDiagnostics(!diagnosticsEnabled)}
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
                      style={{ minHeight: 30, padding: '0 12px', fontSize: '0.78125rem' }}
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

        {section === 'appearance' && (
          <div className="nara-settings-stack">
            <section className="nara-settings-card">
              <div className="nara-appearance-section">
                <div className="nara-appearance-section-head">
                  <div className="nara-appearance-section-title">
                    {t('settings.appearance.lightOrDarkTitle')}
                  </div>
                </div>
                <div
                  className="nara-appearance-scheme-group"
                  role="radiogroup"
                  aria-label={t('settings.appearance.lightOrDarkTitle')}
                >
                  {schemeOptions.map(({ mode, label, icon: Icon }, index) => {
                    const selected = theme === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={label}
                        title={label}
                        tabIndex={selected ? 0 : -1}
                        className={`nara-theme-option nara-appearance-scheme-btn ${selected ? 'active' : ''}`}
                        onClick={() => onThemeChange(mode)}
                        onKeyDown={(e) =>
                          handleRadioGroupKeyDown(
                            e,
                            schemeOptions.map((o) => o.mode),
                            index,
                            onThemeChange,
                          )
                        }
                      >
                        <Icon size={16} />
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            <section className="nara-settings-card">
              <div className="nara-appearance-section">
                <div className="nara-appearance-section-head">
                  <div className="nara-appearance-section-title">
                    {t('settings.appearance.textSizeTitle')}
                  </div>
                </div>
                <div
                  className="nara-appearance-segmented"
                  role="radiogroup"
                  aria-label={t('settings.appearance.textSizeTitle')}
                >
                  {TEXT_SIZES.map((item, index) => {
                    const selected = textSize === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        className={`nara-appearance-segment-btn ${selected ? 'active' : ''}`}
                        onClick={() => onTextSizeChange(item.id)}
                        onKeyDown={(e) =>
                          handleRadioGroupKeyDown(
                            e,
                            TEXT_SIZES.map((s) => s.id),
                            index,
                            onTextSizeChange,
                          )
                        }
                      >
                        <span>{t(item.labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            <section className="nara-settings-card">
              <div className="nara-appearance-section">
                <div className="nara-appearance-section-head">
                  <div className="nara-appearance-section-title">
                    {t('settings.appearance.themeTitle')}
                  </div>
                </div>

                <div
                  className="nara-palette-grid"
                  role="radiogroup"
                  aria-label={t('settings.appearance.themeTitle')}
                  onMouseLeave={() => setHoveredPalette(null)}
                >
                  {COLOR_PALETTES.map((item, index) => {
                    const selected = palette === item.id;
                    const name = t(item.nameKey);
                    const desc = t(item.descKey);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        aria-label={`${name} — ${desc}`}
                        title={`${name} — ${desc}`}
                        className={`nara-palette-swatch ${selected ? 'active' : ''}`}
                        onClick={() => onPaletteChange(item.id)}
                        onKeyDown={(e) =>
                          handleRadioGroupKeyDown(
                            e,
                            COLOR_PALETTES.map((p) => p.id),
                            index,
                            onPaletteChange,
                          )
                        }
                        onMouseEnter={() => setHoveredPalette(item.id)}
                        onFocus={() => setHoveredPalette(item.id)}
                        onBlur={() => setHoveredPalette((cur) => (cur === item.id ? null : cur))}
                      >
                        <span
                          className="nara-palette-swatch-chip"
                          style={{
                            background: `linear-gradient(135deg, ${item.swatch[0]} 50%, ${item.swatch[1]} 50%)`,
                          }}
                        />
                      </button>
                    );
                  })}
                </div>

                <div className="nara-appearance-section-meta">
                  <strong>{t(previewPalette.nameKey)}</strong> · {t(previewPalette.descKey)}
                </div>

                <label className="nara-colorblind-toggle">
                  <input
                    type="checkbox"
                    className="nara-colorblind-input"
                    checked={colorBlind}
                    onChange={(e) => onColorBlindChange(e.target.checked)}
                  />
                  <span
                    className={`nara-checkbox-box ${colorBlind ? 'checked' : ''}`}
                    aria-hidden="true"
                  >
                    {colorBlind && <Check size={12} strokeWidth={2.75} />}
                  </span>
                  <span className="nara-colorblind-label">
                    {t('settings.appearance.colorBlind')}
                  </span>
                  <span className="nara-colorblind-bars" aria-hidden="true">
                    <span className="nara-colorblind-bar remove" />
                    <span className="nara-colorblind-bar add" />
                  </span>
                </label>
              </div>
            </section>
          </div>
        )}

        {section === 'plugins' && (
          <PluginsSettings
            key={authScopeKey}
            runners={runners}
            auth={auth}
            selectedRunnerId={selectedPluginRunnerId}
            selectedPluginId={selectedPluginId}
            onSelectPlugin={onSelectPlugin}
            onClearSelection={onClearPluginSelection}
            onOpenPluginSurface={onOpenPluginSurface}
            onToast={onToast}
          />
        )}

        {section === 'mcp' && (
          <McpSettings key={authScopeKey} runners={runners} manage={onManageDevice} />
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
                  style={{ minHeight: 30, padding: '0 10px', fontSize: '0.75rem' }}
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
                          : formatDefinitionShortcut(def, bindings[def.id], isMac);
                      const standaloneAliases = getActivePwaAliasCombos(def.id, bindings, true);
                      const standaloneCap = (key: string, label: string, active: boolean) => (
                        <span
                          key={key}
                          className={`nara-shortcut-cap fixed standalone ${active ? '' : 'inactive'}`}
                          title={t(active ? 'shortcuts.standaloneHint' : 'shortcuts.standaloneInactiveHint')}
                        >
                          <AppWindow size={11} aria-hidden="true" />
                          <span>{label}</span>
                        </span>
                      );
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
                            {standaloneAliases.map((aliasCombo) =>
                              standaloneCap(
                                aliasCombo,
                                formatShortcutForDisplay(aliasCombo, isMac),
                                allowPwaAliases,
                              ),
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
                                {isRecording ? t('shortcuts.recordHint') : display || '—'}
                              </button>
                            ) : def.scope === 'standalone' ? (
                              standaloneCap(def.id, display, standaloneWindow)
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
    </OverlayPanelModal>
  );
}
