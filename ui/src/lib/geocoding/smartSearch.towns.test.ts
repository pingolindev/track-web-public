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
 * Which town an address is searched in: the first three the town search gives, in
 * its order, which weighs how well the name matches, then size against distance
 * from what the person is looking at (townSearch.test.ts).
 */
const { tiles } = vi.hoisted(() => ({
  tiles: {
    search: vi.fn(), searchCities: vi.fn(), searchInTiles: vi.fn(), ensureTileLoaded: vi.fn(),
    ensureTileAndNeighborsLoaded: vi.fn(), ensurePoiTilesLoaded: vi.fn(), poiRingTileIds: vi.fn(),
    lookupCityShardTiles: vi.fn(), reverseGeocode: vi.fn(), findTileForCoordinates: vi.fn(),
    getLoadedTileIds: vi.fn(), isUnavailable: vi.fn(() => false),
  },
}));
vi.mock('./service', () => ({ geocodingService: tiles }));

import { smartSearch } from './smartSearch';

let id = 0;
const town = (name: string, cc: string, lat: number, lng: number, over: Partial<CityResult> = {}): CityResult => ({
  geonameId: ++id, name, asciiName: name, countryCode: cc, admin1: '', population: 1000, lat, lng,
  tileId: name, tileIds: [name], hasShard: false, matchRank: 2, called: false, ...over,
});
const MUNICH = town('Munich', 'DE', 48.137, 11.575, { matchRank: 0, called: true, population: 1505005 });
const STEIN = town('Münchenstein', 'CH', 47.518, 7.618);
const BUCHSEE = town('Münchenbuchsee', 'CH', 47.02, 7.45);
const OTTOBRUNN = town('Ottobrunn bei München', 'DE', 48.064, 11.665, { matchRank: 3 });
const ROW: GeocodingResult = { text: 'Leopoldstraße 1', lat: 48.15, lng: 11.58, resultType: 'address', confidence: 1 };
const BASEL = { lat: 47.55, lng: 7.59 };

/** Towns whose tiles hold the address. */
let holds: string[] = [];
/** The towns searched, in order. */
const tried: string[] = [];
beforeEach(() => {
  holds = []; tried.length = 0;
  for (const fn of Object.values(tiles)) fn.mockReset();
  tiles.isUnavailable.mockReturnValue(false);
  tiles.search.mockResolvedValue([]);
  towns({});
  tiles.findTileForCoordinates.mockReturnValue(null);
  tiles.poiRingTileIds.mockReturnValue([]);
  tiles.ensurePoiTilesLoaded.mockResolvedValue([]);
  tiles.ensureTileLoaded.mockResolvedValue(true);
  tiles.ensureTileAndNeighborsLoaded.mockImplementation(async (t: string) => new Set([t]));
  tiles.searchInTiles.mockImplementation(async (_q: string, _n: number, ids: string[]) => { tried.push(ids[0]); return holds.includes(ids[0]) ? [ROW] : []; });
});
function towns(byName: Record<string, CityResult[]>): void {
  tiles.searchCities.mockImplementation(async (q: string, limit: number) => (byName[q.toLowerCase()] ?? []).slice(0, limit));
}

/** What the town search was asked, and from where. */
const asked = () => tiles.searchCities.mock.calls;

describe('"Leopoldstraße 1, München"', () => {
  beforeEach(() => { towns({ 'münchen': [MUNICH, STEIN, BUCHSEE, OTTOBRUNN] }); });

  it('is searched in the town search\'s first town, however near the others are', async () => {
    holds = ['Munich'];
    const r = await smartSearch('Leopoldstraße 1, München', { allowFallback: true, focus: BASEL });
    expect(tried).toEqual(['Munich']);
    expect(r.addresses).toEqual([ROW]);
    expect(r.scopedTo?.name).toBe('Munich');
  });

  it('not found there: in the next, and in no more than three', async () => {
    await smartSearch('Leopoldstraße 1, München', { allowFallback: true, focus: BASEL });
    expect(tried).toEqual(['Munich', 'Münchenstein', 'Münchenbuchsee']);
  });

  it('asks for three, of a name that is whole, from where the person looks', async () => {
    await smartSearch('Leopoldstraße 1, München', { allowFallback: true, focus: BASEL, near: { lat: 1, lng: 2 } });
    expect(asked()).toEqual([
      ['Leopoldstraße 1, München', 6, true, { at: BASEL }],
      ['München', 3, true, { at: BASEL, typing: false }],
    ]);
  });
});

