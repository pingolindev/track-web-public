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
 * useMapSearch hook: manages map search state and geocoding
 *
 * Handles search queries, debouncing, and search result selection.
 */

import { batch, createSignal, onCleanup, Accessor } from 'solid-js';
// Namespace import: maplibre-gl v6 removed the default export (the package is
// ESM-only now), so `import maplibregl from` resolves to undefined at runtime
// while still type-checking under some configs. Every symbol this file uses
// (Map, Marker, Popup and the controls) is a named export.
import * as maplibregl from 'maplibre-gl';
import { geocodingStore } from '../stores/geocoding';
import { smartSearch, type SmartSearchResults } from '../lib/geocoding/smartSearch';
import { createSearchScheduler, placeKey } from '../lib/geocoding/searchScheduler';
import { searchRows } from '../lib/geocoding/searchRows';
import { onBackOnline, onMeteredConnection } from '../lib/geocoding/connection';
import { geocodingService } from '../lib/geocoding/service';
import type { GeocodingResult } from '../lib/geocoding/types';
import { errorLine } from '../lib/errorLine';

export interface SelectedLocation {
  lat: number;
  lng: number;
  address: string | null;
  featureType?: string | null;
  isLoading: boolean;
  // POI name (e.g., "Starbucks", "Central Park") when available
  name?: string;
  // Additional address components
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
  // Set by the member-marker click flow so the bottom location panel can
  // expose a "View history" action alongside Add to Places / Share /
  // Copy Coordinates. Left undefined for search and map-tap results, which
  // don't have a concrete member to filter history against.
  memberId?: string;
  // Display name of the member whose marker was clicked. Drives the
  // "X's location" header on the location panel so users can tell
  // they're looking at a person (and which one) rather than just a
  // random address they tapped.
  memberName?: string;
  // Opened from the frozen marker of a member who turned real-time sharing
  // off here. The panel says so, with when they shared it.
  sharingOff?: true;
}

export interface MapSearchState {
  // Search state
  searchQuery: Accessor<string>;
  setSearchQuery: (query: string) => void;
  searchResults: Accessor<GeocodingResult[]>;
  isSearching: Accessor<boolean>;
  showSearchResults: Accessor<boolean>;
  setShowSearchResults: (show: boolean) => void;

  // Selected location state
  selectedLocation: Accessor<SelectedLocation | null>;
  setSelectedLocation: (location: SelectedLocation | null) => void;
  locationDetailsExpanded: Accessor<boolean>;
  setLocationDetailsExpanded: (expanded: boolean) => void;

  // Actions
  /** Enter: search now (lib/geocoding/searchScheduler). */
  handleSearch: (query: string) => void;
  /** Typing: search after the pause, with at least three characters. */
  debouncedSearch: (query: string) => void;
  /** The box was cleared or closed: nothing pending, nothing running, nothing shown. */
  clearSearch: () => void;
  /** The last search could not run: the geocoder couldn't
   * start. Said as such, never "Searching…" for ever. */
  unavailable: Accessor<boolean>;
  /** The area on screen wasn't searched because the connection is metered;
   *  the list offers it (searchArea). */
  areaHeldBack: Accessor<boolean>;
  /** The offered wider search: the same text, the area on screen included. */
  searchArea: (query: string) => void;
  /** The rows came from the farther-away step: headed "Farther away", each with its distance. */
  farther: Accessor<boolean>;
  /** Nothing found, and the farther-away step waits for a tap (a metered connection). */
  fartherHeldBack: Accessor<boolean>;
  /** The farther-away step is running: "Searching farther away…". */
  searchingFarther: Accessor<boolean>;
  /** The offered farther-away search, on a metered connection: the same text, the rings' place files included. */
  searchFarther: (query: string) => void;
  selectSearchResult: (result: GeocodingResult, map: maplibregl.Map | null) => void;
  handleMapClick: (e: maplibregl.MapMouseEvent, map: maplibregl.Map | null) => Promise<void>;
  clearSearchMarker: () => void;
  createSearchMarker: (lat: number, lng: number, map: maplibregl.Map) => void;
}

// Search marker SVG
const SEARCH_MARKER_SVG = `<svg width="32" height="40" viewBox="0 0 32 40" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="M16 0C7.164 0 0 7.164 0 16c0 10.202 14.127 22.87 14.733 23.41a1.75 1.75 0 002.534 0C17.873 38.87 32 26.202 32 16 32 7.164 24.836 0 16 0z" fill="#6d4aff"/>
  <circle cx="16" cy="16" r="6" fill="white"/>
</svg>`;

/**
 * Create map search state and handlers.
 *
 * `getUserLocation` is consulted at every keystroke (not at hook
 * construction time) so the smart-fallback always uses the freshest
 * coordinates, relevant for ambiguous city matches where distance picks
 * the right homonym ("hickman" → CA, not KY/NE for a Modesto user).
 *
 * `getMapFocus` is the centre of the map, asked the same way, for what a
 * search is biased toward: a search made while looking at another town is
 * about that town.
 */
