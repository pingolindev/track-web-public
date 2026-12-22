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

import { beforeAll, describe, expect, it } from 'vitest';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {
  alternatives, correctionGroups, forms, ftsQuery, likeColumn, likeCondition, namesStreet, osaDistanceWithin, words,
  type Form, type VocabSource,
} from './tileSearch';

/**
 * The phones' reading of what was typed (mobile-sdk tile_search.rs), its tests ported case for case, against the real
 * SQLite the worker runs.
 */

let sqlite3: any;
beforeAll(async () => {
  sqlite3 = await sqlite3InitModule();
});

/** A database as the corrections and these tests read it. */
function open(sql: string): VocabSource & { all(sql: string, binds?: unknown[]): unknown[][] } {
  const raw = new sqlite3.oo1.DB();
  raw.exec(sql);
  return {
    exec: (q: string) => raw.exec(q),
    prepare: (q: string) => {
      const st = raw.prepare(q);
      return { bind: (b: unknown[]) => st.bind(b), step: () => st.step(), value: (c: number) => st.get(c), free: () => st.finalize() };
    },
    all: (q: string, binds: unknown[] = []) => raw.exec({ sql: q, bind: binds, rowMode: 'array', returnValue: 'resultRows' }),
  };
}

const kinds = (q: string) => words(q).tokens.map((t) => [t.text, t.kind]);

describe('what was typed is read as words', () => {
  it('numbers, ordinals, letters and words; full stops and apostrophes go', () => {
    expect(kinds('1315 10TH ST., Sacramento')).toEqual([['1315', 'number'], ['10th', 'ordinal'], ['st', 'word'], ['sacramento', 'word']]);
    expect(kinds("Pink's  hot-dogs")).toEqual([['pinks', 'word'], ['hot-dogs', 'word']]);
    expect(kinds('854 I St')).toEqual([['854', 'number'], ['i', 'letter'], ['st', 'word']]);
  });

  it('five digits after the first word are a postcode', () => {
    const a = words('starbucks 95354');
    expect([a.tokens.length, a.postcode]).toEqual([1, '95354']);
    expect(words('1315 10th st sacramento 95814').postcode).toBe('95814');
    expect(words('20000 east colfax').postcode).toBeNull();
    expect(words('1315 10th st').postcode).toBeNull();
  });

  it('a word stands for its other forms', () => {
    const f = (q: string): Form[] => forms(words(q).tokens[0]);
    expect(f('n')).toEqual([{ whole: 'n' }, { prefix: 'north' }]);
    expect(f('north')).toEqual([{ prefix: 'north' }, { whole: 'n' }]);
    expect(f('southwest')).toEqual([{ prefix: 'southwest' }, { whole: 'sw' }]);
    expect(f('sw')).toEqual([{ prefix: 'sw' }, { prefix: 'southwest' }]);
    expect(f('pkwy')).toEqual([{ prefix: 'pkwy' }, { prefix: 'parkway' }]);
    expect(f('tenth')).toEqual([{ prefix: 'tenth' }, { whole: '10th' }]);
    expect(f('10th')).toEqual([{ whole: '10th' }, { prefix: 'tenth' }]);
    expect(f('121')).toEqual([{ whole: '121' }]);
    expect(f('i')).toEqual([{ whole: 'i' }]);
    expect(f('friedrichstrasse')).toContainEqual({ prefix: 'friedrichstraße' });
    expect(f('pinks')).toContainEqual({ whole: 'pink s' });
  });
});

const TILE = `CREATE TABLE addresses (id INTEGER PRIMARY KEY, text TEXT);
  CREATE VIRTUAL TABLE addresses_fts USING fts5(text, content='addresses', content_rowid='id');
  INSERT INTO addresses (text) VALUES
    ('121 North LaSalle Street'), ('1212 North LaSalle Drive'), ('200 East Colfax Avenue'),
    ('20000 East Colfax Avenue'), ('1221 SW 4th Avenue'), ('43 Friedrichstraße'), ('1315 10th Street'),
    ('854 I Street'), ('854 Irving Street'), ('715 North La Brea Avenue'), ('1600 Amphitheatre Parkway');
  INSERT INTO addresses_fts(addresses_fts) VALUES('rebuild');`;

const FTS = 'SELECT text FROM addresses WHERE id IN (SELECT rowid FROM addresses_fts WHERE addresses_fts MATCH ?) ORDER BY id';

describe('the ways an address is written find it', () => {
  it('searches that once missed: each finds its place, the same by either query', () => {
    const c = open(TILE);
    const fts = (q: string) => c.all(FTS, [ftsQuery('text', words(q).tokens)]).map((r) => r[0]);
    const like = (q: string) => {
      const { where, binds } = likeCondition(likeColumn('text'), words(q).tokens, [], false);
      return c.all(`SELECT text FROM addresses WHERE ${where} ORDER BY id`, binds).map((r) => r[0]);
    };
    for (const [q, want] of [
      ['121 n lasalle st', ['121 North LaSalle Street']],
      ['121 north lasalle street', ['121 North LaSalle Street']],
      ['200 e colfax ave', ['200 East Colfax Avenue']],
      ['1221 southwest 4th avenue', ['1221 SW 4th Avenue']],
      ['friedrichstrasse 43', ['43 Friedrichstraße']],
      ['1315 10TH ST.', ['1315 10th Street']],
      ['1315 tenth street', ['1315 10th Street']],
      ['854 i st', ['854 I Street']],
      ['1600 amphitheatre pkwy', ['1600 Amphitheatre Parkway']],
      ['1600 amphitheatre pk', ['1600 Amphitheatre Parkway']],
    ] as const) {
      expect(fts(q), `full-text: ${q}`).toEqual(want);
      expect(like(q), `LIKE: ${q}`).toEqual(want);
    }
  });
});

