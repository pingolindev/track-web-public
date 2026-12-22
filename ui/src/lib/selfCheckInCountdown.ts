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
 * The countdown on a check-in rule about yourself ("tell my circle if I don't
 * check in"): when the circle is next alerted.
 *
 * It shows on the rule itself.
 *
 * The circle is alerted when the member's newest check-in in the circle, or the
 * rule's arming if that is later, is `timeoutHours` old: the worker wakes their
 * phones then (track-workers inactivity_alerts.rs `wake_floor`) and each judges
 * the same sum. Only a check-in the server has counts, since only that one is
 * seen by the circle's phones. Location rules about yourself get no countdown:
 * their clock restarts with every location the phone sends.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** A check-in dated further ahead than this is nobody's newest (the bound a location is held to). */
export const MAX_FUTURE_SKEW_MS = 10 * MINUTE_MS;

/** When the circle is alerted: the later of the newest check-in and the arming, plus the limit. */
export function selfRuleDeadline(newestCheckIn: Date | null, armedAt: Date, timeoutHours: number): Date {
  const since = newestCheckIn && newestCheckIn.getTime() > armedAt.getTime() ? newestCheckIn : armedAt;
  return new Date(since.getTime() + Math.max(1, timeoutHours) * HOUR_MS);
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * "3 h 12 min", "3 h", "45 min": the time left in whole minutes, rounded down.
 * Null under a minute, which gets a sentence of its own (`countdownSoon`): not
 * every language puts "less than a minute" where a duration goes.
 */
export function formatTimeLeft(t: Translate, ms: number): string | null {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 1) return t('alertRules.countdownMinutes', { minutes: rest });
  return rest === 0
    ? t('alertRules.countdownHours', { hours })
    : t('alertRules.countdownHoursMinutes', { hours, minutes: rest });
}

/**
 * The line under the rule: "Your circle is alerted in 3 h 12 min", or once the
 * time has come, "Your circle was alerted at 9:40 PM." ("on {date} at {time}"
 * when it wasn't today). `time` and `date` format in the user's own settings.
 */
export function countdownLine(
  t: Translate,
  deadline: Date,
  now: Date,
  format: { time: (d: Date) => string; date: (d: Date) => string },
): string {
  const left = deadline.getTime() - now.getTime();
  if (left > 0) {
    const duration = formatTimeLeft(t, left);
    return duration ? t('alertRules.countdownIn', { duration }) : t('alertRules.countdownSoon');
  }
  return deadline.toDateString() === now.toDateString()
    ? t('alertRules.countdownAlertedToday', { time: format.time(deadline) })
    : t('alertRules.countdownAlertedOn', { date: format.date(deadline), time: format.time(deadline) });
}

/** One opened check-in row, as the reader folds it: null fields did not open. */
export interface OpenedRow {
  dayBucket: number;
  userId: string | null;
  timestamp: Date | null;
}

/** Where a read of one member's newest check-in stands after some pages. */
export interface NewestReadState {
  newest: Date | null;
  /** The day bucket of `newest`'s page row: the read stops once a page passes it. */
  newestDay: number | null;
  /** A row in range that didn't open: it may be theirs, so any answer could be too early. */
  failed: boolean;
}

/**
 * Fold one page (newest first: day bucket, then id, both descending) into the
 * read of `isMember`'s newest check-in since `notBefore`. Rows before
 * `notBefore`'s day say nothing (the arming is later). Answers whether the read
 * goes on: only past a full page whose rows are all on or after both
 * `notBefore`'s day and the newest day found so far.
 */
export function foldNewestPage(
  state: NewestReadState,
  rows: OpenedRow[],
  isMember: (userId: string) => boolean,
  notBefore: Date,
  now: Date,
  pageSize: number,
): { state: NewestReadState; more: boolean } {
  const floorDay = Math.floor(notBefore.getTime() / DAY_MS);
  const latestBelievable = now.getTime() + MAX_FUTURE_SKEW_MS;
  let { newest, newestDay, failed } = state;
  for (const row of rows) {
    if (row.dayBucket < floorDay) continue;
    if (!row.userId || !row.timestamp) {
      failed = true;
      continue;
    }
    if (!isMember(row.userId)) continue;
    const at = row.timestamp.getTime();
    if (at > latestBelievable) continue;
    if (!newest || at > newest.getTime()) {
      newest = row.timestamp;
      newestDay = row.dayBucket;
    }
  }
  const next = { newest, newestDay, failed };
  if (failed || rows.length < pageSize) return { state: next, more: false };
  const smallest = Math.min(...rows.map((r) => r.dayBucket));
  const more = smallest >= floorDay && (newestDay === null || smallest >= newestDay);
  return { state: next, more };
}
