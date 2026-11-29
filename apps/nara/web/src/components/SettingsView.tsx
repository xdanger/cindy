import { useEffect, useMemo, useState } from 'react';
import { Globe, Keyboard, Laptop, Moon, RotateCcw, Search, Sliders, Sun, X } from 'lucide-react';
import {
  LOCALE_DISPLAY_NAMES,
  useI18n,
  type LocalePreference,
  type MessageKey,
} from '../i18n';
import type { SettingsSection } from '../router';
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  detectIsMac,
  eventToCombo,
  findShortcutConflict,
  formatShortcutForDisplay,
  type ShortcutActionId,
  type ShortcutBindings,
  type ShortcutCategory,
  type ShortcutOverrides,
} from '../shortcuts';

type ThemeMode = 'system' | 'light' | 'dark';

const CATEGORY_LABEL_KEYS: Readonly<Record<ShortcutCategory, MessageKey>> = {
  navigation: 'shortcuts.cat.navigation',
  threads: 'shortcuts.cat.threads',
  composer: 'shortcuts.cat.composer',
  general: 'shortcuts.cat.general',
};

export function SettingsView({
  section,
  theme,
  bindings,
  overrides,
  onSectionChange,
  onThemeChange,
  onUpdateShortcut,
  onResetShortcut,
  onResetAllShortcuts,
  onRecordingChange,
}: {
  section: SettingsSection;
  theme: ThemeMode;
  bindings: ShortcutBindings;
  overrides: ShortcutOverrides;
  onSectionChange: (next: SettingsSection) => void;
  onThemeChange: (next: ThemeMode) => void;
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

  const groupedShortcuts = useMemo(() => {
    return SHORTCUT_CATEGORIES.map((category) => {
      const items = SHORTCUT_DEFINITIONS.filter((def) => {
        if (def.category !== category) return false;
        if (!query) return true;
        const label = t(def.labelKey).toLowerCase();
        const desc = t(def.descKey).toLowerCase();
        const combo = formatShortcutForDisplay(bindings[def.id], isMac).toLowerCase();
        return label.includes(query) || desc.includes(query) || combo.includes(query);
      });
      return { category, items };
    }).filter((g) => g.items.length > 0);
  }, [query, bindings, isMac, t]);

  const localeOptions: ReadonlyArray<{ value: LocalePreference; label: string }> = [
    {
      value: 'auto',
      label: t('settings.general.languageAuto', { resolved: LOCALE_DISPLAY_NAMES[browserLocale] }),
    },
    { value: 'en', label: LOCALE_DISPLAY_NAMES.en },
    { value: 'zh-CN', label: LOCALE_DISPLAY_NAMES['zh-CN'] },
  ];

  const themeOptions: ReadonlyArray<{ mode: ThemeMode; label: string; icon: typeof Laptop }> = [
    { mode: 'system', label: t('account.theme.system'), icon: Laptop },
    { mode: 'light', label: t('account.theme.light'), icon: Sun },
    { mode: 'dark', label: t('account.theme.dark'), icon: Moon },
  ];

  return (
    <div className="nara-page-scroll">
      <div className="nara-page-inner">
        <div className="nara-page-head">
          <div>
            <div className="nara-page-kicker">{t('settings.kicker')}</div>
            <h1 className="nara-page-title">{t('settings.title')}</h1>
          </div>
        </div>

        {/* Section tabs (each mapped to its own /settings/:section URL) */}
        <div className="nara-status-tabs" role="tablist" aria-label={t('settings.sectionsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'shortcuts'}
            className={`nara-status-tab ${section === 'shortcuts' ? 'active' : ''}`}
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

          <button
            type="button"
            role="tab"
            aria-selected={section === 'general'}
            className={`nara-status-tab ${section === 'general' ? 'active' : ''}`}
            onClick={() => {
              setRecordingId(null);
              setConflictMsg(null);
              onSectionChange('general');
            }}
          >
            <Sliders size={13} />
            <span>{t('settings.tab.general')}</span>
          </button>
        </div>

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
                      const display = formatShortcutForDisplay(bindings[def.id], isMac);
                      return (
                        <div key={def.id} className="nara-shortcut-row">
                          <div className="nara-shortcut-info">
                            <div className="nara-shortcut-label">{t(def.labelKey)}</div>
                            <div className="nara-shortcut-desc">{t(def.descKey)}</div>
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
                  <div className="nara-shortcut-label">{t('settings.general.appearanceTitle')}</div>
                  <div className="nara-shortcut-desc">{t('settings.general.appearanceDesc')}</div>
                </div>
                <div className="nara-theme-segment" role="radiogroup" aria-label={t('account.appearance')}>
                  {themeOptions.map(({ mode, label, icon: Icon }) => {
                    const selected = theme === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={label}
                        className={`nara-theme-option ${selected ? 'active' : ''}`}
                        onClick={() => onThemeChange(mode)}
                        title={label}
                        style={{ minWidth: 38 }}
                      >
                        <Icon size={15} strokeWidth={selected ? 2.1 : 1.75} />
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