describe('a word a typo away', () => {
  it('is found in the index; known words are left alone', () => {
    const c = open(TILE);
    const w = words('200 e colefax ave');
    const more = alternatives(correctionGroups([c], 'addresses_fts', w.tokens), false);
    expect(more).toEqual([[], [], ['colfax'], []]);
    expect(c.all(FTS, [ftsQuery('text', w.tokens, more)]).map((r) => r[0])).toEqual(['200 East Colfax Avenue']);
    expect(alternatives(correctionGroups([c], 'addresses_fts', words('1600 amphitheater parkway').tokens), false)[1]).toEqual(['amphitheatre']);
    expect(alternatives(correctionGroups([c], 'addresses_fts', words('121 north lasalle street').tokens), false).every((m) => m.length === 0)).toBe(true);
  });

  it('a typo of a word every address uses is read as it, with its other forms', () => {
    const c = open(TILE + `INSERT INTO addresses (text) VALUES ('77 Stret Lane'), ('600 4th Avenue');
      INSERT INTO addresses_fts(addresses_fts) VALUES('rebuild');`);
    const found = (q: string) => {
      const w = words(q);
      const more = alternatives(correctionGroups([c], 'addresses_fts', w.tokens), false);
      return { more, rows: c.all(FTS, [ftsQuery('text', w.tokens, more)]).map((r) => r[0]) };
    };
    let r = found('1315 10th stret');
    expect(r.more[2]).toEqual(['street', 'st']);
    expect(r.rows).toEqual(['1315 10th Street']);
    r = found('600 forth ave');
    expect(r.more[1]).toEqual(['fourth', '4th']);
    expect(r.rows).toEqual(['600 4th Avenue']);
    r = found('121 nrth lasalle');
    expect(r.more[1]).toEqual(['north', 'n']);
    expect(r.rows).toEqual(['121 North LaSalle Street']);
    // With no index to ask, the words every address uses still; not from four letters.
    expect(alternatives(correctionGroups([], 'addresses_fts', words('1315 10th stret').tokens), false)[2]).toEqual(['street', 'st']);
    expect(alternatives(correctionGroups([], 'addresses_fts', words('12 lake st').tokens), false)).toEqual([[], [], []]);
    expect(alternatives(correctionGroups([], 'addresses_fts', words('12 stre').tokens), false)[1]).toEqual([]);
  });

  it('a word with a digit in it is never read as another, nor a word as one with a digit: "221c" is not 221B', () => {
    const c = open(`CREATE TABLE addresses (id INTEGER PRIMARY KEY, text TEXT);
      CREATE VIRTUAL TABLE addresses_fts USING fts5(text, content='addresses', content_rowid='id');
      INSERT INTO addresses (text) VALUES ('221B Baker Street'), ('12 B0co Road'), ('14 Bacon Street');
      INSERT INTO addresses_fts(addresses_fts) VALUES('rebuild');`);
    const more = (q: string) => alternatives(correctionGroups([c], 'addresses_fts', words(q).tokens), false);
    expect(more('221c baker street')).toEqual([[], [], []]);
    expect(more('221 baker stre3t')[2]).toEqual([]);
    expect(more('12 boco road')[1]).toEqual([]);
    expect(more('14 bacno street')[1]).toEqual(['bacon']);
  });

  it('the likeliest reading comes first: the nearest, then the word in most rows', () => {
    const c = open(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, category TEXT, city TEXT);
      CREATE VIRTUAL TABLE pois_fts USING fts5(name, category, city, content='pois', content_rowid='id');
      INSERT INTO pois (name) VALUES ('Costco'), ('Costco Gasoline'), ('T-Mobile at Costco'), ('Coco Moka Cafe'), ('Cosmo Salon');
      INSERT INTO pois_fts(pois_fts) VALUES('rebuild');`);
    const groups = correctionGroups([c], 'pois_fts', words('cosco').tokens);
    expect(groups).toEqual([[['costco'], ['coco'], ['cosmo']]]);
    expect(alternatives(groups, true)).toEqual([['costco']]);
    expect(alternatives(groups, false)).toEqual([['costco', 'coco', 'cosmo']]);
    expect(alternatives(correctionGroups([c], 'pois_fts', words('600 forth').tokens), true)).toEqual([[], ['fourth', '4th']]);
    expect(correctionGroups([], 'pois_fts', words('12 northwst').tokens)[1]).toEqual([['northwest', 'nw'], ['northeast', 'ne']]);
  });

  it('a transposition is one edit', () => {
    expect(osaDistanceWithin('modseto', 'modesto', 1)).toBe(1);
    expect(osaDistanceWithin('starbcks', 'starbucks', 1)).toBe(1);
    expect(osaDistanceWithin('mart', 'cart', 0)).toBeNull();
  });
});

describe('a row is on the street its line names', () => {
  it('in any of its forms, accents aside', () => {
    const on = (line: string, q: string) => namesStreet(line, words(q).tokens);
    expect(on('103 Avenue Des Champs Elysées', 'champs elysees')).toBe(true);
    expect(on('1 Avenue des Champs-Élysées', 'champs elysees')).toBe(true);
    expect(on('86 Boulevard de Sébastopol', 'champs elysees')).toBe(false);
    expect(on('1000 10th Street', '10th st')).toBe(true);
    expect(on('1000 10th Street', 'tenth street')).toBe(true);
    expect(on('1000 I Street', '10th st')).toBe(false);
    expect(on('43 Friedrichstraße', 'friedrichstrasse')).toBe(true);
    expect(on('12 Stockton Boulevard', 'stock market')).toBe(false);
    expect(on('12 Main Street', '')).toBe(false);
  });
});
