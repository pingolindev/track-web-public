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

/**
 * Scheduled check-in rules (track migration 197): "check in by 9:00 PM on
 * these days, counting from the start of the day or a from time".
 *
 * The occurrence maths matches the server's (track-workers
 * check_in_schedule.rs) and the phones':
 * - times are local to the rule's IANA zone; a time that doesn't exist that day
 *   (a spring-forward gap) is read with the offset from before the gap (2:30 AM
 *   becomes 3:30 AM summer time); one that happens twice takes the earlier;
 * - a day is scheduled when its local weekday's bit is set (bit 0 = Monday);
 * - the latest occurrence is the latest deadline at or before now on a
 *   scheduled day, its window opening at that day's from time or its start.
 *
 * This browser judges no rule; it reads these for the countdown on a rule
 * about yourself and for the rules' summaries.
 */

export interface CheckInSchedule {
  /** Weekday bitmask, bit 0 = Monday ... bit 6 = Sunday. */
  days: number;
  /** The deadline, in minutes after local midnight. */
  dueMinute: number;
  /** When a day's check-ins start counting; null = the start of the day. */
  fromMinute: number | null;
  /** The IANA zone the times are in. */
  tz: string;
  /** An about-me rule whose zone follows its owner's phone. */
  followsPhone: boolean;
}

export interface Occurrence {
  due: Date;
  windowStart: Date;
}

interface LocalDate {
  y: number;
  m: number;
  d: number;
}

const MINUTE = 60_000;
const DAY = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

function wallParts(tz: string, utcMs: number): LocalDate & { h: number; min: number; s: number } {
  const parts = formatter(tz).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') % 24, min: get('minute'), s: get('second') };
}

/** The zone's offset from UTC at an instant, in minutes. */
export function offsetMinutes(tz: string, utcMs: number): number {
  const w = wallParts(tz, utcMs);
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / MINUTE);
}

/** `minute` after local midnight on `date` in `tz`, as an instant (see the module docs for gaps and repeats). */
export function zonedInstant(date: LocalDate, minute: number, tz: string): Date {
  const wall = Date.UTC(date.y, date.m - 1, date.d, Math.floor(minute / 60), minute % 60);
  const before = offsetMinutes(tz, wall - DAY);
  const after = offsetMinutes(tz, wall + DAY);
  const atBefore = wall - before * MINUTE;
  const atAfter = wall - after * MINUTE;
  const beforeHolds = offsetMinutes(tz, atBefore) === before;
  const afterHolds = offsetMinutes(tz, atAfter) === after;
  if (beforeHolds && afterHolds) return new Date(Math.min(atBefore, atAfter));
  if (beforeHolds) return new Date(atBefore);
  if (afterHolds) return new Date(atAfter);
  return new Date(atBefore); // a gap: read with the offset from before it
}

function localDate(utcMs: number, tz: string): LocalDate {
  const w = wallParts(tz, utcMs);
  return { y: w.y, m: w.m, d: w.d };
}

function addDays(date: LocalDate, n: number): LocalDate {
  const at = new Date(Date.UTC(date.y, date.m - 1, date.d) + n * DAY);
  return { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate() };
}

function scheduled(s: CheckInSchedule, date: LocalDate): boolean {
  const monday0 = (new Date(Date.UTC(date.y, date.m - 1, date.d)).getUTCDay() + 6) % 7;
  return (s.days & (1 << monday0)) !== 0;
}

function occurrenceOn(s: CheckInSchedule, date: LocalDate): Occurrence {
  return { due: zonedInstant(date, s.dueMinute, s.tz), windowStart: zonedInstant(date, s.fromMinute ?? 0, s.tz) };
}

/** The latest occurrence whose deadline is at or before `now`. */
export function latestOccurrence(s: CheckInSchedule, now: Date): Occurrence | null {
  const today = localDate(now.getTime(), s.tz);
  for (let back = 0; back <= 8; back++) {
    const date = addDays(today, -back);
    if (!scheduled(s, date)) continue;
    const o = occurrenceOn(s, date);
    if (o.due.getTime() <= now.getTime()) return o;
  }
  return null;
}

/** The earliest occurrence whose deadline is after `after`. */
export function nextOccurrence(s: CheckInSchedule, after: Date): Occurrence | null {
  const today = localDate(after.getTime(), s.tz);
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = addDays(today, ahead);
    if (!scheduled(s, date)) continue;
    const o = occurrenceOn(s, date);
    if (o.due.getTime() > after.getTime()) return o;
  }
  return null;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Formatting in a given zone: the rule's, as configured. */
