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

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { encode } from './geohash';

/**
 * The geocoding worker keeps a bounded set of tiles and closes the least
 * recently used. Its load reply lists what it evicted, and the service forgets
 * those, so a later lookup loads the tile again. A service that still thought
 * a closed tile was loaded would get "Tile X not loaded" for every reverse
 * lookup there, for the rest of the session.
 *
 * Driven through the real service against a fake worker that keeps the real
 * worker's protocol (request ids, tileWritten/tileReady/reverseTileResult,
 * "Tile X not loaded") with room for two tiles. IndexedDB is unavailable, so
 * every load is a download from a faked CDN.
 */
vi.mock('idb', () => ({ openDB: async () => { throw new Error('no IndexedDB here'); } }));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const ROOM = 2;
const downloads: string[] = [];

class FakeWorker {
  private listeners = new Set<(e: { data: unknown }) => void>();
  private tiles = new Map<string, true>();
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  private reply(data: unknown) { queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); }); }
  postMessage(msg: { type: string; requestId?: string; tileId?: string; tileIds?: string[] }) {
    const { requestId } = msg;
    switch (msg.type) {
      case 'initAbsurdSql':
        this.reply({ type: 'absurdSqlReady' });
        break;
      case 'writeTile': {
        this.tiles.delete(msg.tileId!);
        this.tiles.set(msg.tileId!, true);
        const evicted: string[] = [];
        while (this.tiles.size > ROOM) {
          const oldest = this.tiles.keys().next().value as string;
          this.tiles.delete(oldest);
          evicted.push(oldest);
        }
        this.reply({ type: 'tileWritten', tileId: msg.tileId, evicted, requestId });
        break;
      }
      case 'touchTiles':
        for (const id of msg.tileIds ?? []) {
          if (this.tiles.delete(id)) this.tiles.set(id, true);
        }
        this.reply({ type: 'tilesTouched', requestId });
        break;
      case 'openTile':
        this.reply(this.tiles.has(msg.tileId!) ? { type: 'tileReady', tileId: msg.tileId, requestId } : { type: 'error', message: `Tile ${msg.tileId} not loaded`, requestId });
        break;
      case 'reverseTile':
        if (!this.tiles.has(msg.tileId!)) {
          this.reply({ type: 'error', message: `Tile ${msg.tileId} not loaded`, requestId });
        } else {
          this.tiles.delete(msg.tileId!); this.tiles.set(msg.tileId!, true); // touch
          this.reply({ type: 'reverseTileResult', result: { text: `address in ${msg.tileId}`, lat: 0, lng: 0, resultType: 'address', confidence: 1 }, requestId });
        }
        break;
      default:
        this.reply({ type: 'error', message: `unexpected ${msg.type}`, requestId });
    }
  }
  terminate() {}
}

vi.stubGlobal('Worker', FakeWorker);
vi.stubGlobal('fetch', async (url: string) => {
  downloads.push(String(url).split('/').pop()!.split('?')[0]);
  return { ok: true, statusText: 'OK', headers: { get: () => '16' }, arrayBuffer: async () => new ArrayBuffer(16) };
});

let geocodingService: typeof import('./service').geocodingService;
const A = { lat: 37.7749, lng: -122.4194 };
const B = { lat: 40.7549, lng: -73.984 };
const C = { lat: 51.5072, lng: -0.1276 };
const cell = (p: { lat: number; lng: number }) => encode(p.lat, p.lng, 4);

beforeAll(async () => {
  ({ geocodingService } = await import('./service'));
  const tiles = Object.fromEntries([A, B, C].map((p) => [cell(p), { file: `${cell(p)}.sqlite.zst`, size: 0 }]));
  (geocodingService as unknown as { tileManifest: unknown }).tileManifest = {
    version: '4.0', updated_at: 't', precision: 4, tiles, baseUrl: 'tiles/', pois: {}, poisVersion: '',
  };
});

describe('a tile the worker evicted is loaded again, not asked for', () => {
  it('a lookup in a tile evicted since answers, after loading it again', async () => {
    expect((await geocodingService.reverseGeocode(A.lat, A.lng))?.text).toBe(`address in ${cell(A)}`);
    await geocodingService.reverseGeocode(B.lat, B.lng);
    // Room for two: loading C evicts A, and the service is told.
    await geocodingService.reverseGeocode(C.lat, C.lng);
    expect(geocodingService.getLoadedTileIds()).not.toContain(cell(A));

    const again = await geocodingService.reverseGeocode(A.lat, A.lng);
    expect(again?.text).toBe(`address in ${cell(A)}`);
    expect(downloads.filter((d) => d === `${cell(A)}.sqlite.zst`)).toHaveLength(2);
    // …which evicted the least recently used in turn, and the service knows that too.
    expect(geocodingService.getLoadedTileIds().sort()).toEqual([cell(A), cell(C)].sort());
  });
});

describe('a tile asked for again is the most recently used', () => {
  it('the next tile loaded closes another, not the one asked for again', async () => {
    // A town's search asks for its tiles together; one loaded by an earlier search was closed by the next load
    // before the search read it ("311 union street san francisco" on Android).
    await geocodingService.ensureTileLoaded(cell(A));
    await geocodingService.ensureTileLoaded(cell(B));
    expect(geocodingService.getLoadedTileIds().sort()).toEqual([cell(A), cell(B)].sort());
    await geocodingService.ensureTileLoaded(cell(A)); // loaded already: asked for again
    await geocodingService.ensureTileLoaded(cell(C)); // room for two: one goes
    expect(geocodingService.getLoadedTileIds().sort()).toEqual([cell(A), cell(C)].sort());
  });
});
