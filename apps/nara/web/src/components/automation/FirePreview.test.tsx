// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ScheduleRepeat } from '../../scheduleWhen';
import { FirePreview } from './FirePreview';

vi.mock('../../scheduleEditing', async (original) => ({
  ...(await original<typeof import('../../scheduleEditing')>()),
  browserTimezone: () => 'America/Los_Angeles',
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const zoneShown = (patch: Partial<ScheduleRepeat>) => {
  const repeat = { cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai', intervalMs: null, manual: false, ...patch };
  act(() =>
    root.render(
      <I18nProvider>
        <FirePreview repeat={repeat} />
      </I18nProvider>,
    ),
  );
  return host.querySelector('.nara-fire-zone')?.textContent ?? null;
};

it('names the browser zone only while another zone is picked for a timed schedule', () => {
  expect(zoneShown({})).toBe('PT');
  expect(zoneShown({ timezone: 'America/Los_Angeles' })).toBeNull();
  expect(zoneShown({ intervalMs: 3_600_000 })).toBeNull();
  expect(zoneShown({ manual: true })).toBeNull();
});
