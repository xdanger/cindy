import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  SEND_MODE_STORAGE_KEY,
  eventToCombo,
  findShortcutConflict,
  formatShortcutForAria,
  formatShortcutForDisplay,
  isComposerSendMode,
  loadComposerSendMode,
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

  it('resolves overrides, keeps Mod+K reserved, and detects binding conflicts', () => {
    const defaults = resolveShortcutBindings({});
    expect(defaults.newThread).toBe('Mod+Shift+O');
    expect(defaults.searchThreads).toBe('Mod+Shift+K');
    expect(Object.values(defaults)).not.toContain('Mod+K');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+O')).toBe('newThread');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+K')).toBe('searchThreads');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+K')).toBeNull();
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+Shift+B')).toBeNull();

    const overridden = resolveShortcutBindings({
      toggleSidebar: 'Mod+Shift+B',
      // Non-editable actions ignore overrides
      sendMessage: 'Alt+Enter',
    });
    expect(overridden.toggleSidebar).toBe('Mod+Shift+B');
    expect(overridden.sendMessage).toBe('Mod+Enter');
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
});
