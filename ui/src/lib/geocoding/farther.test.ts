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

import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FARTHER_BYTES, METERED_PART_BYTES, RINGS, fartherRings, nearestMetres } from './farther';
import { encode } from './geohash';

// The rule's answers, the same file here and in mobile-sdk crates/mobile-sdk/tests/data, pinned in
// both.
const VECTORS = readFileSync(join(__dirname, 'farther-vectors.json'), 'utf8');
const PINNED = 'f28e2afe6b7b60fb6687430f7b367e7f5e32a4a9491ebbfedf26231b6a8d7f8c';
const v = JSON.parse(VECTORS) as {
  constants: { rings: number[]; farther_bytes: number; metered_part_bytes: number };
  cases: { name: string; at: [number, number]; tiles: string[]; without_places: string[]; rings: string[][] }[];
};

describe('farther away', () => {
  it('reads the shared vectors', () => {
    expect(createHash('sha256').update(VECTORS).digest('hex')).toBe(PINNED);
    expect(v.constants).toEqual({ rings: [...RINGS], farther_bytes: FARTHER_BYTES, metered_part_bytes: METERED_PART_BYTES });
    expect(v.cases.length).toBeGreaterThanOrEqual(8);
  });

  for (const c of v.cases) {
    it(`gives the rule's rings: ${c.name}`, () => {
      const tiles = new Set(c.tiles);
      const without = new Set(c.without_places);
      expect(fartherRings(c.at, (t) => tiles.has(t), (t) => tiles.has(t) && !without.has(t))).toEqual(c.rings);
    });
  }

  it('measures a cell from its nearest point, across the antimeridian too', () => {
    expect(nearestMetres([37.64, -121.0], encode(37.64, -121.0, 4))).toBe(0);
    expect(nearestMetres([-16.8, 179.99], encode(-16.8, -179.9, 4))).toBeLessThan(20_000);
  });
});