export interface ZonedFormat {
  time: (d: Date, tz: string) => string;
  date: (d: Date, tz: string) => string;
  weekday: (d: Date, tz: string) => string;
}

/** "today", "tomorrow" or null, as the rule's zone dates `at` against `now`. */
function dayWord(at: Date, now: Date, tz: string): 'today' | 'tomorrow' | null {
  const a = localDate(at.getTime(), tz);
  const n = localDate(now.getTime(), tz);
  const diff = Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(n.y, n.m - 1, n.d)) / DAY);
  return diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : null;
}

/**
 * The countdown on your own scheduled rule, in
 * the rule's zone. `newest`: your newest check-in in the circle that the server
 * has.
 * a. the latest deadline was missed: "Your circle was alerted at 9:00 PM." (or
 *    "on {date} at {time}" when it wasn't today);
 * b. the next one's window is open and you haven't checked in: "Your circle is
 *    alerted at 9:00 PM unless you check in.";
 * c. otherwise the first deadline still owed a check-in: "Checked in. Next due
 *    tomorrow by 9:00 PM." when a check-in counted for the one just past or the
 *    open one, else "Next due tomorrow by 9:00 PM." (today / tomorrow / a weekday).
 */
export function scheduledCountdownLine(
  t: Translate,
  s: CheckInSchedule,
  armedAt: Date,
  newest: Date | null,
  now: Date,
  format: ZonedFormat,
): string | null {
  const counted = (o: Occurrence | null) => !!(o && newest && newest.getTime() >= o.windowStart.getTime());
  const latest = latestOccurrence(s, now);
  if (latest && armedAt.getTime() < latest.due.getTime() && !counted(latest)) {
    return dayWord(latest.due, now, s.tz) === 'today'
      ? t('alertRules.countdownAlertedToday', { time: format.time(latest.due, s.tz) })
      : t('alertRules.countdownAlertedOn', { date: format.date(latest.due, s.tz), time: format.time(latest.due, s.tz) });
  }
  const next = nextOccurrence(s, now);
  if (!next) return null;
  const open = next.windowStart.getTime() <= now.getTime();
  if (open && !counted(next)) {
    return t('alertRules.scheduledDueToday', { time: format.time(next.due, s.tz) });
  }
  const owed = open ? nextOccurrence(s, next.due) : next;
  if (!owed) return null;
  const checkedIn = counted(open ? next : latest);
  const time = format.time(owed.due, s.tz);
  const word = dayWord(owed.due, now, s.tz);
  if (word === 'today') {
    return checkedIn ? t('alertRules.scheduledCheckedInToday', { time }) : t('alertRules.scheduledNextToday', { time });
  }
  if (word === 'tomorrow') {
    return checkedIn ? t('alertRules.scheduledCheckedInTomorrow', { time }) : t('alertRules.scheduledNextTomorrow', { time });
  }
  const day = format.weekday(owed.due, s.tz);
  return checkedIn ? t('alertRules.scheduledCheckedInOn', { day, time }) : t('alertRules.scheduledNextOn', { day, time });
}

/** "every day", "weekdays", "weekends", or the days' short names in order: "Mon, Wed, Fri". */
export function daysLabel(t: Translate, days: number, shortDay: (monday0: number) => string): string {
  if (days === 0b111_1111) return t('alertRules.daysEvery');
  if (days === 0b001_1111) return t('alertRules.daysWeekdays');
  if (days === 0b110_0000) return t('alertRules.daysWeekends');
  return [0, 1, 2, 3, 4, 5, 6].filter((i) => days & (1 << i)).map(shortDay).join(', ');
}

/** "phone's time zone" for a rule that follows its owner's phone, else the zone's city: "New York". */
export function zoneLabel(t: Translate, s: CheckInSchedule): string {
  if (s.followsPhone) return t('alertRules.zonePhone');
  const city = s.tz.split('/').pop() ?? s.tz;
  return city.replace(/_/g, ' ');
}

/** The wall time of a minute of the day, in the viewer's clock format. */
export function minuteLabel(minute: number, time: (d: Date) => string): string {
  return time(new Date(2026, 0, 1, Math.floor(minute / 60), minute % 60));
}

/** "Check in by 9:00 PM, every day (phone's time zone)". */
export function scheduleSummary(
  t: Translate,
  s: CheckInSchedule,
  format: { time: (d: Date) => string; shortDay: (monday0: number) => string },
): string {
  return t('alertRules.scheduleSummary', {
    time: minuteLabel(s.dueMinute, format.time),
    days: daysLabel(t, s.days, format.shortDay),
    zone: zoneLabel(t, s),
  });
}

/** This browser's IANA zone, for a new rule's default. */
export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
