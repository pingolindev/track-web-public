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
import { decompress } from 'fzstd';
// The package's Node build: the real SQLite the worker runs, FTS5 and R-Tree included.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {
  cellDatabase, compactFilesEnabled, decodeCell, directoryLength, ENTRY_LEN, fetchDirectory, fetchFrame, fetchRange, frameMatches,
  HEADER_LEN, KIND_AREA, KIND_PLACES, parseDirectory,
} from './compact';

const FIXTURES = join(__dirname, '__fixtures__');
const AREAS = new Uint8Array(readFileSync(join(FIXTURES, 'compact-sample-areas.bin')));
const PLACES = new Uint8Array(readFileSync(join(FIXTURES, 'compact-sample-places.bin')));
const DESCRIBED_TEXT = readFileSync(join(FIXTURES, 'compact-sample.json'), 'utf8');
const DESCRIBED = JSON.parse(DESCRIBED_TEXT);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

let sqlite3: any;
beforeAll(async () => {
  sqlite3 = await sqlite3InitModule();
});

const frameOf = (pack: Uint8Array, e: { offset: number; length: number }) => pack.subarray(e.offset, e.offset + e.length);
const cellOf = (pack: Uint8Array, e: { offset: number; length: number }) => decodeCell(decompress(frameOf(pack, e)));

describe('the sample', () => {
  it("is the file the writer's own test makes, which mobile-sdk pins too", () => {
    expect(sha(AREAS)).toBe('5520f246e9eb98781449fd7b7b0c08e5a183e75bb20e14e69eb4c11eb7146c8a');
    expect(sha(PLACES)).toBe('1d7785a172ea381ffd74bbbcdced44a96a960f67bae54dd6826ac7d625420319');
    expect(sha(DESCRIBED_TEXT)).toBe('dfa9c37d6381aa41e59da4318384b82045db73cea542e949f1d0d56b9dc17f73');
  });

  it.each([['areas', AREAS], ['places', PLACES]] as const)('every cell of the %s pack holds what the writer says', async (family, pack) => {
    const want = DESCRIBED[family];
    const entries = parseDirectory(pack.subarray(0, directoryLength(pack.subarray(0, HEADER_LEN))));
    expect(entries.map((e) => e.cell)).toEqual(want.map((w: { cell: string }) => w.cell));
    for (const [i, e] of entries.entries()) {
      const w = want[i];
      expect([e.offset, e.length, Buffer.from(e.hash8).toString('hex')]).toEqual([w.offset, w.length, w.sha256_8]);
      expect(await frameMatches(frameOf(pack, e), e.hash8)).toBe(true);
      const cell = cellOf(pack, e);
      expect(cell.kind).toBe(w.kind);
      expect(cell.meta).toEqual(w.meta);
      expect(cell.addresses).toEqual(w.addresses.map((a: Record<string, string | number>) => ({
        houseNumber: a.house_number, street: a.street, city: a.city, state: a.state, postcode: a.postcode, country: a.country,
        latE6: a.lat, lngE6: a.lng, source: a.source, confidenceE4: a.confidence, text: a.text,
      })));
      expect(cell.places).toEqual(w.places.map((p: Record<string, string | number>) => ({
        name: p.name, category: p.category, city: p.city, state: p.state, country: p.country, latE6: p.lat, lngE6: p.lng,
        source: p.source, housenumber: p.housenumber, street: p.street, postcode: p.postcode,
      })));
    }
  });

  it('gives back what the format only implies: an address text, a number that is not one, a confidence, a split cell', () => {
    const entries = parseDirectory(AREAS);
    expect(entries.map((e) => e.cell)).toEqual(['9q9y', '9q9yb', '9q9z']);
    const cell = cellOf(AREAS, entries[0]);
    const by = (street: string) => cell.addresses.find((a) => a.street === street)!;
    expect(by('Canal Drive').text).toBe('1220 Canal Drive');
    expect(by('Hauptstraße').text).toBe('Hauptstraße 5');
    expect(by('Hauptstraße').confidenceE4).toBe(8500);
    expect(by('Bond St').houseNumber).toBe('007');
    expect(cell.meta.some(([k]) => k === 'created_at')).toBe(false);
  });
});

describe('damage', () => {
  it('is noticed, never another cell', async () => {
    const entries = parseDirectory(AREAS);
    const frame = frameOf(AREAS, entries[1]).slice();
    frame[7] ^= 0x40;
    expect(await frameMatches(frame, entries[1].hash8)).toBe(false);
    const moved = AREAS.slice();
    moved[HEADER_LEN + 9] ^= 1;
    expect(() => parseDirectory(moved)).toThrow();
    const foreign = AREAS.slice();
    foreign[0] = 0x58;
    expect(() => directoryLength(foreign)).toThrow('not a compact pack');
    expect(() => parseDirectory(AREAS.subarray(0, HEADER_LEN + 10))).toThrow('cut short');
    expect(() => decodeCell(new Uint8Array([0x50, 0x47, 0x41, 0x31, 1, KIND_AREA, 0, 1, 5, 0]))).toThrow();
    expect(() => decodeCell(new Uint8Array([0x50, 0x47, 0x41, 0x31, 2, 1]))).toThrow('cell format 2');
  });
});

