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

import { sameId } from './canonicalId';

/**
 * Which circle stays open once a circle list arrives.
 *
 * A circle its owner deleted, or one this person was removed from, leaves the
 * server's list. Kept open, its members, markers and buttons would stay, and
 * the page would read its members and positions every 30 s, refused each time,
 * until a reload. Only a complete list (no more pages) says a circle is gone;
 * a partial one keeps what is open.
 *
 * Display state only. Nothing this browser keeps about the circle (its key,
 * pins or key memory) changes here: forgetting those because a circle left the
 * server's list would let the server reset what the browser trusts.
 *
 * Returns the circle to keep open, or null when none is (the page then opens
 * the first one listed, as it does on sign-in).
 */
export function openCircleAfterList(
  open: string | null,
  listed: readonly string[],
  complete: boolean,
): string | null {
  if (!open || !complete) return open;
  return listed.some((id) => sameId(id, open)) ? open : null;
}

/**
 * Which circle-list reads may close the open circle: only the newest read, and
 * only one asked for after the latest circle this person created or joined. A
 * read already in flight when they created one can arrive without it, and
 * closing the new circle there would open the first circle instead, right in
 * the create flow; an older read answering after a newer one was asked for is
 * out of date anyway.
 */
export interface CircleListReads {
  /** A read of the list is about to be asked for; its number goes to `mayClose`. */
  ask(): number;
  /** A circle was just created or joined: the reads asked for until now may close nothing. */
  joined(): void;
  /** May the answer to read `read` close the open circle? */
  mayClose(read: number): boolean;
}

export function circleListReads(): CircleListReads {
  let asked = 0;
  let floor = 0;
  return {
    ask: () => ++asked,
    joined: () => {
      floor = asked;
    },
    mayClose: (read) => read === asked && read > floor,
  };
}

/**
 * Whether a circle opened here across one read of the circle list: locked in
 * the list the page had, readable in the one just read. Its members were read
 * while it was locked, so every name in that list reads "Member" until they
 * are read again, whichever path read the list (the circle poll, a create or
 * a join, an invitation's re-read, the first load). A circle new to the list,
 * or gone from it, did not open here.
 */
export function circleOpenedAcross(
  before: { locked?: boolean } | undefined,
  after: { locked?: boolean } | undefined,
): boolean {
  return !!before?.locked && !!after && !after.locked;
}

/**
 * The circle a bell row may open. A row can be about a circle deleted since,
 * or one this person was removed from; opened, it would show the roster the
 * page last had with refused reads behind it. Only a circle in the current
 * list opens, under its listed id; else none.
 */
export function listedCircle(id: string | null | undefined, listed: readonly string[]): string | null {
  if (!id) return null;
  return listed.find((x) => sameId(x, id)) ?? null;
}
