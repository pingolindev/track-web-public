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
 * Past check-ins in the alert history: the next check-in shows in the alert
 * box, past ones here.
 *
 * Only the check-ins of the people this account's check-in alerts are about,
 * in those alerts' circles: the member a rule of yours watches (on or off),
 * you for a rule about yourself, and a circle-mate who asked your circle to
 * watch their check-ins. The full lists of a circle's check-ins stay on the
 * phones' check-in screens.
 */

import { canonicalIdOrNull } from './canonicalId';

/** How far back the history reads check-ins (the server keeps 90 days). */
export const CHECK_IN_HISTORY_DAYS = 30;

/** One of your check-in rules, as the history needs it. */
export interface CheckInRuleView {
  circleId: string;
  /** The watched member: the rule's decrypted target, or null when it didn't open. */
  targetUserId: string | null;
  isSelfAlert: boolean;
}

/** A circle-mate's request that your circle watch their check-ins. */
export interface CheckInRequestView {
  circleId: string;
  userId: string;
}

/** Circle id -> the watched members there, by canonical id. */
export type Watched = Map<string, Set<string>>;

const key = (id: string): string | null => canonicalIdOrNull(id);

/** Whose check-ins the history lists, circle by circle. */
export function watchedMembers(rules: CheckInRuleView[], requests: CheckInRequestView[], me: string): Watched {
  const out: Watched = new Map();
  const add = (circleId: string, userId: string | null) => {
    const id = userId ? key(userId) : null;
    if (!id) return;
    const set = out.get(circleId) ?? new Set<string>();
    set.add(id);
    out.set(circleId, set);
  };
  for (const rule of rules) add(rule.circleId, rule.isSelfAlert ? me : rule.targetUserId);
  for (const request of requests) add(request.circleId, request.userId);
  return out;
}

/** A check-in as the history shows it. */
export interface CheckInEntry {
  kind: 'check_in';
  id: string;
  at: Date;
  circleId: string;
  userId: string;
  checkInType: string;
}

/** A check-in row this browser opened. */
export interface OpenedCheckIn {
  id: string;
  circleId: string | null;
  userId: string | null;
  timestamp: Date | null;
  checkInType: string;
}

/** The check-ins of `watched` people among `rows` read from `circleId`, since `since`. */
export function watchedCheckIns(rows: OpenedCheckIn[], circleId: string, watched: Watched, since: Date): CheckInEntry[] {
  const inCircle = watched.get(circleId);
  if (!inCircle) return [];
  const out: CheckInEntry[] = [];
  for (const row of rows) {
    const id = row.userId ? key(row.userId) : null;
    if (!id || !row.timestamp || !inCircle.has(id)) continue;
    if (row.timestamp.getTime() < since.getTime()) continue;
    out.push({ kind: 'check_in', id: row.id, at: row.timestamp, circleId, userId: row.userId!, checkInType: row.checkInType });
  }
  return out;
}

/** An alert entry: what the history listed before, with its time. */
export interface EventEntry<E> {
  kind: 'event';
  at: Date | null;
  event: E;
}

/** Alerts and check-ins in one list, newest first; an alert with no time goes last, as it came. */
export function mergeHistory<E>(events: EventEntry<E>[], checkIns: CheckInEntry[]): Array<EventEntry<E> | CheckInEntry> {
  const timed = [...events.filter((e) => e.at), ...checkIns];
  timed.sort((a, b) => b.at!.getTime() - a.at!.getTime());
  return [...timed, ...events.filter((e) => !e.at)];
}
