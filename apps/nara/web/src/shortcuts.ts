/**
 * Extensible keyboard shortcut registry, matcher, formatter, and override storage.
 *
 * New shortcuts only need a declarative entry in `SHORTCUT_DEFINITIONS`; the global
 * dispatcher and `/settings/shortcuts` configuration UI pick them up automatically.
 */
import type { MessageKey } from './i18n';
import { createScopedStore } from './scopedStorage';

export type ShortcutCategory = 'navigation' | 'threads' | 'composer' | 'selection' | 'general';

export type ShortcutActionId =
  | 'commandPalette'
  | 'toggleSidebar'
  | 'toggleRightSidebar'
  | 'switchBuddy'
  | 'switchTask'
  | 'goThreads'
  | 'goAutomations'
  | 'goProjects'
  | 'goStatus'
  | 'openPreferences'
  | 'openShortcuts'
  | 'newThread'
  | 'searchThreads'
  | 'closeTab'
  | 'sendMessage'
  | 'replyToSelection'
  | 'copySelectionMarkdown'
  | 'copySelectionStyled'
  | 'cycleTheme';

/** Shortcuts that act on text selected in the transcript, and only while some is selected. */
export type SelectionShortcutActionId =
  | 'replyToSelection'
  | 'copySelectionMarkdown'
  | 'copySelectionStyled';

/** `Alt+1..9` / `Mod+1..9` ranges, matched by `matchNumberShortcut` instead of a single combo. */
export type NumberShortcutActionId = 'switchBuddy' | 'switchTask';

/** Shortcuts handled where they apply (the composer, a selection, a number range), never by the combo dispatcher. */
export type LocalShortcutActionId = 'sendMessage' | SelectionShortcutActionId | NumberShortcutActionId;
export type GlobalShortcutActionId = Exclude<ShortcutActionId, LocalShortcutActionId>;

const LOCAL_SHORTCUT_IDS: ReadonlySet<ShortcutActionId> = new Set<LocalShortcutActionId>([
  'sendMessage',
  'replyToSelection',
  'copySelectionMarkdown',
  'copySelectionStyled',
  'switchBuddy',
  'switchTask',
]);

function isGlobalShortcutId(id: ShortcutActionId): id is GlobalShortcutActionId {
  return !LOCAL_SHORTCUT_IDS.has(id);
}

