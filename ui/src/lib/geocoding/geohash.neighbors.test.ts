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
import { decode, decodeBounds, encode, neighbor, neighbors } from './geohash';

/**
 * The adjacency tables are easy to corrupt by a letter, and the result still
 * looks like a cell: with a wrong `s` for odd lengths, the south neighbour of
 * Market Street's cell (9q8yy) comes out 13 km away, and the search around a
 * point loads the wrong row of tiles. The odd lengths are a split metro's
 * precision-5 cells, the even ones the ordinary precision-4 cells.
 *
 * Checked against geometry: a cell's neighbour in a direction is the cell one
 * cell-size away from its centre.
 */
const step = (g: string, d: 'n' | 's' | 'e' | 'w') => {
  const b = decodeBounds(g);
  const { lat, lng } = decode(g);
  const dLat = b.maxLat - b.minLat;
  const dLng = b.maxLng - b.minLng;
  const to = {
    n: [lat + dLat, lng], s: [lat - dLat, lng], e: [lat, lng + dLng], w: [lat, lng - dLng],
  }[d];
  return to[0] > 90 || to[0] < -90 ? null : encode(to[0], ((to[1] + 540) % 360) - 180, g.length);
};

// A spread of places, away from the poles (a cell there has no neighbour past them).
const PLACES = [
  [37.7749, -122.4194], [40.7549, -73.984], [51.5072, -0.1276], [25.033, 121.5654], [-33.8688, 151.2093],
  [-23.5505, -46.6333], [64.1466, -21.9426], [1.3521, 103.8198], [0.0001, 0.0001], [-0.0001, -179.9999],
  [37.3229, -122.0322], [36.5712, -89.1862], [48.8566, 2.3522], [-54.8019, -68.303],
];

describe('geohash neighbours are the adjacent cells', () => {
  for (const precision of [1, 2, 3, 4, 5, 6, 7]) {
    it(`precision ${precision}: n, s, e, w, at every sample place`, () => {
      for (const [lat, lng] of PLACES) {
        const g = encode(lat, lng, precision);
        for (const d of ['n', 's', 'e', 'w'] as const) {
          const want = step(g, d);
          if (want !== null) expect(neighbor(g, d), `${g} ${d}`).toBe(want); // none past a pole
        }
      }
    });
  }

  it('Market Street\'s cell: its eight are the 3×3 around it', () => {
    expect(neighbors('9q8yy').sort()).toEqual(['9q8yt', '9q8yv', '9q8yw', '9q8yx', '9q8yz', '9q8zj', '9q8zn', '9q8zp']);
  });

  it('every neighbour is a real geohash of the same length', () => {
    for (const [lat, lng] of PLACES) {
      for (const precision of [4, 5]) {
        for (const n of neighbors(encode(lat, lng, precision))) {
          expect(n).toMatch(new RegExp(`^[0-9b-hjkmnp-z]{${precision}}$`));
        }
      }
    }
  });
});
