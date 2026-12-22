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
import { join } from 'path';
import type { CityResult, GeocodingResult } from './types';
import { encode as encodeGeohash, neighbors as geohashNeighbors } from './geohash';

/**
 * The in-browser search looks near the map first. A word of the query is not
 * taken as the town to search in while the area on screen may hold the answer
 * ("Golden Gate Park" over San Francisco is not in Golden, Colorado), and rows
 * from tiles already loaded come by nearness to the map, not in tile order.
 *
 * `ref` is what the person is looking at (the map's centre, else their own
 * position): loaded rows are ranked nearest it; on Enter the area on screen
 * (the tile under it and its eight neighbours, and the POI tiles of the
 * nearest cells within 10 km beyond them) is searched as well, before any town
 * taken from the query; towns the query names are tried nearest it first. A
 * query that names its town after a comma means that town.
 *
 * The enriched POI tiles hold Overture rows with a landmark's name at the
 * wrong point ("Golden Gate Park" at Geary & Franklin). Nearest-first alone
 * would put them on top, so an OpenStreetMap place named exactly as typed,
 * within 10 km, comes first, and of a place's two copies OpenStreetMap's is
 * kept.
 *
 * The geocoding service is a fake holding towns, tiles and rows, with the
 * worker's habits that matter here: rows come back in tile order, cut at the
 * limit; an enriched POI tile (`poi_<cell>`) is read only when its key is
 * passed. Its dedupe is not faked (worker.poiSource.test.ts).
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
    touchArea: vi.fn(),
    poiRingTileIds: vi.fn(),
    lookupCityShardTiles: vi.fn(),
    reverseGeocode: vi.fn(),
    findTileForCoordinates: vi.fn(),
    getLoadedTileIds: vi.fn(),
    ensureTileLoadedWithin: vi.fn(),
    // The worker started (the "can't search" state is its own test).
    isUnavailable: vi.fn(() => false),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import { METERED_AREA_BYTES, smartSearch } from './smartSearch';
import { readCode } from '../readCode.fixture';

type Point = { lat: number; lng: number };
const cell = (p: Point) => encodeGeohash(p.lat, p.lng, 4);

const SF_CENTRE = { lat: 37.7749, lng: -122.4194 };
const FRESNO = { lat: 36.7378, lng: -119.7871 };
const LOUISVILLE = { lat: 38.2527, lng: -85.7585 };
/** The cells past San Francisco's 3×3 whose POI tiles only are read: here one, holding the park's own row. */
const SF_RING = 'ring-sf';
const FAR = 'far-tile';

const city = (name: string, admin1: string, lat: number, lng: number): CityResult => ({
  geonameId: name.length * 1000 + admin1.charCodeAt(0),
  name, asciiName: name, countryCode: 'US', admin1, population: 1000, lat, lng,
  tileId: encodeGeohash(lat, lng, 4), tileIds: [encodeGeohash(lat, lng, 4)], hasShard: false,
} as CityResult);
const poi = (name: string, lat: number, lng: number, source: GeocodingResult['source'], town = 'San Francisco'): GeocodingResult =>
  ({ text: `${name}, ${town}, CA`, lat, lng, resultType: 'poi', confidence: 1.5, name, city: town, state: 'CA', source });

