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
 * A minor's location history from the moment they turn it on: members see it only from that moment.
 * Adults' history is not cut.
 *
 * The server holds back every row of theirs received before the moment, or from an earlier day.
 * What it can't tell is a point taken before the moment and received after it, the same day: the
 * time a point was taken is sealed. So the members list carries the moment (`history_shown_from`),
 * and this page drops a point sealed before it, after decrypting it. The rule's answers
 * (history-shown-from-vectors.json, beside this file) are pinned in historyShownFrom.test.ts, as
 * Track Android and Track iOS pin the same file.
 */

import { sameId } from './canonicalId';

/** YYYY-MM-DDTHH:MM:SS, at most three fraction digits, then Z or an offset. */
const VALUE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const daysIn = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/**
 * A `history_shown_from` value in milliseconds since the epoch: undefined when there is none (absent or null), NaN
 * when it is not an instant by the rule (which hides every point of that member).
 */
export function momentMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return NaN;
  const m = VALUE.exec(value);
  if (!m) return NaN;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const millis = m[7] ? Number(`${m[7]}00`.slice(0, 3)) : 0;
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return NaN;
  if (hour > 23 || minute > 59 || second > 59) return NaN;
  let offsetMinutes = 0;
  if (m[8]) {
    const offsetHours = Number(m[9]);
    const offsetMins = Number(m[10]);
    if (offsetHours > 23 || offsetMins > 59) return NaN;
    offsetMinutes = (offsetHours * 60 + offsetMins) * (m[8] === '+' ? 1 : -1);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000;
}

/**
 * Whether a point sealed at `tMs` shows, for a member whose `history_shown_from` is `value`. `tMs` null: no readable
 * sealed time, which shows only while there is no moment.
 */
export function shownAt(value: unknown, tMs: number | null): boolean {
  const moment = momentMs(value);
  if (moment === undefined) return true;
  if (Number.isNaN(moment)) return false;
  if (tMs === null || !Number.isFinite(tMs)) return false;
  return tMs >= moment;
}

/** The fields of a roster entry this module reads (`sharing` from lib/memberSharing's `sharingStatusFromRoster`). */
export interface MomentMember {
  id: string;
  sharing?: { historyShownFrom?: unknown };
}

/**
 * The trails by member id, each without its points sealed before that member's moment. My own entry is never
 * touched (the page never draws my circle rows as a trail; my own is the personal history). Returns the same map
 * when nothing goes, so an unchanged refresh redraws nothing.
 */
export function withoutPointsBeforeTheirMoment<P extends { timestamp: Date }>(
  history: Map<string, P[]>,
  members: ReadonlyArray<MomentMember>,
  me: string | null,
): Map<string, P[]> {
  let out: Map<string, P[]> | null = null;
  for (const [id, points] of history) {
    if (sameId(id, me)) continue;
    const member = members.find((m) => sameId(m.id, id));
    const value = member?.sharing?.historyShownFrom;
    if (value === undefined || value === null) continue;
    const kept = points.filter((p) => shownAt(value, p.timestamp.getTime()));
    if (kept.length !== points.length) {
      out ??= new Map(history);
      out.set(id, kept);
    }
  }
  return out ?? history;
}

/**
 * The roster with each member's held trail (`locationHistory`, which the coordinate export reads) trimmed to their
 * moment, as [`withoutPointsBeforeTheirMoment`] trims the page's history. Returns the same array when nothing changes.
 */
export function withoutTrailPointsBeforeTheirMoment<
  M extends MomentMember & { locationHistory?: ReadonlyArray<{ timestamp: Date }> },
>(members: M[], me: string | null): M[] {
  let changed = false;
  const next = members.map((m) => {
    const value = m.sharing?.historyShownFrom;
    if (sameId(m.id, me) || value === undefined || value === null || !m.locationHistory) return m;
    const kept = m.locationHistory.filter((p) => shownAt(value, p.timestamp.getTime()));
    if (kept.length === m.locationHistory.length) return m;
    changed = true;
    return { ...m, locationHistory: kept };
  });
  return changed ? next : members;
}
