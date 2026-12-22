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

/**
 * PlaceCreateModal: address-search step before opening PlaceEditModal.
 *
 * Mirrors the Android create-place flow: a search field at the top runs
 * a debounced FTS query against
 *   - the local TileGeocoder (free, instant: covers tiles already on disk
 *     from prior reverse-geocoding; surfaced under "Cached areas"); and
 *   - the global CityIndex (privacy-preserving, lazy ~7 MB tier 1 / ~5 MB
 *     tier 2 download on first non-empty miss; surfaced under "Other
 *     locations").
 *
 * The search runs on the device. Picking a result hands a location
 * (lat/lng + address) back to the host via `props.onPicked`, which then
 * opens the existing PlaceEditModal pre-filled with it. There's also a
 * "Pick on map" fallback that closes the modal: the host should listen
 * for that and let the user tap the map (existing flow).
 *
 * No coordinate-entry option, on purpose.
 *
 * The search itself is `createPlaceSearch`, which "Edit place" shows too, to
 * move a place.
 */
import { batch, createUniqueId, Component, createEffect, createSignal, onCleanup, Show, For } from 'solid-js';
import { smartSearch, type SmartSearchResults } from '../lib/geocoding/smartSearch';
import { geocodingStore } from '../stores/geocoding';
import { createSearchScheduler, placeKey } from '../lib/geocoding/searchScheduler';
import { exactFirst, isExactName, rowName } from '../lib/geocoding/exactFirst';
import { homeCountry, readableCountry, regionLabel, townLabel } from '../lib/geocoding/townRegion';
import { geocodingService } from '../lib/geocoding/service';
import { formatDistance, haversineDistance } from '../lib/distance';
import { knownOffline, onBackOnline, onMeteredConnection } from '../lib/geocoding/connection';
import type { CityResult, GeocodingResult } from '../lib/geocoding/types';
import { useI18n } from '../lib/i18n';
import Dialog from './Dialog';
import { errorLine } from '../lib/errorLine';

interface SearchProps {
  /** Shown, or about to be: the geocoder warms up. */
  isOpen: boolean;
  /** Pre-fill the search "scope" chip with a friendly label (city/state)
   *  derived from the user's current GPS or last-known map center.
   *  Optional: when missing, the chip shows a "Set search area" prompt but
   *  address search still works (it's not actually scope-filtered). */
  initialScopeLabel?: string;
  /** User's current/last-known coordinates. When provided, ambiguous
   *  city matches in smart-fallback get re-ranked by distance from
   *  this point (so a Modesto user typing "hickman" gets Hickman, CA
   *  before Hickman, KY/NE on population). Optional: without it the
   *  worker's population sort is the fallback. */
  userLocation?: { lat: number; lng: number };
  /** The centre of the map behind the dialog: what the person is looking at.
   *  Searched first when nothing loaded matches, ahead of a town taken from the
   *  query's own words. */
  mapFocus?: { lat: number; lng: number };
  /** Called when the user picks a result. */
  onPicked: (location: { lat: number; lng: number; address?: string; name?: string }) => void;
  /** Optional escape hatch, invoked when the user clicks "Pick on map".
   *  Host should get out of the way and let the user tap the map. */
  onPickOnMap?: () => void;
  /** Take the focus when shown (a dialog that is only this search). */
  autofocus?: boolean;
}

/** `onPicked`: the host should close this modal and pass the location into its
 *  existing handleCreatePlace flow (which opens PlaceEditModal). */
interface Props extends Omit<SearchProps, 'autofocus'> {
  onClose: () => void;
}

/**
 * The search for a spot: the field, what it finds, and "Pick on map". Called
 * once in a component's setup, so what was typed outlives the dialog's closing;
 * `Search` renders it, and `clear` empties it.
 */
