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

/**
 * A postcode searched for alone, placed from the loaded tiles (worker postcodeArea, the SDK's postcode_area): the
 * middle of the addresses that carry it, in the town most of them are in; written and typed compared without spaces,
 * dashes or capitals; its text is the postcode, and its postcode empty so the locality line does not repeat it.
 */

// worker.ts assigns `self.onmessage` at module scope; stub `self` before importing.
vi.stubGlobal('self', { onmessage: null, postMessage: () => {} });

let worker: typeof import('./worker');
let sqlite3: Awaited<ReturnType<typeof sqlite3InitModule>>;

beforeAll(async () => {
  sqlite3 = await sqlite3InitModule();
  worker = await import('./worker');
});

function tile(rows: [string, string, string, string, number, number][]) {
  const db = worker.wrapDb(new (sqlite3 as any).oo1.DB());
  db.exec(`CREATE TABLE addresses (id INTEGER PRIMARY KEY, text TEXT, city TEXT, state TEXT, postcode TEXT, country TEXT,
    lat REAL, lng REAL)`);
  for (const [city, state, postcode, country, lat, lng] of rows) {
    const stmt = db.prepare('INSERT INTO addresses (text, city, state, postcode, country, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?)');
    stmt.bind([`${lat}`, city, state, postcode, country, lat, lng]);
    stmt.step();
    stmt.free();
  }
  return db;
}

describe('a postcode alone', () => {
  it('is placed at the middle of its addresses, in the town most of them are in', () => {
    const sf = tile([
      ['San Francisco', 'CA', '94133', 'USA', 37.8, -122.41],
      ['San Francisco', 'CA', '94133', 'USA', 37.81, -122.4],
      ['Daly City', 'CA', '94133', 'USA', 37.7, -122.47],
      ['London', '', 'SW1A 2AA', 'GBR', 51.5, -0.13],
    ]);
    const dbs = new Map([['9q8zn', sf]]);
    const r = worker.postcodeArea('94133', ['9q8zn', 'absent'], dbs as never);
    expect(r && { ...r, lat: Math.round(r.lat * 1000) / 1000, lng: Math.round(r.lng * 1000) / 1000 }).toEqual({
      text: '94133', lat: 37.805, lng: -122.405, resultType: 'postcode', confidence: 1, name: '94133',
      city: 'San Francisco', state: 'CA', country: 'USA',
    });
    expect(worker.postcodeArea('sw1a-2aa', ['9q8zn'], dbs as never)?.text).toBe('SW1A 2AA');
    expect(worker.postcodeArea('10001', ['9q8zn'], dbs as never)).toBeNull();
    expect(worker.postcodeArea(' - ', ['9q8zn'], dbs as never)).toBeNull();
  });
});
