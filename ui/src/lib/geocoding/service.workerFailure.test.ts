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

/**
 * A tab left open across a deploy asks for its own build's search-worker
 * file, which the deploy removed. The Worker fires 'error' at once. If
 * nothing listened, every call would wait out the 15 s init timeout while
 * the search box said "Searching…".
 *
 * The failure is taken at once, the page stops asking, the searches say the
 * service isn't available, and the page's recovery (main.tsx: reload once if
 * a deploy is why) is told. Driven through the real service with fake
 * Workers.
 */
vi.mock('idb', () => ({ openDB: async () => { throw new Error('no IndexedDB here'); } }));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

let made = 0;
let terminated = 0;
let mode: 'fails' | 'silent' | 'starts' = 'fails';

class FakeWorker {
  private listeners = new Map<string, Set<(e: unknown) => void>>();
  constructor() {
    made++;
    // A worker whose file 404s fires 'error' on the Worker, after the page
    // has had its turn to listen.
    if (mode === 'fails') queueMicrotask(() => this.fire('error', { type: 'error' }));
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) { this.listeners.get(type)?.delete(fn); }
  private fire(type: string, e: unknown) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e); }
  postMessage(msg: { type?: string }) {
    // A missing file runs nothing, so it never answers; one that loads says it is ready.
    if (mode === 'starts' && msg?.type === 'initAbsurdSql') queueMicrotask(() => this.fire('message', { data: { type: 'absurdSqlReady' } }));
  }
  terminate() { terminated++; }
}
vi.stubGlobal('Worker', FakeWorker);

const load = async () => {
  vi.resetModules();
  return import('./service');
};

beforeEach(() => {
  made = 0;
  terminated = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the search worker can\'t load its file', () => {
  it('a search fails at once, the service says it can\'t search, and the page is told once', async () => {
    mode = 'fails';
    const { geocodingService, configureWorkerLoadFailure } = await load();
    const told: unknown[] = [];
    configureWorkerLoadFailure((e) => told.push(e));
    vi.useFakeTimers();
    let done = false;
    const search = geocodingService.search('berlin').then((rows) => { done = true; return rows; });
    // Well before the 15 s init timeout.
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
    expect(await search).toEqual([]);
    expect(geocodingService.isUnavailable()).toBe(true);
    expect(told).toEqual([{ type: 'error' }]);
    expect(terminated).toBe(1);
  });

  it('the page stops asking: no new worker, no second wait, for the rest of the page', async () => {
    mode = 'fails';
    const { geocodingService, configureWorkerLoadFailure } = await load();
    const told: unknown[] = [];
    configureWorkerLoadFailure((e) => told.push(e));
    await geocodingService.search('berlin');
    await geocodingService.search('munich');
    expect(await geocodingService.reverseGeocode(52.52, 13.405)).toBeNull();
    expect(made).toBe(1);
    expect(told).toHaveLength(1);
  });
});

describe('a page whose worker can\'t start fetches no tile it can\'t use', () => {
  it('the area\'s, a town\'s or a member\'s tile: nothing read, nothing fetched', async () => {
    mode = 'fails';
    const fetched: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetched.push(String(url));
      return new Response(new ArrayBuffer(8), { status: 200 });
    }));
    const { geocodingService } = await load();
    await geocodingService.search('berlin');
    expect(geocodingService.isUnavailable()).toBe(true);
    // The manifest the page fetched at start-up.
    (geocodingService as unknown as { tileManifest: unknown }).tileManifest = {
      version: '4.0', updated_at: 'u', precision: 5, baseUrl: 'tiles/',
      tiles: { '9q8yy': { file: '9q8yy.sqlite.zst', size: 4_400_000 } },
    };
    expect(await geocodingService.ensureTileLoaded('9q8yy')).toBe(false);
    expect(await geocodingService.ensureTileAndNeighborsLoaded('9q8yy')).toEqual(new Set());
    await geocodingService.preloadTilesForLocations([{ lat: 37.7749, lng: -122.4194 }]);
    expect(fetched).toEqual([]);
    expect(made).toBe(1);
    vi.unstubAllGlobals();
    vi.stubGlobal('Worker', FakeWorker);
  });
});

