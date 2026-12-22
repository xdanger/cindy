import { createMobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import { describe, expect, it } from 'vitest';
import { applyScheduleWhen, readScheduleWhen, type ScheduleWhen } from './scheduleWhen';

const draft = createMobileScheduleDraft(null);
const when = (patch: Partial<ScheduleWhen>): ScheduleWhen => ({
  kind: 'daily',
  minutes: 60,
  time: '09:00',
  weekdays: [1, 2, 3, 4, 5],
  monthDay: 1,
  ...patch,
});

describe('schedule timing choices', () => {
  it.each([
    [when({ time: '07:05' }), '5 7 * * *'],
    [when({ kind: 'weekly' }), '0 9 * * 1-5'],
    [when({ kind: 'weekly', weekdays: [6, 0] }), '0 9 * * 0,6'],
    [when({ kind: 'weekly', weekdays: [0, 1, 2, 3, 4, 5, 6] }), '0 9 * * 0-6'],
    [when({ kind: 'monthly', monthDay: 31, time: '18:30' }), '30 18 31 * *'],
  ])('round-trips %o as %s', (choice, cronExpr) => {
    const next = applyScheduleWhen(draft, choice);
    expect(next.cronExpr).toBe(cronExpr);
    const read = readScheduleWhen(next);
    expect(applyScheduleWhen(draft, read).cronExpr).toBe(cronExpr);
    expect(read).toMatchObject({ kind: choice.kind, time: choice.time });
  });

  it('switches between intervals, manual and timed runs without leftovers', () => {
    const every = applyScheduleWhen(draft, when({ kind: 'interval', minutes: 30 }));
    expect(readScheduleWhen(every)).toMatchObject({ kind: 'interval', minutes: 30 });
    const manual = applyScheduleWhen(every, when({ kind: 'manual' }));
    expect(manual).toMatchObject({ runMode: 'manual', intervalMinutes: '' });
    expect(applyScheduleWhen(manual, when({}))).toMatchObject({
      runMode: 'recurring',
      intervalMinutes: '',
      cronExpr: '0 9 * * *',
    });
  });

  it('keeps anything the choices cannot say as a custom expression', () => {
    for (const cronExpr of ['*/7 9-17 * * *', '0 9 1 6 *', '0 9 1 * 1']) {
      expect(readScheduleWhen({ ...draft, cronExpr }).kind).toBe('custom');
    }
  });
});