describe('where the towns are asked for from', () => {
  const NEAR = { lat: 40.7, lng: -74 };
  it('the map\'s centre, else the person, else nowhere', async () => {
    await smartSearch('Springfield', { allowFallback: false, focus: BASEL, near: NEAR });
    await smartSearch('Springfield', { allowFallback: false, near: NEAR });
    await smartSearch('Springfield', { allowFallback: false });
    expect(asked()).toEqual([
      ['Springfield', 6, false, { at: BASEL }], ['Springfield', 6, false, { at: NEAR }], ['Springfield', 6, false, { at: undefined }],
    ]);
  });
  it('beside places already loaded too', async () => {
    tiles.search.mockResolvedValue([ROW]);
    await smartSearch('Springfield', { allowFallback: false, focus: BASEL });
    expect(asked()).toEqual([['Springfield', 6, false, { at: BASEL }]]);
  });
  it('the towns are handed on in their order', async () => {
    towns({ roma: [town('Rome', 'IT', 41.9, 12.5, { matchRank: 0, called: true }), town('Roma', 'US', 26.4, -99, { matchRank: 0, called: true })] });
    const r = await smartSearch('Roma', { allowFallback: true, focus: { lat: 26.4, lng: -99 } });
    expect(r.cities.map((c) => c.name)).toEqual(['Rome', 'Roma']);
  });
});

describe('searching the whole city on screen', () => {
  it('the city is the nearest one called what the address data calls it', async () => {
    const roma = (cc: string, lat: number, lng: number) => town('Roma', cc, lat, lng, { matchRank: 0, called: true });
    const ROME = town('Rome', 'IT', 41.89, 12.48, { matchRank: 0, called: true });
    towns({ roma: [roma('LS', -29.45, 27.71), roma('US', 26.4, -99.0), roma('AU', -26.57, 148.79), ROME] });
    tiles.reverseGeocode.mockResolvedValue({ city: 'Roma' });
    const r = await smartSearch('via appia', { near: { lat: 41.9, lng: 12.5 }, cityWide: true });
    expect(r.scopedTo).toMatchObject({ name: 'Rome', countryCode: 'IT' });
    expect(asked()).toEqual([['Roma', 6, true, { at: { lat: 41.9, lng: 12.5 }, typing: false }]]);
  });

  it('however small it is, and not one that only starts with the name', async () => {
    const london = (cc: string, lat: number, lng: number, population: number) => town('London', cc, lat, lng, { matchRank: 0, called: true, population });
    towns({ london: [london('GB', 51.5, -0.13, 8961989), london('US', 30.68, -99.58, 180), town('London Mills', 'US', 30.69, -99.58)] });
    tiles.reverseGeocode.mockResolvedValue({ city: 'London' });
    const r = await smartSearch('cafe', { near: { lat: 30.69, lng: -99.58 }, cityWide: true });
    expect(r.scopedTo).toMatchObject({ name: 'London', countryCode: 'US' });
  });
});

