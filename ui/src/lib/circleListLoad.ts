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
 * The page's first circle list, asked for while the keys import.
 *
 * Read only after the key import, the list would show the circles, and open
 * the first one, a round trip later. So the first read is in flight while the
 * keys import, and its answer is used only to show the circles and open the
 * first one: processed after the import, so names open with this load's keys,
 * and deciding nothing. Everything that acts on the list (the seal floor,
 * deliveries and requests for access, the rotation sweep, which circles
 * pending changes treat as gone, closing the open circle) runs from the read
 * asked for after the import, whose token is taken as it is issued; nothing is
 * written from the early answer.
 */
export interface EarlyCircleList<L> {
  /** After the key import: the early answer, if there is one, for `show` alone. */
  show(show: (list: L) => Promise<void> | void): Promise<void>;
}

/** Asks for the list at once when this is the page's first (`read` answers null on failure). */
export function earlyCircleList<L>(first: boolean, read: () => Promise<L | null>): EarlyCircleList<L> {
  const asked = first ? read() : null;
  return {
    async show(show) {
      const list = asked ? await asked : null;
      if (list) await show(list);
    },
  };
}
