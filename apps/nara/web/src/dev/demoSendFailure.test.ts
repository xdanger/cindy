import { expect, it } from 'vitest';
import { DEMO_LINK_DROP_MARK, DEMO_REFUSED_MARK, failDemoSendOnce } from './demoSendFailure';

it.each([
  [DEMO_LINK_DROP_MARK, 'not connected to relay'],
  [DEMO_REFUSED_MARK, 'Device busy'],
])('fails a message marked %s once and lets its resend through', (mark, error) => {
  const text = `hello ${mark}`;
  expect(() => failDemoSendOnce('plain', 'hello')).not.toThrow();
  expect(() => failDemoSendOnce(`a${mark}`, text)).toThrow(error);
  expect(() => failDemoSendOnce(`a${mark}`, text)).not.toThrow();
  expect(() => failDemoSendOnce(`b${mark}`, text)).toThrow(error);
});
