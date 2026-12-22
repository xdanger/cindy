import { extractErrorCode } from './channelErrors';

const UNCERTAIN_CODES = new Set(['LEADER_CHANGED', 'RPC_TIMEOUT', 'TIMEOUT', 'INVOKE_TIMEOUT']);

export function isUncertainDeliveryError(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === 'object' &&
    (error as { uncertainDelivery?: unknown }).uncertainDelivery === true
  ) {
    return true;
  }
  const code = extractErrorCode(error);
  if (code && UNCERTAIN_CODES.has(code)) return true;
  return error instanceof Error && /\btim(?:ed? ?out|eout)\b/i.test(error.message);
}
