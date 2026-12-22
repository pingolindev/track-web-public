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
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { GeocodingResult, GeocodingWorkerRequest } from './types';

/**
 * The worker's forward search reads what was typed as the phones do (mobile-sdk `search_tiles`, tile_search.rs): the
 * forms an address is written in, the whole house number, a postcode, a typo, the street the words name. The SDK's flow
 * tests, case for case, against tiles of the published layout.
 */
vi.mock('@sqlite.org/sqlite-wasm', async (original) => {
  const { default: init } = await original<typeof import('@sqlite.org/sqlite-wasm')>();
  return { default: () => init() };
});
const sent: { type: string; requestId?: string; results?: GeocodingResult[] }[] = [];
const page = { onmessage: null as null | ((e: { data: GeocodingWorkerRequest }) => void), postMessage: (m: (typeof sent)[number]) => { sent.push(m); } };
vi.stubGlobal('self', page);

let asked = 0;
async function ask(message: GeocodingWorkerRequest) {
  const requestId = `r${++asked}`;
  page.onmessage!({ data: { ...message, requestId } });
  await vi.waitFor(() => expect(sent.some((m) => m.requestId === requestId)).toBe(true));
  return sent.find((m) => m.requestId === requestId)!;
}

type Address = [text: string, lat: number, lng: number, city: string, postcode: string];
type Place = Address;

let sqlite3: any;
beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  sqlite3 = await sqlite3InitModule();
  await import('./worker');
  await ask({ type: 'initAbsurdSql' });
});

/** A tile as the pipeline publishes it: addresses, places, their full-text indexes and the addresses' R-tree. */
function tileBytes(addresses: Address[], places: Place[]): ArrayBuffer {
  const raw = new sqlite3.oo1.DB();
  raw.exec(`CREATE TABLE addresses (id INTEGER PRIMARY KEY, text TEXT NOT NULL, house_number TEXT, street TEXT, city TEXT,
      state TEXT, postcode TEXT, country TEXT, lat REAL NOT NULL, lng REAL NOT NULL, source TEXT NOT NULL, confidence REAL);
    CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, city TEXT, state TEXT, country TEXT,
      lat REAL NOT NULL, lng REAL NOT NULL, source TEXT, housenumber TEXT, street TEXT, postcode TEXT);`);
  for (const [text, lat, lng, city, postcode] of addresses) {
    raw.exec({ sql: "INSERT INTO addresses (text, city, postcode, lat, lng, source) VALUES (?, ?, ?, ?, ?, 'oa')", bind: [text, city, postcode, lat, lng] });
  }
  for (const [name, lat, lng, city, postcode] of places) {
    raw.exec({ sql: 'INSERT INTO pois (name, city, postcode, lat, lng) VALUES (?, ?, ?, ?, ?)', bind: [name, city, postcode, lat, lng] });
  }
  raw.exec(`CREATE VIRTUAL TABLE addresses_fts USING fts5(text, street, city, content='addresses', content_rowid='id');
    INSERT INTO addresses_fts(addresses_fts) VALUES('rebuild');
    CREATE VIRTUAL TABLE pois_fts USING fts5(name, category, city, content='pois', content_rowid='id');
    INSERT INTO pois_fts(pois_fts) VALUES('rebuild');
    CREATE VIRTUAL TABLE addresses_geo USING rtree(id, min_lat, max_lat, min_lng, max_lng);
    INSERT INTO addresses_geo SELECT id, lat, lat, lng, lng FROM addresses;`);
  const bytes: Uint8Array = sqlite3.capi.sqlite3_js_db_export(raw);
  raw.close();
  return bytes.slice().buffer as ArrayBuffer;
}

const write = (tileId: string, addresses: Address[], places: Place[]) =>
  ask({ type: 'writeTile', tileId, data: tileBytes(addresses, places) });

const search = async (query: string, limit: number, tileIds: string[], focus?: { lat: number; lng: number }) =>
  ((await ask({ type: 'forwardTile', query, limit, tileIds, focus })).results ?? []);

const texts = (rows: GeocodingResult[]) => rows.map((r) => r.text);