export interface ShortcutDefinition {
  id: ShortcutActionId;
  category: ShortcutCategory;
  labelKey: MessageKey;
  descKey: MessageKey;
  /** Empty when the action ships unbound and is reached from the command palette until the user assigns a key. */
  defaultCombo: string;
  /** The binding covers digits 1–9 starting at `defaultCombo`. */
  numberRange?: boolean;
  /** `standalone`: the default binding only works in the installed app window, never in a browser tab. */
  scope?: 'standalone';
  /** Optional fallback combos enabled in standalone PWAs when no primary binding claims them. */
  pwaAliasCombos?: readonly string[];
  /** Whether the global shortcut fires while focus is inside an input/textarea. */
  allowInInput: boolean;
  /** Whether users can rebind this shortcut in Settings. */
  editable: boolean;
}

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = [
  'navigation',
  'threads',
  'composer',
  'selection',
  'general',
];

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: 'toggleSidebar',
    category: 'navigation',
    labelKey: 'shortcuts.action.toggleSidebar.label',
    descKey: 'shortcuts.action.toggleSidebar.desc',
    defaultCombo: 'Mod+Shift+S',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'toggleRightSidebar',
    category: 'navigation',
    labelKey: 'shortcuts.action.toggleRightSidebar.label',
    descKey: 'shortcuts.action.toggleRightSidebar.desc',
    defaultCombo: 'Mod+Shift+D',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'switchBuddy',
    category: 'navigation',
    labelKey: 'shortcuts.action.switchBuddy.label',
    descKey: 'shortcuts.action.switchBuddy.desc',
    defaultCombo: 'Alt+1',
    numberRange: true,
    allowInInput: true,
    editable: false,
  },
  {
    id: 'goThreads',
    category: 'navigation',
    labelKey: 'shortcuts.action.goThreads.label',
    descKey: 'shortcuts.action.goThreads.desc',
    defaultCombo: '',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'goStatus',
    category: 'navigation',
    labelKey: 'shortcuts.action.goStatus.label',
    descKey: 'shortcuts.action.goStatus.desc',
    defaultCombo: '',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'goAutomations',
    category: 'navigation',
    labelKey: 'shortcuts.action.goAutomations.label',
    descKey: 'shortcuts.action.goAutomations.desc',
    defaultCombo: '',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'goProjects',
    category: 'navigation',
    labelKey: 'shortcuts.action.goProjects.label',
    descKey: 'shortcuts.action.goProjects.desc',
    defaultCombo: '',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'openPreferences',
    category: 'navigation',
    labelKey: 'shortcuts.action.openPreferences.label',
    descKey: 'shortcuts.action.openPreferences.desc',
    defaultCombo: '',
    pwaAliasCombos: ['Mod+,'],
    allowInInput: true,
    editable: true,
  },
  {
    id: 'commandPalette',
    category: 'navigation',
    labelKey: 'shortcuts.action.commandPalette.label',
    descKey: 'shortcuts.action.commandPalette.desc',
    defaultCombo: 'Mod+K',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'openShortcuts',
    category: 'navigation',
    labelKey: 'shortcuts.action.openShortcuts.label',
    descKey: 'shortcuts.action.openShortcuts.desc',
    defaultCombo: 'Mod+/',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'switchTask',
    category: 'threads',
    labelKey: 'shortcuts.action.switchTask.label',
    descKey: 'shortcuts.action.switchTask.desc',
    defaultCombo: 'Mod+1',
    numberRange: true,
    scope: 'standalone',
    allowInInput: true,
    editable: false,
  },
  {
    id: 'newThread',
    category: 'threads',
    labelKey: 'shortcuts.action.newThread.label',
    descKey: 'shortcuts.action.newThread.desc',
    defaultCombo: 'Mod+Shift+O',
    pwaAliasCombos: ['Mod+N'],
    allowInInput: true,
    editable: true,
  },
  {
    id: 'searchThreads',
    category: 'threads',
    labelKey: 'shortcuts.action.searchThreads.label',
    descKey: 'shortcuts.action.searchThreads.desc',
    defaultCombo: 'Alt+K',
    allowInInput: true,
    editable: true,
  },
  {
    id: 'closeTab',
    category: 'threads',
    labelKey: 'shortcuts.action.closeTab.label',
    descKey: 'shortcuts.action.closeTab.desc',
    defaultCombo: 'Alt+W',
    allowInInput: false,
    editable: true,
  },
  {
    id: 'sendMessage',
    category: 'composer',
    labelKey: 'shortcuts.action.sendMessage.label',
    descKey: 'shortcuts.action.sendMessage.desc',
    defaultCombo: 'Mod+Enter',
    allowInInput: true,
    editable: false,
  },
  {
    id: 'replyToSelection',
    category: 'selection',
    labelKey: 'selection.reply',
    descKey: 'selection.replyDesc',
    defaultCombo: 'R',
    allowInInput: false,
    editable: false,
  },
  {
    id: 'copySelectionMarkdown',
    category: 'selection',
    labelKey: 'selection.copyMarkdown',
    descKey: 'selection.copyMarkdownDesc',
    defaultCombo: 'C',
    allowInInput: false,
    editable: false,
  },
  {
    id: 'copySelectionStyled',
    category: 'selection',
    labelKey: 'selection.copyStyled',
    descKey: 'selection.copyStyledDesc',
    defaultCombo: 'S',
    allowInInput: false,
    editable: false,
  },
  {
    id: 'cycleTheme',
    category: 'general',
    labelKey: 'shortcuts.action.cycleTheme.label',
    descKey: 'shortcuts.action.cycleTheme.desc',
    defaultCombo: '',
    allowInInput: true,
    editable: true,
  },
];

export type ShortcutBindings = Record<ShortcutActionId, string>;
export type ShortcutOverrides = Partial<Record<ShortcutActionId, string>>;

export type ComposerSendMode = 'enter' | 'multiline-mod-enter' | 'mod-enter';
export const DEFAULT_COMPOSER_SEND_MODE: ComposerSendMode = 'multiline-mod-enter';
export const SEND_MODE_STORAGE_KEY = 'nara_send_mode_v1';

export function isComposerSendMode(value: unknown): value is ComposerSendMode {
  return value === 'enter' || value === 'multiline-mod-enter' || value === 'mod-enter';
}

const sendModeStore = createScopedStore<ComposerSendMode>({
  key: SEND_MODE_STORAGE_KEY,
  defaultValue: DEFAULT_COMPOSER_SEND_MODE,
  decode: (raw) => (isComposerSendMode(raw) ? raw : DEFAULT_COMPOSER_SEND_MODE),
  encode: (mode) => mode,
});

export function loadComposerSendMode(): ComposerSendMode {
  return sendModeStore.get();
}

export function saveComposerSendMode(mode: ComposerSendMode): void {
  sendModeStore.set(mode);
}

