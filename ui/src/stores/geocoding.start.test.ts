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
 * The geocoder (its worker, the SQLite wasm and the 3.4 MB tile manifest) starts
 * on first use, not when the map mounts. So a search and an address lookup may
 * ask at once, and must share one start; and what reads the service directly
 * (smartSearch) waits for the start, but never once it is done.
 */

const { service } = vi.hoisted(() => ({
  service: {
    init: vi.fn(async () => {}),
    fetchTileManifest: vi.fn(async () => {}),
    onTileStateChange: vi.fn(() => () => {}),
    getLoadedTileIds: vi.fn(() => []),
  },
}));
vi.mock('../lib/geocoding/service', () => ({ geocodingService: service, formatSize: () => '' }));
vi.mock('./config', () => ({ ensureConfigLoaded: async () => ({ geocoding: { cdnUrl: 'https://geocoding.example.test' } }) }));

async function freshStore() {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  return (await import('./geocoding')).geocodingStore;
}

beforeEach(() => {
  service.init.mockReset();
  service.init.mockImplementation(async () => {});
  service.fetchTileManifest.mockClear();
  service.onTileStateChange.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('the geocoder starts on first use', () => {
  it('nothing starts it by itself', async () => {
    await freshStore();
    expect(service.init).not.toHaveBeenCalled();
    expect(service.fetchTileManifest).not.toHaveBeenCalled();
  });

  it('two asking at once share one start', async () => {
    const store = await freshStore();
    let finish!: () => void;
    service.init.mockImplementation(() => new Promise<void>((r) => (finish = r)));
    const a = store.init();
    const b = store.init();
    finish();
    await Promise.all([a, b]);
    expect(service.init).toHaveBeenCalledTimes(1);
    expect(service.fetchTileManifest).toHaveBeenCalledTimes(1);
    expect(service.fetchTileManifest).toHaveBeenCalledWith('https://geocoding.example.test');
    expect(service.onTileStateChange).toHaveBeenCalledTimes(1);
    expect(store.isInitialized()).toBe(true);
  });

  it('a search waits for the start, then runs', async () => {
    const store = await freshStore();
    const order: string[] = [];
    service.fetchTileManifest.mockImplementation(async () => void order.push('manifest'));
    const answer = await store.whenStarted(async () => (order.push('search'), 'rows'));
    expect(answer).toBe('rows');
    expect(order).toEqual(['manifest', 'search']);
  });

  it('started already: the search runs at once, waiting on nothing', async () => {
    const store = await freshStore();
    await store.init();
    const search = vi.fn(async () => 'rows');
    const answer = store.whenStarted(search);
    expect(search).toHaveBeenCalledTimes(1);
    expect(await answer).toBe('rows');
    expect(service.init).toHaveBeenCalledTimes(1);
  });

  it('a start that fails still lets the search answer, and the next use tries the start again', async () => {
    const store = await freshStore();
    service.init.mockImplementationOnce(async () => {
      throw new Error('worker failed');
    });
    expect(await store.whenStarted(async () => 'unavailable')).toBe('unavailable');
    expect(store.isInitialized()).toBe(false);
    await store.init();
    expect(service.init).toHaveBeenCalledTimes(2);
    expect(store.isInitialized()).toBe(true);
  });
});
