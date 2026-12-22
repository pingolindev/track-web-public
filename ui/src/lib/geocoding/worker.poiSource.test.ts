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

import { describe, it, expect, beforeAll, vi } from 'vitest';
// The package's Node build, as townSearch.test.ts uses: the real SQLite the worker runs.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { GeocodingResult } from './types';

/**
 * A POI row carries its source, and of two copies of a place (the same name in
 * the same locality) OpenStreetMap's is kept. The enriched pois/ tiles hold
 * Overture rows with a landmark's name km from it, with the same city as the
 * landmark's own OSM row ("Golden Gate Park" at Geary & Franklin, San
 * Francisco). Keeping whichever tile is read first would keep the centre tile's
 * Overture copy from Market Street.
 */

// worker.ts assigns `self.onmessage` at module scope; stub `self` before importing.
vi.stubGlobal('self', { onmessage: null, postMessage: () => {} });

let worker: typeof import('./worker');
let sqlite3: Awaited<ReturnType<typeof sqlite3InitModule>>;

beforeAll(async () => {
  sqlite3 = await sqlite3InitModule();
  worker = await import('./worker');
});

/** A tile's pois table as the pipeline writes it now (with `source`), or as older tiles have it. */
const tile = (withSource: boolean) => {
  const db = worker.wrapDb(new (sqlite3 as any).oo1.DB());
  db.exec(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, city TEXT, state TEXT,
    country TEXT, lat REAL NOT NULL, lng REAL NOT NULL${withSource ? ', source TEXT' : ''})`);
  return db;
};

describe('the POI query names `source` only where the tile has it', () => {
  it('a tile published now has it; one built before the column existed does not, and is not failed by it', () => {
    expect(worker.poisHaveSource(tile(true))).toBe(true);
    expect(worker.poisHaveSource(tile(false))).toBe(false);
  });

  it('a database with no pois table at all: no', () => {
    const db = worker.wrapDb(new (sqlite3 as any).oo1.DB());
    expect(worker.poisHaveSource(db)).toBe(false);
  });

  it('the sources as the ranking reads them: a combined tile\'s own pois are OpenStreetMap\'s', () => {
    expect(worker.poiSource('osm')).toBe('osm');
    expect(worker.poiSource('openstreetmap')).toBe('osm');
    expect(worker.poiSource(' OSM ')).toBe('osm');
    expect(worker.poiSource('overture')).toBe('overture');
    for (const other of [null, undefined, '', 'foursquare', 42]) expect(worker.poiSource(other)).toBeUndefined();
  });
});

describe('of a place\'s copies, OpenStreetMap\'s is kept', () => {
  const poi = (source: GeocodingResult['source'], lat: number): GeocodingResult => ({
    text: 'Golden Gate Park, San Francisco, CA', lat, lng: -122.45, resultType: 'poi', confidence: 1.5,
    name: 'Golden Gate Park', city: 'San Francisco', state: 'CA', source,
  });
  const KEY = 'golden gate park|san francisco|ca|';
  const keep = (rows: GeocodingResult[], seen: Map<string, number>, r: GeocodingResult) => {
    const wins = worker.poiCopyWins(rows, seen, KEY, r.source);
    if (wins) worker.keepPoiRow(rows, seen, KEY, r);
    return wins;
  };

  it('Overture\'s copy read first is replaced by OpenStreetMap\'s, in place', () => {
    const rows: GeocodingResult[] = [];
    const seen = new Map<string, number>();
    expect(keep(rows, seen, poi('overture', 37.7856))).toBe(true);
    expect(keep(rows, seen, poi('osm', 37.7683))).toBe(true);
    expect(rows).toEqual([poi('osm', 37.7683)]);
  });

  it('OpenStreetMap\'s copy read first stays: a later Overture copy, or another OSM one, is dropped', () => {
    const rows: GeocodingResult[] = [];
    const seen = new Map<string, number>();
    keep(rows, seen, poi('osm', 37.7683));
    expect(keep(rows, seen, poi('overture', 37.7856))).toBe(false);
    expect(keep(rows, seen, poi('osm', 37.7690))).toBe(false);
    expect(rows).toEqual([poi('osm', 37.7683)]);
  });

  it('copies with no known source: the first one wins, as before', () => {
    const rows: GeocodingResult[] = [];
    const seen = new Map<string, number>();
    keep(rows, seen, poi(undefined, 1));
    expect(keep(rows, seen, poi(undefined, 2))).toBe(false);
    expect(keep(rows, seen, poi('overture', 3))).toBe(false);
    expect(rows.map((r) => r.lat)).toEqual([1]);
  });

  it('an address kept under the same key is never replaced by a POI', () => {
    const address: GeocodingResult = { text: 'Golden Gate Park', lat: 0, lng: 0, resultType: 'address', confidence: 1 };
    const rows: GeocodingResult[] = [address];
    const seen = new Map<string, number>([[KEY, 0]]);
    expect(keep(rows, seen, poi('osm', 37.7683))).toBe(false);
    expect(rows).toEqual([address]);
  });
});
