import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  SEND_MODE_STORAGE_KEY,
  eventToCombo,
  findShortcutConflict,
  formatShortcutForAria,
  formatShortcutForDisplay,
  getActivePwaAliasCombos,
  isComposerSendMode,
  loadComposerSendMode,
  matchGlobalShortcutAction,
  matchesShortcut,
  SHORTCUT_DEFINITIONS,
  formatDefinitionShortcut,
  listDefinitionShortcutLabels,
  loadShortcutOverrides,
  matchNumberShortcut,
  normalizeCombo,
  numberShortcutOwner,
  resolveShortcutBindings,
  sanitizeShortcutOverrides,
  saveComposerSendMode,
} from './shortcuts';

describe('Nara keyboard shortcuts registry', () => {
  it('converts and matches keyboard events across macOS and Windows/Linux', () => {
    const macCmdShiftO = { key: 'O', code: 'KeyO', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    const winCtrlShiftO = { key: 'O', code: 'KeyO', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true };
    const macCmdShiftK = { key: 'K', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    const bareShift = { key: 'Shift', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true };

    expect(eventToCombo(macCmdShiftO, true, true)).toBe('Mod+Shift+O');
    expect(eventToCombo(winCtrlShiftO, false, true)).toBe('Mod+Shift+O');
    expect(eventToCombo(macCmdShiftK, true, true)).toBe('Mod+Shift+K');
    expect(eventToCombo(bareShift, true, true)).toBeNull();

    expect(matchesShortcut(macCmdShiftO, 'Mod+Shift+O', true)).toBe(true);
    expect(matchesShortcut(winCtrlShiftO, 'Mod+Shift+O', false)).toBe(true);
    expect(matchesShortcut(winCtrlShiftO, 'Mod+Shift+O', true)).toBe(false);
    expect(matchesShortcut(macCmdShiftK, 'Mod+Shift+K', true)).toBe(true);
  });

  it('formats combos cleanly per platform', () => {
    expect(formatShortcutForDisplay('Mod+K', true)).toBe('⌘K');
    expect(formatShortcutForDisplay('Mod+Shift+O', true)).toBe('⌘⇧O');
    expect(formatShortcutForDisplay('Mod+Shift+K', true)).toBe('⌘⇧K');
    expect(formatShortcutForDisplay('Alt+W', true)).toBe('⌥W');
    expect(formatShortcutForDisplay('Mod+Shift+O', false)).toBe('Ctrl+Shift+O');
    expect(formatShortcutForDisplay('Mod+Shift+K', false)).toBe('Ctrl+Shift+K');
    expect(formatShortcutForAria('Mod+Enter', true)).toBe('Meta+Enter');
    expect(formatShortcutForAria('Mod+Enter', false)).toBe('Control+Enter');
    expect(formatShortcutForAria('Enter', true)).toBe('Enter');
  });

  it('resolves overrides, binds Mod+K to commandPalette, and detects binding conflicts', () => {
    const defaults = resolveShortcutBindings({});
    expect(defaults.commandPalette).toBe('Mod+K');
    expect(defaults.newThread).toBe('Mod+Shift+O');
    expect(defaults.searchThreads).toBe('Alt+K');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+O')).toBe('newThread');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Alt+K')).toBe('searchThreads');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+K')).toBe('commandPalette');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+B')).toBeNull();

    const macCmdK = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const winCtrlK = { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    expect(matchGlobalShortcutAction(macCmdK, defaults, true, { inInput: true })).toBe('commandPalette');
    expect(matchGlobalShortcutAction(winCtrlK, defaults, false, { inInput: true })).toBe('commandPalette');

    const overridden = resolveShortcutBindings({
      toggleSidebar: 'Mod+Shift+B',
      sendMessage: 'Alt+Enter',
    });
    expect(overridden.toggleSidebar).toBe('Mod+Shift+B');
    expect(overridden.sendMessage).toBe('Mod+Enter');
  });

  it('supports Mod+N as a standalone PWA alias for newThread while keeping Mod+Shift+O primary', () => {
    const defaults = resolveShortcutBindings({});
    const macCmdN = { key: 'n', code: 'KeyN', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const winCtrlN = { key: 'n', code: 'KeyN', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    const macCmdShiftO = { key: 'O', code: 'KeyO', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    const macCmdEnter = { key: 'Enter', code: 'Enter', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };

    // Primary binding remains Mod+Shift+O and works regardless of PWA mode.
    expect(defaults.newThread).toBe('Mod+Shift+O');
    expect(matchGlobalShortcutAction(macCmdShiftO, defaults, true, { allowPwaAliases: false })).toBe('newThread');
    expect(matchGlobalShortcutAction(macCmdShiftO, defaults, true, { allowPwaAliases: true })).toBe('newThread');

    // Mod+N alias only activates when standalone PWA aliases are enabled.
    expect(matchGlobalShortcutAction(macCmdN, defaults, true, { allowPwaAliases: false })).toBeNull();
    expect(matchGlobalShortcutAction(winCtrlN, defaults, false, { allowPwaAliases: false })).toBeNull();
    expect(matchGlobalShortcutAction(macCmdN, defaults, true, { allowPwaAliases: true })).toBe('newThread');
    expect(matchGlobalShortcutAction(macCmdN, defaults, true, { allowPwaAliases: true, inInput: true })).toBe(
      'newThread',
    );
    expect(matchGlobalShortcutAction(winCtrlN, defaults, false, { allowPwaAliases: true })).toBe('newThread');

    // Explicit primary bindings always win over PWA aliases, including when suppressed in inputs.
    const sidebarClaimed = resolveShortcutBindings({ toggleSidebar: 'Mod+N' });
    expect(matchGlobalShortcutAction(macCmdN, sidebarClaimed, true, { allowPwaAliases: true })).toBe('toggleSidebar');

    const closeTabClaimed = resolveShortcutBindings({ closeTab: 'Mod+N' });
    expect(matchGlobalShortcutAction(macCmdN, closeTabClaimed, true, { allowPwaAliases: true, inInput: false })).toBe(
      'closeTab',
    );
    expect(matchGlobalShortcutAction(macCmdN, closeTabClaimed, true, { allowPwaAliases: true, inInput: true })).toBeNull();

    // Legacy duplicate overrides: an ineligible primary match (inInput) must not block a later eligible primary match.
    const macCmdShiftL = { key: 'L', code: 'KeyL', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    const duplicateLegacy = resolveShortcutBindings({
      closeTab: 'Mod+Shift+L',
      cycleTheme: 'Mod+Shift+L',
    });
    expect(matchGlobalShortcutAction(macCmdShiftL, duplicateLegacy, true, { inInput: true })).toBe('cycleTheme');

    // On macOS, Ctrl+N (Emacs caret movement) is distinct from Cmd+N (Mod+N) and stays untouched.
    const macCtrlN = { key: 'n', code: 'KeyN', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    expect(matchGlobalShortcutAction(macCtrlN, defaults, true, { allowPwaAliases: true, inInput: true })).toBeNull();

    // Composer-owned sendMessage is never dispatched globally.
    expect(matchGlobalShortcutAction(macCmdEnter, defaults, true, { allowPwaAliases: true })).toBeNull();

    // Selection actions answer to a bare key only while text is selected, so the toolbar owns them.
    const plainR = { key: 'r', code: 'KeyR', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(defaults.replyToSelection).toBe('R');
    expect(matchGlobalShortcutAction(plainR, defaults, true, { allowPwaAliases: true })).toBeNull();

    // Active alias exposure stays in sync with runtime dispatch for `/settings/shortcuts`.
    expect(getActivePwaAliasCombos('newThread', defaults, false)).toEqual([]);
    expect(getActivePwaAliasCombos('newThread', defaults, true)).toEqual(['Mod+N']);
    expect(getActivePwaAliasCombos('toggleSidebar', defaults, true)).toEqual([]);
    expect(getActivePwaAliasCombos('newThread', sidebarClaimed, true)).toEqual([]);
    expect(getActivePwaAliasCombos('newThread', resolveShortcutBindings({ newThread: 'Mod+N' }), true)).toEqual([]);
    expect(getActivePwaAliasCombos('newThread', resolveShortcutBindings({ newThread: 'Mod+J' }), true)).toEqual([
      'Mod+N',
    ]);
  });

  it('matches macOS Option+W (∑) via physical key code and preserves literal Plus bindings', () => {
    const macOptionW = {
      key: '∑',
      code: 'KeyW',
      metaKey: false,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
    };
    expect(eventToCombo(macOptionW, true, true)).toBe('Alt+W');
    expect(matchesShortcut(macOptionW, 'Alt+W', true)).toBe(true);

    const ctrlShiftPlus = {
      key: '+',
      code: 'Equal',
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
    };
    const recorded = eventToCombo(ctrlShiftPlus, false, true);
    expect(recorded).toBe('Mod+Shift+Plus');
    expect(normalizeCombo(recorded!)).toBe('Mod+Shift+Plus');
    expect(normalizeCombo('Mod+Shift++')).toBe('Mod+Shift+Plus');
    expect(matchesShortcut(ctrlShiftPlus, recorded!, false)).toBe(true);
    expect(formatShortcutForDisplay(recorded!, true)).toBe('⌘⇧+');
    expect(formatShortcutForDisplay(recorded!, false)).toBe('Ctrl+Shift++');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists composer send mode with mod-enter as default and rejects invalid values', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => {
        store.set(key, val);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });

    expect(DEFAULT_COMPOSER_SEND_MODE).toBe('mod-enter');
    expect(loadComposerSendMode()).toBe('mod-enter');
    expect(store.has(SEND_MODE_STORAGE_KEY)).toBe(false);

    saveComposerSendMode('enter');
    expect(store.get(SEND_MODE_STORAGE_KEY)).toBe('enter');
    expect(loadComposerSendMode()).toBe('enter');

    saveComposerSendMode('multiline-mod-enter');
    expect(store.get(SEND_MODE_STORAGE_KEY)).toBe('multiline-mod-enter');
    expect(loadComposerSendMode()).toBe('multiline-mod-enter');

    store.set(SEND_MODE_STORAGE_KEY, 'unknown-mode');
    expect(isComposerSendMode('unknown-mode')).toBe(false);
    expect(loadComposerSendMode()).toBe('mod-enter');
  });

  it('gives persisted overrides precedence over newly added default bindings', () => {
    const bindings = resolveShortcutBindings({ newThread: 'Alt+]' });
    expect(bindings.newThread).toBe('Alt+]');
    expect(bindings.toggleRightSidebar).toBe('');
    expect(
      matchGlobalShortcutAction(
        { key: '‘', code: 'BracketRight', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        bindings,
        true,
      ),
    ).toBe('newThread');
  });
  const key = (
    code: string,
    value: string,
    mods: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {},
  ) => ({ key: value, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

  it('switches buddies with Alt+1..9 by physical digit key in tabs and app windows alike', () => {
    for (const standalone of [false, true]) {
      expect(matchNumberShortcut(key('Digit1', '¡', { altKey: true }), true, { standalone })).toEqual({
        target: 'buddy',
        index: 0,
      });
      expect(matchNumberShortcut(key('Digit9', 'ª', { altKey: true }), true, { standalone, inInput: true })).toEqual({
        target: 'buddy',
        index: 8,
      });
      expect(matchNumberShortcut(key('Digit3', '3', { altKey: true }), false, { standalone, inInput: true })).toEqual({
        target: 'buddy',
        index: 2,
      });
    }
    expect(matchNumberShortcut(key('Digit0', 'º', { altKey: true }), true)).toBeNull();
    expect(matchNumberShortcut(key('Numpad1', '1', { altKey: true }), false)).toBeNull();
    expect(matchNumberShortcut(key('Digit1', '1'), true)).toBeNull();
    expect(matchNumberShortcut(key('Digit1', '⁄', { altKey: true, shiftKey: true }), true)).toBeNull();
    expect(matchNumberShortcut(key('Digit1', '1', { altKey: true, metaKey: true }), true, { standalone: true })).toBeNull();
    expect(matchNumberShortcut(key('Digit1', '1', { altKey: true, metaKey: true }), false)).toBeNull();
  });

  it('leaves Mod+1..9 to the browser in a tab and switches tasks only in the app window', () => {
    const macCmd2 = key('Digit2', '2', { metaKey: true });
    const winCtrl2 = key('Digit2', '2', { ctrlKey: true });
    expect(matchNumberShortcut(macCmd2, true, { standalone: false, inInput: true })).toBeNull();
    expect(matchNumberShortcut(winCtrl2, false, { standalone: false })).toBeNull();
    expect(matchNumberShortcut(macCmd2, true, { standalone: true, inInput: true })).toEqual({ target: 'task', index: 1 });
    expect(matchNumberShortcut(winCtrl2, false, { standalone: true })).toEqual({ target: 'task', index: 1 });
    expect(matchNumberShortcut(winCtrl2, true, { standalone: true })).toBeNull();
    expect(matchNumberShortcut(key('Digit4', '$', { metaKey: true, shiftKey: true }), true, { standalone: true })).toBeNull();

    const bindings = resolveShortcutBindings({});
    for (const standalone of [false, true]) {
      expect(matchGlobalShortcutAction(macCmd2, bindings, true, { allowPwaAliases: standalone })).toBeNull();
      expect(matchGlobalShortcutAction(key('Digit2', '™', { altKey: true }), bindings, true)).toBeNull();
    }
  });

  it('stays out of IME composition, AltGr and layouts that type through Option', () => {
    const optionOne = key('Digit1', '¡', { altKey: true });
    expect(matchNumberShortcut({ ...optionOne, isComposing: true }, true)).toBeNull();
    expect(matchNumberShortcut({ ...optionOne, keyCode: 229 }, true)).toBeNull();
    expect(matchNumberShortcut({ ...key('Digit2', '2', { metaKey: true }), isComposing: true }, true, { standalone: true })).toBeNull();
    expect(matchNumberShortcut(key('Digit2', '²', { altKey: true, ctrlKey: true }), false)).toBeNull();
    expect(
      matchNumberShortcut({ ...key('Digit2', '@', { altKey: true }), getModifierState: (name) => name === 'AltGraph' }, false),
    ).toBeNull();

    const firefoxMacOption = { ...optionOne, getModifierState: (name: string) => name === 'AltGraph' };
    expect(matchNumberShortcut(firefoxMacOption, true, { inInput: true })).toEqual({ target: 'buddy', index: 0 });

    const azertyAltOne = key('Digit1', '&', { altKey: true });
    expect(matchNumberShortcut(azertyAltOne, false, { inInput: true })).toEqual({ target: 'buddy', index: 0 });
    expect(matchNumberShortcut(azertyAltOne, true, { inInput: true })).toBeNull();

    const germanBracket = key('Digit5', '[', { altKey: true });
    const frenchQuote = key('Digit7', '«', { altKey: true });
    expect(matchNumberShortcut(germanBracket, true, { inInput: true })).toBeNull();
    expect(matchNumberShortcut(frenchQuote, true, { inInput: true })).toBeNull();
    expect(matchNumberShortcut(germanBracket, true, { inInput: false })).toEqual({ target: 'buddy', index: 4 });

    const bindings = resolveShortcutBindings({});
    const usOptionK = key('KeyK', '˚', { altKey: true });
    const frenchOptionK = key('KeyK', 'È', { altKey: true });
    const deadOptionK = key('KeyK', 'Dead', { altKey: true });
    expect(matchGlobalShortcutAction(usOptionK, bindings, true, { inInput: true })).toBe('searchThreads');
    expect(matchGlobalShortcutAction(key('KeyK', 'k', { altKey: true }), bindings, false, { inInput: true })).toBe('searchThreads');
    expect(matchGlobalShortcutAction(frenchOptionK, bindings, true, { inInput: true })).toBeNull();
    expect(matchGlobalShortcutAction(deadOptionK, bindings, true, { inInput: true })).toBeNull();
    expect(matchGlobalShortcutAction(frenchOptionK, bindings, true, { inInput: false })).toBe('searchThreads');
    expect(matchGlobalShortcutAction(frenchOptionK, bindings, false, { inInput: true })).toBe('searchThreads');
  });

  it('ships a default table free of internal, browser, system and editing collisions', () => {
    const defaults = resolveShortcutBindings({});
    const globalCombos = SHORTCUT_DEFINITIONS.filter(
      (def) => !['composer', 'selection'].includes(def.category) && !def.numberRange,
    ).flatMap((def) => [def.defaultCombo, ...(def.pwaAliasCombos ?? [])].filter(Boolean).map(normalizeCombo));
    expect(new Set(globalCombos).size).toBe(globalCombos.length);
    for (const combo of globalCombos) expect(numberShortcutOwner(combo)).toBeNull();

    const tabCombos = SHORTCUT_DEFINITIONS.filter(
      (def) => !['composer', 'selection'].includes(def.category) && !def.numberRange,
    )
      .map((def) => normalizeCombo(def.defaultCombo))
      .filter(Boolean);
    const reserved = [
      ...'NTWQHMRLPFGSADZXCVYBIUEJO,'.split('').map((k) => `Mod+${k}`),
      ...'NTWQ345RBCIJMAPXG[]'.split('').map((k) => `Mod+Shift+${k}`),
      ...'123456789'.split('').map((k) => `Mod+${k}`),
      'Mod+Shift+L',
      'Mod+Shift+K',
      'Mod+Shift+S',
      'Mod+Shift+D',
      'Mod+Alt+B',
      'Mod+.',
      'Mod+\\',
      'Alt+D',
      'Alt+F',
      'Alt+E',
    ].map(normalizeCombo);
    for (const combo of tabCombos) expect(reserved).not.toContain(combo);
    for (const combo of tabCombos) expect(combo).not.toMatch(/^Mod\+Alt\+|(^|\+)Ctrl\+/);

    expect(defaults).toMatchObject({
      switchBuddy: 'Alt+1',
      switchTask: 'Mod+1',
      toggleSidebar: 'Alt+[',
      toggleRightSidebar: 'Alt+]',
      commandPalette: 'Mod+K',
      openShortcuts: 'Mod+/',
      newThread: 'Mod+Shift+O',
      searchThreads: 'Alt+K',
      closeTab: 'Alt+W',
      openPreferences: '',
      goThreads: '',
      goStatus: '',
      goAutomations: '',
      goProjects: '',
      cycleTheme: '',
    });
    expect(getActivePwaAliasCombos('openPreferences', defaults, true)).toEqual(['Mod+,']);
    expect(getActivePwaAliasCombos('openPreferences', defaults, false)).toEqual([]);
    const macCmdComma = key('Comma', ',', { metaKey: true });
    expect(matchGlobalShortcutAction(macCmdComma, defaults, true, { allowPwaAliases: false })).toBeNull();
    expect(matchGlobalShortcutAction(macCmdComma, defaults, true, { allowPwaAliases: true })).toBe('openPreferences');
    expect(matchGlobalShortcutAction(key('KeyB', 'b', { metaKey: true }), defaults, true, { inInput: true })).toBeNull();
    expect(matchGlobalShortcutAction(key('BracketLeft', '“', { altKey: true }), defaults, true, { inInput: true })).toBe('toggleSidebar');
    expect(matchGlobalShortcutAction(key('BracketRight', ']', { altKey: true }), defaults, false, { inInput: true })).toBe('toggleRightSidebar');
    expect(matchGlobalShortcutAction(key('BracketLeft', '[', { altKey: true, ctrlKey: true }), defaults, false)).toBeNull();
    expect(matchGlobalShortcutAction(key('BracketRight', '+', { altKey: true }), defaults, false, { inInput: true })).toBe('toggleRightSidebar');
    expect(eventToCombo(key('NumpadAdd', '+', { altKey: true }), false)).toBe('Alt+Plus');
    expect(eventToCombo(key('Equal', '+', { metaKey: true, shiftKey: true }), true)).toBe('Mod+Shift+Plus');

    const switchBuddy = SHORTCUT_DEFINITIONS.find((def) => def.id === 'switchBuddy')!;
    const switchTask = SHORTCUT_DEFINITIONS.find((def) => def.id === 'switchTask')!;
    expect(formatDefinitionShortcut(switchBuddy, defaults.switchBuddy, true)).toBe('⌥1–9');
    expect(formatDefinitionShortcut(switchBuddy, defaults.switchBuddy, false)).toBe('Alt+1–9');
    expect(formatDefinitionShortcut(switchTask, defaults.switchTask, true)).toBe('⌘1–9');
    expect(listDefinitionShortcutLabels(switchBuddy, defaults.switchBuddy, false)).toContain('Alt+3');
    expect(listDefinitionShortcutLabels(switchTask, defaults.switchTask, true)).toContain('⌘7');
    expect(switchTask.scope).toBe('standalone');
    expect(switchBuddy.scope).toBeUndefined();
  });

  it('reserves both number ranges against rebinding and cleans up overrides saved under the old table', () => {
    const defaults = resolveShortcutBindings({});
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Alt+3')).toBe('switchBuddy');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+7')).toBe('switchTask');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+0')).toBeNull();
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+1')).toBeNull();

    expect(
      sanitizeShortcutOverrides({
        goBuddy: 'Mod+J',
        goThreads: 'Mod+2',
        goStatus: 'Alt+9',
        goProjects: 'Mod+Shift+P',
        toggleSidebar: 'Alt+[',
        searchThreads: 'mod+shift+k',
        cycleTheme: 'Alt+]',
        sendMessage: 'Alt+Enter',
        newThread: 42,
      }),
    ).toEqual({ goProjects: 'Mod+Shift+P', searchThreads: 'Mod+Shift+K', cycleTheme: 'Alt+]' });

    const kept = resolveShortcutBindings({ cycleTheme: 'Alt+]', goThreads: 'Mod+2' });
    expect(kept.cycleTheme).toBe('Alt+]');
    expect(kept.toggleRightSidebar).toBe('');
    expect(kept.goThreads).toBe('');

    const store = new Map<string, string>([
      ['nara_shortcuts_v1', JSON.stringify({ goBuddy: 'Mod+1', goStatus: 'Mod+3', toggleSidebar: 'Mod+J' })],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => store.get(name) ?? null,
      setItem: (name: string, value: string) => void store.set(name, value),
      removeItem: (name: string) => void store.delete(name),
    });
    expect(loadShortcutOverrides()).toEqual({ toggleSidebar: 'Mod+J' });
  });
});
