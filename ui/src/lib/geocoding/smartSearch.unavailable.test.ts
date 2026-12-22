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
import type { GeocodingResult } from './types';

/**
 * What the search boxes are told when the tiles have nothing, and when the
 * local geocoder could not start on this page: an empty answer is then
 * "can't search", not "nothing there".
 */

const { tiles } = vi.hoisted(() => ({
  tiles: {
    search: vi.fn(),
    searchCities: vi.fn(),
    searchInTiles: vi.fn(),
    ensureTileLoaded: vi.fn(),
    ensureTileAndNeighborsLoaded: vi.fn(),
    lookupCityShardTiles: vi.fn(),
    reverseGeocode: vi.fn(),
    findTileForCoordinates: vi.fn(),
    isUnavailable: vi.fn(() => false),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import { smartSearch } from './smartSearch';

const starbucks: GeocodingResult = {
  text: 'Starbucks, Santa Clara, CA, USA',
  lat: 37.3385,
  lng: -121.9949,
  resultType: 'poi',
  confidence: 0.5,
  name: 'Starbucks',
  city: 'Santa Clara',
  state: 'CA',
  country: 'USA',
  address: '3551 Homestead Road',
};
const tileRow: GeocodingResult = {
  text: 'Star Street',
  lat: 37.33,
  lng: -122.0,
  resultType: 'address',
  confidence: 0.5,
};
const applePark = { lat: 37.3349, lng: -122.009 };

beforeEach(() => {
  for (const fn of Object.values(tiles)) fn.mockReset();
  tiles.search.mockResolvedValue([]);
  tiles.searchCities.mockResolvedValue([]);
  tiles.isUnavailable.mockReturnValue(false);
});

describe('smartSearch — the tiles', () => {
  it('searches the loaded tiles first', async () => {
    tiles.search.mockResolvedValue([tileRow]);
    const result = await smartSearch('star', { limit: 8, near: applePark, allowFallback: false });
    // Three times the limit when there is a point to rank by, so the nearest
    // rows survive the worker's cut.
    expect(tiles.search).toHaveBeenCalledWith('star', 24, applePark);
    expect(result.addresses).toEqual([tileRow]);
  });

  it('keeps the "press Enter to search wider" state when the tiles have nothing', async () => {
    const result = await smartSearch('star', { near: applePark, allowFallback: false });
    expect(result.addresses).toEqual([]);
    expect(result.fallbackTried).toBe(false);
  });

  it('"search the whole city" is a search of the city\'s own tiles', async () => {
    tiles.reverseGeocode.mockResolvedValue(null);
    tiles.findTileForCoordinates.mockReturnValue(null);
    tiles.search.mockResolvedValue([tileRow]);
    const result = await smartSearch('star', { near: applePark, cityWide: true });
    expect(tiles.search).toHaveBeenCalled();
    expect(result.addresses).toEqual([tileRow]);
  });
});

describe('smartSearch — a geocoder that could not start', () => {
  it('nothing found and the worker failed: unavailable', async () => {
    tiles.isUnavailable.mockReturnValue(true);
    const result = await smartSearch('berlin', { limit: 8, allowFallback: true });
    expect(result.unavailable).toBe(true);
  });

  it('a working worker that found nothing: not unavailable', async () => {
    expect((await smartSearch('zzzz', { limit: 8 })).unavailable).toBeUndefined();
  });

  it('something found (cached rows) is shown, whatever the worker says now', async () => {
    tiles.isUnavailable.mockReturnValue(true);
    tiles.search.mockResolvedValue([starbucks]);
    const result = await smartSearch('star', { limit: 8, allowFallback: false });
    expect(result.addresses).toEqual([starbucks]);
    expect(result.unavailable).toBeUndefined();
  });
});
