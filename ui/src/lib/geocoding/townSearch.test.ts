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

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
// The package's Node build, which vitest's node environment resolves: the real SQLite the worker
// runs, FTS5 included.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { byOrder, fold, language, matchExpression, Misspelling, searchTowns, TownOrder, type TownList, type TownSearchContext } from './townSearch';

// worker.ts assigns self.onmessage when it is loaded.
vi.stubGlobal('self', { onmessage: null, postMessage: () => {} });

const FILE = readFileSync(join(__dirname, 'town-search-vectors.json'));
type Row = [number, string, string, string, string, string, string, string, number, number, number];
interface Cases {
  fold: [string, string][];
  match: [string, boolean, string | null][];
  columns: string[];
  towns: Row[];
  searches: { typed: string; home: string | null; languages: string[]; typing: boolean; at: [number, number] | null; found: [number, number][]; nearly?: boolean }[];
}
const CASES = JSON.parse(FILE.toString('utf8')) as Cases;

let sqlite3: any;
let wrapDb: typeof import('./worker').wrapDb;
beforeAll(async () => {
  sqlite3 = await sqlite3InitModule();
  ({ wrapDb } = await import('./worker'));
});

/** A list as the build makes it, or as older builds made it (no names by language, or no tile ids). */
function list(rows: Row[], build: 'now' | 'untagged' | 'first' = 'now'): TownList {
  const raw = new sqlite3.oo1.DB();
  raw.exec(`CREATE TABLE cities (geoname_id INTEGER PRIMARY KEY, name TEXT NOT NULL, ascii_name TEXT NOT NULL,
      alt_names TEXT NOT NULL DEFAULT '', country_code TEXT NOT NULL, admin1 TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
      population INTEGER NOT NULL, ${build === 'now' ? "own_names TEXT NOT NULL DEFAULT '', lang_names TEXT NOT NULL DEFAULT ''," : ''}
      tile_id TEXT NOT NULL${build === 'first' ? '' : ", tile_ids TEXT NOT NULL DEFAULT '', has_shard INTEGER NOT NULL DEFAULT 0"})`);
  raw.exec(`CREATE VIRTUAL TABLE cities_fts USING fts5(name, ascii_name, alt_names, admin1, country_code,
      content='cities', content_rowid='geoname_id', tokenize='unicode61 remove_diacritics 2')`);
  for (const [id, name, ascii, alt, own, lang, cc, admin1, lat, lng, population] of rows) {
    raw.exec({
      sql: 'INSERT INTO cities (geoname_id, name, ascii_name, alt_names, country_code, admin1, lat, lng, population, tile_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      bind: [id, name, ascii, alt, cc, admin1, lat, lng, population, 'u281'],
    });
    if (build === 'now') raw.exec({ sql: 'UPDATE cities SET own_names = ?, lang_names = ? WHERE geoname_id = ?', bind: [own, lang, id] });
    if (build !== 'first') raw.exec({ sql: "UPDATE cities SET tile_ids = 'u281,u283', has_shard = 1 WHERE geoname_id = ?", bind: [id] });
  }
  raw.exec("INSERT INTO cities_fts(cities_fts) VALUES('rebuild')");
  return wrapDb(raw);
}

const BERLIN = { lat: 52.52, lng: 13.41 };
const NEW_YORK = { lat: 40.7128, lng: -74.006 };
const US: TownSearchContext = { home: 'US', at: NEW_YORK, languages: ['en-US'] };
const names = (lists: TownList[], typed: string, context: TownSearchContext, limit = 6) =>
  searchTowns(lists, typed, limit, context).map((c) => `${c.name}, ${c.countryCode}`);

