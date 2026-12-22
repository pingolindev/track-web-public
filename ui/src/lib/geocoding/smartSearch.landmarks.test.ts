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
 * Well-known places in the search, as on Android (SmartSearch.kt, its tests ported case for case): a place the query
 * names outright before the words are read as an address in a town; a town's well-known places first in its rows; one
 * whose name starts with what was typed, or nearly is it, when nothing else is found; the lists downloaded only where
 * the area may be; and after a search that finds nothing, both lists asked for in the background.
 */
const { tiles } = vi.hoisted(() => ({
  tiles: {
    search: vi.fn(), searchCities: vi.fn(), searchInTiles: vi.fn(), ensureTileLoaded: vi.fn(),
    ensureTileAndNeighborsLoaded: vi.fn(), ensurePoiTilesLoaded: vi.fn(), poiRingTileIds: vi.fn(),
    lookupCityShardTiles: vi.fn(), reverseGeocode: vi.fn(), findTileForCoordinates: vi.fn(),
    getLoadedTileIds: vi.fn(), isUnavailable: vi.fn(() => false), touchArea: vi.fn(),
    searchLandmarks: vi.fn(), landmarksIn: vi.fn(), fetchLandmarksAfterMiss: vi.fn(),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import {
  asPlaceRow, countsAsKnown, nameCoverage, namesLandmark, placesLead, rankScopedResults, smartSearch, startsLandmark, startsWithWords,
} from './smartSearch';

let id = 0;
const place = (name: string, lat: number, lng: number, over: Partial<CityResult> = {}): CityResult => ({
  geonameId: ++id, name, asciiName: name, countryCode: 'US', admin1: '', population: 1000, lat, lng,
  tileId: '', tileIds: [], hasShard: false, matchRank: 2, called: false, ...over,
});
const GOLDEN_GATE = place('Golden Gate Bridge', 37.8199, -122.4783, { admin1Name: 'San Francisco', population: 60000 });
const EIFFEL = place('Eiffel Tower', 48.8584, 2.2945, { admin1Name: 'Paris', countryCode: 'FR', population: 79200 });
const SACRAMENTO = place('Sacramento', 38.5816, -121.4944, { tileId: '9qce', tileIds: ['9qce'], hasShard: true, matchRank: 0, called: true, population: 490712, standing: 7 });

const row = (text: string, lat: number, lng: number, over: Partial<GeocodingResult> = {}): GeocodingResult =>
  ({ text, lat, lng, resultType: 'poi', confidence: 1.5, name: text.split(',')[0], ...over });

beforeEach(() => {
  for (const fn of Object.values(tiles)) fn.mockReset();
  tiles.isUnavailable.mockReturnValue(false);
  tiles.search.mockResolvedValue([]);
  tiles.searchCities.mockResolvedValue([]);
  tiles.findTileForCoordinates.mockReturnValue(null);
  tiles.poiRingTileIds.mockReturnValue([]);
  tiles.ensurePoiTilesLoaded.mockResolvedValue([]);
  tiles.ensureTileLoaded.mockResolvedValue(true);
  tiles.ensureTileAndNeighborsLoaded.mockImplementation(async (t: string) => new Set([t]));
  tiles.lookupCityShardTiles.mockResolvedValue([]);
  tiles.searchInTiles.mockResolvedValue([]);
  tiles.landmarksIn.mockResolvedValue([]);
  // The landmark lists as the worker answers them: the town search's rule on the places' names, misspellings only when
  // asked.
  tiles.searchLandmarks.mockImplementation(async (q: string, _limit: number, from: { nearly?: boolean }) => {
    const typed = q.trim().toLowerCase();
    if (typed === 'golden gate bridge') return [{ ...GOLDEN_GATE, called: true, matchRank: 0 }];
    if (typed.length >= 3 && 'golden gate bridge'.startsWith(typed)) return [{ ...GOLDEN_GATE, matchRank: 2 }];
    if (typed === 'eifel tower' && from.nearly) return [EIFFEL];
    return [];
  });
});

describe('a well-known place the query names', () => {
  it('is found before the words are read as an address in a town, also while typing it', async () => {
    const bridge = [asPlaceRow(GOLDEN_GATE)];
    expect((await smartSearch('golden gate bridge', { allowFallback: true })).addresses).toEqual(bridge);
    expect((await smartSearch('golden gate bri', { allowFallback: true })).addresses).toEqual(bridge);
    expect(tiles.searchCities.mock.calls.some(([q]) => String(q).toLowerCase() === 'golden')).toBe(false);
    expect(tiles.searchInTiles).not.toHaveBeenCalled();
    expect(bridge[0].text).toBe('Golden Gate Bridge, San Francisco');
  });

  it('nearly called it comes only when nothing else is found', async () => {
    expect((await smartSearch('eifel tower', { allowFallback: true })).addresses).toEqual([asPlaceRow(EIFFEL)]);
    expect((await smartSearch('eifel tower, cupertino', { allowFallback: true })).addresses).toEqual([]);
  });

  it('a start of its name, in whole words, comes last', async () => {
    tiles.searchLandmarks.mockImplementation(async (q: string) => (q.trim().toLowerCase() === 'golden gate' ? [{ ...GOLDEN_GATE, matchRank: 2 }] : []));
    expect((await smartSearch('golden gate', { allowFallback: true })).addresses).toEqual([asPlaceRow(GOLDEN_GATE)]);
  });

  it('the list downloads only where the area may', async () => {
    await smartSearch('golden gate bridge', { allowFallback: true, allowAreaLoad: false });
    expect(tiles.searchLandmarks).toHaveBeenCalledWith('golden gate bridge', 6, expect.objectContaining({ nearly: false }), false);
    expect(tiles.searchLandmarks.mock.calls.some((c) => c[3] === true)).toBe(false);
  });

  it('an address is not taken for one', async () => {
    await smartSearch('1 Infinite Loop, Cupertino', { allowFallback: true });
    expect(tiles.searchLandmarks).not.toHaveBeenCalled();
  });

  it('a query names a place outright only by its name or by typing into it', () => {
    const bridge = { ...GOLDEN_GATE, matchRank: 2 };
    const center = place('Home Depot Center', 33.864, -118.261);
    const roastery = place('Starbucks Reserve Roastery', 47.614, -122.328);
    const champs = place('Champs-Élysées', 48.8698, 2.3078, { asciiName: 'Champs-Elysees' });
    expect(namesLandmark('golden gate bridge', { ...GOLDEN_GATE, called: true, matchRank: 0 })).toBe(true);
    expect(namesLandmark('golden gate bridge san francisco', { ...GOLDEN_GATE, matchRank: 1 })).toBe(true);
    expect(namesLandmark('golden gate bri', bridge)).toBe(true);
    expect(namesLandmark('champs ely', champs)).toBe(true);
    expect(!namesLandmark('golden gate', bridge) && startsLandmark('golden gate', bridge)).toBe(true);
    expect(namesLandmark('golden gate b', bridge)).toBe(false);
    expect(namesLandmark('golden', bridge)).toBe(false);
    expect(namesLandmark('home depot', center)).toBe(false);
    expect(!namesLandmark('starbucks modesto', roastery) && !startsLandmark('starbucks modesto', roastery)).toBe(true);
  });
});

describe('a town\'s well-known places', () => {
  beforeEach(() => {
    tiles.searchCities.mockImplementation(async (q: string, limit: number) => (q.toLowerCase() === 'sacramento' ? [SACRAMENTO].slice(0, limit) : []));
    tiles.lookupCityShardTiles.mockResolvedValue(['9qce']);
  });

  it('"sacramento capitol" puts the California State Capitol first, a well-known place in the town', async () => {
    // Alike to the words (a third of each name), so nearness alone would put the Plaza first.
    tiles.searchInTiles.mockResolvedValue([row('Capitol Plaza Building, Sacramento', 38.5797, -121.4985), row('California State Capitol, Sacramento', 38.5766, -121.4936)]);
    // From anywhere, by the town search's rule: in the town and called that, in Washington, and in the town but called
    // something else.
    tiles.landmarksIn.mockResolvedValue([
      place('California State Capitol', 38.5767, -121.4936, { population: 13200, admin1Name: 'Sacramento' }),
      place('United States Capitol', 38.8899, -77.0091, { population: 90000, admin1Name: 'Washington' }),
      place('Golden 1 Center', 38.5802, -121.4997, { population: 20000, admin1Name: 'Sacramento' }),
    ]);
    const result = await smartSearch('sacramento capitol', { allowFallback: true });
    expect(result.scopedTo?.name).toBe('Sacramento');
    // The town's row at the Capitol is the well-known place, before the one nearer the town's point.
    expect(result.addresses.map((r) => r.lat).slice(0, 2)).toEqual([38.5766, 38.5797]);
    expect(result.addresses.some((r) => r.text.startsWith('United States Capitol') || r.text.startsWith('Golden 1'))).toBe(false);
    expect(tiles.landmarksIn).toHaveBeenCalledWith('capitol', { lat: SACRAMENTO.lat, lng: SACRAMENTO.lng }, true);
  });

  it('a row loaded for somewhere else that only holds the words is not the answer to a query naming the town', async () => {
    // The Hyatt Regency Sacramento, in San Francisco, loaded by an earlier search; the map on Modesto.
    tiles.search.mockResolvedValue([row('Capitol Regency Llc Dba Hyatt Regency Sacramento, San Francisco', 37.7906, -122.4022)]);
    tiles.searchInTiles.mockResolvedValue([row('California State Capitol, Sacramento', 38.5766, -121.4936)]);
    const result = await smartSearch('capitol, sacramento', { allowFallback: true, focus: { lat: 37.6391, lng: -120.9969 } });
    expect(result.scopedTo?.name).toBe('Sacramento');
    expect(result.addresses[0].text).toBe('California State Capitol, Sacramento');
    // On the map, it would be: what is on screen wins.
    const onScreen = await smartSearch('capitol, sacramento', { allowFallback: true, focus: { lat: 37.7749, lng: -122.4194 } });
    expect(onScreen.addresses[0].text).toBe('Capitol Regency Llc Dba Hyatt Regency Sacramento, San Francisco');
  });

  it('an address asks for none', async () => {
    tiles.searchInTiles.mockResolvedValue([row('921 10th Street, Sacramento', 38.579, -121.493, { resultType: 'address', confidence: 1.6 })]);
    await smartSearch('921 10th st, sacramento', { allowFallback: true });
    expect(tiles.landmarksIn).not.toHaveBeenCalled();
  });
});

describe('after a search', () => {
  it('that finds nothing, the lists of well-known places are asked for in the background', async () => {
    await smartSearch('zzqx nowhere at all', { allowFallback: true });
    expect(tiles.fetchLandmarksAfterMiss).toHaveBeenCalledTimes(1);
  });

  it('that finds something, or ran only over what is loaded, or is too short, they are not', async () => {
    tiles.search.mockResolvedValue([row('Starbucks, Modesto', 37.64, -120.99)]);
    await smartSearch('starbucks', { allowFallback: true });
    tiles.search.mockResolvedValue([]);
    await smartSearch('zzqx nowhere', { allowFallback: false });
    await smartSearch('zz', { allowFallback: true });
    expect(tiles.fetchLandmarksAfterMiss).not.toHaveBeenCalled();
  });
});

const SAC = { lat: 38.5816, lng: -121.4944 };

describe('a town\'s rows, ranked as other geocoders rank them (Android\'s rankScopedResults)', () => {
  it('a well-known place comes before a nearer one the words name too, and is added when the rows lack it', () => {
    const plaza = row('Capitol Plaza Building, Sacramento', 38.5797, -121.4985);
    const capitol = row('California State Capitol, Sacramento', 38.5767, -121.4936);
    const known = [place('California State Capitol', 38.5767, -121.4936, { population: 13200, admin1Name: 'Sacramento' })];
    expect(rankScopedResults([plaza, capitol], 'sacramento capitol', SAC, known)).toEqual([capitol, plaza]);
    expect(rankScopedResults([capitol, plaza], 'sacramento capitol', SAC), 'nearer first without one').toEqual([plaza, capitol]);
    expect(rankScopedResults([plaza], 'sacramento capitol', SAC, known).map((r) => r.text))
      .toEqual(['California State Capitol, Sacramento', 'Capitol Plaza Building, Sacramento']);
    // Another place of a like name 2 km off is not it.
    const atm = row('State Capitol ATM, Sacramento', 38.5767, -121.4936);
    expect(rankScopedResults([atm], 'capitol', SAC, [place('California State Capitol', 38.56, -121.4936, { population: 13200 })])).toHaveLength(2);
  });

  it('a station named after the street is no well-known place for it, and is shown once', () => {
    const station = 'transport,transport:public,transport:station,transport:rail';
    const paris = { lat: 48.8566, lng: 2.3522 };
    const avenue = row('10 Avenue Des Champs Elysées, Paris', 48.8697, 2.3076, { confidence: 1.55 });
    const entrances = [[48.8675, 2.3141], [48.8677, 2.3139], [48.8674, 2.3144]].map(([lat, lng]) => row('Champs-Élysées - Clemenceau, Paris', lat, lng));
    const known = [place('Champs-Élysées - Clemenceau', 48.8675, 2.3141, { population: 10000, category: station })];
    expect(rankScopedResults([...entrances, avenue], 'champs elysees paris', paris, known, 'Paris')).toEqual([avenue, entrances[2]]);
    const gare = row('Paris Gare du Nord, Paris', 48.8809, 2.3553);
    const rue = row('Rue de la Gare du Nord, Paris', 48.879, 2.35, { confidence: 1.55 });
    expect(rankScopedResults([rue, gare], 'gare du nord paris', paris, [place('Paris Gare du Nord', 48.8809, 2.3553, { population: 41000, category: station })], 'Paris'))
      .toEqual([gare, rue]);
    expect(countsAsKnown(place('Sacramento International Airport', 38.69, -121.59, { category: 'transport,transport:air,transport:air:aerodrome' }), 'sacramento airport', 'Sacramento')).toBe(true);
  });

  it('of rows that match alike, the one named as typed comes first; a street type or a number counts for nothing', () => {
    const tires = row('Costco Tire Service Center, Sacramento', 38.6025, -121.444);
    const pharmacy = row('Costco Pharmacy, Sacramento', 38.6026, -121.4438);
    const costco = row('Costco, Sacramento', 38.604, -121.442);
    // As the town's search passes the words: "costc" may still be being typed, the town aside.
    expect(rankScopedResults([tires, pharmacy, costco], 'costc sacramento', SAC, [], 'Sacramento', 'costc')).toEqual([costco, pharmacy, tires]);
    expect(nameCoverage('Costco', 'costc sacramento', 'costc')).toBe(1);
    expect(nameCoverage('Costco Tire Service Center', 'costc sacramento', 'costc')).toBe(0.25);
    const crossing = row('F St + 10th St, Sacramento', 38.583, -121.496, { confidence: 1.55 });
    const address = row('921 10th Street, Sacramento', 38.579, -121.493, { confidence: 1.55 });
    expect(rankScopedResults([crossing, address], '10th st sacramento', SAC, [], 'Sacramento')).toEqual([address, crossing]);
    expect(nameCoverage('F St + 10th St', '10th st sacramento')).toBe(0.5);
    expect(nameCoverage('921 10th Street', '10th st sacramento')).toBe(1);
  });

  // "micke grove" finds Lodi's Micke Grove cell, where the SDK gives the addresses on Micke Grove
  // Road and the park's places one confidence (rows as it returned them). A place whose name starts
  // with the words leads, a road shows once, and "Mickey's Grove" is not called "micke". Otherwise
  // the road would come first, and Mickey's Grove before the park.
  it('puts a place named with the words before addresses on a road named after it, and a road once', () => {
    const MODESTO = { lat: 37.64, lng: -121.0 };
    const address = (text: string, lat: number, lng: number) => row(text, lat, lng, { resultType: 'address', confidence: 1.55, name: undefined });
    const poi = (text: string, lat: number, lng: number) => row(text, lat, lng, { confidence: 1.55 });
    const road = [[38.0577, -121.2682], [38.0579, -121.2683], [38.0582, -121.2683]]
      .map(([lat, lng], i) => address(`${10908 + i * 6} North Micke Grove Road`, lat, lng));
    const otherRoad = address('11063 Micke Grove Road', 38.064, -121.269);
    const mickeys = poi("Mickey's Grove", 38.062, -121.27);
    const park = poi('Micke Grove Park', 38.0819, -121.2729);
    const golf = poi('Micke Grove Golf Links', 38.079, -121.278);
    const funTown = poi('Fun Town at Micke Grove', 38.0815, -121.2735);
    const ranked = rankScopedResults([...road, otherRoad, mickeys, golf, funTown, park], 'micke grove', MODESTO);
    expect(ranked.slice(0, 2).map((r) => r.text)).toEqual(['Micke Grove Park', 'Micke Grove Golf Links']);
    expect(ranked.filter((r) => r.text.includes('North Micke Grove Road'))).toHaveLength(1);
    expect(ranked.indexOf(mickeys)).toBeGreaterThan(ranked.indexOf(otherRoad));
    // A town's search, the town in the query and the words passed apart.
    expect(rankScopedResults([...road, park], 'micke grove lodi', { lat: 38.1302, lng: -121.2724 }, [], 'Lodi', 'micke grove')[0].text).toBe('Micke Grove Park');
    // A house number or a road typed: as before, every address.
    expect(rankScopedResults([...road, park], '1 micke grove road', MODESTO).filter((r) => r.text.includes('North Micke Grove Road'))).toHaveLength(3);
    expect([placesLead('micke grove road'), placesLead('10th st'), placesLead('micke grove')]).toEqual([false, false, true]);
    expect(nameCoverage("Mickey's Grove", 'micke grove')).toBe(0.5);
    expect(nameCoverage('Costco Wholesale', 'costco wholes')).toBe(1);
    expect(startsWithWords(park, 'micke grov')).toBe(true);
    expect(startsWithWords(mickeys, 'micke grove')).toBe(false);
  });

  it('how well a row matches comes before nearness, and a postcode before both', () => {
    const number = row('1 Market Street', 37.7936, -122.3941, { resultType: 'address', confidence: 1.6 });
    const nearerPlace = row('Street Food Market 1 Llc, San Francisco', 37.779, -122.417);
    expect(rankScopedResults([nearerPlace, number], '1 market st, san francisco', { lat: 37.7793, lng: -122.4193 })).toEqual([number, nearerPlace]);
    const zip = row('Starbucks, Modesto', 37.7, -120.99, { postcode: '95355' });
    const near = row('Starbucks, Modesto', 37.64, -120.99, { postcode: '95354' });
    expect(rankScopedResults([near, zip], 'starbucks modesto 95355', { lat: 37.6391, lng: -120.9969 })).toEqual([zip, near]);
  });
});
