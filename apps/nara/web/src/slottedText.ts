export interface SlottedTextPart {
  slot: number | null;
  text: string;
}

export function textSlot(index: number): string {
  return String.fromCharCode(1 + index);
}

export function splitSlottedText(slotted: string, values: readonly string[]): SlottedTextPart[] {
  const parts: SlottedTextPart[] = [];
  let text = '';
  for (const char of slotted) {
    const slot = char.charCodeAt(0) - 1;
    if (slot < 0 || slot >= values.length) {
      text += char;
      continue;
    }
    if (text) parts.push({ slot: null, text });
    text = '';
    parts.push({ slot, text: values[slot] });
  }
  if (text) parts.push({ slot: null, text });
  return parts;
}
