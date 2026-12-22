/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

import { describe, it, expect } from 'vitest';
import {
  zonedInstant,
  latestOccurrence,
  nextOccurrence,
  scheduledCountdownLine,
  daysLabel,
  zoneLabel,
  scheduleSummary,
  type CheckInSchedule,
} from './checkInSchedule';

// The same cases as track-workers check_in_schedule.rs: the server, the phones
// and this browser must agree to the minute.

const iso = (s: string) => new Date(s);
const EVERY_DAY = 0b111_1111;
const WEEKDAYS = 0b001_1111;
const s = (over: Partial<CheckInSchedule>): CheckInSchedule => ({
  days: EVERY_DAY, dueMinute: 21 * 60, fromMinute: null, tz: 'America/New_York', followsPhone: false, ...over,
});

describe('the occurrence maths', () => {
  it('every day by nine in New York', () => {
    const rule = s({});
    const o = latestOccurrence(rule, iso('2026-11-25T01:59:00Z'))!;
    expect(o.due.toISOString()).toBe('2026-11-24T02:00:00.000Z');
    expect(o.windowStart.toISOString()).toBe('2026-11-23T05:00:00.000Z');
    expect(latestOccurrence(rule, iso('2026-11-25T02:00:00Z'))!.due.toISOString()).toBe('2026-11-25T02:00:00.000Z');
    expect(nextOccurrence(rule, iso('2026-11-25T01:59:00Z'))!.due.toISOString()).toBe('2026-11-25T02:00:00.000Z');
  });

  it('a from time starts the window that day', () => {
    const o = latestOccurrence(s({ fromMinute: 18 * 60, tz: 'Europe/Berlin' }), iso('2026-11-24T20:30:00Z'))!;
    expect(o.due.toISOString()).toBe('2026-11-24T20:00:00.000Z');
    expect(o.windowStart.toISOString()).toBe('2026-11-24T17:00:00.000Z');
  });

  it('weekdays only carry Friday over the weekend', () => {
    const rule = s({ days: WEEKDAYS, dueMinute: 600, tz: 'UTC' });
    expect(latestOccurrence(rule, iso('2026-11-29T12:00:00Z'))!.due.toISOString()).toBe('2026-11-27T10:00:00.000Z');
    expect(nextOccurrence(rule, iso('2026-11-28T12:00:00Z'))!.due.toISOString()).toBe('2026-11-30T10:00:00.000Z');
    const sundays = s({ days: 1 << 6, dueMinute: 600, tz: 'UTC' });
    expect(latestOccurrence(sundays, iso('2026-11-28T12:00:00Z'))!.due.toISOString()).toBe('2026-11-22T10:00:00.000Z');
  });

  it('a spring-forward gap shifts the time forward; a fall-back repeat takes the earlier', () => {
    expect(zonedInstant({ y: 2026, m: 3, d: 8 }, 150, 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedInstant({ y: 2026, m: 11, d: 1 }, 90, 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(zonedInstant({ y: 2026, m: 11, d: 1 }, 0, 'America/New_York').toISOString()).toBe('2026-11-01T04:00:00.000Z');
  });
});

describe('the countdown on your own scheduled rule', () => {
  const EN: Record<string, string> = {
    'alertRules.countdownAlertedToday': 'Your circle was alerted at {time}.',
    'alertRules.countdownAlertedOn': 'Your circle was alerted on {date} at {time}.',
    'alertRules.scheduledDueToday': 'Your circle is alerted at {time} unless you check in.',
    'alertRules.scheduledCheckedInToday': 'Checked in. Next due today by {time}.',
    'alertRules.scheduledCheckedInTomorrow': 'Checked in. Next due tomorrow by {time}.',
    'alertRules.scheduledCheckedInOn': 'Checked in. Next due {day} by {time}.',
    'alertRules.scheduledNextToday': 'Next due today by {time}.',
    'alertRules.scheduledNextTomorrow': 'Next due tomorrow by {time}.',
    'alertRules.scheduledNextOn': 'Next due {day} by {time}.',
  };
  const t = (key: string, p: Record<string, string | number> = {}) => (EN[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(p[k]));
  // In the rule's zone, as configured: these rules are in UTC.
  const format = {
    time: (d: Date) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`,
    date: (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}`,
    weekday: (d: Date) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()],
  };
  const rule = s({ tz: 'UTC' });
  const armed = iso('2026-11-20T12:00:00Z');
  const line = (r: CheckInSchedule, armedAt: Date, newest: string | null, now: string) =>
    scheduledCountdownLine(t, r, armedAt, newest ? iso(newest) : null, iso(now), format);

  it('b: the window is open and you have not checked in', () => {
    expect(line(rule, armed, '2026-11-23T22:00:00Z', '2026-11-24T15:00:00Z')).toBe('Your circle is alerted at 21:00 unless you check in.');
  });

  it('c: checked in for today, so tomorrow is next', () => {
    expect(line(rule, armed, '2026-11-24T09:00:00Z', '2026-11-24T15:00:00Z')).toBe('Checked in. Next due tomorrow by 21:00.');
  });

  it('a: a missed deadline says the circle was alerted, until a check-in counts', () => {
    expect(line(rule, armed, '2026-11-23T22:00:00Z', '2026-11-24T21:30:00Z')).toBe('Your circle was alerted at 21:00.');
    expect(line(rule, armed, '2026-11-24T21:40:00Z', '2026-11-24T21:45:00Z')).toBe('Checked in. Next due tomorrow by 21:00.');
  });

  it('c: a rule made after today\'s deadline owes nothing for today, and nobody has checked in', () => {
    expect(line(rule, iso('2026-11-24T21:30:00Z'), null, '2026-11-24T22:00:00Z')).toBe('Next due tomorrow by 21:00.');
  });

  it('c: a from window not open yet', () => {
    const evenings = s({ tz: 'UTC', fromMinute: 18 * 60 });
    expect(line(evenings, armed, '2026-11-23T19:00:00Z', '2026-11-24T14:00:00Z')).toBe('Checked in. Next due today by 21:00.');
    expect(line(evenings, iso('2026-11-24T08:00:00Z'), null, '2026-11-24T14:00:00Z')).toBe('Next due today by 21:00.');
  });

  it('a weekly pattern names the day, and a missed deadline its date', () => {
    const fridays = s({ tz: 'UTC', days: 1 << 4 });
    expect(line(fridays, iso('2026-11-23T09:00:00Z'), null, '2026-11-24T15:00:00Z')).toBe('Next due Friday by 21:00.');
    expect(line(fridays, armed, null, '2026-11-24T15:00:00Z')).toBe('Your circle was alerted on 11/20 at 21:00.');
  });
});

describe('the summary', () => {
  const EN: Record<string, string> = {
    'alertRules.daysEvery': 'every day',
    'alertRules.daysWeekdays': 'weekdays',
    'alertRules.daysWeekends': 'weekends',
    'alertRules.zonePhone': "phone's time zone",
    'alertRules.scheduleSummary': 'Check in by {time}, {days} ({zone})',
  };
  const t = (key: string, p: Record<string, string | number> = {}) => (EN[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(p[k]));
  const short = (i: number) => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i];
  const time = (d: Date) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;

  it('names the days and the zone', () => {
    expect(daysLabel(t, EVERY_DAY, short)).toBe('every day');
    expect(daysLabel(t, WEEKDAYS, short)).toBe('weekdays');
    expect(daysLabel(t, 0b110_0000, short)).toBe('weekends');
    expect(daysLabel(t, 0b001_0101, short)).toBe('Mon, Wed, Fri');
    expect(zoneLabel(t, s({ followsPhone: true }))).toBe("phone's time zone");
    expect(zoneLabel(t, s({ tz: 'America/Los_Angeles' }))).toBe('Los Angeles');
    expect(scheduleSummary(t, s({ followsPhone: true }), { time, shortDay: short })).toBe("Check in by 21:00, every day (phone's time zone)");
  });
});
