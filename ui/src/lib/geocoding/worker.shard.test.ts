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
import type { GeocodingWorkerRequest } from './types';

/**
 * A town's address index (its shard), as the worker reads it for a search's words: which of the
 * town's tiles hold the street or the place. A street's name holds no house number.
 */
vi.mock('@sqlite.org/sqlite-wasm', async (original) => {
  const { default: init } = await original<typeof import('@sqlite.org/sqlite-wasm')>();
  return { default: () => init() };
});
const sent: { type: string; requestId?: string; tileIds?: string[] }[] = [];
const page = { onmessage: null as null | ((e: { data: GeocodingWorkerRequest }) => void), postMessage: (m: (typeof sent)[number]) => { sent.push(m); } };
vi.stubGlobal('self', page);

let asked = 0;
const ask_ = (message: GeocodingWorkerRequest) => ask(message);
async function ask(message: GeocodingWorkerRequest) {
  const requestId = `r${++asked}`;
  page.onmessage!({ data: { ...message, requestId } });
  await vi.waitFor(() => expect(sent.some((m) => m.requestId === requestId)).toBe(true));
  return sent.find((m) => m.requestId === requestId)!;
}

let shard: ArrayBuffer;
let sqliteModule: any;
const shardOf = (sql: string): ArrayBuffer => {
  const raw = new sqliteModule.oo1.DB();
  raw.exec(sql);
  const bytes: Uint8Array = sqliteModule.capi.sqlite3_js_db_export(raw);
  raw.close();
  return bytes.slice().buffer as ArrayBuffer;
};
beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const sqlite3 = (await sqlite3InitModule()) as any;
  sqliteModule = sqlite3;
  await import('./worker');
  const raw = new sqlite3.oo1.DB();
  raw.exec(`CREATE TABLE addr_index (street_norm TEXT, tile_id TEXT); CREATE TABLE poi_index (poi_norm TEXT, tile_id TEXT);
    INSERT INTO addr_index VALUES ('unter den linden', 'u33db'), ('friedrichstrasse', 'u33d8'), ('kurfürstendamm', 'u336x'), ('rue de rivoli', 'u09tv');
    INSERT INTO poi_index VALUES ('pier 39', '9q8zn'), ('staatsoper unter den linden', 'u33dc'), ('café de flore', 'u09ty');`);
  const bytes: Uint8Array = sqlite3.capi.sqlite3_js_db_export(raw);
  raw.close();
  shard = bytes.slice().buffer as ArrayBuffer;
  await ask({ type: 'initAbsurdSql' });
});

const tilesFor = async (term: string) =>
  ((await ask({ type: 'lookupCityShard', geonameId: 2950159, term, data: shard.slice(0) })).tileIds ?? []).sort();