// Called "Golden", and with nowhere to measure from, it stands at its size and 1 at home: a guess is
// searched there (pickGuesses).
const GOLDEN = { ...city('Golden', 'CO', 39.7555, -105.2211), called: true, matchRank: 0, standing: Math.log10(1000 + 1) + 1 };
const CUPERTINO = city('Cupertino', 'CA', 37.323, -122.0322);
const HICKMAN_CA = city('Hickman', 'CA', 37.6233, -120.7535);
const HICKMAN_KY = city('Hickman', 'KY', 36.5712, -89.1862);
/** The park's own row, in a POI tile just past the 3×3 (pois/9q8yu from Market Street, 5.4 km). */
const GGP_OSM = poi('Golden Gate Park', 37.768352, -122.480803, 'osm');
/** Overture's row with the park's name, at Geary & Franklin, 1.2 km from the centre. */
const GGP_OVERTURE = poi('Golden Gate Park', 37.785629, -122.420486, 'overture');
/** A real place that merely contains the name, nearer than Overture's copy. */
const LILY_POND = poi('Golden Gate Park Lily Pond', 37.7853, -122.4114, 'overture');
/** An OpenStreetMap place that contains the name, nearer than the park's own row: not named exactly, no lift. */
const TENNIS = poi('Golden Gate Park Tennis Center', 37.7701, -122.459, 'osm');
const GOLDEN_CANYON = poi('Golden Gate Canyon State Park Visitor Center', 39.83, -105.4, 'osm', 'Golden');
/** An OpenStreetMap place with the very name, 1,500 km away: no lift. */
const GGP_FAR_OSM = poi('Golden Gate Park', 39.74, -104.99, 'osm', 'Denver');
const INFINITE_LOOP = poi('1 Infinite Loop', 37.3318, -122.0312, 'osm', 'Cupertino');
const SAFEWAY_SF = poi('Safeway', 37.7841, -122.4075, 'osm');
/** San Francisco places whose names start with "Hamburg". */
const HAMBURGER_MARYS = poi("Hamburger Mary's", 37.7618, -122.435, 'osm');
const HAMBURGER_HAVEN = poi('Hamburger Haven', 37.7832, -122.4609, 'osm');
const HAMBURG_DE = { ...city('Hamburg', 'HH', 53.5511, 9.9937), countryCode: 'DE', population: 1_841_179 } as CityResult;
const SAFEWAY_GOLDEN = poi('Safeway', 39.751, -105.218, 'osm', 'Golden');

const CITIES: Record<string, CityResult[]> = {
  golden: [GOLDEN],
  cupertino: [CUPERTINO],
  hickman: [HICKMAN_CA, HICKMAN_KY], // the town search's order from Fresno: CA is near, KY only a little bigger
  hamburg: [HAMBURG_DE],
};
/** Rows by the tile key holding them; a row matches a query that contains its words. */
const ROWS: Array<{ key: string; words: string; row: GeocodingResult }> = [
  { key: `poi_${cell(SF_CENTRE)}`, words: 'golden gate park', row: GGP_OVERTURE },
  { key: `poi_${cell(SF_CENTRE)}`, words: 'golden gate park', row: LILY_POND },
  { key: `poi_${SF_RING}`, words: 'golden gate park', row: GGP_OSM },
  { key: `poi_${SF_RING}`, words: 'golden gate park', row: TENNIS },
  { key: cell(SF_CENTRE), words: 'safeway', row: SAFEWAY_SF },
  { key: cell(SF_CENTRE), words: 'hamburg', row: HAMBURGER_MARYS },
  { key: cell(SF_CENTRE), words: 'hamburg', row: HAMBURGER_HAVEN },
  { key: GOLDEN.tileId, words: 'gate park', row: GOLDEN_CANYON },
  { key: GOLDEN.tileId, words: 'safeway', row: SAFEWAY_GOLDEN },
  { key: FAR, words: 'golden gate park', row: GGP_FAR_OSM },
  { key: CUPERTINO.tileId, words: '1 infinite loop', row: INFINITE_LOOP },
  { key: HICKMAN_CA.tileId, words: '854 i st', row: { ...poi('854 I St', 37.62, -120.75, undefined, 'Hickman'), resultType: 'address', text: '854 I St, Hickman, CA' } },
  { key: HICKMAN_KY.tileId, words: '854 i st', row: { ...poi('854 I St', 36.57, -89.18, undefined, 'Hickman'), resultType: 'address', text: '854 I St, Hickman, KY', state: 'KY' } },
];
/** The worker: rows of these keys in key order, cut at the limit. */
const worker = (q: string, keys: Iterable<string>, limit: number) => {
  const words = q.toLowerCase();
  return [...keys]
    .flatMap((k) => ROWS.filter((r) => r.key === k && words.includes(r.words)).map((r) => r.row))
    .slice(0, limit);
};
/** A cell and, as ensureTileLoaded does, its enriched POI tile when there is one. */
const load = (id: string) => {
  loaded.add(id);
  if (ROWS.some((r) => r.key === `poi_${id}`)) loaded.add(`poi_${id}`);
};

