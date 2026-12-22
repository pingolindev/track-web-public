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

import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { readCode } from '../readCode.fixture';

/**
 * Both place searches, the map's search bar and Add Place's, run on
 * lib/geocoding/searchScheduler (by themselves after a short pause), and both
 * say when a search can't run.
 */

const read = (...p: string[]) => readCode(join(__dirname, '..', '..', ...p));
const page = read('pages', 'MapView.tsx');
const hook = read('hooks', 'useMapSearch.ts');
const rows = read('lib', 'geocoding', 'searchRows.ts');
const dialog = read('components', 'PlaceCreateModal.tsx');
const en = JSON.parse(read('lib', 'i18n', 'locales', 'en.json'));

describe('the map\'s search bar', () => {
  it('typing goes to the pause, Enter searches now, and clear, either close and Escape cancel', () => {
    expect(page).toContain('onInput={(e) => mapSearch.debouncedSearch(e.currentTarget.value)}');
    expect(page).toContain('mapSearch.handleSearch(mapSearch.searchQuery());');
    // Escape, the bar's clear and close buttons, and the map control that closes it.
    expect(page.match(/mapSearch\.clearSearch\(\);/g)).toHaveLength(4);
    expect(page).not.toContain('mapSearch.setShowSearchResults(false);');
    expect(hook).toContain('const scheduler = createSearchScheduler<SmartSearchResults>({');
    expect(hook).toContain('scheduler.typed(query);');
    expect(hook).toContain('scheduler.enter(query);');
    // The wider search, not one of the loaded data alone.
    expect(hook).not.toContain('allowFallback');
  });

  it('a finished search with nothing says so, and one that can\'t run says that; no "Press Enter" any more', () => {
    expect(page).toContain("{mapSearch.unavailable()\n                ? t(knownOffline() ? 'map.searchOffline' : 'map.searchUnavailable')\n                : t(mapSearch.areaHeldBack() || mapSearch.fartherHeldBack() ? 'map.noPlacesFoundYet' : 'map.noPlacesFound')}");
    for (const src of [page, hook, dialog]) {
      expect(src).not.toContain('Press Enter to search outside this area');
    }
    // It says why, never "0 results".
    expect(en.map.noPlacesFound).toBe('No places found');
    // It asks nothing of the person (lib/noManualSteps.test.ts): the page retries itself.
    expect(en.map.searchUnavailable).toBe("Search isn't available right now.");
    expect(en.map.searchOffline).toBe("Search isn't available offline.");
    // The metered row and the status above it ("more data", not "mobile data": Save-Data is set on
    // Wi-Fi too).
    expect(en.map.searchAreaMetered).toBe('Search the area on screen too (uses more data)');
    expect(en.map.noPlacesFoundYet).toBe('No places found yet');
    expect(en.map.noResults).toBeUndefined();
    expect(en.places.noMatchLoaded).toBeUndefined();
  });

  it('on a metered connection, the held-back area is offered, under the results and in place of nothing', () => {
    expect(hook).toContain("allowAreaLoad: variant === 'area' || !onMeteredConnection(),");
    // A search that couldn't run is never kept, and back online it runs again.
    expect(hook).toContain('remember: (result) => result.unavailable !== true,');
    // The same words with the map elsewhere are another search.
    expect(hook).toContain('scope: () => `${placeKey(getMapFocus?.())}/${placeKey(getUserLocation?.())}`,');
    expect(hook).toContain('if (unavailable() && searchQuery().trim()) scheduler.enter(searchQuery());');
    expect(hook).toContain("scheduler.enter(query, 'area');");
    const offers = page.match(/<Show when=\{mapSearch\.areaHeldBack\(\)\}>\s*<button type="button" class="search-result-item" onClick=\{\(\) => mapSearch\.searchArea\(mapSearch\.searchQuery\(\)\)\}>/g);
    expect(offers).toHaveLength(2);
    expect(page.split("{t('map.searchAreaMetered')}").length - 1).toBe(2);
  });
});

describe('Add Place\'s search', () => {
  it('the same scheduler: typing, Enter, and the whole city as its own wider search', () => {
    expect(dialog).toContain('const scheduler = createSearchScheduler<SmartSearchResults>({');
    expect(dialog).toContain('scheduler.typed(v);');
    expect(dialog).toContain('scheduler.enter(query());');
    expect(dialog).toContain("onClick={() => scheduler.enter(query(), 'city')}");
    expect(dialog).toContain("cityWide: variant === 'city',");
    expect(dialog).toContain('onCleanup(() => scheduler.cancel());');
    for (const gone of ['runSearch', 'debounceTimer', 'fallbackInFlight', 'fallbackTried', 'allowFallback']) {
      expect(dialog, gone).not.toContain(gone);
    }
  });

  it('a superseded search\'s progress line never shows, and one that can\'t run says so', () => {
    expect(dialog).toContain('onProgress: (scope) => {\n        if (isCancelled()) return;');
    expect(dialog).toContain("if (unavailable()) return t(knownOffline() ? 'map.searchOffline' : 'map.searchUnavailable');");
    // The same metered rule, and its offered row.
    expect(dialog).toContain("allowAreaLoad: variant === 'area' || !onMeteredConnection(),");
    expect(dialog).toContain("onClick={() => scheduler.enter(query(), 'area')}");
    expect(dialog).toContain('<Show when={hasSearched() && !isSearching() && areaHeldBack()}>');
    expect(dialog).toContain("if (areaHeldBack() || fartherHeldBack()) return t('map.noPlacesFoundYet');");
    expect(dialog).toContain('remember: (result) => result.unavailable !== true,');
    expect(dialog).toContain('scope: () => `${placeKey(props.mapFocus)}/${placeKey(props.userLocation)}`,');
    expect(dialog).toContain('if (unavailable() && query().trim()) scheduler.enter(query());');
    expect(dialog).toContain('setUnavailable(result.unavailable === true);');
  });
});