const STORAGE_KEY = 'nara_shortcuts_v1';
const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift']);

export function detectIsMac(): boolean {
  if (typeof navigator === 'undefined') return true;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

const CODE_TO_MAIN_KEY: Readonly<Record<string, string>> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  NumpadAdd: 'Plus',
};

function normalizeMainKey(key: string): string | null {
  if (!key || MODIFIER_KEYS.has(key)) return null;
  if (key === ' ') return 'Space';
  if (key === '+' || key.toLowerCase() === 'plus') return 'Plus';
  if (key.length === 1) return key.toUpperCase();
  if (key === 'Esc') return 'Escape';
  return key;
}

function resolveEventMainKey(
  event: Pick<KeyboardEvent, 'key' | 'altKey' | 'shiftKey'> & { code?: string },
): string | null {
  // Literal `+` (e.g. Shift+= or NumpadAdd) must be encoded as `Plus` so it does not collide with the `+` joiner.
  if (event.key === '+' || event.code === 'NumpadAdd') return 'Plus';

  const code = typeof event.code === 'string' ? event.code : '';
  if (code) {
    const letterMatch = /^Key([A-Z])$/.exec(code);
    if (letterMatch) return letterMatch[1]!;
    const digitMatch = /^Digit([0-9])$/.exec(code);
    if (digitMatch && (!event.shiftKey || event.altKey)) return digitMatch[1]!;
    if (event.altKey && CODE_TO_MAIN_KEY[code]) {
      return CODE_TO_MAIN_KEY[code]!;
    }
  }
  return normalizeMainKey(event.key);
}

/**
 * Converts a keyboard event into a canonical portable combo string (e.g. `Mod+Shift+F`).
 * Uses stable physical key codes for letters/digits and macOS Option combinations so
 * `Alt+W` matches even when Option+W produces `∑`.
 */
export function eventToCombo(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & { code?: string },
  isMac: boolean,
  requireModifier = false,
): string | null {
  const main = resolveEventMainKey(event);
  if (!main) return null;

  const mod = isMac ? event.metaKey : event.ctrlKey;
  const secondaryCtrl = isMac && event.ctrlKey;
  const parts: string[] = [];
  if (mod) parts.push('Mod');
  if (secondaryCtrl) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey && main !== '?') parts.push('Shift');

  if (requireModifier && parts.length === 0) return null;
  parts.push(main);
  return parts.join('+');
}

export function normalizeCombo(combo: string): string {
  // Preserve a literal trailing `+` (e.g. legacy `Mod+Shift++` or `+`) as `Plus` before splitting.
  const prepared = combo.trim() === '+' ? 'Plus' : combo.replace(/\+\+$/, '+Plus');
  const raw = prepared
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';
  for (const token of raw) {
    const lower = token.toLowerCase();
    if (lower === 'mod' || lower === 'cmd' || lower === 'meta') mod = true;
    else if (lower === 'ctrl' || lower === 'control') ctrl = true;
    else if (lower === 'alt' || lower === 'option' || lower === 'opt') alt = true;
    else if (lower === 'shift') shift = true;
    else key = normalizeMainKey(token) ?? token;
  }
  const out: string[] = [];
  if (mod) out.push('Mod');
  if (ctrl) out.push('Ctrl');
  if (alt) out.push('Alt');
  if (shift) out.push('Shift');
  if (key) out.push(key);
  return out.join('+');
}

export function matchesShortcut(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & { code?: string },
  combo: string,
  isMac: boolean,
): boolean {
  const actual = eventToCombo(event, isMac, false);
  if (!actual) return false;
  return actual === normalizeCombo(combo);
}

export const NUMBER_SHORTCUT_SLOTS = 9;

export interface NumberShortcutMatch {
  target: 'buddy' | 'task';
  index: number;
}

export interface NumberShortcutMatchOptions {
  /** Whether the keydown target is inside an editable input/textarea/contenteditable. */
  inInput?: boolean;
  /** Whether the app runs in its own standalone window, where `Mod+1..9` is free to use. */
  standalone?: boolean;
}

const US_OPTION_DIGIT_CHARS = '¡™£¢∞§¶•ª';
const NUMBER_SHORTCUT_COMBO = /^(Alt|Mod)\+[1-9]$/;

/** Which number-shortcut range a normalized combo belongs to, if any. */
export function numberShortcutOwner(combo: string): 'switchBuddy' | 'switchTask' | null {
  const match = NUMBER_SHORTCUT_COMBO.exec(normalizeCombo(combo));
  if (!match) return null;
  return match[1] === 'Alt' ? 'switchBuddy' : 'switchTask';
}

