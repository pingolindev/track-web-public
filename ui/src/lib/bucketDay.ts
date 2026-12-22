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
 * A day the server sends as a day bucket (days since 1970-01-01, UTC), shown as
 * a date.
 *
 * The invitation lists carry only the day (`created_day_bucket`,
 * `expires_day_bucket`), which the circles store turns into midnight UTC of
 * that day. Formatted in the viewer's own zone, that midnight is the evening
 * before anywhere west of UTC: an invitation that expires on Oct 21 would say
 * "Expires Oct 20" in California. A day is all the page knows, so it is shown
 * as the UTC day it is.
 */
export function formatBucketDay(day: Date): string {
  return day.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Whether an expiry known only by its day has passed: once that whole UTC day
 * is over, never sooner. Comparing with the day's midnight would say
 * "Expired" up to a day early, which could make someone send an invitation
 * again for nothing; "pending" up to a day late is harmless, because the
 * server keeps the exact expiry and refuses a late accept.
 */
export function bucketDayOver(day: Date, now: Date = new Date()): boolean {
  const nextDay = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
  return now.getTime() >= nextDay;
}