describe('a guessed town', () => {
  // Where each stands from Modesto (CityResult.score): size against distance, and 1 at home.
  const HOT = town('Hot', 'AL', 42.362, 19.444, { matchRank: 0, called: true, population: 1473, standing: -0.84 });
  const HOT_SPRINGS = town('Hot Springs', 'US', 34.504, -93.055, { matchRank: 2, called: false, population: 38797, standing: 2.2 });
  const HOME = town('Home', 'US', 47.275, -122.764, { matchRank: 0, called: true, population: 1377, standing: 1.1 });
  const DEPOT_HILL = town('Depot Hill', 'AU', -23.39, 150.52, { matchRank: 2, called: false, population: 1500, standing: -0.9 });
  const MODESTO = town('Modesto', 'US', 37.639, -120.997, { matchRank: 0, called: true, population: 218464, standing: 6.34 });
  const BEST = town('Best', 'NL', 51.508, 5.39, { matchRank: 0, called: true, population: 29074, standing: 0.52 });

  it('is not one far too small for its distance: "pinks hot dogs" is not in Hot, Albania', async () => {
    towns({ hot: [HOT] });
    holds = ['Hot'];
    const r = await smartSearch('pinks hot dogs', { limit: 8 });
    expect(tried).toEqual([]);
    expect(r.addresses).toEqual([]);
    expect(r.scopedTo).toBeNull();
  });

  it('is the town the town search puts first, only when that one is called the word', async () => {
    towns({ hot: [HOT_SPRINGS, HOT] });
    holds = ['Hot', 'Hot Springs'];
    await smartSearch('pinks hot dogs', { limit: 8 });
    expect(tried).toEqual([]);
  });

  it('comes after the towns the query marks, the best-placed first: Modesto before Home, WA', async () => {
    towns({ home: [HOME], depot: [DEPOT_HILL], modesto: [MODESTO] });
    holds = ['Modesto', 'Home', 'Depot Hill'];
    const r = await smartSearch('home depot modesto', { limit: 8 });
    expect(tried[0]).toBe('Modesto');
    expect(tried).not.toContain('Depot Hill');
    expect(r.scopedTo).toMatchObject({ name: 'Modesto' });
    // A town the query marks goes first however well a guess stands.
    tried.length = 0;
    towns({ best: [BEST], 'buy modesto': [], buy: [], modesto: [MODESTO], 'modesto ca': [HOME] });
    holds = ['Home', 'Modesto'];
    await smartSearch('best buy modesto ca', { limit: 8 });
    expect(tried[0]).toBe('Home');
  });

  it('is searched at GUESS_FLOOR and not below it, and only when called the word', async () => {
    const { pickGuesses, TOWN_FLOOR } = await import('./smartSearch');
    const at = (standing: number, called = true) => town('T', 'US', 0, 0, { called, standing });
    expect(TOWN_FLOOR).toBe(1);
    expect(pickGuesses([{ address: 'a', town: at(1) }]).map((g) => g.address)).toEqual(['a']);
    expect(pickGuesses([{ address: 'a', town: at(0.99) }])).toEqual([]);
    expect(pickGuesses([{ address: 'a', town: at(5, false) }])).toEqual([]);
    expect(pickGuesses([{ address: 'a', town: undefined }, { address: 'b', town: town('T', 'US', 0, 0, { called: true }) }])).toEqual([]);
    // The best-placed first; ties in the rule's order.
    expect(pickGuesses([
      { address: 'a', town: at(1.5) }, { address: 'b', town: at(3) }, { address: 'c', town: at(1.5) }, { address: 'd', town: at(0.5) },
    ]).map((g) => g.address)).toEqual(['b', 'a', 'c']);
  });
});