describe('the database of a cell', () => {
  it("is the area file's: its rows, NULL where the export writes NULL, and indexes the search uses", () => {
    const db = cellDatabase(sqlite3, cellOf(AREAS, parseDirectory(AREAS)[0]));
    const one = (sql: string) => db.selectValue(sql);
    expect(one('SELECT count(*) FROM addresses')).toBe(8);
    expect(db.selectArray("SELECT text, postcode, confidence FROM addresses WHERE street = 'Bond St'")).toEqual(['007 Bond St', null, 1]);
    expect(one("SELECT a.text FROM addresses_fts JOIN addresses a ON a.id = addresses_fts.rowid WHERE addresses_fts MATCH 'canal'")).toBe('1220 Canal Drive');
    expect(one(`SELECT a.text FROM addresses_geo g JOIN addresses a ON a.id = g.id
                WHERE g.min_lat <= 37.7418 AND g.max_lat >= 37.7416 AND g.min_lng <= -121.1243 AND g.max_lng >= -121.1246`)).toBe('1220 Canal Drive');
    expect(one("SELECT p.name FROM pois_fts JOIN pois p ON p.id = pois_fts.rowid WHERE pois_fts MATCH 'pink*'")).toBe("Pink's Hot Dogs");
    expect(one("SELECT value FROM metadata WHERE key = 'geohash'")).toBe('9q9y');
    db.close();
  });

  it("is the place file's for a places cell: its places, no addresses table, its licence", () => {
    const db = cellDatabase(sqlite3, cellOf(PLACES, parseDirectory(PLACES)[0]));
    expect(db.selectValue('SELECT count(*) FROM pois')).toBe(2);
    expect(db.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'addresses'")).toBe(0);
    expect(db.selectValue("SELECT value FROM metadata WHERE key = 'license'")).toContain('odbl');
    db.close();
  });
});

/** A fetch that answers ranges of `file` with 206, or the whole file with 200 when `whole`. */
function serving(file: Uint8Array, whole = false) {
  const asked: string[] = [];
  const impl = (async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
    asked.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m || whole) return new Response(file.slice(), { status: 200 });
    return new Response(file.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 });
  }) as typeof fetch;
  return { impl, asked };
}

describe('fetching', () => {
  const region = { bytes: AREAS.length, sha256: sha(AREAS).slice(0, 16), cells: 3 };

  it.each([false, true])('reads the directory with one range, then a cell with another (server ignores ranges: %s)', async (whole) => {
    const { impl, asked } = serving(AREAS, whole);
    const entries = await fetchDirectory('https://cdn.test/compact-v1/areas/9q9.bin', region, impl);
    const frame = await fetchFrame('https://cdn.test/compact-v1/areas/9q9.bin', entries[0], impl);
    expect(decodeCell(decompress(frame)).places).toHaveLength(2);
    expect(asked).toEqual([`bytes=0-${HEADER_LEN + 3 * ENTRY_LEN - 1}`, `bytes=${entries[0].offset}-${entries[0].offset + entries[0].length - 1}`]);
  });

  it('refuses a directory unlike the manifest and a cell unlike the directory', async () => {
    await expect(fetchDirectory('u', { ...region, cells: 2 }, serving(AREAS).impl)).rejects.toThrow();
    const entries = parseDirectory(AREAS);
    const damaged = AREAS.slice();
    damaged[entries[0].offset + 10] ^= 1;
    await expect(fetchFrame('u', entries[0], serving(damaged).impl)).rejects.toThrow('do not match');
  });

  it('tries three times, then says why', async () => {
    vi.useFakeTimers();
    const impl = (async () => new Response('', { status: 503 })) as typeof fetch;
    const done = expect(fetchRange('u', 0, 9, impl)).rejects.toThrow('HTTP 503');
    await vi.runAllTimersAsync();
    await done;
    vi.useRealTimers();
  });
});

describe('the switch', () => {
  it('is off unless the browser switches it on', () => {
    const store: Record<string, string> = {};
    vi.stubGlobal('localStorage', { getItem: (k: string) => store[k] ?? null });
    expect(compactFilesEnabled()).toBe(false);
    store['geocoding-compact'] = 'true';
    expect(compactFilesEnabled()).toBe(true);
    store['geocoding-compact'] = 'false';
    expect(compactFilesEnabled()).toBe(false);
    vi.unstubAllGlobals();
  });
});

it('a kind that is neither is refused', () => {
  expect(KIND_PLACES).toBe(2);
  expect(() => decodeCell(new Uint8Array([0x50, 0x47, 0x41, 0x31, 1, 3]))).toThrow('kind 3');
});