beforeEach(() => {
  loaded.clear();
  for (const fn of Object.values(tiles)) fn.mockReset();
  tiles.searchCities.mockImplementation(async (q: string) => CITIES[q.toLowerCase()] ?? []);
  tiles.ensureTileLoaded.mockImplementation(async (id: string) => { load(id); return true; });
  tiles.ensureTileAndNeighborsLoaded.mockImplementation(async (id: string) => {
    const ids = [id, ...geohashNeighbors(id)];
    ids.forEach(load);
    return new Set(ids);
  });
  tiles.touchArea.mockResolvedValue(undefined);
  tiles.poiRingTileIds.mockImplementation((_lat: number, _lng: number, centre: string) => (centre === cell(SF_CENTRE) ? [SF_RING] : []));
  tiles.ensurePoiTilesLoaded.mockImplementation(async (ids: string[]) => {
    const got = ids.filter((id) => ROWS.some((r) => r.key === `poi_${id}`));
    got.forEach((id) => loaded.add(`poi_${id}`));
    return got;
  });
  tiles.lookupCityShardTiles.mockResolvedValue([]);
  tiles.search.mockImplementation(async (q: string, limit: number) => worker(q, loaded, limit));
  tiles.searchInTiles.mockImplementation(async (q: string, limit: number, ids: string[]) => worker(q, ids, limit));
  tiles.getLoadedTileIds.mockImplementation(() => [...loaded]);
  tiles.findTileForCoordinates.mockImplementation((lat: number, lng: number) => ({ tileId: encodeGeohash(lat, lng, 4), tileInfo: {} }));
  tiles.reverseGeocode.mockResolvedValue(null);
});

describe('smartSearch: the area on screen before a town taken from the query', () => {
  it('"Golden Gate Park" over San Francisco is the park, not Golden, Colorado, nor Overture\'s copy at Geary & Franklin', async () => {
    const result = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true });
    expect(result.addresses).toEqual([GGP_OSM, GGP_OVERTURE, LILY_POND, TENNIS]);
    expect(result.fallbackTried).toBe(true);
    // Loaded the bounded way only: the 3×3, and the ring's POI tiles. Not the
    // whole-city loader (a reverse lookup, then every one of the city's tiles
    // with no budget: up to 12 for New York), and nothing in Golden.
    expect(tiles.ensureTileAndNeighborsLoaded.mock.calls).toEqual([[cell(SF_CENTRE)]]);
    expect(tiles.ensurePoiTilesLoaded.mock.calls).toEqual([[[SF_RING]]]);
    expect(tiles.ensureTileLoaded).not.toHaveBeenCalled();
    expect(tiles.reverseGeocode).not.toHaveBeenCalled();
  });

  it('the person\'s position stands in for the map\'s centre', async () => {
    const result = await smartSearch('Golden Gate Park', { near: SF_CENTRE, allowFallback: true });
    expect(result.addresses[0]).toEqual(GGP_OSM);
  });

  it('control: with nowhere to look, a word of the name is still taken as the town (as before)', async () => {
    const result = await smartSearch('Golden Gate Park', { allowFallback: true });
    expect(result.addresses[0]).toEqual(GOLDEN_CANYON);
  });

  it('a query that names its town after a comma goes there, and nothing on screen is loaded for it', async () => {
    const result = await smartSearch('1 Infinite Loop, Cupertino', { focus: SF_CENTRE, allowFallback: true });
    expect(result.addresses[0]).toEqual(INFINITE_LOOP);
    expect(tiles.ensureTileAndNeighborsLoaded).not.toHaveBeenCalledWith(cell(SF_CENTRE));
    expect(tiles.ensurePoiTilesLoaded).not.toHaveBeenCalled();
    // The town's own cell and its neighbours are.
    expect(tiles.ensureTileAndNeighborsLoaded).toHaveBeenCalledWith(CUPERTINO.tileId);
  });

  it('nothing on screen matches: a town from the query, the one the town search puts first', async () => {
    // Over Fresno, with the person's own position in Kentucky: the map decides.
    const result = await smartSearch('854 I St Hickman', { focus: FRESNO, near: LOUISVILLE, allowFallback: true });
    expect(result.addresses[0].text).toBe('854 I St, Hickman, CA');
    expect(tiles.searchCities).toHaveBeenLastCalledWith('Hickman', 3, true, { at: FRESNO, typing: false });
    const towns = tiles.searchInTiles.mock.calls.map((c) => c[2][0]).filter((id) => id !== cell(FRESNO));
    expect(towns[0]).toBe(HICKMAN_CA.tileId);
  });

  it('typing (no Enter) searches only what is loaded and downloads nothing', async () => {
    await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: false });
    expect(tiles.ensureTileAndNeighborsLoaded).not.toHaveBeenCalled();
    expect(tiles.ensurePoiTilesLoaded).not.toHaveBeenCalled();
    expect(tiles.ensureTileLoaded).not.toHaveBeenCalled();
  });
});