describe('the shard names the tiles that hold what was typed', () => {
  it('a street with its house number: the street', async () => {
    expect(await tilesFor('unter den linden 77')).toEqual(['u33db']);
    expect(await tilesFor('unter den linden')).toEqual(['u33db', 'u33dc']);
    expect(await tilesFor('friedrichstrasse 43-45')).toEqual(['u33d8']);
  });

  it('a word in any of its forms, and a street written apart', async () => {
    const data = shardOf(`CREATE TABLE addr_index (street_norm TEXT, tile_id TEXT);
      INSERT INTO addr_index VALUES ('north la salle street', 'dp3wm'), ('west 10th street', 'dr5ru');`);
    const find = async (term: string) => ((await ask({ type: 'lookupCityShard', geonameId: 4887398, term, data: data.slice(0) })).tileIds ?? []).sort();
    expect(await find('121 n lasalle st')).toEqual(['dp3wm']);
    expect(await find('12 w tenth street')).toEqual(['dr5ru']);
    expect(await find('12 w 10th st')).toEqual(['dr5ru']);
    expect(await find('12 w 1st st')).toEqual([]);
  });

  it('a place whose name holds a number keeps it', async () => {
    expect(await tilesFor('pier 39')).toEqual(['9q8zn']);
    expect(await tilesFor('pier 40')).toEqual([]);
  });

  it('minds no accents on either side', async () => {
    expect(await tilesFor('Kurfurstendamm 231')).toEqual(['u336x']);
    expect(await tilesFor('kurfürstendamm 231')).toEqual(['u336x']);
    expect(await tilesFor('Rue de Rivolí 99')).toEqual(['u09tv']);
    expect(await tilesFor('cafe de flore')).toEqual(['u09ty']);
  });

  it('keeps a town index by its version, and reads a new version again', async () => {
    const ask = async (data: ArrayBuffer, term: string, version?: string) =>
      ((await ask_({ type: 'lookupCityShard', geonameId: 2988507, term, data, version })).tileIds ?? []).sort();
    // Two versions the same size, as small SQLite files often are.
    const first = shardOf(`CREATE TABLE addr_index (street_norm TEXT, tile_id TEXT); INSERT INTO addr_index VALUES ('avenue des champs-élysées', 'u09wh');`);
    const next = shardOf(`CREATE TABLE addr_index (street_norm TEXT, tile_id TEXT);
      INSERT INTO addr_index VALUES ('avenue des champs-élysées', 'u09wh'), ('avenue des champs-élysées', 'u09tu'), ('rue de rivoli', 'u09tv');`);
    expect(next.byteLength).toBe(first.byteLength);
    expect(await ask(first, 'champs elysees', 'a1')).toEqual(['u09wh']);
    expect(await ask(first.slice(0), 'champs elysees', 'a1')).toEqual(['u09wh']);
    expect(await ask(next, 'champs elysees', 'a2')).toEqual(['u09tu', 'u09wh']);
    expect(await ask(next.slice(0), 'rivoli', 'a2')).toEqual(['u09tv']);
    // Kept: under the version, the bytes sent again are not read.
    expect(await ask(first, 'rivoli', 'a2')).toEqual(['u09tv']);
    // Without a version, the bytes sent are what is read.
    expect(await ask(first, 'rivoli')).toEqual([]);
  });

  it('reads an index from before poi_index, its one table', async () => {
    const data = shardOf(`CREATE TABLE addr_index (street_norm TEXT, tile_id TEXT); INSERT INTO addr_index VALUES ('kurfürstendamm', 'u336x');`);
    const answer = await ask_({ type: 'lookupCityShard', geonameId: 2950159, term: 'kurfurstendamm 231', data, version: 'old' });
    expect(answer.tileIds).toEqual(['u336x']);
    expect(await ask_({ type: 'lookupCityShard', geonameId: 2950159, term: 'cafe', data, version: 'old' })).toMatchObject({ tileIds: [] });
  });

  it('a number or an ordinal starts a word: 5th is not 25th or 105th, 39 not 139', async () => {
    const data = shardOf(`CREATE TABLE addr_index (street_norm TEXT, tile_id TEXT);
      INSERT INTO addr_index VALUES ('5th avenue', 'dr5ru'), ('25th avenue', 'dr5rb'), ('105th avenue', 'dr72x'), ('west 5th avenue', 'dr5rs');
      CREATE TABLE poi_index (poi_norm TEXT, tile_id TEXT);
      INSERT INTO poi_index VALUES ('pier 39', '9q8zn'), ('pier 139', '9q8zz');`);
    const tiles = async (term: string) =>
      ((await ask_({ type: 'lookupCityShard', geonameId: 5128581, term, data, version: 'nyc' })).tileIds ?? []).sort();
    expect(await tiles('350 5th ave')).toEqual(['dr5rs', 'dr5ru']);
    expect(await tiles('pier 39')).toEqual(['9q8zn']);
  });

  it('a house number alone names no street', async () => {
    expect(await tilesFor('77')).toEqual([]);
  });
});
