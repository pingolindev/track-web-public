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
 * touchArea: the area search marks the 3×3 tiles it already holds as just used
 * before it loads its ring, so the ring's loads close older tiles instead of
 * the ones this search is about to read.
 *
 * Driven through the real service against a fake worker with the real
 * protocol, touchTiles included, and room for three tiles. IndexedDB is
 * unavailable, so every load is a download from a faked CDN.
 */
vi.mock('idb', () => ({ openDB: async () => { throw new Error('no IndexedDB here'); } }));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const ROOM = 3;
const downloads: string[] = [];
/** Every message the service sent the worker, by type. */
const posted: string[] = [];

class FakeWorker {
  private listeners = new Set<(e: { data: unknown }) => void>();
  private tiles = new Map<string, true>();
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  private reply(data: unknown) { queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); }); }
  postMessage(msg: { type: string; requestId?: string; tileId?: string }) {
    const { requestId } = msg;
    posted.push(msg.type);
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
        for (const id of (msg as unknown as { tileIds: string[] }).tileIds) {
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
const D2 = { lat: -33.8688, lng: 151.2093 };
/** The cell just north of A's: one of its eight neighbours. */
const A_NORTH = { lat: A.lat + 0.18, lng: A.lng };
const cell = (p: { lat: number; lng: number }) => encode(p.lat, p.lng, 4);

beforeAll(async () => {
  ({ geocodingService } = await import('./service'));
  const tiles = Object.fromEntries([A, B, C, D2, A_NORTH].map((p) => [cell(p), { file: `${cell(p)}.sqlite.zst`, size: 0 }]));
  (geocodingService as unknown as { tileManifest: unknown }).tileManifest = {
    version: '4.0', updated_at: 't', precision: 4, tiles, baseUrl: 'tiles/', pois: {}, poisVersion: '',
  };
});

describe('touchArea keeps the area\'s own tiles out of the next eviction', () => {
  it('touched, the oldest tile outlives a newer one when a fourth loads', async () => {
    await geocodingService.reverseGeocode(A.lat, A.lng); // oldest
    await geocodingService.reverseGeocode(B.lat, B.lng);
    await geocodingService.reverseGeocode(C.lat, C.lng);
    await geocodingService.touchArea(cell(A)); // A is now the most recent
    await geocodingService.reverseGeocode(D2.lat, D2.lng); // room for three: one goes
    expect(geocodingService.getLoadedTileIds().sort()).toEqual([cell(A), cell(C), cell(D2)].sort());
    // …and A answers without a second download.
    expect((await geocodingService.reverseGeocode(A.lat, A.lng))?.text).toBe(`address in ${cell(A)}`);
    expect(downloads.filter((d) => d === `${cell(A)}.sqlite.zst`)).toHaveLength(1);
  });

  it('the neighbours too: a neighbour loaded before the others outlives them', async () => {
    expect(cell(A_NORTH)).not.toBe(cell(A));
    await geocodingService.reverseGeocode(A_NORTH.lat, A_NORTH.lng); // the oldest now
    await geocodingService.reverseGeocode(B.lat, B.lng);
    await geocodingService.touchArea(cell(A)); // A and its northern neighbour
    await geocodingService.reverseGeocode(C.lat, C.lng);
    expect(geocodingService.getLoadedTileIds()).toContain(cell(A_NORTH));
    expect(geocodingService.getLoadedTileIds()).not.toContain(cell(B));
  });

  it('nothing loaded there: no message to the worker at all', async () => {
    const before = posted.length;
    await geocodingService.touchArea('zzzz');
    expect(posted.length).toBe(before);
    await geocodingService.touchArea(cell(C));
    expect(posted.slice(before)).toEqual(['touchTiles']);
  });
});
