export const DEMO_SEND_FAILURE_MARK = '#offline';

const failedOnce = new Set<string>();

export function failDemoSendOnce(clientId: string, text: string): void {
  if (!text.includes(DEMO_SEND_FAILURE_MARK) || failedOnce.has(clientId)) return;
  failedOnce.add(clientId);
  throw new Error('not connected to relay');
}
