import { describe, expect, it } from 'vitest';
import {
  eventToCombo,
  findShortcutConflict,
  formatShortcutForDisplay,
  matchesShortcut,
  normalizeCombo,
  resolveShortcutBindings,
} from './shortcuts';

describe('Nara keyboard shortcuts registry', () => {
  it('converts and matches keyboard events across macOS and Windows/Linux', () => {
    const macCmdK = { key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const winCtrlK = { key: 'k', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    const macShiftF = { key: 'f', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    const bareShift = { key: 'Shift', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true };

    expect(eventToCombo(macCmdK, true, true)).toBe('Mod+K');
    expect(eventToCombo(winCtrlK, false, true)).toBe('Mod+K');
    expect(eventToCombo(macShiftF, true, true)).toBe('Mod+Shift+F');
    expect(eventToCombo(bareShift, true, true)).toBeNull();

    expect(matchesShortcut(macCmdK, 'Mod+K', true)).toBe(true);
    expect(matchesShortcut(winCtrlK, 'Mod+K', false)).toBe(true);
    expect(matchesShortcut(winCtrlK, 'Mod+K', true)).toBe(false);
  });

  it('formats combos cleanly per platform', () => {
    expect(formatShortcutForDisplay('Mod+K', true)).toBe('⌘K');
    expect(formatShortcutForDisplay('Mod+Shift+F', true)).toBe('⌘⇧F');
    expect(formatShortcutForDisplay('Alt+W', true)).toBe('⌥W');
    expect(formatShortcutForDisplay('Mod+Shift+F', false)).toBe('Ctrl+Shift+F');
  });

  it('resolves overrides and detects binding conflicts', () => {
    const defaults = resolveShortcutBindings({});
    expect(defaults.newThread).toBe('Mod+K');
    expect(findShortcutConflict(defaults, 'toggleSidebar', 'Mod+K')).toBe('newThread');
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
});
