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
 * Whether the open circle's member list should say why it is empty: its roster
 * has been read (for this circle, not the last one) and shows nobody, not even
 * you, on a circle this browser can read. That is someone who just joined,
 * before another member's app confirms them; an empty list alone would read as
 * "nobody is here". A locked circle has its own words, and a roster still being
 * read says nothing yet.
 */
export function rosterWaiting(
  open: string | null,
  rosterReadFor: string | null,
  shown: number,
  circles: ReadonlyArray<{ id: string; locked?: boolean }>,
): boolean {
  if (!open || rosterReadFor !== open || shown > 0) return false;
  return circles.some((c) => c.id === open && !c.locked);
}