/**
 * One rule in all three apps (Android's allowMeteredTileLoad): on a metered
 * connection the area on screen, tens of MB in a dense city, waits until asked
 * for. What is loaded is still searched, a town typed into the query still
 * loads, and the answer says the area was held back.
 */
describe('smartSearch: on a metered connection the area on screen waits until asked for', () => {
  it('held back: nothing of the area loads, what is loaded still answers, and the answer says so', async () => {
    load(GOLDEN.tileId);
    const held = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true, allowAreaLoad: false });
    expect(tiles.ensureTileAndNeighborsLoaded).not.toHaveBeenCalled();
    expect(tiles.ensurePoiTilesLoaded).not.toHaveBeenCalled();
    expect(held.addresses).toEqual([GOLDEN_CANYON]);
    expect(held.areaHeldBack).toBe(true);
  });

  it('its own cell is searched still, no part larger than METERED_AREA_BYTES, as the phones search it; the cells around wait', async () => {
    tiles.ensureTileLoadedWithin.mockImplementation(async (id: string, max: number) => { if (max <= METERED_AREA_BYTES) load(id); return max <= METERED_AREA_BYTES; });
    const held = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true, allowAreaLoad: false });
    expect(tiles.ensureTileLoadedWithin).toHaveBeenCalledWith(cell(SF_CENTRE), METERED_AREA_BYTES);
    expect(METERED_AREA_BYTES).toBe(2_000_000);
    expect(tiles.ensureTileAndNeighborsLoaded).not.toHaveBeenCalled();
    expect(tiles.ensurePoiTilesLoaded).not.toHaveBeenCalled();
    // The centre cell's places, nearest first (Overture's copy at Geary & Franklin, the Lily Pond), not the ring's park.
    expect(held.addresses).toEqual([GGP_OVERTURE, LILY_POND]);
    expect(held.areaHeldBack).toBe(true);
  });

  it('asked for: the area loads and leads, and nothing is said held back', async () => {
    load(GOLDEN.tileId);
    const asked = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true, allowAreaLoad: true });
    expect(asked.addresses[0]).toEqual(GGP_OSM);
    expect(asked.areaHeldBack).toBeUndefined();
  });

  it('a town typed into the query still loads on a metered connection, and has no area to hold back', async () => {
    const result = await smartSearch('1 Infinite Loop, Cupertino', { focus: SF_CENTRE, allowFallback: true, allowAreaLoad: false });
    expect(result.addresses[0]).toEqual(INFINITE_LOOP);
    expect(result.areaHeldBack).toBeUndefined();
  });
});

describe('smartSearch: loaded rows, nearest to the map\'s centre first', () => {
  it('a match loaded for somewhere else no longer tops one on screen', async () => {
    load(GOLDEN.tileId); // a member in Colorado: loaded first
    load(cell(SF_CENTRE));
    const result = await smartSearch('Safeway', { focus: SF_CENTRE, allowFallback: false });
    expect(result.addresses).toEqual([SAFEWAY_SF, SAFEWAY_GOLDEN]);
  });

  it('on Enter, when every loaded match is far away, the area on screen is searched and leads', async () => {
    load(GOLDEN.tileId);
    const typing = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: false });
    expect(typing.addresses).toEqual([GOLDEN_CANYON]);
    expect(tiles.ensureTileAndNeighborsLoaded).not.toHaveBeenCalled();

    const enter = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true });
    // Merged with what was loaded as one list: Overture's copy of the park gives way to its own row.
    expect(enter.addresses).toEqual([GGP_OSM, LILY_POND, TENNIS, GOLDEN_CANYON]);
    expect(enter.fallbackTried).toBe(true);
  });

  it('the area search reads only the area, its enriched POI tiles and the ring\'s included', async () => {
    load(GOLDEN.tileId);
    await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true });
    const reads = tiles.searchInTiles.mock.calls.map((c) => c[2] as string[]);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain(`poi_${cell(SF_CENTRE)}`);
    expect(reads[0]).toContain(`poi_${SF_RING}`);
    expect(reads[0]).not.toContain(SF_RING); // the ring's address tiles are never loaded
    expect(reads[0]).not.toContain(GOLDEN.tileId);
    // …and asks for enough rows that the worker's tile-order cut leaves every candidate to the ranking.
    expect(tiles.searchInTiles.mock.calls[0][1]).toBe(100);
  });

  it('the area\'s tiles already loaded are marked as just used before anything else loads', async () => {
    // Else the ring's loads could close an old 3×3 tile the same search reads.
    await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true });
    expect(tiles.touchArea).toHaveBeenCalledWith(cell(SF_CENTRE));
    const touched = tiles.touchArea.mock.invocationCallOrder[0];
    expect(touched).toBeLessThan(tiles.ensureTileAndNeighborsLoaded.mock.invocationCallOrder[0]);
    expect(touched).toBeLessThan(tiles.ensurePoiTilesLoaded.mock.invocationCallOrder[0]);
  });
});

