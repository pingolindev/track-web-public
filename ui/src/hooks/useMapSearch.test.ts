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

// The hook pulls in maplibre-gl and the geocoding store for result selection;
// neither is exercised by the search behaviour under test.
//
// Shape matters: the hook does `import * as maplibregl`, because v6 dropped the
// default export. A factory returning `{ default: {...} }` would put Marker at
// `maplibregl.default.Marker` and leave `maplibregl.Marker` undefined. These
// tests would still pass (they never construct a marker), so the mismatch would
// sit here silently until someone added a test that did.
vi.mock('maplibre-gl', () => ({ Marker: class {} }));
vi.mock('../stores/geocoding', () => ({
  geocodingStore: { reverseGeocode: vi.fn(), whenStarted: (search: () => Promise<unknown>) => search() },
}));

type Point = { lat: number; lng: number };

/** Every smartSearch call, with its options and a way to answer it. */
const calls: Array<{
  query: string;
  allowFallback: boolean | undefined;
  allowAreaLoad: boolean | undefined;
  isCancelled: () => boolean;
  near?: Point;
  focus?: Point;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}> = [];

vi.mock('../lib/geocoding/smartSearch', () => ({
  smartSearch: (
    query: string,
    opts: { allowFallback?: boolean; allowAreaLoad?: boolean; isCancelled?: () => boolean; near?: Point; focus?: Point },
  ) => new Promise((resolve, reject) => {
    // Never settles on its own: each test answers explicitly, so the
    // interleaving can be observed.
    calls.push({
      query,
      allowFallback: opts.allowFallback,
      allowAreaLoad: opts.allowAreaLoad,
      isCancelled: opts.isCancelled ?? (() => false),
      near: opts.near,
      focus: opts.focus,
      resolve,
      reject,
    });
  }),
}));

const ROWS = (name: string) => ({
  addresses: [{ text: name, lat: 52.52, lng: 13.405, resultType: 'address', confidence: 1 }],
  cities: [],
  scopedTo: null,
  cancelled: false,
  fallbackTried: true,
});
const NOTHING = { addresses: [], cities: [], scopedTo: null, cancelled: false, fallbackTried: true };
const CANT_SEARCH = { ...NOTHING, fallbackTried: false, unavailable: true };

/**
 * The place search runs by itself after a short pause (the rules:
 * lib/geocoding/searchScheduler). A search that can't run says so, never
 * "Searching…" for ever.
 */
describe('useMapSearch — automatically after a short pause', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  it('typing searches by itself after the pause, the wider search Enter used to run', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    for (const q of ['Ber', 'Berl', 'Berli', 'Berlin']) s.debouncedSearch(q);
    expect(calls.length, 'no search while still typing').toBe(0);
    await vi.advanceTimersByTimeAsync(499);
    expect(calls.length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((c) => c.query)).toEqual(['Berlin']);
    expect(calls[0].allowFallback, 'not the narrow search made while typing').not.toBe(false);
    expect(s.isSearching()).toBe(true);

    calls[0].resolve(ROWS('Berlin'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.isSearching()).toBe(false);
    expect(s.searchResults().map((r) => r.text)).toEqual(['Berlin']);
    expect(s.showSearchResults()).toBe(true);
  });

  it('two characters search nothing; Enter searches at once and the pause adds nothing', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    s.debouncedSearch('Be');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length).toBe(0);
    expect(s.showSearchResults()).toBe(false);

    s.debouncedSearch('Berlin');
    s.handleSearch('Berlin');
    expect(calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length, 'the armed pause was cancelled by Enter').toBe(1);
    expect(calls[0].isCancelled()).toBe(false);
  });

  it('a keystroke cancels the running search, and its late answer is never shown', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    s.debouncedSearch('Berlin');
    await vi.advanceTimersByTimeAsync(500);
    s.debouncedSearch('Berlin Mitte');
    expect(calls[0].isCancelled()).toBe(true);
    calls[0].resolve(ROWS('stale Berlin'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.searchResults()).toEqual([]);

    await vi.advanceTimersByTimeAsync(500);
    calls[1].resolve(ROWS('Berlin Mitte'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.searchResults().map((r) => r.text)).toEqual(['Berlin Mitte']);
  });

  it('a finished query is never run again: one search per settled query', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    s.debouncedSearch('Berlin');
    await vi.advanceTimersByTimeAsync(500);
    calls[0].resolve(ROWS('Berlin'));
    await vi.advanceTimersByTimeAsync(0);
    s.debouncedSearch('Berlinx');
    s.debouncedSearch('Berlin');
    await vi.advanceTimersByTimeAsync(500);
    s.handleSearch('Berlin');
    expect(calls.length).toBe(1);
    expect(s.searchResults().map((r) => r.text)).toEqual(['Berlin']);
  });

  it('clearing the box cancels what is pending and running, and hides the list', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    s.debouncedSearch('Berlin');
    await vi.advanceTimersByTimeAsync(500);
    s.debouncedSearch('Munich');
    s.clearSearch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length).toBe(1);
    expect(calls[0].isCancelled()).toBe(true);
    expect(s.searchQuery()).toBe('');
    expect(s.showSearchResults()).toBe(false);
    expect(s.isSearching()).toBe(false);
  });
});

