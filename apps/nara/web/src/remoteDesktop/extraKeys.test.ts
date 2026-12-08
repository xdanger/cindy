import { DESKTOP_KEY_CODES, isDesktopInput } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';
import {
  ARROW_KEYS,
  EDGE_KEYS,
  FUNCTION_KEYS,
  PASTE_LIMIT,
  codeOfCharacter,
  keyTap,
  keyTargetOf,
  modifierKeys,
  shortcutKeys,
  textInput,
  type KeyTarget,
} from './extraKeys';

const TARGETS: KeyTarget[] = ['mac', 'windows', 'linux'];

describe('extra keys', () => {
  it('only offers keys the computer accepts', () => {
    const accepted = new Set<string>(DESKTOP_KEY_CODES);
    for (const target of TARGETS) {
      const keys = [...EDGE_KEYS, ...ARROW_KEYS, ...FUNCTION_KEYS, ...modifierKeys(target), ...shortcutKeys(target)];
      for (const key of keys) {
        expect(accepted.has(key.code), key.id).toBe(true);
        for (const modifier of key.modifiers ?? []) expect(accepted.has(modifier), key.id).toBe(true);
      }
      expect(new Set(keys.map((key) => key.id)).size).toBe(keys.length);
    }
  });

  it('offers each kind of computer its own shortcuts', () => {
    expect(keyTargetOf('darwin')).toBe('mac');
    expect(keyTargetOf('win32')).toBe('windows');
    expect(keyTargetOf(undefined)).toBe('linux');
    expect(shortcutKeys('mac').map((key) => key.id)).toEqual([
      'cmd-tab',
      'cmd-space',
      'cmd-h',
      'cmd-q',
      'cmd-w',
      'cmd-grave',
      'ctrl-cmd-q',
    ]);
    expect(shortcutKeys('linux').map((key) => key.id)).toEqual(['alt-tab', 'super', 'alt-f4', 'ctrl-alt-t']);
    expect(shortcutKeys('windows').map((key) => key.id)).toEqual(['alt-tab', 'super', 'alt-f4']);
    expect(modifierKeys('mac').map((key) => key.name)).toEqual(['Shift', 'Control', 'Option', 'Command']);
  });

  it('holds modifiers around the key and lets them go in reverse', () => {
    const events = keyTap('KeyQ', ['ControlLeft', 'MetaLeft', 'ControlLeft']);
    expect(events).toEqual([
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'MetaLeft', down: true },
      { kind: 'key', code: 'KeyQ', down: true },
      { kind: 'key', code: 'KeyQ', down: false },
      { kind: 'key', code: 'MetaLeft', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ]);
    expect(events.every(isDesktopInput)).toBe(true);
    expect(keyTap('MetaLeft', ['MetaLeft'])).toHaveLength(2);
  });

  it('maps typed characters to keys so a held modifier applies to them', () => {
    expect(codeOfCharacter('c')).toBe('KeyC');
    expect(codeOfCharacter('C')).toBe('KeyC');
    expect(codeOfCharacter('7')).toBe('Digit7');
    expect(codeOfCharacter(' ')).toBe('Space');
    expect(codeOfCharacter('/')).toBe('Slash');
    expect(codeOfCharacter('é')).toBeNull();
    expect(codeOfCharacter('你')).toBeNull();
  });

  it('splits pasted text into pieces the computer accepts without breaking characters', () => {
    expect(textInput('')).toEqual([]);
    const events = textInput('😀'.repeat(3000));
    expect(events).toHaveLength(3);
    expect(events.every(isDesktopInput)).toBe(true);
    expect(events.map((event) => (event.kind === 'text' ? event.text : '')).join('')).toBe('😀'.repeat(3000));
    const capped = textInput('😀'.repeat(40_000));
    const sent = capped.map((event) => (event.kind === 'text' ? event.text : '')).join('');
    expect(sent.length).toBeLessThanOrEqual(PASTE_LIMIT);
    expect('😀'.repeat(40_000).startsWith(sent)).toBe(true);
    expect(sent.endsWith('😀')).toBe(true);
  });
});
