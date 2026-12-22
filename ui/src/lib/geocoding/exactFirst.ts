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

import { fold } from './townSearch';

/**
 * A row whose whole name is what was typed comes first, a town or a place
 * ("Hamburg" → Hamburg the city, "Hamburger Mary's" → that place), then the
 * rows that only contain or start with it. Otherwise "Hamburg" over San
 * Francisco lists eight "Hamburger…" places and no Hamburg.
 *
 * Stable: within each group the order stays as ranked before (nearness, size).
 * Names compare in the town search's one spelling: no capitals, accents,
 * apostrophes or hyphens. "Zurich" is Zürich, and "Berlin" keeps Berlín, El
 * Salvador, among the Berlins.
 */
export function isExactName(name: string | undefined, query: string): boolean {
  const key = fold(query);
  return key.length > 0 && fold(name ?? '') === key;
}

export function exactFirst<T>(rows: readonly T[], query: string, nameOf: (row: T) => string | undefined): T[] {
  const exact: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (isExactName(nameOf(row), query) ? exact : rest).push(row);
  return [...exact, ...rest];
}

/** The name a result row is known by: a place's or town's own name, else its text up to the first comma. */
export const rowName = (row: { name?: string; text: string }): string => row.name ?? row.text.split(',')[0];
