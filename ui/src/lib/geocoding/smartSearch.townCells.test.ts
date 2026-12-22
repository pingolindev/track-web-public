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
import type { CityResult, GeocodingResult } from './types';

/**
 * A query that names its town after a comma ("1 Infinite Loop, Cupertino") is
 * searched in that town's tiles: the town's address shard (the tiles that hold
 * the term), else the cities index's tile_ids. That index leaves out a split
 * cell: San Francisco's tile_ids have no 9q8y child and Cupertino's
 * ('9q95,9q9m') no 9q9h one, though tile_id is 9q8yy / 9q9hr. On those alone
 * "anything, San Francisco" would never search downtown, nor would "1 Infinite
 * Loop, Cupertino" be found: the address data labels it San Jose, so it is not
 * in Cupertino's shard.
 *
 * So the town's own cell, resolved from its point through the manifest, and
 * its eight neighbours are always searched too, through the bounded loader.
 * A fake service: cells hold rows, a shard answers per term.
 */
const { tiles, loaded } = vi.hoisted(() => ({
  loaded: new Set<string>(),
  tiles: {
    search: vi.fn(),
    searchCities: vi.fn(),
    searchInTiles: vi.fn(),
    ensureTileLoaded: vi.fn(),
    ensureTileAndNeighborsLoaded: vi.fn(),
    ensurePoiTilesLoaded: vi.fn(),
    poiRingTileIds: vi.fn(),
    lookupCityShardTiles: vi.fn(),
    reverseGeocode: vi.fn(),
    findTileForCoordinates: vi.fn(),
    getLoadedTileIds: vi.fn(),
    // The worker started (the "can't search" state is its own test).
    isUnavailable: vi.fn(() => false),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import { smartSearch } from './smartSearch';

const row = (text: string, lat: number, lng: number): GeocodingResult => ({ text, lat, lng, resultType: 'address', confidence: 1 });
const INFINITE_LOOP = row('1 Infinite Loop', 37.331684, -122.030372); // in 9q9hr, city "San Jose" in the data
const CUPERTINO = {
  geonameId: 5341145, name: 'Cupertino', asciiName: 'Cupertino', countryCode: 'US', admin1: 'CA', population: 60000,
  lat: 37.323, lng: -122.0322, tileId: '9q9hr', tileIds: ['9q95', '9q9m'], hasShard: true,
} as CityResult;

/** What each cell holds, by the words it matches. */
const CELLS: Record<string, Array<{ words: string; row: GeocodingResult }>> = {
  '9q9hr': [{ words: '1 infinite loop', row: INFINITE_LOOP }],
  '9q95': [],
  '9q9m': [],
};
const NEIGHBOURS: Record<string, string[]> = { '9q9hr': ['9q9hx', '9q9k8', '9q9k2', '9q9k0', '9q9hp', '9q9hn', '9q9hq', '9q9hw'] };

beforeEach(() => {
  loaded.clear();
  for (const fn of Object.values(tiles)) fn.mockReset();
  tiles.search.mockResolvedValue([]); // nothing loaded matches
  tiles.searchCities.mockImplementation(async (q: string) => (q.toLowerCase() === 'cupertino' ? [CUPERTINO] : []));
  tiles.lookupCityShardTiles.mockResolvedValue([]); // the shard has no "infinite" street
  tiles.ensureTileLoaded.mockImplementation(async (id: string) => { loaded.add(id); return true; });
  tiles.ensureTileAndNeighborsLoaded.mockImplementation(async (id: string) => {
    const ids = [id, ...(NEIGHBOURS[id] ?? [])];
    ids.forEach((x) => loaded.add(x));
    return new Set(ids);
  });
  tiles.findTileForCoordinates.mockImplementation(() => ({ tileId: '9q9hr', tileInfo: {} }));
  tiles.searchInTiles.mockImplementation(async (q: string, limit: number, ids: string[]) =>
    ids.flatMap((id) => (CELLS[id] ?? []).filter((c) => q.toLowerCase().includes(c.words)).map((c) => c.row)).slice(0, limit));
});

describe('the comma path searches the town\'s own cell and its neighbours', () => {
  it('"1 Infinite Loop, Cupertino": found in the town\'s own cell, which the index\'s tile_ids leave out', async () => {
    const result = await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    expect(result.addresses[0]).toEqual(INFINITE_LOOP);
    expect(result.scopedTo?.name).toBe('Cupertino');
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9q9hr');
    const ids = tiles.searchInTiles.mock.calls[0][2] as string[];
    expect(ids).toEqual(expect.arrayContaining(['9q95', '9q9m', '9q9hr', ...NEIGHBOURS['9q9hr']]));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('control, without the town\'s cell (the tile_ids alone): nothing', async () => {
    tiles.ensureTileAndNeighborsLoaded.mockResolvedValue(new Set<string>());
    const result = await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    expect(result.addresses).toEqual([]);
    expect(result.scopedTo?.name).toBe('Cupertino');
  });

  it('the cell comes from the town\'s point through the manifest, not the index\'s stored id', async () => {
    tiles.findTileForCoordinates.mockImplementation(() => ({ tileId: '9q9hr-now', tileInfo: {} }));
    await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    expect(tiles.findTileForCoordinates).toHaveBeenCalledWith(CUPERTINO.lat, CUPERTINO.lng);
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9q9hr-now');
  });

  it('…and the stored id when the manifest has nothing there', async () => {
    tiles.findTileForCoordinates.mockReturnValue(null);
    await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9q9hr');
  });

  it('with a shard that knows the term: the town\'s cells first, then the shard\'s, once each', async () => {
    // First, because the worker keeps the first row of a name in a town: a
    // chain's store nearest the centre is the one kept.
    tiles.lookupCityShardTiles.mockResolvedValue(['9q9hr', '9q9k3']);
    await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    const ids = tiles.searchInTiles.mock.calls[0][2] as string[];
    expect(ids.slice(0, 9)).toEqual(['9q9hr', ...NEIGHBOURS['9q9hr']]);
    expect(ids.slice(9)).toEqual(['9q9k3']);
    expect(new Set(ids).size).toBe(ids.length);
    // The index's tile_ids are the fallback for a shard that knows nothing.
    expect(ids).not.toContain('9q95');
  });

  it('ranked like the area search, from the town\'s centre: the place named exactly first, before a nearer namesake', async () => {
    const view = { text: 'Coit Tower & Bay Bridge view', lat: 37.326, lng: -122.0322, resultType: 'poi', confidence: 1.5, name: 'Coit Tower & Bay Bridge view', source: 'osm' } as GeocodingResult;
    const tower = { text: 'Coit Tower', lat: 37.333, lng: -122.0322, resultType: 'poi', confidence: 1.5, name: 'Coit Tower', source: 'osm' } as GeocodingResult;
    CELLS['9q9hr'].push({ words: 'coit tower', row: view }, { words: 'coit tower', row: tower });
    try {
      const result = await smartSearch('Coit Tower, Cupertino', { allowFallback: true });
      expect(result.addresses.map((r) => r.name)).toEqual(['Coit Tower', 'Coit Tower & Bay Bridge view']);
    } finally {
      CELLS['9q9hr'].splice(1);
    }
  });

  it('…but a chain\'s name, marked by the worker, is not lifted: of its stores, nearest the centre first', async () => {
    const near = { text: 'Safeway', lat: 37.325, lng: -122.032, resultType: 'poi', confidence: 1.5, name: 'Safeway', source: 'overture' } as GeocodingResult;
    const store = { text: 'Safeway', lat: 37.36, lng: -122.032, resultType: 'poi', confidence: 1.5, name: 'Safeway', source: 'osm', nameSpread: true } as GeocodingResult;
    CELLS['9q9hr'].push({ words: 'safeway', row: store }, { words: 'safeway', row: near });
    try {
      const result = await smartSearch('Safeway, Cupertino', { allowFallback: true });
      expect(result.addresses.map((r) => r.lat)).toEqual([37.325, 37.36]);
    } finally {
      CELLS['9q9hr'].splice(1);
    }
  });

  it('of rows that match alike, the one named as typed comes first, as on Android: Safeway before a nearer Safeway Pharmacy', async () => {
    const pharmacy = { text: 'Safeway Pharmacy', lat: 37.325, lng: -122.032, resultType: 'poi', confidence: 1.5, name: 'Safeway Pharmacy', source: 'overture' } as GeocodingResult;
    const store = { text: 'Safeway', lat: 37.36, lng: -122.032, resultType: 'poi', confidence: 1.5, name: 'Safeway', source: 'osm', nameSpread: true } as GeocodingResult;
    CELLS['9q9hr'].push({ words: 'safeway', row: store }, { words: 'safeway', row: pharmacy });
    try {
      const result = await smartSearch('Safeway, Cupertino', { allowFallback: true });
      expect(result.addresses.map((r) => r.name)).toEqual(['Safeway', 'Safeway Pharmacy']);
    } finally {
      CELLS['9q9hr'].splice(1);
    }
  });

  it('asks the worker for as many rows as the area search, now that more tiles are searched', async () => {
    await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    expect(tiles.searchInTiles.mock.calls[0][1]).toBe(100);
  });
});