/**
 * Matches `Alt+1..9` (buddies, everywhere) and `Mod+1..9` (tasks, standalone window only) by
 * physical digit key, so macOS Option+digit characters such as `¡` still resolve to their slot.
 * Stays out of the way of IME composition and AltGr, and while the user is typing in a field it
 * yields to layouts whose Option+digit types something they need (`[` `{` `|` on German, `«` on French).
 */
export function matchNumberShortcut(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & {
    code?: string;
    isComposing?: boolean;
    keyCode?: number;
    getModifierState?: (key: string) => boolean;
  },
  isMac: boolean,
  options: NumberShortcutMatchOptions = {},
): NumberShortcutMatch | null {
  const digit = /^Digit([1-9])$/.exec(typeof event.code === 'string' ? event.code : '');
  if (!digit || event.shiftKey) return null;
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.getModifierState?.('AltGraph')) return null;
  const mod = isMac ? event.metaKey : event.ctrlKey;
  const foreignMod = isMac ? event.ctrlKey : event.metaKey;
  if (foreignMod || mod === event.altKey) return null;
  const index = Number(digit[1]) - 1;
  if (mod) return options.standalone ? { target: 'task', index } : null;
  if (options.inInput && event.key !== digit[1] && event.key !== US_OPTION_DIGIT_CHARS[index]) {
    return null;
  }
  return { target: 'buddy', index };
}

/**
 * Whether an Alt-only combo is really the user typing in a field: a dead key, a letter, or an
 * ASCII symbol their layout puts behind Option/AltGr (`@` on German, `È` on French, `ñ` via `⌥N`).
 */
function typesCharacterWithAlt(
  event: Pick<KeyboardEvent, 'key' | 'altKey'>,
  combo: string,
): boolean {
  if (!event.altKey || /(^|\+)(Mod|Ctrl)\+/.test(combo)) return false;
  if (event.key === 'Dead') return true;
  if ([...event.key].length !== 1) return false;
  const main = combo.slice(combo.lastIndexOf('+') + 1);
  if (event.key.toUpperCase() === main) return false;
  return /^[\x21-\x7e]$/.test(event.key) || /\p{L}/u.test(event.key);
}

export interface ShortcutMatchOptions {
  /** Whether the keydown target is inside an editable input/textarea/contenteditable. */
  inInput?: boolean;
  /** Whether standalone PWA fallback aliases (e.g. `Mod+N` for `newThread`) are enabled. */
  allowPwaAliases?: boolean;
}

/**
 * Matches a global keydown event to a shortcut action (excluding the ones handled where they
 * apply: `sendMessage` by the composer, the selection actions by the selection toolbar).
 * Primary bindings always take
 * precedence over `pwaAliasCombos`; if any primary binding claims the combo,
 * no PWA alias may steal it even when the primary action is suppressed in inputs.
 */
export function matchGlobalShortcutAction(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & { code?: string },
  bindings: ShortcutBindings,
  isMac: boolean,
  options: ShortcutMatchOptions = {},
): GlobalShortcutActionId | null {
  const actual = eventToCombo(event, isMac, false);
  if (!actual) return null;

  const inInput = Boolean(options.inInput);
  if (inInput && typesCharacterWithAlt(event, actual)) return null;
  let claimedByPrimary = false;

  for (const def of SHORTCUT_DEFINITIONS) {
    if (normalizeCombo(bindings[def.id]) !== actual) continue;
    claimedByPrimary = true;
    if (!isGlobalShortcutId(def.id)) continue;
    if (inInput && !def.allowInInput) continue;
    return def.id;
  }

  if (!options.allowPwaAliases || claimedByPrimary) {
    return null;
  }

  for (const def of SHORTCUT_DEFINITIONS) {
    if (!isGlobalShortcutId(def.id)) continue;
    if (inInput && !def.allowInInput) continue;
    if (def.pwaAliasCombos?.some((alias) => normalizeCombo(alias) === actual)) {
      return def.id;
    }
  }

  return null;
}

/**
 * Returns active PWA alias combos for `actionId` that are enabled in the current
 * environment and not claimed by any primary binding.
 */
export function getActivePwaAliasCombos(
  actionId: ShortcutActionId,
  bindings: ShortcutBindings,
  allowPwaAliases: boolean,
): string[] {
  if (!allowPwaAliases) return [];
  const def = SHORTCUT_DEFINITIONS.find((entry) => entry.id === actionId);
  if (!def?.pwaAliasCombos?.length) return [];
  const claimedPrimary = new Set(
    SHORTCUT_DEFINITIONS.map((entry) => normalizeCombo(bindings[entry.id])),
  );
  return def.pwaAliasCombos
    .map((alias) => normalizeCombo(alias))
    .filter((alias) => alias && !claimedPrimary.has(alias));
}

