export const DEMO_LINK_DROP_MARK = '#offline';
export const DEMO_REFUSED_MARK = '#refused';

const failedOnce = new Set<string>();

export function failDemoSendOnce(clientId: string, text: string): void {
  const dropsLink = text.includes(DEMO_LINK_DROP_MARK);
  if ((!dropsLink && !text.includes(DEMO_REFUSED_MARK)) || failedOnce.has(clientId)) return;
  failedOnce.add(clientId);
  throw new Error(dropsLink ? 'not connected to relay' : 'Device busy');
}
