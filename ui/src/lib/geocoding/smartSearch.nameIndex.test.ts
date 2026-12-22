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
 * A search that names no town and finds nothing on the map asks the worldwide name index which
 * cells hold its words, loads them, and searches them: "zuni cafe" with the map on Modesto is in
 * San Francisco's 9q8yy. A town the query names is searched instead, and a miss there is the
 * answer. A well-known place the words start comes first, the places nearly called it only after
 * the index found nothing. Android's NameIndexSearchTest, case for case.
 */
const { tiles } = vi.hoisted(() => ({
  tiles: {
    search: vi.fn(), searchCities: vi.fn(), searchInTiles: vi.fn(), ensureTileLoaded: vi.fn(), ensureTileLoadedWithin: vi.fn(),
    ensureTileAndNeighborsLoaded: vi.fn(), ensurePoiTilesLoaded: vi.fn(), poiRingTileIds: vi.fn(),
    lookupCityShardTiles: vi.fn(), reverseGeocode: vi.fn(), findTileForCoordinates: vi.fn(),
    getLoadedTileIds: vi.fn(), isUnavailable: vi.fn(() => false), touchArea: vi.fn(),
    searchLandmarks: vi.fn(), landmarksIn: vi.fn(), fetchLandmarksAfterMiss: vi.fn(),
    nameIndexCells: vi.fn(), postcodeArea: vi.fn(),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import { METERED_AREA_BYTES, smartSearch } from './smartSearch';
import { encode as geohash } from './geohash';

const MODESTO = { lat: 37.6391, lng: -120.9969 };
const row = (text: string, lat: number, lng: number, over: Partial<GeocodingResult> = {}): GeocodingResult =>
  ({ text, lat, lng, resultType: 'poi', confidence: 1.5, name: text, ...over });
const ZUNI_SF = row('Zuni Café', 37.7735, -122.4216); // 9q8yy
const ZUNI_PORTLAND = row('Zuni Cafe', 45.523, -122.681); // c20f
const INFINITE_LOOP = row('1 Infinite Loop', 37.33168, -122.03037, { resultType: 'address', name: undefined }); // 9q9hr
const POSTCODE = row('94133', 37.8002, -122.41, { resultType: 'postcode' });
const MICKE_GROVE = row('Micke Grove Regional Park', 38.081933, -121.272857); // 9qcb, by Lodi
const ROWS = [ZUNI_SF, ZUNI_PORTLAND, INFINITE_LOOP, MICKE_GROVE];
const INDEX: Record<string, string[]> = {
  'zuni cafe': ['9q8yy', 'c20f'],
  'zuni cafe, cupertino': ['9q8yy', 'c20f'],
  '1 infinite loop': ['9q9hr'],
  '94133': ['9q8zn'],
  'micke grove': ['9qcb'],
  'unter den linden 77 berlin': ['u33d'],
};
const CUPERTINO: CityResult = {
  geonameId: 1, name: 'Cupertino', asciiName: 'Cupertino', countryCode: 'US', admin1: 'CA', population: 60000,
  lat: 37.323, lng: -122.0322, tileId: '9q9hr', tileIds: ['9q9hr'], hasShard: false, matchRank: 0, called: true, standing: 6,
};
const EIFFEL: CityResult = {
  geonameId: 2, name: 'Eiffel Tower', asciiName: 'Eiffel Tower', countryCode: 'FR', admin1: '', admin1Name: 'Paris',
  population: 79200, lat: 48.8584, lng: 2.2945, tileId: '', tileIds: [], hasShard: false, matchRank: 2, called: false,
};
const GOLDEN_GATE: CityResult = { ...EIFFEL, geonameId: 3, name: 'Golden Gate Bridge', asciiName: 'Golden Gate Bridge', lat: 37.8199, lng: -122.4783 };
// What the town search answers for words that name no town: a town nearly called them, and a town called a word of them.
const INFINITY: CityResult = { ...CUPERTINO, geonameId: 4, name: 'Infinity', asciiName: 'Infinity', lat: 35.0, lng: -80.0, tileId: 'dnm0', tileIds: ['dnm0'], matchRank: 2, called: false };
const LOOP: CityResult = { ...CUPERTINO, geonameId: 5, name: 'Loop', asciiName: 'Loop', lat: 32.9, lng: -101.9, tileId: '9vfm', tileIds: ['9vfm'], standing: 2 };
// Grove, OK is called "grove" and stands from Modesto (log10 of 6,751 people less log10 of 2,321 km, and 1 at home).
const GROVE: CityResult = { ...CUPERTINO, geonameId: 6, name: 'Grove', asciiName: 'Grove', admin1: 'OK', lat: 36.59369, lng: -94.76912, tileId: '9ys8', tileIds: ['9ys8'], standing: 1.46 };
const BERLIN: CityResult = { ...CUPERTINO, geonameId: 7, name: 'Berlin', asciiName: 'Berlin', countryCode: 'DE', admin1: '16', lat: 52.52437, lng: 13.41053, tileId: 'u33d', tileIds: ['u33d'], standing: 2.6 };
const TOWNS: Record<string, CityResult[]> = { cupertino: [CUPERTINO], 'infinite loop': [INFINITY], loop: [LOOP], grove: [GROVE], berlin: [BERLIN] };

let loaded: string[] = [];

beforeEach(() => {
  for (const fn of Object.values(tiles)) fn.mockReset();
  loaded = [];
  tiles.isUnavailable.mockReturnValue(false);
  tiles.search.mockResolvedValue([]);
  tiles.searchCities.mockImplementation(async (q: string) => TOWNS[q.trim().toLowerCase()] ?? []);
  tiles.findTileForCoordinates.mockReturnValue(null);
  tiles.poiRingTileIds.mockReturnValue([]);
  tiles.ensurePoiTilesLoaded.mockResolvedValue([]);
  tiles.ensureTileAndNeighborsLoaded.mockImplementation(async (t: string) => new Set([t]));
  tiles.lookupCityShardTiles.mockResolvedValue([]);
  tiles.landmarksIn.mockResolvedValue([]);
  tiles.ensureTileLoaded.mockImplementation(async (id: string) => {
    loaded.push(id);
    return true;
  });
  tiles.ensureTileLoadedWithin.mockImplementation(async (id: string) => {
    loaded.push(id);
    return true;
  });
  tiles.nameIndexCells.mockImplementation(async (q: string, _at: unknown, _home: unknown, limit: number) =>
    (INDEX[q.toLowerCase()] ?? []).slice(0, limit));
  tiles.postcodeArea.mockImplementation(async (q: string, ids: string[]) => (q === '94133' && ids.includes('9q8zn') ? POSTCODE : null));
  // The named cells' rows that hold every word typed; the area on the map holds none.
  tiles.searchInTiles.mockImplementation(async (q: string, _limit: number, ids: string[]) => {
    const words = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    return ROWS.filter((r) => words.every((w) => r.text.toLowerCase().replace('é', 'e').includes(w))
      && ids.some((c) => geohash(r.lat, r.lng, c.length) === c));
  });
  tiles.searchLandmarks.mockImplementation(async (q: string, _limit: number, from: { nearly?: boolean }) => {
    const typed = q.trim().toLowerCase();
    if (typed.length >= 3 && 'golden gate bridge'.startsWith(typed)) return [{ ...GOLDEN_GATE, matchRank: 2 }];
    if (typed === 'eifel tower' && from.nearly) return [EIFFEL];
    return [];
  });
});

describe('the worldwide name index in a search', () => {
  it('finds a place no town names, far from the map, in the cells the index names', async () => {
    const result = await smartSearch('zuni cafe', { focus: MODESTO, allowFallback: true });
    expect(result.addresses.map((r) => r.text)).toEqual(['Zuni Café', 'Zuni Cafe']);
    expect(result.scopedTo).toBeNull();
    expect(loaded).toEqual(expect.arrayContaining(['9q8yy', 'c20f']));
    expect(tiles.ensureTileLoadedWithin).not.toHaveBeenCalled();
  });

  it('on a metered connection loads the named cells within the limit of the area on the map', async () => {
    await smartSearch('1 infinite loop', { focus: MODESTO, allowFallback: true, allowAreaLoad: false });
    expect(tiles.ensureTileLoadedWithin).toHaveBeenCalledWith('9q9hr', METERED_AREA_BYTES);
    expect(tiles.ensureTileLoaded).not.toHaveBeenCalledWith('9q9hr');
  });

  it('finds an address no town names', async () => {
    const result = await smartSearch('1 infinite loop', { focus: MODESTO, allowFallback: true });
    expect(result.addresses).toEqual([INFINITE_LOOP]);
  });

  it('places a postcode alone at its addresses', async () => {
    const result = await smartSearch('94133', { focus: MODESTO, allowFallback: true });
    expect(result.addresses).toEqual([POSTCODE]);
  });

  it('asks the index without a map too', async () => {
    const result = await smartSearch('zuni cafe', { allowFallback: true });
    expect(new Set(result.addresses.map((r) => r.text))).toEqual(new Set(['Zuni Café', 'Zuni Cafe']));
  });

  it('searches a town the query names, and a miss there is the answer', async () => {
    const result = await smartSearch('zuni cafe, Cupertino', { focus: MODESTO, allowFallback: true });
    expect(result.addresses).toEqual([]);
    expect(result.scopedTo?.name).toBe('Cupertino');
    expect(tiles.nameIndexCells).not.toHaveBeenCalled();
  });

  it('is asked after a miss in a town the words only led to or guessed at', async () => {
    // "1 infinite loop": house 1 in a town like "infinite loop" (Infinity, not called that), then Loop, a guess.
    const result = await smartSearch('1 infinite loop', { focus: MODESTO, allowFallback: true });
    expect(result.addresses).toEqual([INFINITE_LOOP]);
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('dnm0');
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9vfm');
  });

  it('is asked after a miss in a town read from where a word stands', async () => {
    // "micke grove": "micke" in Grove, OK, which is called "grove" and stands, then the index: Lodi's 9qcb.
    const result = await smartSearch('micke grove', { focus: MODESTO, allowFallback: true });
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9ys8');
    expect(result.addresses.map((r) => r.text)).toEqual(['Micke Grove Regional Park']);
  });

  it('reads a town from where a word stands in the first town only', async () => {
    // "micke grove": Grove, OK misses; Grover Beach, whose name starts with "grove" and which
    // stands, is not tried (a place there a typo away from "micke" would answer), and the index
    // finds the park.
    const GROVER_BEACH: CityResult = {
      ...GROVE, geonameId: 8, name: 'Grover Beach', asciiName: 'Grover Beach', admin1: 'CA', lat: 35.1208, lng: -120.6213,
      tileId: '9q4h', tileIds: ['9q4h'], called: false, matchRank: 2, standing: 2.77,
    };
    tiles.searchCities.mockImplementation(async (q: string) => (q.trim().toLowerCase() === 'grove' ? [GROVE, GROVER_BEACH] : []));
    const inTiles = tiles.searchInTiles.getMockImplementation()!;
    tiles.searchInTiles.mockImplementation(async (q: string, n: number, ids: string[]) =>
      (ids.includes('9q4h') ? [row("Jersey Mike's", 35.1172, -120.5866)] : inTiles(q, n, ids)));
    const result = await smartSearch('micke grove', { focus: MODESTO, allowFallback: true });
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9ys8');
    expect(tiles.ensureTileAndNeighborsLoaded).not.toHaveBeenCalledWith('9q4h');
    expect(result.addresses.map((r) => r.text)).toEqual(['Micke Grove Regional Park']);
  });

  it('is not asked after a miss in a town after a house number', async () => {
    const result = await smartSearch('unter den linden 77 berlin', { focus: MODESTO, allowFallback: true });
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('u33d');
    expect(result.scopedTo?.name).toBe('Berlin');
    expect(tiles.nameIndexCells).not.toHaveBeenCalled();
  });

  it('takes a last word without a comma for a guessed town, so the index is asked after it misses', async () => {
    // The town rule reads "cupertino" here as a guess (buildSmartCandidates), as "loop" in "1 infinite loop".
    const result = await smartSearch('zuni cafe cupertino', { focus: MODESTO, allowFallback: true });
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith('9q9hr');
    expect(tiles.nameIndexCells).toHaveBeenCalled();
    expect(result.addresses.map((r) => r.text)).toEqual([]);
  });

  it('puts a well-known place the words start before the index', async () => {
    const result = await smartSearch('golden gate', { focus: MODESTO, allowFallback: true });
    expect(result.addresses.map((r) => r.name)).toEqual(['Golden Gate Bridge']);
    expect(tiles.nameIndexCells).not.toHaveBeenCalled();
  });

  it('offers the places nearly called it when the index found nothing', async () => {
    const result = await smartSearch('eifel tower', { focus: MODESTO, allowFallback: true });
    expect(result.addresses.map((r) => r.name)).toEqual(['Eiffel Tower']);
    expect(tiles.nameIndexCells).toHaveBeenCalled();
    expect(loaded).toEqual([]);
  });

  it('leaves the search as it was when the index cannot be read', async () => {
    tiles.nameIndexCells.mockRejectedValue(new Error('offline'));
    const result = await smartSearch('zuni cafe', { focus: MODESTO, allowFallback: true });
    expect(result.addresses).toEqual([]);
  });

  it('is not asked while typing', async () => {
    await smartSearch('zuni cafe', { focus: MODESTO, allowFallback: false });
    expect(tiles.nameIndexCells).not.toHaveBeenCalled();
  });
});
