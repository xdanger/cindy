import { useState, type ReactNode } from 'react';
import { ClipboardPaste, Keyboard, KeyboardOff } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  ARROW_KEYS,
  EDGE_KEYS,
  FUNCTION_KEYS,
  modifierKeys,
  shortcutKeys,
  type ExtraKey,
  type KeyTarget,
} from '../remoteDesktop/extraKeys';

function KeyButton({
  label,
  title,
  pressed,
  expanded,
  disabled,
  wide,
  warn,
  onActivate,
  children,
}: {
  label: string;
  title?: string;
  pressed?: boolean;
  expanded?: boolean;
  disabled: boolean;
  wide?: boolean;
  warn?: boolean;
  onActivate: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`nara-rd-key${wide ? ' wide' : ''}${pressed ? ' on' : ''}${warn ? ' warn' : ''}`}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      disabled={disabled}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onActivate}
    >
      {children}
    </button>
  );
}

export function RemoteDesktopExtraKeys({
  target,
  ready,
  keyboardOpen,
  sticky,
  onToggleKeyboard,
  onToggleSticky,
  onTapKey,
  onPaste,
  pasteDenied,
}: {
  target: KeyTarget;
  ready: boolean;
  keyboardOpen: boolean;
  sticky: readonly string[];
  onToggleKeyboard: () => void;
  onToggleSticky: (code: string) => void;
  onTapKey: (code: string, modifiers: readonly string[]) => void;
  onPaste: (() => void) | null;
  pasteDenied: boolean;
}) {
  const { t } = useI18n();
  const [functionKeys, setFunctionKeys] = useState(false);
  const nameOf = (key: ExtraKey) => {
    if (!key.word) return key.name;
    const word = t(`remoteDesktop.key.${key.word}`);
    return key.prefix ? `${key.prefix}+${word}` : word;
  };
  const tap = (key: ExtraKey) => (
    <KeyButton
      key={key.id}
      label={nameOf(key)}
      disabled={!ready}
      wide={key.label.length > 2}
      onActivate={() => onTapKey(key.code, key.modifiers ?? [])}
    >
      {key.label}
    </KeyButton>
  );
  const keyboardLabel = t(keyboardOpen ? 'remoteDesktop.hideKeyboard' : 'remoteDesktop.showKeyboard');
  return (
    <div className="nara-rd-keys" role="toolbar" aria-label={t('remoteDesktop.extraKeys')}>
      <KeyButton label={keyboardLabel} pressed={keyboardOpen} disabled={!ready} onActivate={onToggleKeyboard}>
        {keyboardOpen ? <KeyboardOff size={18} /> : <Keyboard size={18} />}
      </KeyButton>
      {EDGE_KEYS.map(tap)}
      <div className="nara-rd-key-group" role="group">
        {ARROW_KEYS.map(tap)}
      </div>
      {modifierKeys(target).map((key) => {
        const held = sticky.includes(key.code);
        return (
          <KeyButton
            key={key.id}
            label={key.name}
            title={t('remoteDesktop.holdKey', { key: key.name })}
            pressed={held}
            disabled={!ready}
            wide={key.label.length > 2}
            onActivate={() => onToggleSticky(key.code)}
          >
            {key.label}
          </KeyButton>
        );
      })}
      {shortcutKeys(target).map(tap)}
      <KeyButton
        label={t('remoteDesktop.functionKeys')}
        pressed={functionKeys}
        expanded={functionKeys}
        disabled={!ready}
        onActivate={() => setFunctionKeys((open) => !open)}
      >
        <span className="nara-rd-key-fn">
          <span>Fn</span>
          <span>F1–F12</span>
        </span>
      </KeyButton>
      {functionKeys && FUNCTION_KEYS.map(tap)}
      {onPaste && (
        <KeyButton
          label={t(pasteDenied ? 'remoteDesktop.pasteDenied' : 'remoteDesktop.paste')}
          warn={pasteDenied}
          disabled={!ready}
          onActivate={onPaste}
        >
          <ClipboardPaste size={18} />
        </KeyButton>
      )}
    </div>
  );
}
