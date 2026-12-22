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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';

/**
 * The lists of well-known places in the browser: a worker of their own, this browser's copy opened on any connection,
 * a download only where none is here, one at a time, checked against the compact manifest's checksum; after a miss both
 * downloaded in the background, on an unmetered connection only, the wish kept across reloads.
 *
 * The real service against a fake worker, an in-memory IndexedDB and a faked CDN.
 */
const stores = new Map<string, Map<unknown, Record<string, unknown>>>();
const store = (n: string) => { if (!stores.has(n)) stores.set(n, new Map()); return stores.get(n)!; };
vi.mock('idb', () => ({
  openDB: async () => ({
    get: async (n: string, k: unknown) => store(n).get(k),
    put: async (n: string, v: Record<string, unknown>) => { store(n).set(v.id, structuredClone(v)); },
    delete: async (n: string, k: unknown) => { store(n).delete(k); },
    count: async (n: string) => store(n).size,
    getAllKeys: async (n: string) => [...store(n).keys()],
  }),
}));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const FILES: Record<string, Uint8Array> = {
  'landmarks-1.sqlite.zst': new TextEncoder().encode('list one'),
  'landmarks-2.sqlite.zst': new TextEncoder().encode('list two, bigger'),
};
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let manifestTiers = () => [
  { tier: 1, file: 'landmarks-1.sqlite.zst', path: 'compact-v1/landmarks/landmarks-1.sqlite.zst', sha256: sha(FILES['landmarks-1.sqlite.zst']), sqlite_bytes: 1000 },
  { tier: 2, file: 'landmarks-2.sqlite.zst', path: 'compact-v1/landmarks/landmarks-2.sqlite.zst', sha256: sha(FILES['landmarks-2.sqlite.zst']), sqlite_bytes: 2000 },
];

/** What the landmark worker was given and asked: [tier, contents, size]. */
const written: Array<[number, string, number | undefined]> = [];
const workers: FakeWorker[] = [];
let holdWrites = false;
const heldWrites: Array<() => void> = [];
class FakeWorker {
  private listeners = new Set<(e: { data: unknown }) => void>();
  constructor() { workers.push(this); }
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  private reply(data: unknown) { queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); }); }
  postMessage(msg: { type: string; requestId?: string; tier?: number; data?: ArrayBuffer; size?: number; query?: string }) {
    const { requestId } = msg;
    switch (msg.type) {
      case 'initAbsurdSql': return this.reply({ type: 'absurdSqlReady' });
      case 'writeLandmarks': {
        const done = () => {
          written.push([msg.tier!, new TextDecoder().decode(msg.data!), msg.size]);
          this.reply({ type: 'landmarksWritten', tier: msg.tier, requestId });
        };
        return holdWrites ? void heldWrites.push(done) : done();
      }
      case 'searchLandmarks':
        return this.reply({ type: 'landmarksResult', results: [{ name: `found ${msg.query}` }], requestId });
      default: return this.reply({ type: 'error', message: `unexpected ${msg.type}`, requestId });
    }
  }
  terminate() {}
}
vi.stubGlobal('Worker', FakeWorker);

/** What was asked of the CDN, without the host. */
const asked: string[] = [];
let offline = false;
vi.stubGlobal('fetch', async (url: string) => {
  const path = String(url).replace(/^https:\/\/[^/]+\//, '');
  asked.push(path);
  if (offline) throw new TypeError('offline');
  if (path.startsWith('compact-v1/manifest-compact-v1.json')) {
    return { ok: true, status: 200, json: async () => ({ families: { landmarks: { version: 'lm7', tiers: manifestTiers() } } }) };
  }
  const name = Object.keys(FILES).find((f) => path.startsWith(`compact-v1/landmarks/${f}`));
  if (!name) return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  const bytes = FILES[name];
  return { ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer };
});

/** The browser's connection as Chromium says it, with its change event. */
const connection = Object.assign(new EventTarget(), { type: 'wifi', saveData: false });
const local = new Map<string, string>();
vi.stubGlobal('navigator', { connection, language: 'en-US', languages: ['en-US'], onLine: true });
vi.stubGlobal('localStorage', {
  getItem: (k: string) => local.get(k) ?? null,
  setItem: (k: string, v: string) => void local.set(k, v),
  removeItem: (k: string) => void local.delete(k),
});

type Service = typeof import('./service').geocodingService;
let service: Service;
let WANTED: string;
async function freshService(): Promise<Service> {
  vi.resetModules();
  const m = await import('./service');
  WANTED = m.LANDMARKS_WANTED;
  return m.geocodingService;
}
const landmarkFetches = () => asked.filter((p) => p.startsWith('compact-v1/landmarks/'));
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(async () => {
  stores.clear();
  written.length = 0;
  asked.length = 0;
  local.clear();
  workers.length = 0;
  holdWrites = false;
  heldWrites.length = 0;
  offline = false;
  connection.type = 'wifi';
  connection.saveData = false;
  service = await freshService();
});

afterEach(() => {
  service.destroy();
});

describe('after a search that found nothing', () => {
  it('both lists download in the background, checked, kept and opened in a worker of their own; the wish goes once both are here', async () => {
    service.fetchLandmarksAfterMiss();
    expect(local.get(WANTED)).toBe('1');
    await vi.waitFor(() => expect(written.length).toBe(2));
    expect(landmarkFetches()).toEqual([
      'compact-v1/landmarks/landmarks-1.sqlite.zst?v=lm7',
      'compact-v1/landmarks/landmarks-2.sqlite.zst?v=lm7',
    ]);
    expect(written).toEqual([[1, 'list one', 1000], [2, 'list two, bigger', 2000]]);
    expect(store('city_tiers').get('landmarks-1')).toMatchObject({ version: 'lm7', size: 1000 });
    expect(store('city_tiers').get('landmarks-2')).toMatchObject({ version: 'lm7', size: 2000 });
    await vi.waitFor(() => expect(local.has(WANTED)).toBe(false));
    expect(service.isLandmarksOpen(1) && service.isLandmarksOpen(2)).toBe(true);
    // Both here: another miss downloads nothing.
    service.fetchLandmarksAfterMiss();
    await settle();
    expect(landmarkFetches()).toHaveLength(2);
  });

  it('on a cellular or Save-Data connection waits for another, then downloads', async () => {
    connection.type = 'cellular';
    service.fetchLandmarksAfterMiss();
    await settle();
    expect(landmarkFetches()).toEqual([]);
    expect(local.get(WANTED)).toBe('1');
    connection.saveData = true;
    connection.type = 'wifi';
    connection.dispatchEvent(new Event('change'));
    await settle();
    expect(landmarkFetches()).toEqual([]);
    connection.saveData = false;
    connection.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(written.length).toBe(2));
    expect(local.has(WANTED)).toBe(false);
  });

  it('the wish outlives a reload: the next page downloads them', async () => {
    connection.type = 'cellular';
    service.fetchLandmarksAfterMiss();
    await settle();
    expect(local.get(WANTED)).toBe('1');
    service.destroy();
    connection.type = 'wifi';
    service = await freshService();
    await service.init();
    await vi.waitFor(() => expect(written.length).toBe(2));
    expect(local.has(WANTED)).toBe(false);
  });

  it('a download that failed keeps the wish', async () => {
    offline = true;
    service.fetchLandmarksAfterMiss();
    await settle();
    expect(written).toEqual([]);
    expect(local.get(WANTED)).toBe('1');
  });
});