export function createPlaceSearch(props: SearchProps): { Search: Component; clear: () => void } {
  const { t, locale } = useI18n();
  const [query, setQuery] = createSignal('');
  const [cachedResults, setCachedResults] = createSignal<GeocodingResult[]>([]);
  const [cityResults, setCityResults] = createSignal<CityResult[]>([]);
  const [isSearching, setIsSearching] = createSignal(false);
  const [hasSearched, setHasSearched] = createSignal(false);
  /** Surfaced when the smart fallback is auto-loading a city tile,
   *  e.g. user typed "1917 manor road, austin, tx" and we're
   *  fetching Austin's tile so the address portion can resolve. */
  const [progressMessage, setProgressMessage] = createSignal<string | null>(null);
  /** Whether the result section came from the smart-fallback path. */
  const [scopedTo, setScopedTo] = createSignal<{ name: string; admin1: string; admin1Name?: string; countryCode: string } | null>(null);
  /** The scoped city as its own names say it ("Austin, Texas"), for the sentences that name it. */
  const scopedArea = () => townLabel(scopedTo()!);
  /** The last search could not run: the geocoder couldn't
   * start. Said as such, never "Searching…" for ever. */
  const [unavailable, setUnavailable] = createSignal(false);
  /** The area on screen wasn't searched because the
   *  connection is metered: offered as its own search. */
  const [areaHeldBack, setAreaHeldBack] = createSignal(false);
  /** The rows came from the farther-away step (lib/geocoding/farther.ts): headed so, each with its distance. */
  const [farther, setFarther] = createSignal(false);
  /** Nothing found, and the farther-away step waits for a tap: a metered connection. */
  const [fartherHeldBack, setFartherHeldBack] = createSignal(false);
  /** The variant of the answer shown, and the query already searched again once its lists arrived. */
  let shownVariant = '';
  let searchedAgain: string | null = null;
  // True once the user has broadened to a whole-city search: hides the
  // "Search the whole city" control until the next fresh query.
  const [wideSearched, setWideSearched] = createSignal(false);
  /** A town is named exactly what was typed and no place is: the towns list
   *  shows first ("Hamburg" is the city, "Hamburger Mary's" the place). */
  const [townsFirst, setTownsFirst] = createSignal(false);

  // When a search runs (lib/geocoding/searchScheduler): after a typing pause
  // with three characters or more, or at once on Enter, the full smart
  // fallback, which resolves the query to a city and loads its tiles. A
  // keystroke cancels what is pending and running, so only the latest query's
  // answer is shown; a finished query is never run again. "Search the whole
  // city" is its own, wider search of the same text.
  const resetSearch = () => {
    setCachedResults([]);
    setCityResults([]);
    setHasSearched(false);
    setIsSearching(false);
    setProgressMessage(null);
    setScopedTo(null);
    setUnavailable(false);
    setAreaHeldBack(false);
    setFarther(false);
    setFartherHeldBack(false);
    setWideSearched(false);
    setTownsFirst(false);
  };
  // Opening the editor (it is always mounted) warms the geocoder up while the
  // first word is typed.
  createEffect(() => {
    if (props.isOpen) void geocodingStore.init();
  });
  const scheduler = createSearchScheduler<SmartSearchResults>({
    // The geocoder starts on first use, and the search reads its tile
    // manifest; started already, the search runs at once.
    run: (q, isCancelled, variant) => geocodingStore.whenStarted(() => smartSearch(q, {
      limit: 6,
      isCancelled,
      near: props.userLocation,
      focus: props.mapFocus,
      cityWide: variant === 'city',
      // On a metered connection the area on screen waits until asked for.
      allowAreaLoad: variant === 'area' || !onMeteredConnection(),
      // Farther away: by itself on an unmetered connection, on a metered one only from its row.
      farther: variant === 'farther' ? 'asked' : onMeteredConnection() ? 'held' : 'auto',
      onPhase: (phase) => {
        if (!isCancelled()) setProgressMessage(phase === 'farther' ? t('map.searchingFarther') : null);
      },
      onProgress: (scope) => {
        if (isCancelled()) return;
        if (scope) {
          setProgressMessage(t('places.loadingAddresses', { area: townLabel(scope) }));
        } else {
          setProgressMessage(null);
        }
      },
    })),
    started: () => {
      setIsSearching(true);
      setProgressMessage(null);
      setScopedTo(null);
      setUnavailable(false);
      setAreaHeldBack(false);
      setFarther(false);
      setFartherHeldBack(false);
    },
    // One batch: a row is made with the answer it belongs to (a row farther away says how far).
    answered: (q, result, variant) => batch(() => {
      setFarther(result.farther === true);
      setFartherHeldBack(result.fartherHeldBack === true);
      // A row named exactly what was typed first; the rest keep their order. An answer
      // already in its order (the well-known places a query names) keeps it.
      const places = result.ordered ? result.addresses : exactFirst(result.addresses, q, rowName);
      setCachedResults(places);
      // The towns called what was typed come first as it is.
      setCityResults(result.cities);
      setTownsFirst(result.cities[0]?.called === true && !isExactName(places[0] ? rowName(places[0]) : undefined, q));
      setScopedTo(result.scopedTo);
      setUnavailable(result.unavailable === true);
      setAreaHeldBack(result.areaHeldBack === true);
      shownVariant = variant;
      setHasSearched(true);
      setWideSearched(variant === 'city');
      setIsSearching(false);
      setProgressMessage(null);
    }),
    failed: (_q, err) => {
      console.error('[PlaceCreateModal] search failed:', errorLine(err));
      setCachedResults([]);
      setCityResults([]);
      setUnavailable(true);
      setAreaHeldBack(false);
      setHasSearched(true);
      setIsSearching(false);
      setProgressMessage(null);
    },
    idle: resetSearch,
    // A search that couldn't run is tried again, never shown again as an answer.
    remember: (result) => result.unavailable !== true,
    // The same words with the map on another town are another search.
    scope: () => `${placeKey(props.mapFocus)}/${placeKey(props.userLocation)}`,
  });

  onCleanup(() => scheduler.cancel());
  // Back online: a search that couldn't run runs again by itself.
  onCleanup(onBackOnline(() => {
    if (unavailable() && query().trim()) scheduler.enter(query());
  }));
  // The lists of well-known places downloaded after a search that found nothing: a search still showing that miss runs
  // once more, as on the map.
  const stopLandmarks = geocodingService.onLandmarksArrived?.(() => {
    const q = query().trim();
    if (!q || !noResults() || unavailable() || searchedAgain === q) return;
    searchedAgain = q;
    scheduler.again(q, shownVariant);
  });
  if (stopLandmarks) onCleanup(stopLandmarks);

  const handleQuery = (e: Event & { currentTarget: HTMLInputElement }) => {
    const v = e.currentTarget.value;
    setQuery(v);
    scheduler.typed(v);
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      scheduler.enter(query());
    }
  };

  /** Build a single-line "street, city, state ZIP, country" label from a
   *  tile-level address record. The tile's `text` column is just the
   *  street ("900 East 11th Street"); the city/state/postcode/country
   *  components live in their own columns. We assemble them here so
   *  both the result row and the downstream PlaceEditModal show the
   *  complete address rather than a bare street. */
  const formatFullAddress = (r: GeocodingResult): string => {
    const parts: string[] = [];
    // POI rows pack "name, locality" into `text`; use the derived street so the
    // saved address is a real address, not the name repeated with the locality.
    const street = r.resultType === 'poi' ? (r.address ?? '') : r.text;
    if (street) parts.push(street);
    if (r.city) parts.push(r.city);
    const stateZip = [r.state, r.postcode].filter(Boolean).join(' ');
    if (stateZip) parts.push(stateZip);
    if (r.country) parts.push(r.country);
    return parts.join(', ');
  };

  const pickCached = (r: GeocodingResult) => {
    props.onPicked({
      lat: r.lat,
      lng: r.lng,
      address: formatFullAddress(r),
      name: r.name,
    });
  };

  const pickCity = (c: CityResult) => {
    // Surface a human-readable label as both `address` and `name` so
    // PlaceEditModal pre-fills usefully ("Munich, DE"). The user
    // will typically rename the place ("Mom's house") before saving.
    const label = townLabel(c);
    props.onPicked({
      lat: c.lat,
      lng: c.lng,
      address: label,
      name: c.name,
    });
  };

  // The language's own short form of a big number: "1.2M", "1,2 Mio.", "123.5万".
  const formatPopulation = (pop: number): string =>
    new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 }).format(pop);

  const noResults = () =>
    hasSearched() &&
    !isSearching() &&
    cachedResults().length === 0 &&
    cityResults().length === 0;

  // The two lists, each as its own section, so the order they show in can follow
  // townsFirst.
  const PlacesSection = () => (
    <Show when={cachedResults().length > 0}>
      <div class="place-create-section-header">
        {farther()
          ? t('map.fartherAway')
          : scopedTo()
            ? t('places.searchIn', { area: scopedArea() })
            : t('places.cachedAreas')}
      </div>
      <div class="place-create-results">
        <For each={cachedResults()}>
          {(r) => {
            const isPoi = r.resultType === 'poi';
            // Compose the locality line ("Austin, TX 78702") so
            // the user can see the full address before picking.
            const locality = [
              r.city,
              [r.state, r.postcode].filter(Boolean).join(' '),
              r.country,
            ]
              .filter(Boolean)
              .join(', ');
            // POI rows show the name as primary (the worker packs
            // name + locality into `text`, so reading it would
            // duplicate the locality) with the derived street
            // address leading the secondary line so same-named
            // places (several "Togo's") are distinguishable;
            // locality follows. Address rows keep text + locality.
            const primary = isPoi && r.name ? r.name : r.text;
            const where =
              isPoi && r.address
                ? [r.address, locality].filter(Boolean).join(' · ')
                : locality;
            // A row found farther away says how far from the map it is: miles where people count in them.
            const from = farther() ? props.mapFocus ?? props.userLocation : undefined;
            const away = from
              ? formatDistance(haversineDistance(from.lat, from.lng, r.lat, r.lng), ['US', 'LR', 'MM'].includes(homeCountry() ?? ''))
              : '';
            const secondary = [where, away].filter(Boolean).join(' · ');
            return (
              <button class="place-create-result" onClick={() => pickCached(r)}>
                <div class="place-create-result-primary">{primary}</div>
                <div class="place-create-result-secondary">
                  {secondary || (isPoi ? t('places.pointOfInterest') : t('places.address'))}
                </div>
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );

  const TownsSection = () => (
    <Show when={cityResults().length > 0}>
      {/* At the top there is nothing for them to be "other" than. */}
      <Show when={!townsFirst()}>
        <div class="place-create-section-header">{t('places.otherLocations')}</div>
      </Show>
      <div class="place-create-results">
        <For each={cityResults()}>
          {(c) => (
            <button class="place-create-result" onClick={() => pickCity(c)}>
              <div class="place-create-result-primary">{c.name}</div>
              <div class="place-create-result-secondary">
                {[regionLabel(c), readableCountry(c.countryCode)].filter(Boolean).join(', ')}
                <Show when={c.population > 0}>
                  {' · '}
                  {t('places.population', { count: formatPopulation(c.population) })}
                </Show>
              </div>
            </button>
          )}
        </For>
      </div>
    </Show>
  );

  const Search: Component = () => (
    <div class="place-create-search">
      <input
        type="text"
        class="form-input place-create-search-input"
        placeholder={t('places.searchPlaceholder')}
        aria-label={t('places.searchPlaceholder')}
        value={query()}
        onInput={handleQuery}
        onKeyDown={handleKeyDown}
        autofocus={props.autofocus}
      />

      {/* Scope chip, purely informational right now (search is
          global). Pre-fill is courtesy info to the user about
          what we'd hit first if scoping were enabled. */}
      <div class="place-create-scope-chip" aria-live="polite">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
          <circle cx="12" cy="10" r="3" />
        </svg>
        <span>{props.initialScopeLabel || t('places.searchingGlobally')}</span>
      </div>

      <Show when={isSearching() && !progressMessage()}>
        <div class="place-create-loading">{t('map.searching')}</div>
      </Show>

      <Show when={progressMessage()}>
        <div class="place-create-loading">{progressMessage()}</div>
      </Show>

      {/* A town named exactly what was typed, with no place named so, puts
          the towns first. */}
      <Show when={townsFirst()} fallback={<><PlacesSection /><TownsSection /></>}>
        <TownsSection />
        <PlacesSection />
      </Show>

      {/* Expand-to-city: a default search only covers the cell at the
          user's location, but a city spans several. Offer to broaden to
          the whole city (loads its full tile set, then re-searches). */}
      <Show when={hasSearched() && !isSearching() && !!props.userLocation && !wideSearched()}>
        <button
          class="place-create-result place-create-expand"
          onClick={() => scheduler.enter(query(), 'city')}
        >
          <div class="place-create-result-primary">{t('places.searchWholeCity')}</div>
        </button>
      </Show>

      {/* The area on screen, held back on a metered connection: offered,
          never loaded unasked. */}
      <Show when={hasSearched() && !isSearching() && areaHeldBack()}>
        <button
          type="button"
          class="place-create-result place-create-expand"
          onClick={() => scheduler.enter(query(), 'area')}
        >
          <div class="place-create-result-primary">{t('map.searchAreaMetered')}</div>
        </button>
      </Show>

      {/* Farther away on a metered connection: offered, never loaded unasked, once the area on screen has been
          searched: one row at a time. */}
      <Show when={hasSearched() && !isSearching() && fartherHeldBack() && !areaHeldBack()}>
        <button
          type="button"
          class="place-create-result place-create-expand"
          onClick={() => scheduler.enter(query(), 'farther')}
        >
          <div class="place-create-result-primary">{t('map.searchFartherMetered')}</div>
        </button>
      </Show>

      <Show when={noResults()}>
        <div class="place-create-empty">
          {(() => {
            // The search couldn't run (the geocoder couldn't start):
            // that, not "no matches" for a place it never looked in.
            if (unavailable()) return t(knownOffline() ? 'map.searchOffline' : 'map.searchUnavailable');
            // The area on screen is still to search (the row above offers it).
            if (areaHeldBack() || fartherHeldBack()) return t('map.noPlacesFoundYet');
            if (scopedTo()) {
              return t('places.noMatchIn', { area: scopedArea() });
            }
            // The wider search runs by itself: nothing to send anyone
            // to Enter for.
            return t('places.noMatch');
          })()}
        </div>
      </Show>

      {/* "Pick on map" fallback, always visible so the user
          knows the map is still an option. Clicking closes
          the modal; the host should let the user tap the map
          via the existing handleMapClick flow. */}
      <Show when={props.onPickOnMap}>
        <button
          class="place-create-map-fallback"
          onClick={() => props.onPickOnMap?.()}
          type="button"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6" />
            <line x1="8" y1="2" x2="8" y2="18" />
            <line x1="16" y1="6" x2="16" y2="22" />
          </svg>
          {t('places.pickOnMap')}
        </button>
      </Show>
    </div>
  );

  return {
    Search,
    clear: () => {
      scheduler.cancel();
      setQuery('');
      resetSearch();
    },
  };
}

const PlaceCreateModal: Component<Props> = (props) => {
  const { t } = useI18n();
  const titleId = createUniqueId();
  const { Search } = createPlaceSearch({
    get isOpen() { return props.isOpen; },
    get initialScopeLabel() { return props.initialScopeLabel; },
    get userLocation() { return props.userLocation; },
    get mapFocus() { return props.mapFocus; },
    onPicked: (location) => props.onPicked(location),
    get onPickOnMap() {
      const pickOnMap = props.onPickOnMap;
      return pickOnMap && (() => {
        pickOnMap();
        props.onClose();
      });
    },
    autofocus: true,
  });

  // Track where the press originated so a drag that *starts* inside the
  // modal (e.g. selecting text in the search input) and *releases*
  // outside doesn't get treated as an outside-click and dismiss the
  // modal. Only close when both the press and release land on the
  // overlay itself.
  let overlayMouseDown = false;
  const onOverlayMouseDown = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    overlayMouseDown = e.target === e.currentTarget;
  };
  const onOverlayClick = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    if (overlayMouseDown && e.target === e.currentTarget) {
      props.onClose();
    }
    overlayMouseDown = false;
  };

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onMouseDown={onOverlayMouseDown} onClick={onOverlayClick}>
        <Dialog class="modal place-create-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
          <div class="modal-header">
            <h2 id={titleId}>{t('places.newPlace')}</h2>
            <button class="modal-close" onClick={props.onClose} aria-label={t('common.close')}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-content">
            <Search />
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default PlaceCreateModal;
