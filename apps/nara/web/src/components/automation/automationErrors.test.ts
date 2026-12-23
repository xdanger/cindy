import { expect, it } from 'vitest';
import { automationActionErrorText } from './automationErrors';

it('never shows what the device threw', () => {
  const t = ((key: string) => key) as Parameters<typeof automationActionErrorText>[1];
  expect(automationActionErrorText(new Error('[IPC_ERROR] boom'), t, 'Studio')).toBe(
    'projects.actionFailed',
  );
  expect(automationActionErrorText(new Error('[CHANNEL_NOT_ALLOWED] blocked'), t, 'Studio')).toBe(
    'automationEditor.needsUpdate',
  );
});