const ADDRESSES: Address[] = [
  ['121 North LaSalle Street', 41.8839, -87.6322, 'Chicago', '60602'],
  ['1212 North LaSalle Drive', 41.9035, -87.633, 'Chicago', '60610'],
  ['200 East Colfax Avenue', 39.7392, -104.9849, 'Denver', '80203'],
  ['20000 East Colfax Avenue', 39.74, -104.75, 'Aurora', '80011'],
  ['1221 SW 4th Avenue', 45.5149, -122.6791, 'Portland', '97204'],
  ['43 Friedrichstraße', 52.5072, 13.3907, 'Berlin', '10117'],
  ['1315 10th Street', 38.5767, -121.4936, 'Sacramento', '95814'],
  // The same line in another town, nearer the focus: the postcode says which.
  ['1315 10th Street', 37.64, -121.0, 'Modesto', '95354'],
  ['1 Market Street', 37.7936, -122.3941, 'San Francisco', '94105'],
  ['1150 Market Street', 37.779, -122.414, 'San Francisco', '94102'],
  // A typo in the data, as Sacramento's addresses have.
  ['77 Stret Lane', 38.58, -121.49, 'Sacramento', '95814'],
  ['600 4th Avenue', 47.6036, -122.3301, 'Seattle', '98104'],
];
const PLACES: Place[] = [
  ['Street Food Market 1 Llc', 37.78, -122.41, 'San Francisco', '94103'],
  ['Starbucks', 37.66, -120.99, 'Modesto', '95354'],
  ['Starbucks', 38.58, -121.49, 'Sacramento', '95814'],
  ["Pink's Hot Dogs", 34.0838, -118.3445, 'Los Angeles', '90046'],
];

