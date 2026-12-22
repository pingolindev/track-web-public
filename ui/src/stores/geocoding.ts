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
 * Geocoding store for SolidJS.
 *
 * Provides reactive access to geocoding state with transparent tile-based
 * geocoding. Tiles are automatically downloaded based on user locations
 * and map interactions.
 *
 * Privacy: searches and address lookups run in this browser on downloaded
 * data; neither the text nor the coordinates are sent
 * (lib/geocoding/service.ts).
 */

import { createSignal } from 'solid-js';
import {
  geocodingService,
  formatSize,
} from '../lib/geocoding/service';
import { Decompress } from 'fzstd';
import type {
  GeocodingResult,
  TileState,
} from '../lib/geocoding/types';
import { ensureConfigLoaded } from './config';
import { holdDurableArtifacts } from '../lib/durableArtifacts';

// State
const [isLoading, setIsLoading] = createSignal(false);
const [error, setError] = createSignal<string | null>(null);
const [isInitialized, setIsInitialized] = createSignal(false);
const [loadedTileCount, setLoadedTileCount] = createSignal(0);
const [activeTileDownloads, setActiveTileDownloads] = createSignal<Map<string, TileState>>(new Map());

// No location polling settings here: the web does not read or write
// `location_polling_*` (the server keeps the route and the columns, for older
// pages). The map refreshes on its own rhythm (lib/visibleRefresh).

// No server-side lookup: the stored switch an older build left is dropped.
try { localStorage.removeItem('geocoding-use-server'); } catch { /* storage unavailable */ }

// The start in flight: it starts on first use, so a search and an address
// lookup can both ask at once, and must share one start.
let starting: Promise<void> | null = null;

/** The geocoder's start: the service (database and worker), the tile manifest, and the tile state feed. */
async function startGeocoder(): Promise<void> {
  setIsLoading(true);
  setError(null);

  try {
    await geocodingService.init();

    // Tiles are the only mode: there is no region API to preload whole
    // regions from. Fetch tile manifest (v2)
    const config = await ensureConfigLoaded();
    const cdnUrl = config.geocoding?.cdnUrl;
    await geocodingService.fetchTileManifest(cdnUrl || undefined);

    // Subscribe to tile state changes
    geocodingService.onTileStateChange((states) => {
      const current = new Map(activeTileDownloads());
      for (const [id, state] of states) {
        if (state.status === 'ready') {
          current.delete(id);
          setLoadedTileCount(geocodingService.getLoadedTileIds().length);
        } else {
          current.set(id, state);
        }
      }
      setActiveTileDownloads(current);
    });

    setIsInitialized(true);
  } catch (err) {
    setError(`Failed to initialize geocoding: ${err}`);
  } finally {
    setIsLoading(false);
  }
}

export const geocodingStore = {
  // Reactive getters
  isLoading,
  error,
  isInitialized,
  loadedTileCount,
  activeTileDownloads,

  /**
   * Initialize the geocoding service and fetch tile manifest. Callers that ask
   * while a start is under way share it.
   */
  async init(): Promise<void> {
    if (isInitialized() || geocodingService.isShutDown?.()) return;
    if (starting) return starting;
    starting = startGeocoder();
    try {
      await starting;
    } finally {
      starting = null;
    }
  },

  /**
   * `search` once the geocoder has started, for what reads the service
   * directly (smartSearch reads its tile manifest). It starts on first
   * use; started already, `search` runs at once, waiting on nothing.
   */
  whenStarted<T>(search: () => Promise<T>): Promise<T> {
    return isInitialized() ? search() : geocodingStore.init().then(search);
  },

  /**
   * Check if tile system is available.
   */
  hasTileSupport(): boolean {
    return geocodingService.hasTileManifest();
  },

  /**
   * Preload tiles for a set of locations.
   * Call this with member locations to preload relevant tiles.
   */
  async preloadTilesForLocations(locations: Array<{ lat: number; lng: number }>): Promise<void> {
    if (!isInitialized()) {
      await geocodingStore.init();
    }
    await geocodingService.preloadTilesForLocations(locations);
    setLoadedTileCount(geocodingService.getLoadedTileIds().length);
  },

  /**
   * Get loaded tile IDs.
   */
  getLoadedTileIds(): string[] {
    return geocodingService.getLoadedTileIds();
  },

  /**
   * Search for addresses/places in the tiles already loaded in this tab.
   */
  async search(query: string, limit = 10): Promise<GeocodingResult[]> {
    if (!isInitialized()) {
      await geocodingStore.init();
    }
    return geocodingService.search(query, limit);
  },

  /**
   * Reverse geocode coordinates.
   * Automatically downloads the required tile if not already loaded.
   */
  async reverseGeocode(lat: number, lng: number): Promise<GeocodingResult | null> {
    if (!isInitialized()) {
      await geocodingStore.init();
    }
    const result = await geocodingService.reverseGeocode(lat, lng);
    setLoadedTileCount(geocodingService.getLoadedTileIds().length);
    return result;
  },

  /**
   * Get containing boundary.
   */
  async getContainingBoundary(lat: number, lng: number, type: string): Promise<string | null> {
    if (!isInitialized()) {
      await geocodingStore.init();
    }
    return geocodingService.getContainingBoundary(lat, lng, type);
  },

  /**
   * Format file size for display.
   */
  formatSize,

  /**
   * This page's geocoding is over (a sign-out, or a session that ended here): the service lets go of its database and
   * stops its workers with what they held (geocodingService.shutDown), and nothing starts again on this page.
   */
  shutDown(): void {
    geocodingService.shutDown();
    starting = null;
    setIsInitialized(false);
    setLoadedTileCount(0);
    setActiveTileDownloads(new Map());
  },

  /**
   * Clean up resources.
   */
  destroy(): void {
    geocodingService.destroy();
    setIsInitialized(false);
    setLoadedTileCount(0);
    setActiveTileDownloads(new Map());
  },
};

// A sign-out, or a session that ends here, deletes the geocoder's database (authStore.clearDurableArtifacts): the
// geocoder lets go of it, and of what its workers hold, first.
holdDurableArtifacts(() => geocodingStore.shutDown());