describe('a town the query only places', () => {
  // Where each stands from Modesto (CityResult.standing): size against distance, and 1 at home.
  const SALON = town('Salon', 'IN', 26.03, 81.45, { matchRank: 0, called: true, population: 14312, standing: 0.04 });
  const SALON_DE_PROVENCE = town('Salon-de-Provence', 'FR', 43.64, 5.1, { matchRank: 2, population: 41397, standing: 0.65 });
  const STORE = town('Štore', 'SI', 46.22, 15.31, { matchRank: 0, called: true, population: 1900, standing: -0.63 });
  const NYC = town('New York City', 'US', 40.714, -74.006, { matchRank: 2, population: 8804190, standing: 4.34 });
  const OAKDALE = town('Oakdale', 'US', 37.767, -120.847, { matchRank: 0, called: true, population: 23181, standing: 4.0 });
  const COLLEGE_STATION = town('College Station', 'US', 30.628, -96.334, { matchRank: 3, population: 120511, standing: 2.65 });

  it('is not one too small for its distance: "pink salon" and "corner store" search no town', async () => {
    towns({ salon: [SALON, SALON_DE_PROVENCE], store: [STORE] });
    holds = ['Salon', 'Salon-de-Provence', 'Štore'];
    expect((await smartSearch('pink salon', { limit: 8 })).scopedTo).toBeNull();
    expect((await smartSearch('corner store', { limit: 8 })).scopedTo).toBeNull();
    expect(tried).toEqual([]);
  });

  it('is any town called it, or one a name of which begins with it or is it, big or near enough', async () => {
    towns({ nyc: [NYC], oakdale: [OAKDALE] });
    holds = ['New York City', 'Oakdale'];
    expect((await smartSearch('starbucks nyc', { limit: 8 })).scopedTo).toMatchObject({ name: 'New York City' });
    expect((await smartSearch('pizza oakdale', { limit: 8 })).scopedTo).toMatchObject({ name: 'Oakdale' });
  });

  it('is not one whose name only holds it: "hotel station" is not in College Station', async () => {
    towns({ station: [COLLEGE_STATION] });
    holds = ['College Station'];
    await smartSearch('hotel station', { limit: 8 });
    expect(tried).toEqual([]);
  });

  it('couldMean: what each kind needs of a town', async () => {
    const { couldMean } = await import('./smartSearch');
    const far = town('Far', 'XX', 0, 0, { matchRank: 0, called: true, standing: 0.5 });
    expect(couldMean(far, 'marked')).toBe(true);
    expect(couldMean(far, 'plain')).toBe(false);
    expect(couldMean(far, 'guess')).toBe(false);
    expect(couldMean({ ...far, standing: 1 }, 'plain')).toBe(true);
    expect(couldMean({ ...far, standing: 1, matchRank: 2, called: false }, 'plain')).toBe(true);
    expect(couldMean({ ...far, standing: 1, matchRank: 2, called: false }, 'guess')).toBe(false);
    expect(couldMean({ ...far, standing: 9, matchRank: 3, called: false }, 'plain')).toBe(false);
    expect(couldMean({ ...far, standing: undefined }, 'plain')).toBe(false);
  });
});