describe('useMapSearch — a search that can\'t run says so', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  it('the geocoder couldn\'t start: "unavailable", not "No places found", and not "Searching…"', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    s.handleSearch('Berlin');
    calls[0].resolve(CANT_SEARCH);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.isSearching()).toBe(false);
    expect(s.unavailable()).toBe(true);

    // A real "nothing" is not "unavailable".
    s.handleSearch('zzzzzz');
    expect(s.unavailable(), 'a new search starts clean').toBe(false);
    calls[1].resolve(NOTHING);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.unavailable()).toBe(false);
    expect(s.searchResults()).toEqual([]);
  });

  it('a search that couldn\'t run is not kept: the same text runs again', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();
    s.handleSearch('Berlin');
    calls[0].resolve(CANT_SEARCH);
    await vi.advanceTimersByTimeAsync(0);
    s.handleSearch('Berlin');
    expect(calls.length).toBe(2);
  });

  it('back online, the search that couldn\'t run runs again by itself; one that answered does not', async () => {
    const win = new EventTarget();
    vi.stubGlobal('window', win);
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();
    s.handleSearch('Berlin');
    calls[0].resolve(CANT_SEARCH);
    await vi.advanceTimersByTimeAsync(0);
    win.dispatchEvent(new Event('online'));
    expect(calls.map((c) => c.query)).toEqual(['Berlin', 'Berlin']);
    calls[1].resolve(ROWS('Berlin'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.unavailable()).toBe(false);
    win.dispatchEvent(new Event('online'));
    expect(calls.length).toBe(2);
    vi.unstubAllGlobals();
  });

  it('a search that throws is "unavailable" too, and may run again', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = useMapSearch();

    s.handleSearch('Berlin');
    calls[0].reject(new Error('worker gone'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.isSearching()).toBe(false);
    expect(s.unavailable()).toBe(true);
    s.handleSearch('Berlin');
    expect(calls.length).toBe(2);
  });
});

/**
 * A search made over another town is about that town: the hook hands over
 * the centre of the map, read when the search runs (the map moves), and
 * separately from the user's own position.
 */
describe('useMapSearch — where the search looks', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  const home = { lat: 37.3349, lng: -122.009 };

  it('hands smartSearch the map centre as the focus, and the user as near, read when it runs', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    let centre: Point | null = { lat: 40.758, lng: -73.9855 };
    const s = useMapSearch(
      () => home,
      () => centre,
    );

    s.handleSearch('star');
    expect(calls[0].near).toEqual(home);
    expect(calls[0].focus).toEqual({ lat: 40.758, lng: -73.9855 });

    // The map moved: the next search reads the centre again.
    centre = { lat: 35.6595, lng: 139.7005 };
    s.handleSearch('starbucks');
    expect(calls[1].focus).toEqual({ lat: 35.6595, lng: 139.7005 });

    // No map yet: no focus (smartSearch then uses `near`).
    centre = null;
    s.handleSearch('star coffee');
    expect(calls[2].focus).toBeUndefined();
  });

  it('works without a map-centre getter (callers that have no map)', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch(() => home);
    s.handleSearch('star');
    expect(calls[0].focus).toBeUndefined();
    expect(calls[0].near).toEqual(home);
  });

  it('the same words with the map on another town search there; back again, the first answer is shown', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    let centre: Point = { lat: 52.52, lng: 13.405 };
    const s = useMapSearch(() => home, () => centre);

    s.debouncedSearch('bakery');
    await vi.advanceTimersByTimeAsync(500);
    calls[0].resolve(ROWS('Berlin bakery'));
    await vi.advanceTimersByTimeAsync(0);

    // Closed, panned to Munich, the same word typed again.
    s.clearSearch();
    centre = { lat: 48.137, lng: 11.575 };
    s.debouncedSearch('bakery');
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(2);
    expect(calls[1].focus).toEqual({ lat: 48.137, lng: 11.575 });
    expect(s.isSearching()).toBe(true);
    expect(s.searchResults()).toEqual([]);
    calls[1].resolve(ROWS('Munich bakery'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.searchResults().map((r) => r.text)).toEqual(['Munich bakery']);

    // A few metres' drift is the same place; back in Berlin, Berlin's answer, no new search.
    centre = { lat: 52.5201, lng: 13.4049 };
    s.handleSearch('bakery');
    expect(calls).toHaveLength(2);
    expect(s.searchResults().map((r) => r.text)).toEqual(['Berlin bakery']);
  });
});