export function formatShortcutForDisplay(combo: string, isMac: boolean): string {
  const normalized = normalizeCombo(combo);
  if (!normalized) return '';
  const parts = normalized.split('+');
  if (isMac) {
    return parts
      .map((p) => {
        if (p === 'Mod') return '⌘';
        if (p === 'Ctrl') return '⌃';
        if (p === 'Alt') return '⌥';
        if (p === 'Shift') return '⇧';
        if (p === 'Plus') return '+';
        if (p === 'Enter') return 'Enter';
        return p;
      })
      .join('');
  }
  return parts
    .map((p) => {
      if (p === 'Mod') return 'Ctrl';
      if (p === 'Plus') return '+';
      return p;
    })
    .join('+');
}

/** Display label for a definition's binding, e.g. `⌥1–9` for a number range. */
export function formatDefinitionShortcut(
  def: Pick<ShortcutDefinition, 'numberRange'>,
  combo: string,
  isMac: boolean,
): string {
  const label = formatShortcutForDisplay(combo, isMac);
  return def.numberRange && label ? `${label}–${NUMBER_SHORTCUT_SLOTS}` : label;
}

export function formatShortcutForAria(combo: string, isMac: boolean): string {
  const normalized = normalizeCombo(combo);
  if (!normalized) return '';
  return normalized
    .split('+')
    .map((p) => {
      if (p === 'Mod') return isMac ? 'Meta' : 'Control';
      if (p === 'Ctrl') return 'Control';
      if (p === 'Plus') return '+';
      return p;
    })
    .join('+');
}

export function resolveShortcutBindings(overrides: ShortcutOverrides): ShortcutBindings {
  const bindings = {} as ShortcutBindings;
  const claimedByOverrides = new Set<string>();
  for (const def of SHORTCUT_DEFINITIONS) {
    const custom = def.editable ? overrides[def.id] : undefined;
    if (custom && !numberShortcutOwner(custom)) {
      const normalized = normalizeCombo(custom);
      bindings[def.id] = normalized;
      if (normalized) claimedByOverrides.add(normalized);
    }
  }
  for (const def of SHORTCUT_DEFINITIONS) {
    if (bindings[def.id] !== undefined) continue;
    const fallback = normalizeCombo(def.defaultCombo);
    bindings[def.id] = claimedByOverrides.has(fallback) ? '' : def.defaultCombo;
  }
  return bindings;
}

/**
 * Keeps only overrides that still mean something: a known editable action, a combo outside the
 * reserved `Alt+1..9` / `Mod+1..9` ranges, and one that differs from the action's current default.
 * Overrides saved against an older default table therefore survive unless they are now redundant
 * or reserved; where one lands on another action's new default, the user's choice wins.
 */
export function sanitizeShortcutOverrides(raw: Record<string, unknown>): ShortcutOverrides {
  const out: ShortcutOverrides = {};
  for (const def of SHORTCUT_DEFINITIONS) {
    const value = raw[def.id];
    if (!def.editable || typeof value !== 'string' || !value.trim()) continue;
    const combo = normalizeCombo(value);
    if (!combo || numberShortcutOwner(combo) || combo === normalizeCombo(def.defaultCombo)) continue;
    out[def.id] = combo;
  }
  return out;
}

const shortcutOverridesStore = createScopedStore<ShortcutOverrides>({
  key: STORAGE_KEY,
  defaultValue: () => ({}),
  decode: (raw) => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    return sanitizeShortcutOverrides(parsed);
  },
  encode: (overrides) => (Object.keys(overrides).length === 0 ? null : JSON.stringify(overrides)),
});

export function loadShortcutOverrides(): ShortcutOverrides {
  return { ...shortcutOverridesStore.get() };
}

export function saveShortcutOverrides(overrides: ShortcutOverrides): void {
  shortcutOverridesStore.set(overrides);
}

export function findShortcutConflict(
  bindings: ShortcutBindings,
  actionId: ShortcutActionId,
  candidateCombo: string,
): ShortcutActionId | null {
  const target = normalizeCombo(candidateCombo);
  if (!target) return null;
  const rangeOwner = numberShortcutOwner(target);
  if (rangeOwner) return rangeOwner === actionId ? null : rangeOwner;
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === actionId) continue;
    if (normalizeCombo(bindings[def.id]) === target) {
      return def.id;
    }
  }
  return null;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return false;
  const el = target as HTMLElement;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}