describe('a town written first, and one after a street and its house number', () => {
  const SACRAMENTO = town('Sacramento', 'US', 38.58, -121.49, { matchRank: 0, called: true, standing: 4.66, hasShard: true });
  const CAPITOLA = town('Capitola', 'US', 36.97, -121.95, { matchRank: 2, called: false, standing: 2.95, hasShard: true });
  const MODESTO = town('Modesto', 'US', 37.64, -120.99, { matchRank: 0, called: true, standing: 6.3, hasShard: true });
  const HOME = town('Home', 'US', 47.27, -122.76, { matchRank: 0, called: true, standing: 1.1, hasShard: false });
  // "berln" is nearly Berlin: the town search's misspelling answer, not called that.
  const BERLIN = town('Berlin', 'DE', 52.52, 13.4, { matchRank: 4, called: false, standing: 2.58, hasShard: true });
  const BERLIN_CALLED = town('Berlin', 'DE', 52.52, 13.4, { matchRank: 0, called: true, standing: 2.58, hasShard: false });
  const BAR = town('Bar', 'ME', 42.09, 19.1, { matchRank: 0, called: true, standing: 0.1, hasShard: true });
  /** The words each town's address index holds. */
  let indexed: Record<string, string[]> = {};
  beforeEach(() => {
    indexed = {};
    tiles.lookupCityShardTiles.mockImplementation(async (geonameId: number, term: string) => {
      const t = [SACRAMENTO, CAPITOLA, MODESTO, HOME, BERLIN, BAR].find((c) => c.geonameId === geonameId);
      return t && (indexed[t.name] ?? []).some((w) => term.toLowerCase().includes(w)) ? [t.name] : [];
    });
  });

  it('"sacramento capitol": Sacramento, whose index holds a capitol, before Capitola, which "capitol" only starts', async () => {
    towns({ capitol: [CAPITOLA], sacramento: [SACRAMENTO] });
    indexed = { Sacramento: ['capitol'], Capitola: ['sacramento'] };
    holds = ['Sacramento', 'Capitola'];
    const r = await smartSearch('sacramento capitol', { allowFallback: true });
    expect(tried).toEqual(['Sacramento']);
    expect(r.scopedTo?.name).toBe('Sacramento');
  });

  it('"modesto starbucks": no town is called starbucks, so Modesto', async () => {
    towns({ modesto: [MODESTO] });
    indexed = { Modesto: ['starbucks'] };
    holds = ['Modesto'];
    expect((await smartSearch('modesto starbucks', { allowFallback: true })).scopedTo?.name).toBe('Modesto');
  });

  it('a town called the last word comes first, the one written first after it', async () => {
    towns({ sacramento: [SACRAMENTO], modesto: [MODESTO] });
    indexed = { Modesto: ['sacramento'] };
    await smartSearch('modesto sacramento', { allowFallback: true });
    expect(tried).toEqual(['Sacramento', 'Modesto']);
  });

  it('"home depot": a town written first is searched only when its index holds the rest, and Home, WA has none', async () => {
    towns({ home: [HOME] });
    await smartSearch('home depot', { allowFallback: true });
    expect(tried).toEqual([]);
  });

  it('a town written first whose index lacks the rest is not searched', async () => {
    towns({ modesto: [MODESTO] });
    indexed = { Modesto: ['walmart'] };
    await smartSearch('modesto starbucks', { allowFallback: true });
    expect(tried).toEqual([]);
  });

  it('"unter den linden 77 berln": a misspelt town after the house number, when its index holds the street', async () => {
    towns({ berln: [BERLIN] });
    indexed = { Berlin: ['unter den linden'] };
    holds = ['Berlin'];
    expect((await smartSearch('unter den linden 77 berln', { allowFallback: true })).scopedTo?.name).toBe('Berlin');
    indexed = {};
    tried.length = 0;
    await smartSearch('unter den linden 77 berln', { allowFallback: true });
    expect(tried).toEqual([]);
  });

  it('a town called the word after the house number, and standing, is searched without asking its index', async () => {
    towns({ berlin: [BERLIN_CALLED] });
    await smartSearch('Kurfurstendamm 231 Berlin', { allowFallback: true });
    expect(tried).toEqual(['Berlin']);
  });

  it('"studio 54 bar": Bar, Montenegro, stands too low and holds no studio', async () => {
    towns({ bar: [BAR] });
    await smartSearch('studio 54 bar', { allowFallback: true });
    expect(tried).toEqual([]);
    indexed = { Bar: ['studio'] };
    await smartSearch('studio 54 bar', { allowFallback: true });
    expect(tried).toEqual(['Bar']);
  });
});