/**
 * One rule in all three apps: on a metered connection the area on screen
 * waits until asked for. The browser says so through Save-Data or a cellular
 * link (lib/geocoding/connection); the list then offers it.
 */
describe('useMapSearch — on a metered connection', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('the automatic search and Enter hold the area back; the offered row asks for it', async () => {
    vi.stubGlobal('navigator', { connection: { saveData: true }, onLine: true });
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();

    s.debouncedSearch('Golden Gate Park');
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[0].allowAreaLoad).toBe(false);
    calls[0].resolve({ ...ROWS('Golden Canyon'), areaHeldBack: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.areaHeldBack()).toBe(true);

    s.handleSearch('Golden Gate');
    expect(calls[1].allowAreaLoad).toBe(false);
    calls[1].resolve({ ...NOTHING, areaHeldBack: true });
    await vi.advanceTimersByTimeAsync(0);

    s.searchArea('Golden Gate');
    expect(calls[2].allowAreaLoad, 'asked for: the area loads').toBe(true);
    calls[2].resolve(ROWS('Golden Gate Park'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.areaHeldBack()).toBe(false);
    expect(s.searchResults().map((r) => r.text)).toEqual(['Golden Gate Park']);
  });

  it('unmetered (or a browser that says nothing): the area loads as before', async () => {
    vi.stubGlobal('navigator', { connection: { type: 'wifi' }, onLine: true });
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();
    s.handleSearch('Golden Gate Park');
    expect(calls[0].allowAreaLoad).toBe(true);
    vi.stubGlobal('navigator', { onLine: true });
    s.handleSearch('Safeway');
    expect(calls[1].allowAreaLoad).toBe(true);
  });
});

/**
 * In the map's list a row named exactly what was typed comes first, a town or a
 * place; the rest keep their order. Otherwise "Hamburg" over San Francisco
 * would list "Hamburger…" places and no Hamburg.
 */
describe('useMapSearch — a row named exactly what was typed comes first', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  const place = (name: string) => ({ text: `${name}, San Francisco, CA`, name, lat: 37.76, lng: -122.43, resultType: 'poi', confidence: 1, city: 'San Francisco' });
  const town = (name: string, admin1: string, countryCode: string, population: number, called = true) =>
    ({ geonameId: population, name, asciiName: name, countryCode, admin1, population, lat: 0, lng: 0, tileId: 'x', tileIds: ['x'], hasShard: false, called });
  const answer = (addresses: unknown[], cities: unknown[]) => ({ addresses, cities, scopedTo: null, cancelled: false, fallbackTried: true });

  it('"Hamburg" over San Francisco: Hamburg first, then the places as ranked', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();
    s.debouncedSearch('Hamburg');
    await vi.advanceTimersByTimeAsync(500);
    calls[0].resolve(answer([place("Hamburger Mary's"), place('Hamburger Haven')], [town('Hamburg', 'HH', 'DE', 1_841_179)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.searchResults().map((r) => r.name)).toEqual(['Hamburg', "Hamburger Mary's", 'Hamburger Haven']);
    expect(s.searchResults()[0].resultType).toBe('city');
  });

  it('"Hamburger Mary\'s": that place first, ahead of a nearer one that only starts the same', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();
    s.debouncedSearch("Hamburger Mary's");
    await vi.advanceTimersByTimeAsync(500);
    calls[0].resolve(answer([place('Hamburger Haven'), place("Hamburger Mary's")], []));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.searchResults().map((r) => r.name)).toEqual(["Hamburger Mary's", 'Hamburger Haven']);
  });

  it('"Berlin": unchanged, the towns in their own order', async () => {
    const { useMapSearch } = await import('./useMapSearch');
    const s = useMapSearch();
    s.debouncedSearch('Berlin');
    await vi.advanceTimersByTimeAsync(500);
    calls[0].resolve(answer([], [town('Berlin', '16', 'DE', 3_426_354), town('Berlín', '14', 'SV', 17_000), town('Berlin', 'NH', 'US', 9_400)]));
    await vi.advanceTimersByTimeAsync(0);
    // All three are named "Berlin" (accents don't count), so the order is as ranked. A region that
    // is only a code of digits is left out, and a country is named, the person's own left out:
    // "Berlin, Germany", not "Berlin, 16, DE" (the test's browser is en-US).
    const named = new Intl.DisplayNames(['en-US'], { type: 'region' });
    expect(s.searchResults().map((r) => r.text)).toEqual([`Berlin, ${named.of('DE')}`, `Berlín, ${named.of('SV')}`, 'Berlin, NH']);
    expect(s.searchResults().map((r) => r.state)).toEqual([undefined, undefined, 'NH']);
  });
});