describe('back online', () => {
  it('the worker gets one more start (a file that failed offline may load now)', async () => {
    mode = 'fails';
    const win = new EventTarget();
    vi.stubGlobal('window', win);
    const { geocodingService } = await load();
    await geocodingService.search('berlin');
    expect(geocodingService.isUnavailable()).toBe(true);
    win.dispatchEvent(new Event('online'));
    expect(geocodingService.isUnavailable()).toBe(false);
    await geocodingService.search('berlin');
    expect(made).toBe(2);
    vi.unstubAllGlobals();
    vi.stubGlobal('Worker', FakeWorker);
  });
});

describe('a file that failed to load gets one more start, half a minute later', () => {
  it('a page loading mid-rollout: no start before 30 s, one at 30 s, and it can search again', async () => {
    mode = 'fails';
    vi.useFakeTimers();
    const { geocodingService, WORKER_LOAD_RETRY_MS } = await load();
    expect(WORKER_LOAD_RETRY_MS).toBe(30_000);
    const first = geocodingService.search('berlin');
    await vi.advanceTimersByTimeAsync(10);
    await first;
    expect(made).toBe(1);
    // Every server has the file by now.
    mode = 'starts';
    await vi.advanceTimersByTimeAsync(WORKER_LOAD_RETRY_MS - 1_000);
    await geocodingService.search('munich');
    expect(made).toBe(1);
    expect(geocodingService.isUnavailable()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    const again = geocodingService.search('munich');
    await vi.advanceTimersByTimeAsync(10);
    await again;
    expect(made).toBe(2);
    expect(geocodingService.isUnavailable()).toBe(false);
  });

  it('only one: a second load failure stays failed, however long after', async () => {
    mode = 'fails';
    vi.useFakeTimers();
    const { geocodingService, WORKER_LOAD_RETRY_MS } = await load();
    const told: unknown[] = [];
    const { configureWorkerLoadFailure } = await import('./service');
    configureWorkerLoadFailure((e) => told.push(e));
    void geocodingService.search('berlin');
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(WORKER_LOAD_RETRY_MS);
    void geocodingService.search('berlin');
    await vi.advanceTimersByTimeAsync(10);
    expect(made).toBe(2);
    // The page's recovery hears the second failure too (a deploy may be why by now).
    expect(told).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(WORKER_LOAD_RETRY_MS * 4);
    void geocodingService.search('berlin');
    await vi.advanceTimersByTimeAsync(10);
    expect(made).toBe(2);
    expect(geocodingService.isUnavailable()).toBe(true);
  });
});

describe('the search worker never says it is ready', () => {
  it('after the 15 s timeout, the same: it can\'t search, and no more 15 s waits; a deploy isn\'t the reason, so the page is not told', async () => {
    mode = 'silent';
    const { geocodingService, configureWorkerLoadFailure } = await load();
    const told: unknown[] = [];
    configureWorkerLoadFailure((e) => told.push(e));
    vi.useFakeTimers();
    const first = geocodingService.search('berlin');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await first).toEqual([]);
    expect(geocodingService.isUnavailable()).toBe(true);
    let second = false;
    void geocodingService.search('munich').then(() => { second = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(second).toBe(true);
    expect(made).toBe(1);
    expect(told).toHaveLength(0);
    // No later start for it either: each would wait out the 15 s again.
    await vi.advanceTimersByTimeAsync(60_000);
    void geocodingService.search('munich');
    await vi.advanceTimersByTimeAsync(10);
    expect(made).toBe(1);
  });
});

describe('the service is not marked for a worker that starts', () => {
  it('control: a fresh service can search', async () => {
    const { geocodingService } = await load();
    expect(geocodingService.isUnavailable()).toBe(false);
  });
});