describe('what was typed finds the row it means', () => {
  it('the forms an address is written in, the whole house number, a postcode and a typo', async () => {
    await write('9q9y', ADDRESSES, PLACES);
    const modesto = { lat: 37.66, lng: -120.99 };
    for (const [q, want] of [
      ['121 n lasalle st', '121 North LaSalle Street'],
      ['121 north lasalle street', '121 North LaSalle Street'],
      ['121 lasalle', '121 North LaSalle Street'],
      ['200 e colfax ave', '200 East Colfax Avenue'],
      ['1221 southwest 4th avenue', '1221 SW 4th Avenue'],
      ['friedrichstrasse 43', '43 Friedrichstraße'],
      ['1315 10TH ST.', '1315 10th Street'],
      ['1315 tenth street', '1315 10th Street'],
      ['1 market st', '1 Market Street'],
      ['pinks', "Pink's Hot Dogs, Los Angeles"],
      ['200 e colefax ave', '200 East Colfax Avenue'],
      ['1315 10th stret', '1315 10th Street'],
      ['600 forth ave', '600 4th Avenue'],
    ] as const) {
      expect(texts(await search(q, 10, ['9q9y'], modesto))[0], q).toBe(want);
    }
    expect(await search('1600 pensylvania', 10, ['9q9y'], modesto)).toEqual([]);
    for (const [q, not] of [['121 lasalle', '1212 '], ['200 e colfax ave', '20000 ']] as const) {
      expect(texts(await search(q, 10, ['9q9y'], modesto)).every((t) => !t.startsWith(not)), `a house number is whole: ${q}`).toBe(true);
    }
    expect(texts(await search('starbucks 95354', 10, ['9q9y'], modesto))).toEqual(['Starbucks, Modesto']);
    expect(texts(await search('starbuks', 10, ['9q9y'], modesto))[0]).toBe('Starbucks, Modesto');
    // The postcode, not the focus, says where: from Sacramento, at one row a tile.
    expect(texts(await search('starbucks 95354', 1, ['9q9y'], { lat: 38.58, lng: -121.49 }))).toEqual(['Starbucks, Modesto']);
    expect((await search('1315 10th st 95814', 1, ['9q9y'], modesto)).map((r) => [r.text, r.city])).toEqual([['1315 10th Street', 'Sacramento']]);
  });

  it('words that name a street mean the street: its places and addresses come before a place named after it', async () => {
    await write('u09w', [['103 Avenue des Champs-Élysées', 48.8711, 2.3007, 'Paris', '75008']], [['Champs-Élysées - Bassano', 48.8712, 2.3008, 'Paris', '75008']]);
    await write('u09t', [['86 Boulevard de Sébastopol', 48.8651, 2.3517, 'Paris', '75003']], [['Clinique des Champs Elysées', 48.865, 2.3516, 'Paris', '75003']]);
    await write('9qce', [
      ['1000 10th Street', 38.579, -121.495, 'Sacramento', '95814'],
      ['1000 I Street', 38.5801, -121.4931, 'Sacramento', '95814'],
    ], [['10th Street Entrance', 38.58, -121.493, 'Sacramento', '95814']]);
    const tiles = ['u09w', 'u09t', '9qce'];
    const paris = { lat: 48.8566, lng: 2.3522 };
    const rows = await search('champs elysees', 10, tiles, paris);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.slice(0, 2).every((r) => r.text.includes('Champs-Élysées')), JSON.stringify(texts(rows))).toBe(true);
    expect(texts(await search('10th st', 10, tiles, { lat: 38.5816, lng: -121.4944 }))[0]).toBe('1000 10th Street');
    expect(texts(await search('clinique', 10, tiles, paris))[0]).toBe('Clinique des Champs Elysées, Paris');
  });

  it('a typo is read as its likeliest word alone: "cosco" finds the Costcos, not also a café called Coco', async () => {
    await write('9qcf', [], [
      ['Costco', 38.595, -121.43, 'Sacramento', '95815'],
      ['Costco Gasoline', 38.5955, -121.4305, 'Sacramento', '95815'],
      ['Coco Moka Cafe', 38.5805, -121.502, 'Sacramento', '95814'],
      ['Cosmo Salon', 38.581, -121.495, 'Sacramento', '95814'],
    ]);
    const sacramento = { lat: 38.5816, lng: -121.4944 };
    expect(texts(await search('cosco', 10, ['9qcf'], sacramento)).sort()).toEqual(['Costco Gasoline, Sacramento', 'Costco, Sacramento']);
    // When the likeliest finds nothing with the other words, the others.
    expect(texts(await search('cosco moka', 10, ['9qcf'], sacramento))).toEqual(['Coco Moka Cafe, Sacramento']);
  });

  it('a search in a town\'s cells reads only them: a typo is corrected there although a tile elsewhere holds the word as typed', async () => {
    await write('dr5r', [], [['Starbuks Coffee', 40.75, -73.98, 'New York', '10001']]);
    await write('9q9z', [], [['Starbucks', 37.66, -120.99, 'Modesto', '95354']]);
    expect(texts(await search('starbuks', 10, ['dr5r', '9q9z']))).toEqual(['Starbuks Coffee, New York']);
    expect(texts(await search('starbuks', 10, ['9q9z']))).toEqual(['Starbucks, Modesto']);
  });

  it('"1 market street" from San Francisco\'s centre is 1 Market Street, not 1500 or 1540 Market Street nearer by', async () => {
    await write('9q8y', [
      ['1500 Market Street', 37.7752, -122.4189, 'San Francisco', '94102'],
      ['1540 Market Street', 37.7745, -122.4201, 'San Francisco', '94102'],
      ['1 Market Street', 37.7936, -122.3941, 'San Francisco', '94105'],
    ], []);
    const rows = await search('1 market street', 10, ['9q8y'], { lat: 37.7793, lng: -122.4193 });
    expect(texts(rows)).toEqual(['1 Market Street']);
  });

  it('each tile\'s rows nearest the focus come first, so its limit keeps them', async () => {
    const far: Place[] = Array.from({ length: 12 }, (_, i) => [`Peet's Coffee`, 34 + i * 0.1, -118, `Town ${i}`, '90000']);
    await write('9q9w', [], [...far, ["Peet's Coffee", 37.66, -120.99, 'Modesto', '95354']]);
    const rows = await search('peets coffee', 5, ['9q9w'], { lat: 37.66, lng: -120.99 });
    expect(rows[0]?.city).toBe('Modesto');
  });

  it('a number typed is never nearly another: "1311 union street" is not the place called 1901 Union Street', async () => {
    await write('9q8z', [], [
      ['1901 Union Street', 37.7981, -122.4307, 'San Francisco', ''],
      ['Pier 39', 37.8087, -122.4098, 'San Francisco', ''],
    ]);
    expect(texts(await search('1311 union street', 10, ['9q8z']))).toEqual([]);
    expect(texts(await search('pier 93', 10, ['9q8z']))).toEqual([]);
    expect(texts(await search('1901 unoin street', 10, ['9q8z']))).toEqual(['1901 Union Street, San Francisco']);
    expect(texts(await search('pier39', 10, ['9q8z']))).toEqual(['Pier 39, San Francisco']);
  });

  it('a name a typo away as a whole, when no word of it matched', async () => {
    await write('9q9x', [], [['Starbucks Coffee', 37.5, -121.0, 'Turlock', '95380']]);
    const rows = await search('starbuckscoffee', 10, ['9q9x']);
    expect(texts(rows)).toEqual(['Starbucks Coffee, Turlock']);
    expect(rows[0].confidence).toBe(0.4);
  });
});

