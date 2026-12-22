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
import type { GeocodingResult } from '../lib/geocoding/types';

/**
 * `geocodingStore.search` is what the destination dialog calls: the tiles
 * loaded in this tab, nothing sent anywhere. An older build's stored switch for
 * the server-side lookup is dropped when the store loads.
 */

const { service } = vi.hoisted(() => ({
  service: {
    init: vi.fn(async () => {}),
    fetchTileManifest: vi.fn(async () => {}),
    onTileStateChange: vi.fn(() => () => {}),
    getLoadedTileIds: vi.fn(() => []),
    search: vi.fn(),
  },
}));
vi.mock('../lib/geocoding/service', () => ({ geocodingService: service, formatSize: () => '' }));
vi.mock('./config', () => ({ ensureConfigLoaded: async () => ({ geocoding: {} }) }));

const row: GeocodingResult = {
  text: 'Starbucks, Santa Clara, CA, USA',
  lat: 37.3385,
  lng: -121.9949,
  resultType: 'poi',
  confidence: 0.5,
  name: 'Starbucks',
};

function freshStore() {
  const store = new Map<string, string>([['geocoding-use-server', 'true']]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  return { store, load: async () => (await import('./geocoding')).geocodingStore };
}

beforeEach(() => {
  service.search.mockReset();
  service.init.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('geocodingStore.search', () => {
  it('searches the tiles, starting the geocoder first', async () => {
    const geocodingStore = await freshStore().load();
    service.search.mockResolvedValue([row]);
    expect(await geocodingStore.search('star', 5)).toEqual([row]);
    expect(service.init).toHaveBeenCalledTimes(1);
    expect(service.search).toHaveBeenCalledWith('star', 5);
  });

  it('drops the stored switch of the server-side lookup', async () => {
    const { store, load } = freshStore();
    await load();
    expect(store.has('geocoding-use-server')).toBe(false);
  });
});
