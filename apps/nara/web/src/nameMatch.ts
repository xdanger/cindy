export function nameMatchKey(text: string): string {
  return text.normalize('NFC').toLowerCase();
}
