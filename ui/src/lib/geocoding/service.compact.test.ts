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

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

// The area and place files as compact cells (compact.ts): what the service asks of the CDN, what it
// hands the worker and what it keeps, against the sample packs.

const stores = new Map<string, Map<unknown, Record<string, unknown>>>();
const store = (n: string) => { if (!stores.has(n)) stores.set(n, new Map()); return stores.get(n)!; };
vi.mock('idb', () => ({
  openDB: async () => ({
    get: async (n: string, k: unknown) => store(n).get(k),
    put: async (n: string, v: Record<string, unknown>) => { store(n).set(v.id, v); },
    delete: async (n: string, k: unknown) => { store(n).delete(k); },
    count: async (n: string) => store(n).size,
    getAllKeys: async (n: string) => [...store(n).keys()],
  }),
}));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const FIXTURES = join(__dirname, '__fixtures__');
const AREAS = new Uint8Array(readFileSync(join(FIXTURES, 'compact-sample-areas.bin')));
const PLACES = new Uint8Array(readFileSync(join(FIXTURES, 'compact-sample-places.bin')));
const sha16 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex').slice(0, 16);
// A file as the CDN has it today (any zstd frame: the fake worker does not open it).
const FILE = Uint8Array.from(Buffer.from('KLUv/QRYKQAAc2hhcmRy0wJg', 'base64'));

const written: Array<{ tileId?: string; format?: string; compressed?: boolean }> = [];
class FakeWorker {
  private listeners = new Set<(e: { data: unknown }) => void>();
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  private reply(data: unknown) { queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); }); }
  postMessage(msg: { type: string; requestId?: string; tileId?: string; format?: string; compressed?: boolean }) {
    const { requestId } = msg;
    if (msg.type === 'initAbsurdSql') return this.reply({ type: 'absurdSqlReady' });
    if (msg.type === 'writeTile') {
      written.push({ tileId: msg.tileId, format: msg.format, compressed: msg.compressed });
      return this.reply({ type: 'tileWritten', tileId: msg.tileId, evicted: [], requestId });
    }
    if (msg.type === 'openTile') return this.reply({ type: 'tileReady', tileId: msg.tileId, requestId });
    return this.reply({ type: 'error', message: `unexpected ${msg.type}`, requestId });
  }
  terminate() {}
}
vi.stubGlobal('Worker', FakeWorker);

/** What was asked of the CDN, without the host; a range after the path. */
const asked: string[] = [];
let files: Record<string, Uint8Array | object> = {};
const fetchStub = async (url: string, init?: RequestInit) => {
  const full = String(url).replace(/^https:\/\/[^/]+/, '');
  const path = full.split('?')[0];
  const range = (init?.headers as Record<string, string> | undefined)?.Range;
  asked.push(range ? `${path} ${range}` : full);
  const f = files[path];
  const reply = (status: number, bytes?: Uint8Array, json?: unknown) => ({
    ok: status >= 200 && status < 300, status, statusText: String(status), headers: { get: () => null }, body: null,
    arrayBuffer: async () => (bytes ?? new Uint8Array()).slice().buffer, json: async () => json,
  });
  if (f === undefined) return reply(404);
  if (!(f instanceof Uint8Array)) return reply(200, undefined, f);
  const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
  return m ? reply(206, f.slice(Number(m[1]), Number(m[2]) + 1)) : reply(200, f);
};
vi.stubGlobal('fetch', fetchStub);

const switchOn: Record<string, string> = {};
const storage = { getItem: (k: string) => switchOn[k] ?? null, setItem: () => {}, removeItem: () => {} };
vi.stubGlobal('localStorage', storage);

const CELL = '9q9y';
const MANIFEST = {
  version: '4.0', updated_at: 'u1', precision: 4, tiles: ['9q9y', '9q9yb', '9q9z'], tiles_version: 't1',
  pois: ['9q9y'], pois_version: 'p1', cities: ['tier1'], cities_version: 'c1', addr_version: 'a1',
};
const compactManifest = (areasFrom = 't1', placesFrom = 'p1', areas = AREAS) => ({
  version: 1,
  families: {
    areas: { version: 'a1', path: 'compact-v1/areas/', source_version: areasFrom, regions: { '9q9': { bytes: areas.length, sha256: sha16(areas), cells: 3 } } },
    places: { version: 'pl1', path: 'compact-v1/places/', source_version: placesFrom, regions: { '9q9': { bytes: PLACES.length, sha256: sha16(PLACES), cells: 1 } } },
  },
});
const serve = (compact: object, areas = AREAS) => {
  files = {
    '/manifest-v4.json': MANIFEST,
    '/compact-v1/manifest-compact-v1.json': compact,
    '/compact-v1/areas/9q9.bin': areas,
    '/compact-v1/places/9q9.bin': PLACES,
    [`/tiles/${CELL}.sqlite.zst`]: FILE,
    [`/pois/${CELL}.sqlite.zst`]: FILE,
  };
};

type Service = typeof import('./service').geocodingService;
async function start(): Promise<Service> {
  vi.resetModules();
  const { geocodingService } = await import('./service');
  store('manifest').clear();
  await geocodingService.fetchTileManifest();
  asked.length = 0;
  written.length = 0;
  return geocodingService;
}