describe('farther away (lib/geocoding/farther.ts)', () => {
  it('runs by itself on an unmetered connection, from its row on a metered one, on the map and in Add Place', () => {
    for (const src of [hook, dialog]) {
      expect(src).toContain("farther: variant === 'farther' ? 'asked' : onMeteredConnection() ? 'held' : 'auto',");
    }
    // One row at a time on a metered connection: the area on screen first, then farther away.
    expect(page).toContain('<Show when={mapSearch.fartherHeldBack() && !mapSearch.areaHeldBack()}>');
    expect(dialog).toContain('<Show when={hasSearched() && !isSearching() && fartherHeldBack() && !areaHeldBack()}>');
    expect(page).toContain('onClick={() => mapSearch.searchFarther(mapSearch.searchQuery())}');
    expect(dialog).toContain("onClick={() => scheduler.enter(query(), 'farther')}");
    expect(en.map.searchFartherMetered).toBe('Search farther away (uses more data)');
  });

  it('heads the rows found so "Farther away", and says "Searching farther away…" while it looks', () => {
    expect(page).toContain("{t('map.fartherAway')}");
    expect(page).toContain("{t(mapSearch.searchingFarther() ? 'map.searchingFarther' : 'map.searching')}");
    expect(dialog).toContain("? t('map.fartherAway')");
    expect(en.map.fartherAway).toBe('Farther away');
    expect(en.map.searchingFarther).toBe('Searching farther away…');
  });

  it('a search still showing a miss runs once more when the lists of well-known places arrive', () => {
    for (const src of [hook, dialog]) {
      expect(src).toContain('geocodingService.onLandmarksArrived?.(() => {');
      expect(src).toContain('scheduler.again(');
    }
  });
});

describe('a row named exactly what was typed comes first', () => {
  it('the map\'s list orders towns and places together, exact names first', () => {
    // The order itself: searchRows.test.ts.
    expect(hook).toContain("import { searchRows } from '../lib/geocoding/searchRows';");
    expect(hook).toContain('setSearchResults(result.ordered ? [...result.addresses] : searchRows(result, query));');
  });

  it('Add Place orders its places so, and shows the towns first when a town is named so and no place is', () => {
    expect(dialog).toContain('const places = result.ordered ? result.addresses : exactFirst(result.addresses, q, rowName);');
    // The town search puts the towns called what was typed first.
    expect(dialog).toContain('setCityResults(result.cities);');
    expect(dialog).toContain('setTownsFirst(result.cities[0]?.called === true && !isExactName(places[0] ? rowName(places[0]) : undefined, q));');
    expect(dialog).toContain('<Show when={townsFirst()} fallback={<><PlacesSection /><TownsSection /></>}>\n        <TownsSection />\n        <PlacesSection />\n      </Show>');
    expect(dialog).toContain('    setTownsFirst(false);\n  };');
    // At the top the towns have no header: nothing for them to be "other" than.
    expect(dialog).toContain("<Show when={!townsFirst()}>\n        <div class=\"place-create-section-header\">{t('places.otherLocations')}</div>\n      </Show>");
  });

  it('a town is named by townLabel: its region by name (a US state by its letters), its country named, the person\'s own left out ("Hamburg, Germany")', () => {
    expect(rows).toContain('    text: townLabel(c),');
    expect(rows).toContain('state: regionLabel(c),');
    expect(rows).toContain('    country: readableCountry(c.countryCode),');
    expect(dialog).toContain("{[regionLabel(c), readableCountry(c.countryCode)].filter(Boolean).join(', ')}");
    // No screen reads a region's code itself.
    expect(dialog).not.toContain('readableRegion(');
    expect(dialog).toContain('    const label = townLabel(c);');
    expect(dialog).toContain("setProgressMessage(t('places.loadingAddresses', { area: townLabel(scope) }));");
    expect(dialog).toContain('  const scopedArea = () => townLabel(scopedTo()!);');
    expect(dialog).not.toMatch(/\[c\.admin1,|\[scope\.admin1,|c\.countryCode\]|scope\.countryCode\]/);
  });
});

