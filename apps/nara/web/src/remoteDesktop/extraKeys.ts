import type { DesktopInput } from '@cindy/device-link';

export type KeyTarget = 'mac' | 'windows' | 'linux';

export type KeyWord = 'left' | 'up' | 'down' | 'right' | 'space' | 'backtick';

export interface ExtraKey {
  id: string;
  label: string;
  name: string;
  word?: KeyWord;
  prefix?: string;
  code: string;
  modifiers?: readonly string[];
}

export function keyTargetOf(platform: string | undefined): KeyTarget {
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux';
}

export const EDGE_KEYS: readonly ExtraKey[] = [
  { id: 'esc', label: 'esc', name: 'Escape', code: 'Escape' },
  { id: 'tab', label: '⇥', name: 'Tab', code: 'Tab' },
];

export const ARROW_KEYS: readonly ExtraKey[] = [
  { id: 'left', label: '←', name: 'Left Arrow', word: 'left', code: 'ArrowLeft' },
  { id: 'up', label: '↑', name: 'Up Arrow', word: 'up', code: 'ArrowUp' },
  { id: 'down', label: '↓', name: 'Down Arrow', word: 'down', code: 'ArrowDown' },
  { id: 'right', label: '→', name: 'Right Arrow', word: 'right', code: 'ArrowRight' },
];

export const FUNCTION_KEYS: readonly ExtraKey[] = Array.from({ length: 12 }, (_, index) => ({
  id: `f${index + 1}`,
  label: `F${index + 1}`,
  name: `F${index + 1}`,
  code: `F${index + 1}`,
}));

const SUPER_NAME: Record<KeyTarget, string> = { mac: 'Command', windows: 'Windows', linux: 'Super' };
const SUPER_LABEL: Record<KeyTarget, string> = { mac: '⌘', windows: 'Win', linux: 'Super' };

export function modifierKeys(target: KeyTarget): ExtraKey[] {
  const mac = target === 'mac';
  return [
    { id: 'shift', label: mac ? '⇧' : 'Shift', name: 'Shift', code: 'ShiftLeft' },
    { id: 'control', label: mac ? '⌃' : 'Ctrl', name: 'Control', code: 'ControlLeft' },
    { id: 'alt', label: mac ? '⌥' : 'Alt', name: mac ? 'Option' : 'Alt', code: 'AltLeft' },
    { id: 'meta', label: SUPER_LABEL[target], name: SUPER_NAME[target], code: 'MetaLeft' },
  ];
}

export function shortcutKeys(target: KeyTarget): ExtraKey[] {
  if (target === 'mac') {
    const command = ['MetaLeft'];
    return [
      { id: 'cmd-tab', label: '⌘⇥', name: 'Command Tab', code: 'Tab', modifiers: command },
      { id: 'cmd-space', label: '⌘␣', name: 'Command Space', prefix: 'Command', word: 'space', code: 'Space', modifiers: command },
      { id: 'cmd-h', label: '⌘H', name: 'Command H', code: 'KeyH', modifiers: command },
      { id: 'cmd-q', label: '⌘Q', name: 'Command Q', code: 'KeyQ', modifiers: command },
      { id: 'cmd-w', label: '⌘W', name: 'Command W', code: 'KeyW', modifiers: command },
      { id: 'cmd-grave', label: '⌘`', name: 'Command Backtick', prefix: 'Command', word: 'backtick', code: 'Backquote', modifiers: command },
      {
        id: 'ctrl-cmd-q',
        label: '⌃⌘Q',
        name: 'Control Command Q',
        code: 'KeyQ',
        modifiers: ['ControlLeft', 'MetaLeft'],
      },
    ];
  }
  const keys: ExtraKey[] = [
    { id: 'alt-tab', label: 'Alt+Tab', name: 'Alt Tab', code: 'Tab', modifiers: ['AltLeft'] },
    { id: 'super', label: SUPER_LABEL[target], name: SUPER_NAME[target], code: 'MetaLeft' },
    { id: 'alt-f4', label: 'Alt+F4', name: 'Alt F4', code: 'F4', modifiers: ['AltLeft'] },
  ];
  if (target === 'linux') {
    keys.push({
      id: 'ctrl-alt-t',
      label: 'Ctrl+Alt+T',
      name: 'Control Alt T',
      code: 'KeyT',
      modifiers: ['ControlLeft', 'AltLeft'],
    });
  }
  return keys;
}

export function keyTap(
  code: string,
  modifiers: readonly string[],
  alreadyDown: ReadonlySet<string> = new Set(),
): DesktopInput[] {
  const held = [...new Set(modifiers)].filter((modifier) => modifier !== code && !alreadyDown.has(modifier));
  return [
    ...held.map((modifier): DesktopInput => ({ kind: 'key', code: modifier, down: true })),
    { kind: 'key', code, down: true },
    { kind: 'key', code, down: false },
    ...held.reverse().map((modifier): DesktopInput => ({ kind: 'key', code: modifier, down: false })),
  ];
}

const PUNCTUATION_CODES: Readonly<Record<string, string>> = {
  ' ': 'Space',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
};

const SHIFTED_CHARACTERS: Readonly<Record<string, string>> = {
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '~': '`',
  '<': ',',
  '>': '.',
  '?': '/',
};

export interface CharacterKey {
  code: string;
  modifiers: readonly string[];
}

function plainCode(character: string): string | null {
  if (/^[a-z]$/.test(character)) return `Key${character.toUpperCase()}`;
  if (/^[0-9]$/.test(character)) return `Digit${character}`;
  return Object.hasOwn(PUNCTUATION_CODES, character) ? PUNCTUATION_CODES[character]! : null;
}

export function keyOfCharacter(character: string): CharacterKey | null {
  if ([...character].length !== 1) return null;
  const plain = plainCode(character);
  if (plain !== null) return { code: plain, modifiers: [] };
  const base = /^[A-Z]$/.test(character)
    ? character.toLowerCase()
    : Object.hasOwn(SHIFTED_CHARACTERS, character)
      ? SHIFTED_CHARACTERS[character]
      : undefined;
  const shifted = base === undefined ? null : plainCode(base);
  return shifted === null ? null : { code: shifted, modifiers: ['ShiftLeft'] };
}

const TEXT_CHUNK = 2000;
export const PASTE_LIMIT = 60_000;

export function textInput(pasted: string): DesktopInput[] {
  const text = pasted.length > PASTE_LIMIT ? [...pasted.slice(0, PASTE_LIMIT)].slice(0, -1).join('') : pasted;
  const events: DesktopInput[] = [];
  let chunk = '';
  for (const character of text) {
    if (chunk.length + character.length > TEXT_CHUNK) {
      events.push({ kind: 'text', text: chunk });
      chunk = '';
    }
    chunk += character;
  }
  if (chunk) events.push({ kind: 'text', text: chunk });
  return events;
}
