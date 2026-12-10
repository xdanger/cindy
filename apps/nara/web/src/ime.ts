export function isImeComposing(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(
    event.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.isComposing ||
      event.nativeEvent?.keyCode === 229,
  );
}
