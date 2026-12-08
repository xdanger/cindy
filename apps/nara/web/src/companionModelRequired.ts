const COMPANION_MODEL_REQUIRED_REFUSAL = '请先选择已开启的伙伴模型';

const COMPANION_MODEL_REQUIRED_RE = /^(?:\[IPC_ERROR\]\s*)?\[PRECONDITION_FAILED\]\s*(.*)$/s;

export function isCompanionModelRequiredError(message: string | null | undefined): boolean {
  const match = message ? COMPANION_MODEL_REQUIRED_RE.exec(message.trim()) : null;
  return match?.[1]?.trim() === COMPANION_MODEL_REQUIRED_REFUSAL;
}