export function useMapSearch(
  getUserLocation?: () => { lat: number; lng: number } | null,
  getMapFocus?: () => { lat: number; lng: number } | null,
): MapSearchState {
  // Search state
  const [searchQuery, setSearchQuery] = createSignal('');
  const [searchResults, setSearchResults] = createSignal<GeocodingResult[]>([]);
  const [isSearching, setIsSearching] = createSignal(false);
  const [showSearchResults, setShowSearchResults] = createSignal(false);

  // Selected location state
  const [selectedLocation, setSelectedLocation] = createSignal<SelectedLocation | null>(null);
  const [locationDetailsExpanded, setLocationDetailsExpanded] = createSignal(false);

  // Search marker reference
  let searchMarker: maplibregl.Marker | null = null;

  // Cleanup
  onCleanup(() => {
    scheduler.cancel();
    if (searchMarker) searchMarker.remove();
  });

  // Clear search marker
  const clearSearchMarker = () => {
    if (searchMarker) {
      searchMarker.remove();
      searchMarker = null;
    }
  };

  // Create search marker at given location
  const createSearchMarker = (lat: number, lng: number, map: maplibregl.Map) => {
    // Remove existing marker first
    clearSearchMarker();
    // Create new marker
    searchMarker = new maplibregl.Marker({ element: createMarkerElement() })
      .setLngLat([lng, lat])
      .addTo(map);
  };

  // Create search marker element
  const createMarkerElement = (): HTMLDivElement => {
    const el = document.createElement('div');
    el.className = 'search-marker';
    el.innerHTML = SEARCH_MARKER_SVG;
    return el;
  };

  // When a search runs (lib/geocoding/searchScheduler): after a typing pause
  // with three characters or more, or at once on Enter. A keystroke cancels
  // what is pending and running, so only the latest query's answer is shown; a
  // finished query is never run again.
  //
  // The list itself, towns folded in with the places, is searchRows'.
  const [unavailable, setUnavailable] = createSignal(false);
  const [areaHeldBack, setAreaHeldBack] = createSignal(false);
  const [farther, setFarther] = createSignal(false);
  const [fartherHeldBack, setFartherHeldBack] = createSignal(false);
  const [searchingFarther, setSearchingFarther] = createSignal(false);
  // The variant of the answer on screen, and the query already searched again once its lists arrived.
  let shownVariant = '';
  let searchedAgain: string | null = null;
  const scheduler = createSearchScheduler<SmartSearchResults>({
    // The geocoder starts on first use, and the search reads its tile
    // manifest; started already, the search runs at once.
    run: (query, isCancelled, variant) => geocodingStore.whenStarted(() => {
      // Asked at run time, not at construction, so the search uses the
      // freshest coordinates: ambiguous city matches are ranked by distance.
      const near = getUserLocation?.();
      const focus = getMapFocus?.();
      return smartSearch(query, {
        limit: 8,
        isCancelled,
        near: near ?? undefined,
        focus: focus ?? undefined,
        // On a metered connection the area on screen waits until asked
        // for: the offered row asks for it.
        allowAreaLoad: variant === 'area' || !onMeteredConnection(),
        // Farther away (lib/geocoding/farther.ts): by itself on an unmetered
        // connection, on a metered one only from its row.
        farther: variant === 'farther' ? 'asked' : onMeteredConnection() ? 'held' : 'auto',
        onPhase: (phase) => {
          if (!isCancelled()) setSearchingFarther(phase === 'farther');
        },
      });
    }),
    started: () => {
      setSearchResults([]);
      setUnavailable(false);
      setAreaHeldBack(false);
      setFarther(false);
      setFartherHeldBack(false);
      setSearchingFarther(false);
      setIsSearching(true);
      setShowSearchResults(true);
    },
    // One batch: a row is made with the answer it belongs to (a row farther away says how far).
    answered: (query, result, variant) => batch(() => {
      shownVariant = variant;
      setFarther(result.farther === true);
      setFartherHeldBack(result.fartherHeldBack === true);
      // An answer already in its order (the well-known places a query names) keeps it; any other leads with exact names.
      setSearchResults(result.ordered ? [...result.addresses] : searchRows(result, query));
      setUnavailable(result.unavailable === true);
      setAreaHeldBack(result.areaHeldBack === true);
      setSearchingFarther(false);
      setIsSearching(false);
      setShowSearchResults(true);
    }),
    failed: (_query, err) => {
      console.error('Search failed:', errorLine(err));
      setSearchResults([]);
      setUnavailable(true);
      setAreaHeldBack(false);
      setFarther(false);
      setFartherHeldBack(false);
      setSearchingFarther(false);
      setIsSearching(false);
      setShowSearchResults(true);
    },
    idle: () => {
      setSearchResults([]);
      setUnavailable(false);
      setAreaHeldBack(false);
      setFarther(false);
      setFartherHeldBack(false);
      setSearchingFarther(false);
      setIsSearching(false);
      setShowSearchResults(false);
    },
    // A search that couldn't run is tried again, never shown again as an answer.
    remember: (result) => result.unavailable !== true,
    // The same words with the map on another town are another search.
    scope: () => `${placeKey(getMapFocus?.())}/${placeKey(getUserLocation?.())}`,
  });
  // Back online: a search that couldn't run runs again by itself.
  const stopOnline = onBackOnline(() => {
    if (unavailable() && searchQuery().trim()) scheduler.enter(searchQuery());
  });
  onCleanup(stopOnline);
  // The lists of well-known places downloaded after a search that found nothing: a search still
  // showing that miss runs once more, as both phones do.
  const stopLandmarks = geocodingService.onLandmarksArrived?.(() => {
    const query = searchQuery().trim();
    if (!query || isSearching() || !showSearchResults() || searchResults().length > 0 || unavailable()) return;
    if (searchedAgain === query) return;
    searchedAgain = query;
    scheduler.again(query, shownVariant);
  });
  if (stopLandmarks) onCleanup(stopLandmarks);

  const handleSearch = (query: string) => {
    setSearchQuery(query);
    scheduler.enter(query);
  };

  const debouncedSearch = (query: string) => {
    setSearchQuery(query);
    scheduler.typed(query);
  };

  const searchArea = (query: string) => {
    setSearchQuery(query);
    scheduler.enter(query, 'area');
  };

  const searchFarther = (query: string) => {
    setSearchQuery(query);
    scheduler.enter(query, 'farther');
  };

  const clearSearch = () => {
    scheduler.cancel();
    setSearchQuery('');
    setSearchResults([]);
    setUnavailable(false);
    setAreaHeldBack(false);
    setFarther(false);
    setFartherHeldBack(false);
    setSearchingFarther(false);
    setIsSearching(false);
    setShowSearchResults(false);
  };

  // Select a search result
  const selectSearchResult = (result: GeocodingResult, map: maplibregl.Map | null) => {
    if (!map) return;

    // Remove existing search marker
    clearSearchMarker();

    // Create new marker
    searchMarker = new maplibregl.Marker({ element: createMarkerElement() })
      .setLngLat([result.lng, result.lat])
      .addTo(map);

    // Fly to location
    map.flyTo({
      center: [result.lng, result.lat],
      zoom: 16,
      duration: 1500,
    });

    // Set selected location
    setSelectedLocation({
      lat: result.lat,
      lng: result.lng,
      address: result.text,
      featureType: result.resultType === 'poi' ? 'place' : 'address',
      isLoading: false,
      name: result.name,
      city: result.city,
      state: result.state,
      postcode: result.postcode,
      country: result.country,
    });

    // Close search results
    setShowSearchResults(false);
  };

  // Handle map click to query features
  const handleMapClick = async (e: maplibregl.MapMouseEvent, map: maplibregl.Map | null) => {
    if (!map) return;

    const { lng, lat } = e.lngLat;

    // Remove existing search marker
    clearSearchMarker();

    // Create marker at clicked location
    searchMarker = new maplibregl.Marker({ element: createMarkerElement() })
      .setLngLat([lng, lat])
      .addTo(map);

    // Show loading state
    setSelectedLocation({
      lat,
      lng,
      address: null,
      featureType: null,
      isLoading: true,
    });

    // Try reverse geocoding
    try {
      const result = await geocodingStore.reverseGeocode(lat, lng);
      if (result) {
        setSelectedLocation({
          lat,
          lng,
          address: result.text,
          featureType: result.resultType === 'poi' ? 'place' : 'address',
          isLoading: false,
          name: result.name,
          city: result.city,
          state: result.state,
          postcode: result.postcode,
          country: result.country,
        });
      } else {
        // No result found
        setSelectedLocation({
          lat,
          lng,
          address: `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
          featureType: null,
          isLoading: false,
        });
      }
    } catch (err) {
      console.error('Reverse geocoding failed:', errorLine(err));
      setSelectedLocation({
        lat,
        lng,
        address: `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        featureType: null,
        isLoading: false,
      });
    }
  };

  return {
    // Search state
    searchQuery,
    setSearchQuery,
    searchResults,
    isSearching,
    showSearchResults,
    setShowSearchResults,

    // Selected location state
    selectedLocation,
    setSelectedLocation,
    locationDetailsExpanded,
    setLocationDetailsExpanded,

    // Actions
    handleSearch,
    debouncedSearch,
    clearSearch,
    unavailable,
    areaHeldBack,
    searchArea,
    farther,
    fartherHeldBack,
    searchingFarther,
    searchFarther,
    selectSearchResult,
    handleMapClick,
    clearSearchMarker,
    createSearchMarker,
  };
}
