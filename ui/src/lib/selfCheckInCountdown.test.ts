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
  selfRuleDeadline,
  formatTimeLeft,
  countdownLine,
  foldNewestPage,
  DAY_MS,
  type NewestReadState,
  type OpenedRow,
} from './selfCheckInCountdown';

// The English strings, as the locale has them: the tests read what a person sees.
const EN: Record<string, string> = {
  'alertRules.countdownIn': 'Your circle is alerted in {duration}',
  'alertRules.countdownSoon': 'Your circle is alerted in less than a minute',
  'alertRules.countdownAlertedToday': 'Your circle was alerted at {time}.',
  'alertRules.countdownAlertedOn': 'Your circle was alerted on {date} at {time}.',
  'alertRules.countdownMinutes': '{minutes} min',
  'alertRules.countdownHours': '{hours} h',
  'alertRules.countdownHoursMinutes': '{hours} h {minutes} min',
};
const t = (key: string, params: Record<string, string | number> = {}) =>
  (EN[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(params[k]));
const format = {
  time: (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  date: (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`,
};

const H = 3_600_000;
const M = 60_000;

describe('when the circle is alerted', () => {
  const armed = new Date(2026, 10, 23, 8, 0);

  it('counts from the newest check-in, or the arming when that is later or there is none', () => {
    expect(selfRuleDeadline(null, armed, 12).getTime()).toBe(armed.getTime() + 12 * H);
    const before = new Date(armed.getTime() - 3 * H);
    expect(selfRuleDeadline(before, armed, 12).getTime()).toBe(armed.getTime() + 12 * H);
    const after = new Date(armed.getTime() + 2 * H);
    expect(selfRuleDeadline(after, armed, 12).getTime()).toBe(after.getTime() + 12 * H);
  });

  it('never counts a limit under an hour', () => {
    expect(selfRuleDeadline(null, armed, 0).getTime()).toBe(armed.getTime() + H);
  });
});

describe('the line', () => {
  const now = new Date(2026, 10, 23, 12, 0);

  it('says the time left in hours and minutes, rounded down', () => {
    expect(formatTimeLeft(t, 3 * H + 12 * M + 59_000)).toBe('3 h 12 min');
    expect(formatTimeLeft(t, 3 * H + 30_000)).toBe('3 h');
    expect(formatTimeLeft(t, 45 * M + 1)).toBe('45 min');
    expect(formatTimeLeft(t, 59_999)).toBeNull();
    expect(countdownLine(t, new Date(now.getTime() + 3 * H + 12 * M), now, format))
      .toBe('Your circle is alerted in 3 h 12 min');
  });

  it('under a minute is a sentence of its own', () => {
    expect(countdownLine(t, new Date(now.getTime() + 30_000), now, format))
      .toBe('Your circle is alerted in less than a minute');
  });

  it('once the time has come, says when, with the date when it was another day', () => {
    expect(countdownLine(t, new Date(2026, 10, 23, 9, 40), now, format)).toBe('Your circle was alerted at 09:40.');
    expect(countdownLine(t, now, now, format)).toBe('Your circle was alerted at 12:00.');
    expect(countdownLine(t, new Date(2026, 10, 21, 21, 5), now, format))
      .toBe('Your circle was alerted on 11/21 at 21:05.');
  });
});

describe('reading my newest check-in, page by page', () => {
  const now = new Date(Date.UTC(2026, 10, 23, 12, 0));
  const today = Math.floor(now.getTime() / DAY_MS);
  const me = 'me';
  const isMe = (id: string) => id === me;
  const start: NewestReadState = { newest: null, newestDay: null, failed: false };
  const row = (dayBucket: number, userId: string | null, at: Date | null): OpenedRow => ({ dayBucket, userId, timestamp: at });
  const filler = (n: number, day: number) => Array.from({ length: n }, () => row(day, 'other', new Date(day * DAY_MS)));

  it('takes my newest, never someone else\'s, and stops at a short page', () => {
    const mine = new Date(now.getTime() - 2 * H);
    const older = new Date(now.getTime() - 5 * H);
    const r = foldNewestPage(start, [row(today, 'other', now), row(today, me, older), row(today, me, mine)],
      isMe, new Date(now.getTime() - 3 * DAY_MS), now, 100);
    expect(r.state.newest).toEqual(mine);
    expect(r.more).toBe(false);
  });

  it('a row that does not open in range fails the read: it may be mine', () => {
    for (const bad of [row(today, null, now), row(today, me, null)]) {
      const r = foldNewestPage(start, [bad], isMe, new Date(now.getTime() - DAY_MS), now, 100);
      expect(r.state.failed).toBe(true);
      expect(r.more).toBe(false);
    }
  });

  it('rows from before the arming\'s day say nothing, opened or not', () => {
    const armed = new Date(now.getTime() - 1 * H);
    const r = foldNewestPage(start, [row(today - 2, null, null), row(today - 2, me, new Date(now.getTime() - 50 * H))],
      isMe, armed, now, 100);
    expect(r.state).toEqual(start);
  });

  it('a check-in dated far ahead of this clock is nobody\'s newest', () => {
    const r = foldNewestPage(start, [row(today, me, new Date(now.getTime() + 11 * M))],
      isMe, new Date(now.getTime() - DAY_MS), now, 100);
    expect(r.state.newest).toBeNull();
  });

  it('reads on past a full page only while it is still on my newest day and the arming\'s', () => {
    const notBefore = new Date((today - 3) * DAY_MS);
    // A full page, all today, none mine: on.
    expect(foldNewestPage(start, filler(100, today), isMe, notBefore, now, 100).more).toBe(true);
    // Mine found today, and the page already reaches yesterday: no later one of mine can follow.
    const page = [row(today, me, new Date(now.getTime() - H)), ...filler(98, today), row(today - 1, 'other', now)];
    const r = foldNewestPage(start, page, isMe, notBefore, now, 100);
    expect(r.state.newest).not.toBeNull();
    expect(r.more).toBe(false);
    // A full page that reaches before the arming's day: done.
    expect(foldNewestPage(start, [...filler(99, today), row(today - 4, 'other', now)], isMe, notBefore, now, 100).more)
      .toBe(false);
  });
});
