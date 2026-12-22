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
 * A member who hides their location history from a circle: what this page
 * holds of it, and when to read it again.
 *
 * A viewer's history comes only from the server's history read, which leaves a
 * history-off member out. But a trail read before they switched it off stays
 * in this page's memory, and on screen, until something reads again. So the
 * purge is level-triggered: whenever the roster says `history_sharing: "off"`,
 * whatever this page holds of their trail goes, not only when the switch
 * changes. Their live position is not history, and stays.
 *
 * Switched back on, their whole history shows again, the time it was off
 * included (the server kept it), but only once it is read again: a page showing
 * a time range reads it then. A minor's shows only from the moment they turned
 * it on: the server holds back what came before, and lib/historyShownFrom drops
 * a point sealed before it.
 */

import { sameId } from './canonicalId';

/** The fields of a roster entry this module reads. */
export interface HistoryMember {
  id: string;
  sharing?: { historyOff?: true };
}

const hides = (m: HistoryMember, me: string | null): boolean => !!m.sharing?.historyOff && !sameId(m.id, me);

/**
 * The trails by member id, without those of members who hide their history.
 * My own entry is never touched. Returns the same map when nothing goes, so
 * an unchanged refresh redraws nothing.
 */
export function withoutHiddenHistories<P>(
  history: Map<string, P[]>,
  members: ReadonlyArray<HistoryMember>,
  me: string | null,
): Map<string, P[]> {
  const hidden = members.filter((m) => hides(m, me));
  if (hidden.length === 0) return history;
  let out: Map<string, P[]> | null = null;
  for (const id of history.keys()) {
    if (hidden.some((m) => sameId(m.id, id))) {
      out ??= new Map(history);
      out.delete(id);
    }
  }
  return out ?? history;
}

/**
 * The roster with no trail held on a member who hides their history. Returns
 * the same array when nothing changes.
 */
export function withoutHiddenTrails<M extends HistoryMember & { locationHistory?: unknown[] }>(
  members: M[],
  me: string | null,
): M[] {
  let changed = false;
  const next = members.map((m) => {
    if (!hides(m, me) || m.locationHistory === undefined) return m;
    changed = true;
    return { ...m, locationHistory: undefined };
  });
  return changed ? next : members;
}

/**
 * Whether someone who hid their history from this circle shows it again: listed
 * before with it off, and now with it on. Someone who left, or is listed for
 * the first time, is not.
 */
export function historyTurnedBackOn(
  before: ReadonlyArray<HistoryMember>,
  after: ReadonlyArray<HistoryMember>,
): boolean {
  return after.some((m) => !m.sharing?.historyOff && before.some((b) => sameId(b.id, m.id) && !!b.sharing?.historyOff));
}