describe('a list already in this browser', () => {
  it('opens on any connection without a download', async () => {
    store('city_tiers').set('landmarks-1', { id: 'landmarks-1', data: FILES['landmarks-1.sqlite.zst'].slice().buffer, version: 'lm7', size: 1000 });
    connection.type = 'cellular';
    expect(await service.loadLandmarks(1, false)).toBe(true);
    expect(written).toEqual([[1, 'list one', 1000]]);
    expect(landmarkFetches()).toEqual([]);
    // Not here, and not to be downloaded: shut.
    expect(await service.loadLandmarks(2, false)).toBe(false);
    expect(landmarkFetches()).toEqual([]);
  });

  it('of an earlier build answers, and is replaced behind it on an unmetered connection', async () => {
    store('city_tiers').set('landmarks-1', { id: 'landmarks-1', data: new TextEncoder().encode('old list').buffer, version: 'lm6', size: 900 });
    expect(await service.loadLandmarks(1, false)).toBe(true);
    await vi.waitFor(() => expect(written).toEqual([[1, 'old list', 900], [1, 'list one', 1000]]));
    expect(store('city_tiers').get('landmarks-1')).toMatchObject({ version: 'lm7' });
  });
});

describe('downloads', () => {
  it('one of a list at a time', async () => {
    const both = await Promise.all([service.loadLandmarks(1, true), service.loadLandmarks(1, true), service.loadLandmarks(1, true)]);
    expect(both).toEqual([true, true, true]);
    expect(landmarkFetches()).toEqual(['compact-v1/landmarks/landmarks-1.sqlite.zst?v=lm7']);
  });

  it('a file that does not match the manifest\'s checksum is neither kept nor opened', async () => {
    const real = manifestTiers;
    manifestTiers = () => real().map((t) => ({ ...t, sha256: '0'.repeat(64) }));
    try {
      expect(await service.loadLandmarks(1, true)).toBe(false);
      expect(written).toEqual([]);
      expect(store('city_tiers').has('landmarks-1')).toBe(false);
    } finally {
      manifestTiers = real;
    }
  });
});

describe('a search', () => {
  it('downloads list 1 on first use only where it may, and asks the lists open', async () => {
    expect(await service.searchLandmarks('eiffel tower', 5, {}, false)).toEqual([]);
    expect(landmarkFetches()).toEqual([]);
    const found = await service.searchLandmarks('eiffel tower', 5, {}, true);
    expect(found.map((p) => p.name)).toEqual(['found eiffel tower']);
    expect(landmarkFetches()).toEqual(['compact-v1/landmarks/landmarks-1.sqlite.zst?v=lm7']);
  });

  it('never waits for a list on its way: it answers from what is open', async () => {
    holdWrites = true;
    service.fetchLandmarksAfterMiss();
    await vi.waitFor(() => expect(heldWrites.length).toBe(1));
    const started = Date.now();
    expect(await service.searchLandmarks('eiffel tower', 5, {}, true)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    holdWrites = false;
    heldWrites.splice(0).forEach((done) => done());
    await vi.waitFor(() => expect(written.length).toBe(2));
    expect((await service.searchLandmarks('eiffel tower', 5, {}, true)).length).toBe(1);
  });

  it('a town\'s ranking asks both lists, and starts list 2 behind it where it may download', async () => {
    store('city_tiers').set('landmarks-1', { id: 'landmarks-1', data: FILES['landmarks-1.sqlite.zst'].slice().buffer, version: 'lm7', size: 1000 });
    const known = await service.landmarksIn('capitol', { lat: 38.58, lng: -121.49 }, true);
    expect(known.map((p) => p.name)).toEqual(['found capitol']);
    await vi.waitFor(() => expect(written.map((w) => w[0])).toEqual([1, 2]));
  });
});
