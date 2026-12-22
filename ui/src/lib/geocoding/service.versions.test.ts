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
import { encode } from './geohash';

/**
 * What this browser keeps follows the manifest's version of it. A rebuild
 * overwrites tiles, city lists and shards under the names they had, so the
 * version is in the URL (nothing between here and the bucket answers with an
 * earlier build's file) and beside each copy in IndexedDB.
 *
 * The real service against a fake worker, an in-memory IndexedDB and a faked
 * CDN that answers with small zstd frames.
 */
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

/** `printf <name> | zstd | base64` */
const ZSTD: Record<string, string> = {
  'old-list': 'KLUv/QRYQQAAb2xkLWxpc3Q6Q+pm',
  'new-list': 'KLUv/QRYQQAAbmV3LWxpc3SylZbx',
  shard: 'KLUv/QRYKQAAc2hhcmRy0wJg',
};
const frame = (name: string) => Uint8Array.from(Buffer.from(ZSTD[name], 'base64')).buffer as ArrayBuffer;
const text = (b: unknown) => new TextDecoder().decode(b as ArrayBuffer);

/** City lists written to the worker, in order: [slot, contents]. */
const written: Array<[string, string]> = [];
class FakeWorker {
  private listeners = new Set<(e: { data: unknown }) => void>();
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  private reply(data: unknown) { queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); }); }
  postMessage(msg: { type: string; requestId?: string; tileId?: string; tier?: string; data?: ArrayBuffer }) {
    const { requestId } = msg;
    switch (msg.type) {
      case 'initAbsurdSql': return this.reply({ type: 'absurdSqlReady' });
      case 'writeTile': return this.reply({ type: 'tileWritten', tileId: msg.tileId, evicted: [], requestId });
      case 'openTile': return this.reply({ type: 'tileReady', tileId: msg.tileId, requestId });
      case 'writeCityTier':
        written.push([msg.tier!, text(msg.data)]);
        return this.reply({ type: 'cityTierWritten', tier: msg.tier, requestId });
      case 'forwardCity': return this.reply({ type: 'forwardCityResult', results: [], requestId });
      case 'lookupCityShard': return this.reply({ type: 'cityShardTilesResult', tileIds: [text(msg.data)], requestId });
      default: return this.reply({ type: 'error', message: `unexpected ${msg.type}`, requestId });
    }
  }
  terminate() {}
}
vi.stubGlobal('Worker', FakeWorker);

/** What was asked of the CDN, without the host. */
const asked: string[] = [];
let answer: (path: string) => { status: number; body?: ArrayBuffer; json?: unknown } = () => ({ status: 404 });
vi.stubGlobal('fetch', async (url: string) => {
  const path = String(url).replace(/^https:\/\/[^/]+/, '');
  asked.push(path);
  const a = answer(path);
  if (a.status === 0) throw new TypeError('offline');
  return {
    ok: a.status === 200, status: a.status, statusText: String(a.status),
    headers: { get: () => null }, body: null,
    arrayBuffer: async () => a.body ?? frame('shard'), json: async () => a.json,
  };
});

type Service = typeof import('./service').geocodingService;
let service: Service;
const CELL = encode(37.77, -122.42, 4);
const manifest = (over: Record<string, unknown> = {}) => ({
  version: '4.0', updated_at: '2026-11-19T15:36:39Z', precision: 4, tiles: [CELL], tiles_version: 't1',
  pois: [CELL], pois_version: 'p1', cities: ['tier1'], cities_version: 'c1', addr_version: 'a1', ...over,
});
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
async function start(m: Record<string, unknown>, list = 'new-list') {
  vi.resetModules();
  asked.length = 0; written.length = 0;
  answer = (p) => (p.startsWith('/manifest') ? { status: 200, json: m } : { status: 200, body: frame(p.startsWith('/cities/') ? list : 'shard') });
  ({ geocodingService: service } = await import('./service'));
  store('manifest').clear();
  await service.fetchTileManifest();
  asked.length = 0;
}
const tier1 = () => (service as unknown as { loadCityTier(t: string): Promise<boolean> }).loadCityTier('tier1');

beforeEach(() => stores.clear());

describe('tiles', () => {
  it('an address tile and its POI tile are asked for under their own versions', async () => {
    await start(manifest());
    await service.ensureTileLoaded(CELL);
    expect(asked).toEqual([`/tiles/${CELL}.sqlite.zst?v=t1`, `/pois/${CELL}.sqlite.zst?v=p1`]);
  });
  it('a manifest without family versions: the address tile follows updated_at', async () => {
    const { tiles_version: _t, pois_version: _p, cities_version: _c, addr_version: _a, pois: _o, ...v3 } = manifest({ version: '3.0' });
    await start(v3);
    await service.ensureTileLoaded(CELL);
    expect(asked).toEqual([`/tiles/${CELL}.sqlite.zst?v=2026-11-19T15%3A36%3A39Z`]);
  });
});

