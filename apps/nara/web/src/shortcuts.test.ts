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
  normalizeCombo,
  resolveShortcutBindings,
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
    expect(defaults.searchThreads).toBe('Mod+Shift+K');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+O')).toBe('newThread');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+K')).toBe('searchThreads');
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

  it('persists composer send mode with multiline-mod-enter as default and rejects invalid values', () => {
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

    expect(DEFAULT_COMPOSER_SEND_MODE).toBe('multiline-mod-enter');
    expect(loadComposerSendMode()).toBe('multiline-mod-enter');

    saveComposerSendMode('enter');
    expect(store.get(SEND_MODE_STORAGE_KEY)).toBe('enter');
    expect(loadComposerSendMode()).toBe('enter');

    saveComposerSendMode('mod-enter');
    expect(loadComposerSendMode()).toBe('mod-enter');

    store.set(SEND_MODE_STORAGE_KEY, 'unknown-mode');
    expect(isComposerSendMode('unknown-mode')).toBe(false);
    expect(loadComposerSendMode()).toBe('multiline-mod-enter');
  });

  it('gives persisted overrides precedence over newly added default bindings', () => {
    const bindings = resolveShortcutBindings({ newThread: 'Mod+Alt+B' });
    expect(bindings.newThread).toBe('Mod+Alt+B');
    expect(bindings.toggleRightSidebar).toBe('');
    expect(
      matchGlobalShortcutAction(
        { key: 'b', code: 'KeyB', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false },
        bindings,
        true,
      ),
    ).toBe('newThread');
  });
});
