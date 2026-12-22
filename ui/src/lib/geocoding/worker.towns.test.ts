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
import type { CityResult, GeocodingWorkerRequest } from './types';
import type { TownSearchContext } from './townSearch';

/**
 * The town search as the page asks the worker for it: lists written as bytes, the
 * question with where the person looks and their languages (the order itself:
 * townSearch.test.ts).
 */
// The worker names its wasm by the bundler's URL, which node cannot read.
vi.mock('@sqlite.org/sqlite-wasm', async (original) => {
  const { default: init } = await original<typeof import('@sqlite.org/sqlite-wasm')>();
  return { default: () => init() };
});
const sent: { type: string; requestId?: string; results?: CityResult[] }[] = [];
const page = { onmessage: null as null | ((e: { data: GeocodingWorkerRequest }) => void), postMessage: (m: (typeof sent)[number]) => { sent.push(m); } };
vi.stubGlobal('self', page);

let asked = 0;
async function ask(message: GeocodingWorkerRequest) {
  const requestId = `r${++asked}`;
  page.onmessage!({ data: { ...message, requestId } });
  await vi.waitFor(() => expect(sent.some((m) => m.requestId === requestId)).toBe(true));
  return sent.find((m) => m.requestId === requestId)!;
}
const towns = async (query: string, context: TownSearchContext, limit = 6) =>
  (await ask({ type: 'forwardCity', query, limit, context })).results!.map((c) => `${c.name}, ${c.countryCode}${c.called ? '' : '?'}`);

type Row = [id: number, name: string, own: string, lang: string, cc: string, lat: number, lng: number, population: number];
beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const sqlite3 = (await sqlite3InitModule()) as any;
  await import('./worker');
  const list = (rows: Row[]): ArrayBuffer => {
    const raw = new sqlite3.oo1.DB();
    raw.exec(`CREATE TABLE cities (geoname_id INTEGER PRIMARY KEY, name TEXT NOT NULL, ascii_name TEXT NOT NULL, alt_names TEXT NOT NULL DEFAULT '',
        country_code TEXT NOT NULL, admin1 TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, population INTEGER NOT NULL,
        own_names TEXT NOT NULL DEFAULT '', lang_names TEXT NOT NULL DEFAULT '', tile_id TEXT NOT NULL, tile_ids TEXT NOT NULL DEFAULT '', has_shard INTEGER NOT NULL DEFAULT 0)`);
    raw.exec(`CREATE VIRTUAL TABLE cities_fts USING fts5(name, ascii_name, alt_names, admin1, country_code, content='cities', content_rowid='geoname_id', tokenize='unicode61 remove_diacritics 2')`);
    for (const [id, name, own, lang, cc, lat, lng, population] of rows) {
      raw.exec({
        sql: "INSERT INTO cities (geoname_id, name, ascii_name, alt_names, country_code, admin1, lat, lng, population, own_names, lang_names, tile_id) VALUES (?,?,?,?,?,'',?,?,?,?,?,'u0')",
        bind: [id, name, name, [own, ...lang.split(', ').map((x) => x.slice(3))].filter(Boolean).join(', ').toLowerCase(), cc, lat, lng, population, own, lang],
      });
    }
    raw.exec("INSERT INTO cities_fts(cities_fts) VALUES('rebuild')");
    const bytes: Uint8Array = sqlite3.capi.sqlite3_js_db_export(raw);
    raw.close();
    return bytes.slice().buffer as ArrayBuffer;
  };
  await ask({ type: 'initAbsurdSql' });
  await ask({ type: 'writeCityTier', tier: 'country', data: list([[4298960, 'London', '', '', 'US', 37.13, -84.08, 8053], [4517009, 'London', '', '', 'US', 39.89, -83.45, 10060]]) });
  await ask({
    type: 'writeCityTier', tier: 'tier1',
    data: list([[2643743, 'London', '', 'fr:Londres', 'GB', 51.51, -0.13, 8961989], [4517009, 'London', '', '', 'US', 39.89, -83.45, 10060], [3173435, 'Milan', 'Milano', 'de:Mailand, fr:Milan', 'IT', 45.46, 9.19, 1371498]]),
  });
});

describe('the worker answers a town search', () => {
  it('from every list, a town in two once', async () => {
    expect(await towns('London', {})).toEqual(['London, GB', 'London, US', 'London, US']);
    expect(await towns('London', {}, 1)).toEqual(['London, GB']);
  });
  it('for where the person looks', async () => {
    expect((await towns('London', { at: { lat: 37.1, lng: -84.1 }, home: 'US' }))[0]).toBe('London, US');
  });
  it('for their languages', async () => {
    expect(await towns('Mailand', { languages: ['de-AT'] })).toEqual(['Milan, IT']);
    expect(await towns('Mailand', { languages: ['fr'] })).toEqual(['Milan, IT?']);
  });
  it('for a name still being typed, or whole', async () => {
    expect(await towns('lon', { typing: true })).toHaveLength(3);
    expect(await towns('lon', { typing: false })).toEqual([]);
  });
});