describe('an address with a flat, a district, a postcode or a country', () => {
  const LONDON = town('London', 'GB', 51.507, -0.128, { matchRank: 0, called: true, standing: 2.0, hasShard: true });
  const WESTMINSTER = town('Westminster', 'US', 39.837, -105.037, { matchRank: 0, called: true, standing: 1.9, hasShard: true });
  const ALBUQUERQUE = town('Albuquerque', 'US', 35.084, -106.65, { matchRank: 3, called: false, standing: 3.1, hasShard: true });
  const SANTA_FE = town('Santa Fe', 'US', 35.687, -105.938, { matchRank: 0, called: true, standing: 2.5, hasShard: true });
  const BERLIN = town('Berlin', 'DE', 52.52, 13.4, { matchRank: 0, called: true, standing: 2.58, hasShard: true });
  const NEW_YORK = town('New York', 'US', 40.713, -74.006, { matchRank: 0, called: true, standing: 3.5, hasShard: true });
  const CALIFORNIA_MD = town('California', 'US', 38.3, -76.51, { matchRank: 0, called: true, standing: 1.2, hasShard: true });
  const SACRAMENTO = town('Sacramento', 'US', 38.58, -121.49, { matchRank: 0, called: true, standing: 4.66, hasShard: true });
  /** The words each town's address index holds. */
  let indexed: Record<string, string[]> = {};
  beforeEach(() => {
    indexed = {};
    tiles.lookupCityShardTiles.mockImplementation(async (geonameId: number, term: string) => {
      const t = [LONDON, WESTMINSTER, ALBUQUERQUE, SANTA_FE, BERLIN, NEW_YORK, CALIFORNIA_MD, SACRAMENTO].find((c) => c.geonameId === geonameId);
      return t && (indexed[t.name] ?? []).some((w) => term.toLowerCase().includes(w)) ? [t.name] : [];
    });
  });

  it('"10 Downing St, Westminster, London": the town after the district, not Westminster, Colorado first', async () => {
    towns({ london: [LONDON], westminster: [WESTMINSTER] });
    indexed = { London: ['downing'] };
    holds = ['London'];
    const r = await smartSearch('10 downing st, westminster, london sw1a 2aa', { allowFallback: true });
    expect(tried).toEqual(['London']);
    expect(r.scopedTo?.name).toBe('London');
  });

  it('"…, Santa Fe, New Mexico": the towns of a region are not the last part\'s town', async () => {
    towns({ 'new mexico': [ALBUQUERQUE], 'santa fe': [SANTA_FE] });
    indexed = { Albuquerque: ['main st'], 'Santa Fe': ['main st'] };
    await smartSearch('100 main st, santa fe, new mexico', { allowFallback: true });
    expect(tried).toEqual(['Santa Fe']);
  });

  it('a town called the last part, and standing, only when its index holds the street', async () => {
    towns({ california: [CALIFORNIA_MD], sacramento: [SACRAMENTO] });
    await smartSearch('1315 10th street, sacramento, california', { allowFallback: true });
    expect(tried).toEqual(['Sacramento']);
    tried.length = 0;
    indexed = { California: ['10th street'] };
    await smartSearch('1315 10th street, sacramento, california', { allowFallback: true });
    expect(tried).toEqual(['California', 'Sacramento']);
  });

  it('"Flat 3, 221B Baker Street, London NW1 6XE": the street without the flat, in London', async () => {
    towns({ london: [LONDON] });
    holds = ['London'];
    const r = await smartSearch('Flat 3, 221B Baker Street, London NW1 6XE', { allowFallback: true });
    expect(r.scopedTo?.name).toBe('London');
    expect(tiles.searchInTiles.mock.calls.at(-1)?.[0]).toBe('221B Baker Street');
  });

  it('"apt 4b 350 5th ave new york ny 10118": the street without the flat', async () => {
    towns({ 'new york': [NEW_YORK] });
    holds = ['New York'];
    expect((await smartSearch('apt 4b 350 5th ave new york ny 10118', { allowFallback: true })).scopedTo?.name).toBe('New York');
    expect(tiles.searchInTiles.mock.calls.at(-1)?.[0]).toBe('350 5th ave');
  });

  it('"unter den linden 77, 10117 berlin, deutschland": Berlin, without its postcode and country', async () => {
    towns({ berlin: [BERLIN] });
    holds = ['Berlin'];
    expect((await smartSearch('unter den linden 77, 10117 berlin, deutschland', { allowFallback: true })).scopedTo?.name).toBe('Berlin');
  });
});