describe('smartSearch: an OpenStreetMap place named exactly as typed comes first', () => {
  it('on Enter with Overture\'s copy already loaded on screen, the area is still searched, and the park\'s own row replaces the copy', async () => {
    load(cell(SF_CENTRE));
    const typing = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: false });
    // Loaded, nothing more: Overture's copy is the nearest exact name; no lift without an OSM row.
    expect(typing.addresses).toEqual([GGP_OVERTURE, LILY_POND]);

    const enter = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: true });
    expect(tiles.ensurePoiTilesLoaded).toHaveBeenCalledWith([SF_RING]);
    // The same name in the same town is one place, and OpenStreetMap's copy is kept.
    expect(enter.addresses).toEqual([GGP_OSM, LILY_POND, TENNIS]);
  });

  it('typing, once the ring is loaded: the park first, though Overture\'s copy and names that merely contain it (one OSM) are nearer', async () => {
    load(cell(SF_CENTRE));
    loaded.add(`poi_${SF_RING}`);
    const result = await smartSearch('golden gate park', { focus: SF_CENTRE, allowFallback: false });
    expect(result.addresses).toEqual([GGP_OSM, GGP_OVERTURE, LILY_POND, TENNIS]);
  });

  it('only within 10 km: an OpenStreetMap place of that name 1,500 km away gets no lift over one on screen', async () => {
    load(cell(SF_CENTRE));
    loaded.add(FAR);
    const result = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: false });
    expect(result.addresses).toEqual([GGP_OVERTURE, LILY_POND, GGP_FAR_OSM]);
  });
});