describe('places and their sources', () => {
  /** A places tile of the enriched family: with `source`, or one built before the column existed. */
  function placesBytes(rows: Array<[name: string, lat: number, lng: number, city: string, source: string | null]>, withSource = true): ArrayBuffer {
    const raw = new sqlite3.oo1.DB();
    raw.exec(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, city TEXT, state TEXT, country TEXT,
      lat REAL NOT NULL, lng REAL NOT NULL${withSource ? ', source TEXT' : ''});`);
    for (const [name, lat, lng, city, source] of rows) {
      raw.exec(withSource
        ? { sql: 'INSERT INTO pois (name, city, state, lat, lng, source) VALUES (?, ?, ?, ?, ?, ?)', bind: [name, city, 'CA', lat, lng, source] }
        : { sql: 'INSERT INTO pois (name, city, state, lat, lng) VALUES (?, ?, ?, ?, ?)', bind: [name, city, 'CA', lat, lng] });
    }
    raw.exec(`CREATE VIRTUAL TABLE pois_fts USING fts5(name, category, city, content='pois', content_rowid='id');
      INSERT INTO pois_fts(pois_fts) VALUES('rebuild');`);
    const bytes: Uint8Array = sqlite3.capi.sqlite3_js_db_export(raw);
    raw.close();
    return bytes.slice().buffer as ArrayBuffer;
  }

  it('a row carries its source where the tile has it, and a tile without the column is still searched', async () => {
    await ask({ type: 'writeTile', tileId: 'poi_9q8y', data: placesBytes([['Coit Tower', 37.8024, -122.4058, 'San Francisco', 'osm']]) });
    await ask({ type: 'writeTile', tileId: 'poi_9q8z', data: placesBytes([['Coit Tower Gift Shop', 37.8025, -122.4059, 'San Francisco', null]], false) });
    const rows = await search('coit tower', 10, ['poi_9q8y', 'poi_9q8z']);
    expect(rows.map((r) => [r.name, r.source])).toEqual([['Coit Tower', 'osm'], ['Coit Tower Gift Shop', undefined]]);
  });

  it('of a place\'s copies OpenStreetMap\'s is kept, whichever tile is read first', async () => {
    await ask({ type: 'writeTile', tileId: 'poi_9q8v', data: placesBytes([['Golden Gate Park', 37.7856, -122.4219, 'San Francisco', 'overture']]) });
    await ask({ type: 'writeTile', tileId: 'poi_9q8u', data: placesBytes([['Golden Gate Park', 37.7694, -122.4862, 'San Francisco', 'osm']]) });
    const rows = await search('golden gate park', 10, ['poi_9q8v', 'poi_9q8u']);
    expect(rows.map((r) => [r.source, r.lat])).toEqual([['osm', 37.7694]]);
  });

  it('a name OpenStreetMap places more than 1 km apart is a chain\'s: its kept row is marked', async () => {
    await ask({ type: 'writeTile', tileId: 'poi_9q8t', data: placesBytes([
      ['Safeway', 37.7700, -122.4400, 'San Francisco', 'osm'],
      ['Safeway', 37.7900, -122.4100, 'San Francisco', 'osm'],
      ['Safeway Pharmacy', 37.7701, -122.4401, 'San Francisco', 'osm'],
    ]) });
    const rows = await search('safeway', 3, ['poi_9q8t']);
    expect(rows.map((r) => [r.name, r.nameSpread])).toEqual([['Safeway', true], ['Safeway Pharmacy', undefined]]);
  });
});