describe('the cases shared with the phones', () => {
  it('are the same file', () => {
    // The same checksum is in mobile-sdk's town_search.rs.
    expect(createHash('sha256').update(FILE).digest('hex')).toBe('da1e2646039004e328c0c92fa8401d6ae9a4daefdb8c4f3e76fc71aa3927d3ec');
  });

  it.each(CASES.fold)('%j is spelled %j', (typed, spelled) => {
    expect(fold(typed)).toBe(spelled);
  });

  it.each(CASES.match)('%j, typing %j, looks for %s', (typed, typing, expression) => {
    expect(matchExpression(typed, typing)).toBe(expression);
  });

  it('every search finds the same towns in the same order', () => {
    const towns = list(CASES.towns);
    expect(CASES.searches.length).toBeGreaterThan(80);
    for (const s of CASES.searches) {
      const found = searchTowns([towns], s.typed, 6, {
        home: s.home, languages: s.languages, typing: s.typing, at: s.at && { lat: s.at[0], lng: s.at[1] },
      });
      expect([s.typed, s.home, found.map((c) => [c.matchRank, c.geonameId])]).toEqual([s.typed, s.home, s.found]);
      expect(found.map((c) => c.called)).toEqual(s.found.map(([rank]) => rank === 0));
    }
  });
});

describe('a town in the answer', () => {
  it('is whole', () => {
    expect(searchTowns([list(CASES.towns)], 'münchen', 1, { home: 'DE', at: BERLIN, languages: ['de'] })).toEqual([
      expect.objectContaining({
        geonameId: 2867714, name: 'Munich', asciiName: 'Munich', countryCode: 'DE', admin1: '02', tileId: 'u281', tileIds: ['u281', 'u283'],
        hasShard: true, matchRank: 0, called: true, population: 1505005, lat: expect.any(Number), lng: expect.any(Number),
      }),
    ]);
  });

  it('says where it stands: its size against its distance, and 1 at home', () => {
    const found = searchTowns([list(CASES.towns)], 'münchen', 6, { home: 'DE', at: BERLIN, languages: ['de'] });
    const munich = found[0];
    const rad = Math.PI / 180;
    const h = Math.sin(((munich.lat - BERLIN.lat) * rad) / 2) ** 2
      + Math.cos(BERLIN.lat * rad) * Math.cos(munich.lat * rad) * Math.sin(((munich.lng - BERLIN.lng) * rad) / 2) ** 2;
    const km = 2 * 6371 * Math.asin(Math.sqrt(h));
    const want = Math.log10(munich.population + 1) - Math.log10(1 + km) + 1;
    expect(munich.called).toBe(true);
    expect(munich.score).toBeCloseTo(want, 9);
    expect(found.length).toBeGreaterThan(1);
    for (let i = 1; i < found.length; i++) expect(found[i - 1].score!).toBeGreaterThanOrEqual(found[i].score!);
  });

  it('the page is as long as asked, and a longer one begins with the shorter', () => {
    const towns = [list(CASES.towns)];
    const twelve = names(towns, 'san', US, 12);
    expect(twelve).toHaveLength(12);
    expect(names(towns, 'san', US, 5)).toEqual(twelve.slice(0, 5));
    expect(names(towns, 'san', US, 0)).toEqual([]);
    expect(names(towns, '  ', US)).toEqual([]);
  });
});

