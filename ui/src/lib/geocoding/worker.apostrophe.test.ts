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

import { describe, it, expect, beforeAll } from 'vitest';
// The package's Node build, as worker.poiSource.test.ts uses: the real SQLite the worker runs.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { ftsQuery, words } from './tileSearch';

/**
 * Names with an apostrophe. The tiles' FTS5 indexes split "Mary's" into the
 * tokens `mary` and `s`, so a query with its apostrophes stripped (`"marys"*`)
 * matches nothing: over San Francisco, "Hamburger Mary's" would then take
 * "Marys" as a town and find "Hamburger Inn Diner" in Ohio. And "togos" has to
 * find "Togo's".
 *
 * Against the schema the published tiles carry (read from pois/9q8yy:
 * `pois_fts USING fts5(name, category, city, content='pois',
 * content_rowid='id')`, the default tokenizer), with rows named as in that tile.
 */

let db: { exec: (sql: string, opts?: unknown) => unknown; selectValues: (sql: string, bind?: unknown[]) => unknown[] };

const NAMES = [
  "Hamburger Mary's",
  'Hamburger Haven',
  "Togo's Sandwiches",
  "TOGO'S Sandwiches",
  "St. Mary's Square",
  'Rosa Parks Elementary School',
  'Park Street Market',
  "O'Brien's Pub",
];

beforeAll(async () => {
  const sqlite3 = await sqlite3InitModule();
  const raw = new (sqlite3 as any).oo1.DB();
  raw.exec(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, city TEXT, state TEXT,
    country TEXT, lat REAL NOT NULL, lng REAL NOT NULL, source TEXT, housenumber TEXT, street TEXT, postcode TEXT)`);
  raw.exec(`CREATE VIRTUAL TABLE pois_fts USING fts5(name, category, city, content='pois', content_rowid='id')`);
  NAMES.forEach((name, i) => {
    raw.exec({ sql: 'INSERT INTO pois (id, name, city, lat, lng) VALUES (?, ?, ?, 37.77, -122.42)', bind: [i + 1, name, 'San Francisco'] });
  });
  raw.exec(`INSERT INTO pois_fts(pois_fts) VALUES ('rebuild')`);
  db = raw;
});

const found = (typed: string): string[] => {
  const match = ftsQuery('name', words(typed).tokens);
  return db.selectValues('SELECT p.name FROM pois_fts f JOIN pois p ON p.id = f.rowid WHERE pois_fts MATCH ? ORDER BY p.id', [match]) as string[];
};

describe('a place\'s own name with an apostrophe', () => {
  it('typed with it: found, straight or curly', () => {
    expect(found("Hamburger Mary's")).toEqual(["Hamburger Mary's"]);
    expect(found('Hamburger Mary’s')).toEqual(["Hamburger Mary's"]);
    expect(found("togo's")).toEqual(["Togo's Sandwiches", "TOGO'S Sandwiches"]);
    expect(found("o'brien")).toEqual(["O'Brien's Pub"]);
  });

  it('typed without it: found too, as LIKE used to', () => {
    expect(found('Hamburger Marys')).toEqual(["Hamburger Mary's"]);
    expect(found('togos')).toEqual(["Togo's Sandwiches", "TOGO'S Sandwiches"]);
    expect(found('st marys')).toEqual(["St. Mary's Square"]);
  });

  it('the split form is a whole "s": "parks" finds Rosa Parks, not Park Street; plain words as before', () => {
    expect(found('parks')).toEqual(['Rosa Parks Elementary School']);
    expect(found('Hamburger')).toEqual(["Hamburger Mary's", 'Hamburger Haven']);
    expect(found('Hamburger Mary')).toEqual(["Hamburger Mary's"]);
  });

  it('the word is read without it, and kept as typed for the full-text index', () => {
    const [t] = words("Togo's").tokens;
    expect(t.text).toBe('togos');
    expect(t.typed).toBe("togo's");
    // A curly apostrophe (a phone keyboard's) is the same apostrophe.
    const [curly] = words('Togo’s').tokens;
    expect(curly.text).toBe('togos');
    expect(curly.typed).toBe("togo's");
    expect(words('togos').tokens[0].typed).toBeUndefined();
  });
});