const dirRange = (cells: number) => `bytes=0-${16 + 28 * cells - 1}`;

beforeEach(() => {
  stores.clear();
  for (const k of Object.keys(switchOn)) delete switchOn[k];
});

describe('compact cells', () => {
  it('give the tile and its place file: the manifest, a directory and a cell each, never the files', async () => {
    switchOn['geocoding-compact'] = 'true';
    serve(compactManifest());
    const service = await start();
    expect(await service.ensureTileLoaded(CELL)).toBe(true);
    expect(asked.map((a) => a.replace(/ bytes=\d+-\d+$/, (r) => (r.includes('bytes=0-') ? r : ' cell')))).toEqual([
      '/compact-v1/manifest-compact-v1.json',
      `/compact-v1/areas/9q9.bin ${dirRange(3)}`,
      '/compact-v1/areas/9q9.bin cell',
      `/compact-v1/places/9q9.bin ${dirRange(1)}`,
      '/compact-v1/places/9q9.bin cell',
    ]);
    expect(written).toEqual([
      { tileId: CELL, format: 'compact', compressed: false },
      { tileId: `poi_${CELL}`, format: 'compact', compressed: false },
    ]);
    const kept = store('tiles');
    expect([kept.get(CELL)?.format, kept.get(CELL)?.manifestUpdatedAt, kept.get(`poi_${CELL}`)?.format, kept.get(`poi_${CELL}`)?.manifestUpdatedAt])
      .toEqual(['compact', 'u1', 'compact', 'p1']);

    // The next visit builds them again from what it kept, and asks nothing.
    const again = await start();
    expect(await again.ensureTileLoaded(CELL)).toBe(true);
    expect(asked).toEqual([]);
    expect(written.map((w) => [w.tileId, w.format])).toEqual([[CELL, 'compact'], [`poi_${CELL}`, 'compact']]);
  });

  it('built from other versions of the files are not taken: the files are', async () => {
    switchOn['geocoding-compact'] = 'true';
    serve(compactManifest('t0', 'p0'));
    const service = await start();
    await service.ensureTileLoaded(CELL);
    expect(asked).toEqual(['/compact-v1/manifest-compact-v1.json', `/tiles/${CELL}.sqlite.zst?v=t1`, `/pois/${CELL}.sqlite.zst?v=p1`]);
    expect(written.map((w) => w.format)).toEqual([undefined, undefined]);
  });

  it('are taken on a metered connection without the switch, as the phones take them', async () => {
    vi.stubGlobal('navigator', { connection: { type: 'cellular' } });
    try {
      serve(compactManifest());
      const service = await start();
      expect(await service.ensureTileLoaded(CELL)).toBe(true);
      expect(written.map((w) => [w.tileId, w.format])).toEqual([[CELL, 'compact'], [`poi_${CELL}`, 'compact']]);
    } finally {
      vi.unstubAllGlobals();
      vi.stubGlobal('Worker', FakeWorker);
      vi.stubGlobal('fetch', fetchStub);
      vi.stubGlobal('localStorage', storage);
    }
  });

  it('within a limit a part: a part over it is not downloaded, as a cell or as a file', async () => {
    switchOn['geocoding-compact'] = 'true';
    serve(compactManifest());
    const service = await start();
    expect(await service.ensureTileLoadedWithin(CELL, 10)).toBe(false);
    expect(asked.some((a) => a.startsWith(`/tiles/${CELL}`) || a.startsWith(`/pois/${CELL}`))).toBe(false);
    expect(written).toEqual([]);
    const fresh = await start();
    expect(await fresh.ensureTileLoadedWithin(CELL, 2_000_000)).toBe(true);
    expect(written.map((w) => [w.tileId, w.format]).sort()).toEqual([[CELL, 'compact'], [`poi_${CELL}`, 'compact']]);
  });

  it('are not asked for unless switched on', async () => {
    serve(compactManifest());
    const service = await start();
    await service.ensureTileLoaded(CELL);
    expect(asked).toEqual([`/tiles/${CELL}.sqlite.zst?v=t1`, `/pois/${CELL}.sqlite.zst?v=p1`]);
  });

  it('draw on the fan-out budget as a file would: a cell too big is declined before it is fetched', async () => {
    switchOn['geocoding-compact'] = 'true';
    serve(compactManifest());
    const service = await start();
    const budget = { remaining: 10, declined: [] as string[] };
    await expect(service.ensureTileLoaded(CELL, budget)).rejects.toThrow('budget');
    expect(budget.declined).toEqual([CELL]);
    expect(asked).toEqual(['/compact-v1/manifest-compact-v1.json', `/compact-v1/areas/9q9.bin ${dirRange(3)}`]);
  });

  it('that do not match their directory are not loaded: the file is', async () => {
    switchOn['geocoding-compact'] = 'true';
    const damaged = AREAS.slice();
    const first = (await import('./compact')).parseDirectory(AREAS)[0];
    damaged[first.offset + 10] ^= 1;
    serve(compactManifest('t1', 'p1', damaged), damaged);
    const service = await start();
    expect(await service.ensureTileLoaded(CELL)).toBe(true);
    expect(asked).toContain(`/tiles/${CELL}.sqlite.zst?v=t1`);
    expect(written[0]).toEqual({ tileId: CELL, format: undefined, compressed: true });
  });
});
