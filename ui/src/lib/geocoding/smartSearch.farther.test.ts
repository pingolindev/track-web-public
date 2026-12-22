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
 * A place search that finds nothing near the map reads the place files of the two rings of tiles
 * beyond the area: "walgreens" with the map on Sonora, CA is in ring 2, 48 km away. Ring 2 first,
 * ring 3 only when ring 2 found nothing; by itself within FARTHER_BYTES, on a metered connection
 * only once asked (no part over METERED_PART_BYTES). Not for an address, nor after a miss in a town
 * the query named, nor without a map. Android's FartherSearchTest and iOS's FartherTests, case for
 * case.
 */
const { tiles } = vi.hoisted(() => ({
  tiles: {
    search: vi.fn(), searchCities: vi.fn(), searchInTiles: vi.fn(), ensureTileLoaded: vi.fn(), ensureTileLoadedWithin: vi.fn(),
    ensureTileAndNeighborsLoaded: vi.fn(), ensurePoiTilesLoaded: vi.fn(), poiRingTileIds: vi.fn(),
    lookupCityShardTiles: vi.fn(), reverseGeocode: vi.fn(), findTileForCoordinates: vi.fn(),
    getLoadedTileIds: vi.fn(), isUnavailable: vi.fn(() => false), touchArea: vi.fn(),
    searchLandmarks: vi.fn(), landmarksIn: vi.fn(), fetchLandmarksAfterMiss: vi.fn(),
    nameIndexCells: vi.fn(), postcodeArea: vi.fn(), fartherRings: vi.fn(), ensurePlaceTilesLoadedWithin: vi.fn(),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import { smartSearch, namedLandmarks, namedInItsTown, isBusiness } from './smartSearch';
import { FARTHER_BYTES, METERED_PART_BYTES } from './farther';

const SONORA = { lat: 37.9841, lng: -120.3822 };
const row = (text: string, lat: number, lng: number): GeocodingResult => ({ text, lat, lng, resultType: 'poi', confidence: 1.5, name: text });
const WALGREENS = row('Walgreens', 37.68, -120.75); // in 9qdn, ring 2
const HOME_DEPOT = row('The Home Depot', 37.66, -120.98); // in 9q9y, ring 2
const FAR_STORE = row('Far Store', 38.3, -119.6); // in ring 3
const ROWS: Record<string, GeocodingResult[]> = { poi_9qdn: [WALGREENS], poi_9q9y: [HOME_DEPOT], poi_9qg0: [FAR_STORE] };
const RINGS = [['9qdq', '9qdn', '9q9y'], ['9qdm', '9qg0']];

let asked: { ids: string[]; partCap: number | null; budget: { remaining: number } | null }[] = [];

beforeEach(() => {
  for (const fn of Object.values(tiles)) fn.mockReset();
  asked = [];
  tiles.isUnavailable.mockReturnValue(false);
  tiles.search.mockResolvedValue([]);
  tiles.searchCities.mockResolvedValue([]);
  tiles.findTileForCoordinates.mockReturnValue({ tileId: '9qf2', tileInfo: {} });
  tiles.poiRingTileIds.mockReturnValue([]);
  tiles.ensurePoiTilesLoaded.mockResolvedValue([]);
  tiles.ensureTileAndNeighborsLoaded.mockImplementation(async (t: string) => new Set([t]));
  tiles.ensureTileLoadedWithin.mockResolvedValue(true);
  tiles.ensureTileLoaded.mockResolvedValue(true);
  tiles.getLoadedTileIds.mockReturnValue([]);
  tiles.touchArea.mockResolvedValue(undefined);
  tiles.lookupCityShardTiles.mockResolvedValue([]);
  tiles.landmarksIn.mockResolvedValue([]);
  tiles.searchLandmarks.mockResolvedValue([]);
  tiles.nameIndexCells.mockResolvedValue([]);
  tiles.fartherRings.mockReturnValue(RINGS);
  tiles.ensurePlaceTilesLoadedWithin.mockImplementation(async (ids: string[], partCap: number | null, budget: { remaining: number } | null) => {
    asked.push({ ids, partCap, budget });
    return ids;
  });
  // The area holds nothing; a ring's place files hold their rows that carry every word typed.
  tiles.searchInTiles.mockImplementation(async (q: string, _limit: number, ids: string[]) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return ids.flatMap((id) => ROWS[id] ?? []).filter((r) => words.every((w) => r.text.toLowerCase().includes(w)));
  });
});

describe('farther away', () => {
  it('finds "walgreens" in ring 2 by itself, within FARTHER_BYTES, and never loads ring 3', async () => {
    const r = await smartSearch('walgreens', { focus: SONORA, near: SONORA });
    expect(r.addresses.map((a) => a.text)).toEqual(['Walgreens']);
    expect(r.farther).toBe(true);
    expect(asked.map((a) => a.ids)).toEqual([RINGS[0]]);
    expect(asked[0].partCap).toBeNull();
    expect(asked[0].budget?.remaining).toBe(FARTHER_BYTES);
    expect(tiles.touchArea).toHaveBeenCalledWith('9qf2');
    expect(tiles.searchInTiles).toHaveBeenLastCalledWith('walgreens', expect.any(Number), RINGS[0].map((id) => `poi_${id}`), SONORA);
  });

  it('reads ring 3 only when ring 2 found nothing, on the same budget', async () => {
    const r = await smartSearch('far store', { focus: SONORA, near: SONORA });
    expect(r.addresses.map((a) => a.text)).toEqual(['Far Store']);
    expect(asked.map((a) => a.ids)).toEqual(RINGS);
    expect(asked[1].budget).toBe(asked[0].budget);
  });

  it('says nothing was found once both rings were read', async () => {
    const r = await smartSearch('nowhere shop', { focus: SONORA, near: SONORA });
    expect(r.addresses).toEqual([]);
    expect(r.farther).toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it('on a metered connection waits for the tap, then loads no part over METERED_PART_BYTES', async () => {
    const held = await smartSearch('walgreens', { focus: SONORA, near: SONORA, allowAreaLoad: false });
    expect(held.addresses).toEqual([]);
    expect(held.fartherHeldBack).toBe(true);
    expect(asked).toEqual([]);
    const tapped = await smartSearch('walgreens', { focus: SONORA, near: SONORA, allowAreaLoad: false, farther: 'asked' });
    expect(tapped.addresses.map((a) => a.text)).toEqual(['Walgreens']);
    expect(asked[0].partCap).toBe(METERED_PART_BYTES);
    expect(asked[0].budget).toBeNull();
  });

  it('is not for an address, nor without a map, nor after a miss in a town the query named', async () => {
    expect((await smartSearch('100 walgreens way', { focus: SONORA, near: SONORA })).farther).toBeUndefined();
    expect((await smartSearch('walgreens', { near: SONORA })).farther).toBeUndefined();
    const MODESTO: CityResult = {
      geonameId: 1, name: 'Modesto', asciiName: 'Modesto', countryCode: 'US', admin1: 'CA', population: 218000,
      lat: 37.6391, lng: -120.9969, tileId: '9q9y', tileIds: ['9q9y'], hasShard: false, matchRank: 0, called: true, standing: 6,
    };
    tiles.searchCities.mockImplementation(async (q: string) => (q.trim().toLowerCase() === 'modesto' ? [MODESTO] : []));
    const named = await smartSearch('walgreens, modesto', { focus: SONORA, near: SONORA });
    expect(named.farther).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('a search replaced meanwhile stops between the rings', async () => {
    let calls = 0;
    const r = await smartSearch('far store', { focus: SONORA, near: SONORA, isCancelled: () => asked.length > 0 && ++calls > 1 });
    expect(r.cancelled).toBe(true);
    expect(asked).toHaveLength(1);
  });
});

describe('a well-known place the query names: the nearer one wins unless the query names the town', () => {
  const place = (name: string, lat: number, lng: number, over: Partial<CityResult> = {}): CityResult => ({
    geonameId: name.length, name, asciiName: name, countryCode: 'US', admin1: '', admin1Name: 'San Francisco', population: 13200,
    lat, lng, tileId: '', tileIds: [], hasShard: false, matchRank: 3, called: false, ...over,
  });
  // Where each stands from Modesto and from Auckland (size against distance, and home), as the town search sets it.
  const SF = (standing: number) => place('San Francisco Ferry Building', 37.7955, -122.3937, { category: 'transport,transport:sea,transport:station', standing });
  const AUCKLAND = (standing: number) => place('Ferry Building', -36.843, 174.767, { countryCode: 'NZ', admin1Name: 'Auckland Central', population: 10000, matchRank: 0, called: true, standing });

  it('from Modesto is San Francisco\'s, named once its own town is set aside, nearer and as well known', () => {
    // The town search puts Auckland's first: only it is called exactly that.
    expect(namedLandmarks('ferry building', [AUCKLAND(-0.02), SF(3.04)]).map((p) => p.admin1Name)).toEqual(['San Francisco', 'Auckland Central']);
  });

  it('from Auckland is Auckland\'s', () => {
    expect(namedLandmarks('ferry building', [AUCKLAND(3.52), SF(1.1)]).map((p) => p.admin1Name)).toEqual(['Auckland Central', 'San Francisco']);
  });

  it('is not a place with more words than the town\'s and the query\'s: a theatre, a station, a hotel', () => {
    const COLOSSEUM = place('Colosseum', 41.8902, 12.4922, { admin1Name: 'Rome', countryCode: 'IT', matchRank: 0, called: true, standing: 2.1 });
    const THEATER = place('Colosseum Theater', 51.4556, 7.0116, { admin1Name: 'Essen', countryCode: 'DE', matchRank: 2, standing: 2.6 });
    expect(namedLandmarks('colosseum', [COLOSSEUM, THEATER]).map((p) => p.name)).toEqual(['Colosseum']);
    const CLEMENCEAU = place('Champs-Élysées - Clemenceau', 48.8676, 2.3143, { admin1Name: 'Paris', category: 'transport:station', standing: 3 });
    const AVENUE = place('Champs-Élysées', 48.8698, 2.3076, { admin1Name: 'Paris', matchRank: 0, called: true, standing: 2 });
    expect(namedLandmarks('champs elysees', [CLEMENCEAU, AVENUE]).map((p) => p.name)).toEqual(['Champs-Élysées']);
    expect(namedInItsTown('ferry building', SF(1))).toBe(true);
    expect(namedInItsTown('ferry', SF(1))).toBe(false);
  });

  it('keeps the search\'s order among places that stand alike', () => {
    const A = place('Statue of Liberty', 40.6892, -74.0445, { admin1Name: 'New York', matchRank: 0, called: true, standing: 1 });
    const B = place('Statue of Liberty', 48.85, 2.27, { admin1Name: 'Paris', countryCode: 'FR', matchRank: 0, called: true, standing: 1 });
    expect(namedLandmarks('statue of liberty', [A, B]).map((p) => p.admin1Name)).toEqual(['New York', 'Paris']);
  });

  it('is not a business: of a shop\'s name a nearer branch is meant, farther away if need be', async () => {
    const SEATTLE = place('Walgreens', 47.61, -122.33, { admin1Name: 'Seattle', matchRank: 0, called: true, category: 'health,retail', standing: 1.97 });
    expect(isBusiness(SEATTLE)).toBe(true);
    expect(isBusiness(place('Schloss Wurzen', 51.37, 12.74, { category: 'food,retail,nightlife,entertainment' }))).toBe(false);
    expect(isBusiness(place('Ferry Building', 0, 0, { category: '' }))).toBe(false);
    expect(isBusiness(SF(3))).toBe(false);
    tiles.searchLandmarks.mockResolvedValue([SEATTLE]);
    const r = await smartSearch('walgreens', { focus: SONORA, near: SONORA });
    expect(r.addresses.map((a) => a.text)).toEqual(['Walgreens']);
    expect(r.farther).toBe(true);
    expect(r.addresses[0].lat).toBe(WALGREENS.lat);
  });

  it('answers the search with San Francisco\'s first, from Modesto', async () => {
    tiles.searchLandmarks.mockResolvedValue([AUCKLAND(-0.02), SF(3.04)]);
    const r = await smartSearch('ferry building', { focus: { lat: 37.6391, lng: -120.9969 }, near: { lat: 37.6391, lng: -120.9969 } });
    expect(r.addresses.map((a) => a.name)).toEqual(['San Francisco Ferry Building', 'Ferry Building']);
    // In that order on screen too: no row leads for being named exactly what was typed.
    expect(r.ordered).toBe(true);
  });
});
