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
import { zstdCompressSync } from 'zlib';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { CityResult, GeocodingWorkerRequest } from './types';
import { landmarkSql } from './__fixtures__/landmarks';

/**
 * The landmark worker: a list of well-known places arrives as its zstd file, is unpacked straight into SQLite's memory
 * when its size is known, and is searched by the town search's rule across both lists.
 */
vi.mock('@sqlite.org/sqlite-wasm', async (original) => {
  const { default: init } = await original<typeof import('@sqlite.org/sqlite-wasm')>();
  return { default: () => init() };
});
const sent: { type: string; requestId?: string; results?: CityResult[]; message?: string }[] = [];
const page = { onmessage: null as null | ((e: { data: GeocodingWorkerRequest }) => void), postMessage: (m: (typeof sent)[number]) => { sent.push(m); } };
vi.stubGlobal('self', page);

let asked = 0;
async function ask(message: GeocodingWorkerRequest) {
  const requestId = `r${++asked}`;
  page.onmessage!({ data: { ...message, requestId } });
  await vi.waitFor(() => expect(sent.some((m) => m.requestId === requestId)).toBe(true));
  return sent.find((m) => m.requestId === requestId)!;
}

let sqlite3: any;
/** A list as the CDN serves it: the SQLite file, zstd-packed; and its unpacked size. */
function packed(sql: string): { data: ArrayBuffer; size: number } {
  const raw = new sqlite3.oo1.DB();
  raw.exec(sql);
  const bytes: Uint8Array = sqlite3.capi.sqlite3_js_db_export(raw);
  raw.close();
  const zst = zstdCompressSync(bytes);
  return { data: zst.buffer.slice(zst.byteOffset, zst.byteOffset + zst.byteLength) as ArrayBuffer, size: bytes.length };
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  sqlite3 = await sqlite3InitModule();
  await import('./worker');
  await ask({ type: 'initAbsurdSql' });
});

const search = async (query: string, nearly = false) =>
  (await ask({ type: 'searchLandmarks', query, limit: 5, context: { home: 'US', languages: ['en-US'], nearly } })).results ?? [];

describe('the landmark worker', () => {
  it('searches nothing before a list is here', async () => {
    expect(await search('eiffel tower')).toEqual([]);
  });

  it('opens a list unpacked straight into SQLite\'s memory, and one whose size it is not told', async () => {
    const one = packed(landmarkSql());
    expect((await ask({ type: 'writeLandmarks', tier: 1, data: one.data, size: one.size })).type).toBe('landmarksWritten');
    const two = packed(landmarkSql([[201, "Sutter's Fort", '', 'US', 38.5725, -121.4709, 11000, 'historic', 'California', 'Sacramento']]));
    expect((await ask({ type: 'writeLandmarks', tier: 2, data: two.data })).type).toBe('landmarksWritten');
    const [eiffel] = await search('eiffel tower');
    expect([eiffel.name, eiffel.admin1Name, eiffel.population]).toEqual(['Eiffel Tower', 'Paris', 79200]);
    expect((await search("sutter's fort")).map((p) => [p.name, p.admin1Name])).toEqual([["Sutter's Fort", 'Sacramento']]);
    expect((await search('eifel tower', true)).map((p) => p.name)).toEqual(['Eiffel Tower']);
  });

  it('refuses a file that does not unpack to the size it was told, and keeps the list it had', async () => {
    const bad = packed(landmarkSql());
    expect((await ask({ type: 'writeLandmarks', tier: 1, data: bad.data, size: bad.size - 1 })).type).toBe('error');
    expect((await ask({ type: 'writeLandmarks', tier: 1, data: bad.data.slice(0), size: bad.size + 1 })).type).toBe('error');
    expect((await search('eiffel tower')).map((p) => p.name)).toEqual(['Eiffel Tower']);
  });
});
