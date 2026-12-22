import { expect, it } from 'vitest';
import { DEMO_SEND_FAILURE_MARK, failDemoSendOnce } from './demoSendFailure';

it('fails a marked demo message once and lets its resend through', () => {
  const text = `hello ${DEMO_SEND_FAILURE_MARK}`;
  expect(() => failDemoSendOnce('plain', 'hello')).not.toThrow();
  expect(() => failDemoSendOnce('a', text)).toThrow('not connected to relay');
  expect(() => failDemoSendOnce('a', text)).not.toThrow();
  expect(() => failDemoSendOnce('b', text)).toThrow('not connected to relay');
});