describe('city lists', () => {
  it('the first download carries the version and is kept under it', async () => {
    await start(manifest());
    expect(await tier1()).toBe(true);
    expect(asked).toEqual(['/cities/cities-tier1.sqlite.zst?v=c1']);
    expect(store('city_tiers').get('tier1-v2')).toMatchObject({ version: 'c1' });
    expect(written).toEqual([['tier1', 'new-list']]);
  });
  it('the same version again asks nothing', async () => {
    await start(manifest()); await tier1();
    await start(manifest()); await tier1(); await settle();
    expect(asked).toEqual([]);
    expect(written).toEqual([['tier1', 'new-list']]);
  });
  it('a copy kept before versions existed answers at once and is replaced behind it', async () => {
    store('city_tiers').set('tier1-v2', { id: 'tier1-v2', data: new TextEncoder().encode('2022').buffer });
    await start(manifest());
    expect(await tier1()).toBe(true);
    expect(written[0]).toEqual(['tier1', '2022']);
    await settle();
    expect(asked).toEqual(['/cities/cities-tier1.sqlite.zst?v=c1']);
    expect(written).toEqual([['tier1', '2022'], ['tier1', 'new-list']]);
    expect(store('city_tiers').get('tier1-v2')).toMatchObject({ version: 'c1' });
  });
  it('a new build replaces the list of the last one', async () => {
    await start(manifest(), 'old-list'); await tier1();
    await start(manifest({ cities_version: 'c2' })); await tier1(); await settle();
    expect(asked).toEqual(['/cities/cities-tier1.sqlite.zst?v=c2']);
    expect(written).toEqual([['tier1', 'old-list'], ['tier1', 'new-list']]);
  });
  it('a replacement that fails leaves the copy in use, and is tried again on the next visit', async () => {
    await start(manifest(), 'old-list'); await tier1();
    await start(manifest({ cities_version: 'c2' }));
    answer = () => ({ status: 0 });
    expect(await tier1()).toBe(true); await settle();
    expect(written).toEqual([['tier1', 'old-list']]);
    expect(store('city_tiers').get('tier1-v2')).toMatchObject({ version: 'c1' });
  });
  it('no cities version in the manifest: the copy is used as it is', async () => {
    store('city_tiers').set('tier1-v2', { id: 'tier1-v2', data: new TextEncoder().encode('kept').buffer });
    const { cities_version: _c, ...m } = manifest();
    await start(m); await tier1(); await settle();
    expect(asked).toEqual([]);
    expect(written).toEqual([['tier1', 'kept']]);
  });
  it('a country list follows the same rules', async () => {
    store('city_tiers').set('country-v2:us', { id: 'country-v2:us', data: new TextEncoder().encode('2022').buffer });
    await start(manifest());
    expect(await service.loadCountryTier('US')).toBe(true); await settle();
    expect(asked).toEqual(['/cities/by-country/us.sqlite.zst?v=c1']);
    expect(written).toEqual([['country', '2022'], ['country', 'new-list']]);
  });
  it('a country with no list is a miss, not an error', async () => {
    await start(manifest());
    answer = () => ({ status: 404 });
    expect(await service.loadCountryTier('AQ')).toBe(false);
    expect(store('city_tiers').size).toBe(0);
  });
});

describe('city shards', () => {
  it('asked for under addr_version, then kept', async () => {
    await start(manifest());
    expect(await service.lookupCityShardTiles(7, 'main st')).toEqual(['shard']);
    expect(await service.lookupCityShardTiles(7, 'main st')).toEqual(['shard']);
    expect(asked).toEqual(['/addr/7.sqlite.zst?v=a1']);
  });
  it('one of an earlier build is fetched again', async () => {
    store('city_shards').set(7, { id: 7, data: new TextEncoder().encode('old').buffer });
    await start(manifest());
    expect(await service.lookupCityShardTiles(7, 'main st')).toEqual(['shard']);
    expect(store('city_shards').get(7)).toMatchObject({ version: 'a1' });
  });
  it('and used if the new one cannot be had', async () => {
    store('city_shards').set(7, { id: 7, data: new TextEncoder().encode('old').buffer });
    await start(manifest());
    answer = () => ({ status: 0 });
    expect(await service.lookupCityShardTiles(7, 'main st')).toEqual(['old']);
  });
  it('but dropped when the new build has none for the city', async () => {
    store('city_shards').set(7, { id: 7, data: new TextEncoder().encode('old').buffer });
    await start(manifest());
    answer = () => ({ status: 404 });
    expect(await service.lookupCityShardTiles(7, 'main st')).toEqual([]);
    expect(store('city_shards').has(7)).toBe(false);
  });
});