describe('smartSearch: a chain\'s name is many places, so it gets no lift', () => {
  // Over Market Street. The worker keeps one row per name and town, so of a
  // chain's stores the ranking sees whichever came first; lifting it would
  // put a store 2.2 km away over one 1 km away.
  const WALGREENS_NEAR = poi('Walgreens', SF_CENTRE.lat + 0.003, SF_CENTRE.lng, 'overture'); // 0.34 km
  const WALGREENS_OSM = poi('Walgreens', SF_CENTRE.lat + 0.019, SF_CENTRE.lng, 'osm'); // 2.1 km
  const WALGREENS_DALY = poi('Walgreens', SF_CENTRE.lat - 0.074, SF_CENTRE.lng, 'osm', 'Daly City'); // 8.2 km
  const SAFEWAY_NEAR = poi('Safeway', SF_CENTRE.lat + 0.009, SF_CENTRE.lng, 'overture'); // 1.0 km
  const SAFEWAY_KEPT = { ...poi('Safeway', SF_CENTRE.lat + 0.02, SF_CENTRE.lng, 'osm'), nameSpread: true }; // 2.2 km

  beforeEach(() => {
    ROWS.push(
      { key: 'chain-tile', words: 'walgreens', row: WALGREENS_OSM },
      { key: 'chain-tile', words: 'walgreens', row: WALGREENS_DALY },
      { key: 'chain-tile', words: 'walgreens', row: WALGREENS_NEAR },
      { key: 'chain-tile', words: 'safeway', row: SAFEWAY_KEPT },
      { key: 'chain-tile', words: 'safeway', row: SAFEWAY_NEAR },
    );
  });
  afterEach(() => { ROWS.splice(ROWS.findIndex((r) => r.key === 'chain-tile')); });

  it('two OpenStreetMap stores of the name 6 km apart among the rows: nearest first', async () => {
    loaded.add('chain-tile');
    const result = await smartSearch('Walgreens', { focus: SF_CENTRE, allowFallback: false });
    expect(result.addresses).toEqual([WALGREENS_NEAR, WALGREENS_OSM, WALGREENS_DALY]);
  });

  it('one kept row the worker saw far from its dropped copies: no lift either', async () => {
    loaded.add('chain-tile');
    const result = await smartSearch('Safeway', { focus: SF_CENTRE, allowFallback: false });
    expect(result.addresses.slice(0, 2)).toEqual([SAFEWAY_NEAR, SAFEWAY_KEPT]);
  });

  it('merging loaded rows with the area\'s: a copy marked by either search stays marked', async () => {
    // Loaded: the worker marked this store (it saw the chain's other stores).
    // The area: the same store, unmarked (that search saw it alone). One row
    // after the merge, and it stays marked: no lift over the nearer store.
    const marked = { ...poi('Target', SF_CENTRE.lat + 0.02, SF_CENTRE.lng, 'osm', 'Brisbane'), nameSpread: true };
    const plain = { ...marked, nameSpread: undefined };
    const near = poi('Target', SF_CENTRE.lat + 0.009, SF_CENTRE.lng, 'overture', 'Colma');
    ROWS.push(
      { key: 'chain-tile', words: 'target', row: marked },
      { key: 'chain-tile', words: 'target', row: near },
      { key: `poi_${SF_RING}`, words: 'target', row: plain },
    );
    loaded.add('chain-tile');
    const result = await smartSearch('Target', { focus: SF_CENTRE, allowFallback: true });
    expect(result.addresses.map((r) => `${r.city} ${r.source}`)).toEqual(['Colma overture', 'Brisbane osm']);
    expect(result.addresses[1].nameSpread).toBe(true);
  });

  it('control: a landmark mapped once is still lifted over a nearer copy', async () => {
    load(cell(SF_CENTRE));
    loaded.add(`poi_${SF_RING}`);
    const result = await smartSearch('Golden Gate Park', { focus: SF_CENTRE, allowFallback: false });
    expect(result.addresses[0]).toEqual(GGP_OSM);
  });
});

describe('the place dialog searches from the map\'s centre too', () => {
  // Solid with no DOM here, so this pins the wiring: both the map's search box
  // (useMapSearch's getMapFocus) and the dialog pass the centre.
  const src = join(__dirname, '..', '..');
  const dialog = readCode(join(src, 'components', 'PlaceCreateModal.tsx'));
  const map = readCode(join(src, 'pages', 'MapView.tsx'));

  it('the dialog passes the map\'s centre as the search\'s focus', () => {
    expect(dialog).toMatch(/near: props\.userLocation,\s*focus: props\.mapFocus,/);
  });

  it('the map hands the dialog its centre', () => {
    const create = map.slice(map.indexOf('<PlaceCreateModal'));
    expect(create.slice(0, create.indexOf('/>'))).toMatch(/mapFocus=\{\(\(\) => \{\s*const c = map\?\.getCenter\(\);/);
  });
});

/**
 * Towns come along even when something loaded matched: "Hamburg" over San
 * Francisco has to list Hamburg, not only "Hamburger…" places. The city tiers
 * already cached are searched as well, never downloaded on this path (the
 * tier cascade the direct step guards against).
 */
describe('smartSearch: towns as well, when loaded places matched', () => {
  it('"Hamburg" over San Francisco: the places, and Hamburg from the cached tiers', async () => {
    load(cell(SF_CENTRE));
    const result = await smartSearch('Hamburg', { focus: SF_CENTRE, allowFallback: true });
    expect(result.addresses.map((r) => r.name)).toEqual(expect.arrayContaining(["Hamburger Mary's", 'Hamburger Haven']));
    expect(result.cities).toEqual([HAMBURG_DE]);
    // Cached tiers only: no download on this path.
    expect(tiles.searchCities.mock.calls).toEqual([['Hamburg', 6, false, { at: SF_CENTRE }]]);
  });

  it('without the area too (nothing to look at): the same towns', async () => {
    load(cell(SF_CENTRE));
    const result = await smartSearch('Hamburg', { allowFallback: true });
    expect(result.cities).toEqual([HAMBURG_DE]);
    expect(tiles.searchCities.mock.calls).toEqual([['Hamburg', 6, false, { at: undefined }]]);
  });
});
