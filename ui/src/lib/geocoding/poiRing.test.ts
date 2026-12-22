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
import { join } from 'path';
import { poiRingTileIds } from './poiRing';
import { decode, encode, neighbors } from './geohash';
import { readCode } from '../readCode.fixture';

/**
 * The area search's ring: the POI tiles of the cells within 10 km beyond the
 * 3×3, nearest first, at most 8. A manifest is stood in for by a resolver:
 * every point resolves to its precision-5 cell (a split metro), or to its
 * precision-4 cell (an unsplit one).
 */
const MARKET_ST = { lat: 37.7749, lng: -122.4194 };
const PARK_CELL = '9q8yu'; // Golden Gate Park's own OSM row, 4.9 km from Market St

const ring = (point: { lat: number; lng: number }, precision: number, over: Partial<Parameters<typeof poiRingTileIds>[2]> = {}) => {
  const centre = encode(point.lat, point.lng, precision);
  return poiRingTileIds(point, centre, {
    resolve: (lat, lng) => encode(lat, lng, precision),
    exclude: new Set([centre, ...neighbors(centre)]),
    hasPois: () => true,
    radiusKm: 10,
    max: 8,
    ...over,
  });
};
const km = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const R = 6371;
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

describe('poiRingTileIds', () => {
  it('in a split metro, the cells just past the 3×3, nearest first: Golden Gate Park\'s from Market Street', () => {
    const ids = ring(MARKET_ST, 5);
    expect(ids).toHaveLength(8);
    expect(ids).toContain(PARK_CELL);
    const centre = encode(MARKET_ST.lat, MARKET_ST.lng, 5);
    for (const id of ids) {
      expect(id === centre || neighbors(centre).includes(id), id).toBe(false);
    }
    // Nearest first, by each cell's centre as a stand-in for its nearest point.
    const dist = ids.map((id) => km(MARKET_ST, decode(id)));
    expect(dist[0]).toBeLessThan(dist[dist.length - 1]);
  });

  it('at most `max`, and never past the radius', () => {
    expect(ring(MARKET_ST, 5, { max: 3 })).toHaveLength(3);
    expect(ring(MARKET_ST, 5, { radiusKm: 4, max: 50 })).toEqual([]);
    const wide = ring(MARKET_ST, 5, { max: 500 });
    for (const id of wide) expect(km(MARKET_ST, decode(id)), id).toBeLessThan(10 + 4);
  });

  it('only cells with a POI tile', () => {
    expect(ring(MARKET_ST, 5, { hasPois: (id) => id === PARK_CELL })).toEqual([PARK_CELL]);
  });

  it('where cells are not split (~20×30 km), the 3×3 already reaches past 10 km: nothing is added', () => {
    expect(ring(MARKET_ST, 4)).toEqual([]);
  });

  it('a point the manifest does not cover adds nothing', () => {
    expect(ring(MARKET_ST, 5, { resolve: () => null })).toEqual([]);
  });
});

describe('the service\'s ring: its bounds (service.ts runs only in a browser)', () => {
  const src = readCode(join(__dirname, 'service.ts'));

  it('10 km, at most 8 tiles, on an 8 MB budget of its own', () => {
    expect(src).toContain('const POI_RING_KM = 10;');
    expect(src).toContain('const POI_RING_MAX_TILES = 8;');
    expect(src).toContain('const POI_RING_BYTE_BUDGET = 8 * 1024 * 1024;');
    const load = src.slice(src.indexOf('async ensurePoiTilesLoaded(tileIds: string[]): Promise<string[]> {'));
    expect(load.slice(0, load.indexOf('\n  }\n'))).toContain('const budget: ByteBudget = { remaining: POI_RING_BYTE_BUDGET, declined: [] };');
    expect(load.slice(0, load.indexOf('\n  }\n'))).toContain('this.ensurePoiTileLoaded(id, budget)');
  });

  it('beyond the centre and its eight neighbours as the service resolves them', () => {
    expect(src).toContain('exclude: new Set([centreTileId, ...this.getSurroundingTileIds(centreTileId)]),');
    expect(src).toMatch(/radiusKm: POI_RING_KM,\s*max: POI_RING_MAX_TILES,/);
  });
});
