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
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

// The worldwide name index as the service reads it from the CDN (nameIndexCells): the manifest, a pack's header once a
// version, a chunk a key; only an index built from this page's tiles; nothing once this page's geocoding is shut down,
// and nothing kept of what was asked.

vi.mock('idb', () => ({
  openDB: async () => ({
    get: async () => undefined, put: async () => {}, delete: async () => {}, count: async () => 0, getAllKeys: async () => [],
  }),
}));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const FIXTURE = join(__dirname, '__fixtures__', 'name-index');
const NAMES = JSON.parse(readFileSync(join(FIXTURE, 'manifest-names-v1.json'), 'utf8')) as { version: string; tiles_version: string };
const CELLS = JSON.parse(readFileSync(join(FIXTURE, 'cells.json'), 'utf8')) as string[];
const PACKS = Object.fromEntries(readdirSync(join(FIXTURE, NAMES.version))
  .map((f) => [`/names-v1/${NAMES.version}/${f}`, new Uint8Array(readFileSync(join(FIXTURE, NAMES.version, f)))]));
const MANIFEST = {
  version: '4.0', updated_at: 'u1', precision: 4, tiles: [...CELLS].reverse(), tiles_version: 't1',
  pois: [], pois_version: 'p1', cities: ['tier1'], cities_version: 'c1', addr_version: 'a1',
};

const asked: string[] = [];
let files: Record<string, Uint8Array | object> = {};
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  const path = String(url).replace(/^https:\/\/[^/]+/, '').split('?')[0];
  const range = (init?.headers as Record<string, string> | undefined)?.Range;
  asked.push(range ? `${path} ${range}` : path);
  const f = files[path];
  const reply = (status: number, bytes?: Uint8Array, json?: unknown) => ({
    ok: status >= 200 && status < 300, status, statusText: String(status), headers: { get: () => null }, body: null,
    arrayBuffer: async () => (bytes ?? new Uint8Array()).slice().buffer, json: async () => json,
  });
  if (f === undefined) return reply(404);
  if (!(f instanceof Uint8Array)) return reply(200, undefined, f);
  const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
  return m ? reply(206, f.slice(Number(m[1]), Number(m[2]) + 1)) : reply(200, f);
});
const switches: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => switches[k] ?? null, setItem: () => {}, removeItem: () => {} });

const SF = { lat: 37.7749, lng: -122.4194 };

async function start(names: object = NAMES) {
  files = { '/manifest-v4.json': MANIFEST, '/names-v1/manifest-names-v1.json': names, ...PACKS };
  vi.resetModules();
  const { geocodingService } = await import('./service');
  await geocodingService.fetchTileManifest();
  asked.length = 0;
  return geocodingService;
}

beforeEach(() => {
  for (const k of Object.keys(switches)) delete switches[k];
});

describe('the name index read from the CDN', () => {
  it('is not asked while off', async () => {
    const service = await start();
    expect(await service.nameIndexCells('zuni cafe', SF, 'US', 3)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('names the cells for the words: the manifest once, a header once, a chunk a key', async () => {
    switches['geocoding-names'] = 'true';
    const service = await start();
    expect(await service.nameIndexCells('zuni cafe', SF, 'US', 3)).toEqual(['9q8yy', 'c20f']);
    expect(asked.map((a) => a.replace(/bytes=\d+-\d+$/, (r) => (r === 'bytes=0-8207' ? r : 'chunk')))).toEqual([
      '/names-v1/manifest-names-v1.json',
      expect.stringMatching(new RegExp(`^/names-v1/${NAMES.version}/[0-9a-f]{2}\\.bin bytes=0-8207$`)),
      expect.stringMatching(new RegExp(`^/names-v1/${NAMES.version}/[0-9a-f]{2}\\.bin chunk$`)),
    ]);
    asked.length = 0;
    expect(await service.nameIndexCells('Zuni Café', SF, 'US', 1)).toEqual(['9q8yy']);
    expect(asked.map((a) => a.endsWith('bytes=0-8207') || a.includes('manifest'))).toEqual([false]);
  });

  it('is not read when built from other tiles than this page has', async () => {
    switches['geocoding-names'] = 'true';
    const service = await start({ ...NAMES, tiles_version: 't0' });
    expect(await service.nameIndexCells('zuni cafe', SF, 'US', 3)).toEqual([]);
    expect(asked).toEqual(['/names-v1/manifest-names-v1.json']);
  });

  it('asks nothing once shut down, and keeps nothing of what was asked', async () => {
    switches['geocoding-names'] = 'true';
    const service = await start();
    await service.nameIndexCells('zuni cafe', SF, 'US', 3);
    service.shutDown();
    const kept = service as unknown as { names: unknown; namesHeaders: Map<string, Uint8Array>; namesCells: unknown };
    expect([kept.names, kept.namesHeaders.size, kept.namesCells]).toEqual([null, 0, null]);
    asked.length = 0;
    expect(await service.nameIndexCells('zuni cafe', SF, 'US', 3)).toEqual([]);
    expect(asked).toEqual([]);
  });
});