describe('lists', () => {
  it('a town in two is one row, and the same rows in two change nothing', () => {
    const own = CASES.towns.filter((t) => t[6] === 'US');
    const both = [list(own), list(CASES.towns)];
    const one = [list(CASES.towns)];
    for (const typed of ['london', 'san', 'paris', 'springfield', 'new y', 'hickman ca', 'canton']) {
      const found = searchTowns(both, typed, 6, US);
      expect(new Set(found.map((c) => c.geonameId)).size).toBe(found.length);
      expect(names(both, typed, US)).toEqual(names(one, typed, US));
    }
  });

  /** A US browser has the list of the US and the world's. The first must not fill the page, or London, GB can't be reached. */
  it('the world is heard though the country has towns of the name', () => {
    const both = [list(CASES.towns.filter((t) => t[6] === 'US')), list(CASES.towns)];
    expect(names(both, 'London', US)[0]).toBe('London, GB');
    expect(names(both, 'London', US)).toContain('London, US');
    expect(names(both, 'London', US, 1)).toEqual(['London, GB']);
  });

  /** A copy in this browser answers until it is replaced behind the search. */
  it('one from before the names by language orders by the town\'s own name and finds by all', () => {
    const old = [list(CASES.towns, 'untagged')];
    const found = searchTowns(old, 'münchen', 6, US);
    expect([found[0].name, found[0].matchRank, found[0].called]).toEqual(['Munich', 2, false]);
    expect(searchTowns(old, 'łódź', 6, { home: 'PL' })[0]).toMatchObject({ name: 'Łódź', called: true });
  });

  it('one from before the tile ids still answers', () => {
    expect(searchTowns([list(CASES.towns, 'first')], 'modesto', 1, US)[0]).toMatchObject({ name: 'Modesto', tileIds: [], hasShard: false });
  });

  it('one that cannot be read does not keep the others from answering', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken: TownList = { prepare: () => { throw new Error('database disk image is malformed'); } };
    expect(names([broken, list(CASES.towns)], 'modesto', US)[0]).toBe('Modesto, US');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('no text is FTS5 syntax', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const towns = [list(CASES.towns)];
    for (const typed of ['"', '""', "'", '*', '(', 'AND', 'OR', 'NOT', 'NEAR(', 'name:paris', '{name}', '^paris', 'paris -tx', 'paris + tx', '-', '%', '_', '\\', 'a"b"c', '\u0301', 'NEAR/2', '\0']) {
      expect(() => searchTowns(towns, typed, 6, US)).not.toThrow();
    }
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('a misspelling', () => {
  it('waits for the lists still to come: one of them may have the town called it', () => {
    const towns = [list(CASES.towns)];
    const nearly = CASES.searches.filter((s) => s.nearly);
    expect(nearly.length).toBeGreaterThanOrEqual(8);
    for (const s of nearly) {
      const context: TownSearchContext = { home: s.home, languages: s.languages, typing: s.typing };
      expect(searchTowns(towns, s.typed, 6, context).length, s.typed).toBeGreaterThan(0);
      expect(searchTowns(towns, s.typed, 6, { ...context, nearly: false }), s.typed).toEqual([]);
    }
    // A town called it is found either way.
    expect(names(towns, 'hamburg', { ...US, nearly: false }, 1)).toEqual(['Hamburg, DE']);
  });
});

describe('a region', () => {
  const named = (regions: [string, string, string][]) => {
    const l = list(CASES.towns) as TownList & { exec(sql: string): unknown };
    l.exec('CREATE TABLE regions (country_code TEXT NOT NULL, admin1 TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (country_code, admin1)) WITHOUT ROWID');
    for (const [cc, code, name] of regions) l.exec(`INSERT INTO regions VALUES ('${cc}', '${code}', '${name}')`);
    return l;
  };
  const munich = (lists: TownList[]) => searchTowns(lists, 'münchen', 1, { home: 'DE', at: BERLIN, languages: ['de'] })[0].admin1Name;

  it('is named where a list names it: Munich is in Bavaria, not in "02"', () => {
    expect(munich([named([['DE', '02', 'Bavaria'], ['DE', '16', 'Berlin']])])).toBe('Bavaria');
  });
  it('is not where the list was made before the names', () => {
    expect(munich([list(CASES.towns)])).toBeUndefined();
  });
  it('is not by a region of the same code in another country', () => {
    expect(munich([named([['AT', '02', 'Carinthia']])])).toBeUndefined();
  });
  it('is named by the next list when the first has no names', () => {
    expect(munich([list(CASES.towns), named([['DE', '02', 'Bavaria']])])).toBe('Bavaria');
  });
  it('is named for a misspelling too', () => {
    const found = searchTowns([named([['DE', '02', 'Bavaria']])], 'munihc', 6, { home: 'DE', at: BERLIN, languages: ['de'], typing: false });
    expect(found.find((t) => t.geonameId === 2867714)?.admin1Name).toBe('Bavaria');
  });
});

/** Rows of a US list in which the other names of New Orleans hold "parish" and "parisa". */
describe('a name comes before a word inside another', () => {
  const row = (id: number, name: string, admin1: string, alt: string, population: number): Row => [id, name, name, alt, '', '', 'US', admin1, 35, -90, population];
  const us = () => [list([
    row(4335045, 'New Orleans', 'LA', 'orleans parish, big easy, parisa, nola, nawlins', 389617),
    row(4356783, 'Annapolis', 'MD', 'paris, annapolis city', 39474),
    row(4726440, 'Paris', 'TX', 'paris texas', 24782),
    row(4949298, 'North Reading', 'MA', 'north reading parish', 14101),
    row(4646742, 'Paris', 'TN', 'paris tennessee', 10150),
    row(4467657, 'Burlington', 'NC', 'burlington, berlington', 51510),
    row(5265838, 'New Berlin', 'WI', '', 39584),
    row(5089178, 'Berlin', 'NH', '', 10051),
    row(4517009, 'London', 'OH', '', 10060),
    row(5089484, 'Londonderry', 'NH', '', 26141),
    row(5128581, 'New York', 'NY', 'nyc, big apple', 8804190),
    row(5101798, 'Newark', 'NJ', '', 311549),
  ])];
  const found = (typed: string) => searchTowns(us(), typed, 6, {}).map((c) => `${c.name}, ${c.admin1}`);

  it('Paris before New Orleans, which holds "parish"', () => {
    // Annapolis has the name for another of its own, and ranks with those that start with it.
    expect(found('Paris')).toEqual(['Paris, TX', 'Paris, TN', 'Annapolis, MD', 'New Orleans, LA', 'North Reading, MA']);
  });
  it('Berlin before New Berlin, and Burlington, the biggest, last', () => {
    expect(found('Berlin')).toEqual(['Berlin, NH', 'New Berlin, WI', 'Burlington, NC']);
  });
  it('London before Londonderry', () => {
    expect(found('London')).toEqual(['London, OH', 'Londonderry, NH']);
  });
  it('New York before Newark', () => {
    expect(found('new york')).toEqual(['New York, NY']);
    expect(found('new')).toEqual(['New York, NY', 'New Orleans, LA', 'Newark, NJ', 'New Berlin, WI']);
  });
});

describe('the order', () => {
  const town = (over: Partial<Parameters<TownOrder['score']>[1]> = {}) => ({ countryCode: 'DE', population: 999, lat: 50, lng: 8, ...over });

  it('needs both numbers of a place to look from', () => {
    const score = (context: TownSearchContext, t = town()) => new TownOrder('x', context).score(0, t);
    expect(score({})).toBe(3);
    expect(score({ at: null })).toBe(3);
    expect(score({ at: { lat: NaN, lng: 8 } })).toBe(3);
    expect(score({ at: { lat: 50, lng: 8 } })).toBe(3);
    expect(score({ at: { lat: 51, lng: 8 } })).toBeLessThan(1);
    expect(score({ home: 'de' })).toBe(4);
    expect(score({ home: ' ' })).toBe(3);
    expect(score({}, town({ population: -5 }))).toBe(0);
  });

  it('languages are told by their first part', () => {
    expect(['de', 'de-CH', 'zh-Hant-TW', 'pt_BR', 'EN'].map(language)).toEqual(['de', 'de', 'zh', 'pt', 'en']);
    expect(['nb-NO', 'nn', 'no', 'iw', 'in_ID', ''].map(language)).toEqual(['no', 'no', 'no', 'he', 'id', '']);
  });

  it('is one order between identical searches', () => {
    const key = (score: number, population: number, geonameId: number) => ({ score, population, geonameId });
    const rows = [key(-1, 9, 9), key(1, 5, 2), key(1, 5, 1), key(1, 6, 3), key(2, 1, 4)];
    expect([...rows].sort(byOrder).map((r) => r.geonameId)).toEqual([4, 3, 1, 2, 9]);
  });

  it('a worse match costs: ten times, a thousand, a hundred thousand, ten million', () => {
    const order = new TownOrder('x', {});
    const at = (rank: number) => order.score(rank, town()) - order.score(0, town());
    expect([0, 1, 2, 3, 4].map(at)).toEqual([0, -1, -3, -5, -7]);
  });
});

describe('nearly a name', () => {
  it('a word with a digit has to be right: a number typed is never nearly another', () => {
    const slips = (typed: string, name: string) => new Misspelling(typed).slips(name);
    expect(slips('paris 51 vaugirard', 'Paris 15 Vaugirard')).toBeNull();
    expect(slips('sector 12', 'Sector 1')).toBeNull();
    expect(slips('11 downing street', '10 Downing Street')).toBeNull();
    expect(slips('5th of october city', '6th of October City')).toBeNull();
    expect(slips('paris 15 vaugirad', 'Paris 15 Vaugirard')).toBe(1);
    expect(slips('10 downing streat', '10 Downing Street')).toBe(1);
  });
});
