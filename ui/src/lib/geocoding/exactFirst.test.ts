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

import { describe, it, expect } from 'vitest';
import { exactFirst, isExactName, rowName } from './exactFirst';

/**
 * A row named exactly what was typed comes first, a town or a place; the rest
 * keep their order. Otherwise "Hamburg" over San Francisco lists eight
 * "Hamburger…" places and no Hamburg.
 */

type Row = { name?: string; text: string; tag: string };
const row = (tag: string, name: string | undefined, text: string): Row => ({ tag, name, text });

describe('exact names first', () => {
  const hamburgerMarys = row('mary', "Hamburger Mary's", "Hamburger Mary's, San Francisco, CA");
  const hamburgerHaven = row('haven', 'Hamburger Haven', 'Hamburger Haven, San Francisco, CA');
  const hamburgCity = row('hamburg', 'Hamburg', 'Hamburg, HH, DE');
  const hamburgNY = row('hamburg-ny', 'Hamburg', 'Hamburg, NY, US');

  it('"Hamburg": the towns named so first, in their own order; the places after, in theirs', () => {
    const out = exactFirst([hamburgerMarys, hamburgerHaven, hamburgCity, hamburgNY], 'Hamburg', rowName);
    expect(out.map((r) => r.tag)).toEqual(['hamburg', 'hamburg-ny', 'mary', 'haven']);
  });

  it('"Hamburger Mary\'s": that place first; a name that only starts the same is not exact', () => {
    const out = exactFirst([hamburgerHaven, hamburgCity, hamburgerMarys], "Hamburger Mary's", rowName);
    expect(out.map((r) => r.tag)).toEqual(['mary', 'haven', 'hamburg']);
    expect(isExactName('Hamburger', 'Hamburg')).toBe(false);
    expect(isExactName('Hamburg', 'Hamburger')).toBe(false);
  });

  it('compares as the search box does: case, spaces at the ends and between words', () => {
    expect(isExactName('Hamburg', '  HAMBURG ')).toBe(true);
    expect(isExactName('New  York', 'new york')).toBe(true);
    expect(isExactName(undefined, 'hamburg')).toBe(false);
    // Accents don't count: people type place names without them.
    expect(isExactName('Zürich', 'Zurich')).toBe(true);
    expect(isExactName('Berlín', 'Berlin')).toBe(true);
    expect(isExactName('Málaga', 'MALAGA')).toBe(true);
    expect(isExactName('', '   ')).toBe(false);
  });

  it('nothing exact: the order is untouched', () => {
    const rows = [hamburgerMarys, hamburgerHaven, hamburgCity];
    expect(exactFirst(rows, 'Ham', rowName)).toEqual(rows);
    expect(exactFirst(rows, '', rowName)).toEqual(rows);
  });

  it('an address is known by its text up to the first comma', () => {
    expect(rowName({ text: '637 Berlin Way, Patterson, CA, USA' })).toBe('637 Berlin Way');
    expect(rowName({ name: 'Hamburg', text: 'Hamburg, HH, DE' })).toBe('Hamburg');
  });
});
