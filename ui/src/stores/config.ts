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

// Runtime configuration fetched from /api/config
import { createSignal } from 'solid-js';
import { defaultAuthUiUrl, isAllowedPingolinOrigin } from '../lib/origins';
import { errorLine } from '../lib/errorLine';

interface PMTilesConfig {
  tilesUrl: string;
  lightStyle: string;
  darkStyle: string;
  /** Optional: absent on an older backend, hence `tileTemplateFor`'s fallback. */
  tileTemplate?: string;
}

interface MapConfig {
  pmtiles?: PMTilesConfig;
}

interface GeocodingConfig {
  cdnUrl: string;
}

interface RuntimeConfig {
  authUiUrl: string | null;
  map: MapConfig;
  geocoding: GeocodingConfig | null;
}

// Default map config (no external services)
const defaultMapConfig: MapConfig = {};

const [config, setConfig] = createSignal<RuntimeConfig | null>(null);
const [configLoading, setConfigLoading] = createSignal(true);
const [configError, setConfigError] = createSignal<string | null>(null);

let fetchPromise: Promise<RuntimeConfig> | null = null;

async function fetchConfig(): Promise<RuntimeConfig> {
  if (fetchPromise) return fetchPromise;

  fetchPromise = (async () => {
    try {
      const response = await fetch('/api/config');
      if (!response.ok) {
        throw new Error(`Failed to fetch config: ${response.status}`);
      }
      const data = await response.json();
      const cfg: RuntimeConfig = {
        authUiUrl: data.authUiUrl || null,
        map: data.map || defaultMapConfig,
        geocoding: data.geocoding || null,
      };
      setConfig(cfg);
      setConfigError(null);
      return cfg;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setConfigError(message);
      // Return default config on error
      const cfg: RuntimeConfig = { authUiUrl: null, map: defaultMapConfig, geocoding: null };
      setConfig(cfg);
      return cfg;
    } finally {
      setConfigLoading(false);
    }
  })();

  return fetchPromise;
}

// Initialize config fetch immediately
fetchConfig();

export function getConfig(): RuntimeConfig {
  return config() || { authUiUrl: null, map: defaultMapConfig, geocoding: null };
}

export function getAuthUiUrl(): string {
  return getConfig().authUiUrl || '';
}

/**
 * The auth-UI base URL this page may send the user to.
 *
 * authUiUrl is delivered by the server (/api/config), so a tampered config
 * (backend compromise / TLS MitM) could otherwise bounce users to a phishing
 * portal. The configured value is used only when it is a trusted origin of the
 * page's own environment (lib/origins.ts). Otherwise (unset because the fetch
 * failed, or not allow-listed) the fallback is the sibling `account.` host
 * derived from the page's hostname, never a compile-time constant, which would
 * send a prod user to the dev portal.
 */
export function getSafeAuthUiUrl(): string {
  const configured = getAuthUiUrl();
  if (configured && isAllowedPingolinOrigin(configured)) return configured;
  return defaultAuthUiUrl();
}

/**
 * Account billing page URL. Reuses the trusted auth UI origin (same source +
 * fallback as the account-settings and security links), so no host is ever
 * hardcoded into upgrade CTAs.
 */
export function getBillingUrl(): string {
  const base = getSafeAuthUiUrl();
  // `/subscription` is the portal's actual route. `/billing` is not one: the
  // server serves the SPA shell for every path, so it would return 200 and
  // render nothing.
  return `${base.replace(/\/$/, '')}/subscription`;
}

export function getMapConfig(): MapConfig {
  return getConfig().map;
}

export function getGeocodingCdnUrl(): string | null {
  return getConfig().geocoding?.cdnUrl || null;
}

// LRU cache for fetched and patched PMTiles styles
// Max 10 entries (typically only 2 needed: light + dark style)
const PMTILES_CACHE_MAX_SIZE = 10;
const pmtilesStyleCache = new Map<string, object>();

// LRU cache helper: get with refresh (move to end for LRU)
function cacheGet(key: string): object | undefined {
  const value = pmtilesStyleCache.get(key);
  if (value !== undefined) {
    // Move to end (most recently used) by re-inserting
    pmtilesStyleCache.delete(key);
    pmtilesStyleCache.set(key, value);
  }
  return value;
}

// LRU cache helper: set with eviction of oldest entry
function cacheSet(key: string, value: object): void {
  // If key exists, delete first to update order
  if (pmtilesStyleCache.has(key)) {
    pmtilesStyleCache.delete(key);
  }
  // Evict oldest (first entry) if at capacity
  if (pmtilesStyleCache.size >= PMTILES_CACHE_MAX_SIZE) {
    const oldestKey = pmtilesStyleCache.keys().next().value;
    if (oldestKey !== undefined) {
      pmtilesStyleCache.delete(oldestKey);
    }
  }
  pmtilesStyleCache.set(key, value);
}

// Fetch a PMTiles style from R2 and patch the tiles source URL
async function fetchAndPatchPMTilesStyle(
  styleUrl: string,
  tilesUrl: string,
  tileTemplate?: string,
): Promise<object> {
  // The template is part of the key, not just an input. The cached value is the
  // patched style, so a server-side prefix bump that changes the template would
  // otherwise keep serving a style pinned to the old one, and the cache bust
  // would do nothing.
  const cacheKey = `${styleUrl}:${tilesUrl}:${tileTemplate ?? ''}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    return cached;
  }

  // Retry like the tile-data fetch in lib/pmtilesCaching.ts (3 attempts, 500ms
  // doubling): the map is constructed exactly once, so without a retry a single
  // transient failure here leaves the pane dead for the life of the page, with no
  // basemap and no controls. 4xx is not retried: a missing or forbidden style
  // will not fix itself.
  const MAX_ATTEMPTS = 3;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(styleUrl);
      if (!response.ok) {
        const err = new Error(`Failed to fetch style: ${response.status}`);
        if (response.status < 500) throw err;
        lastError = err;
        if (attempt < MAX_ATTEMPTS - 1) {
          console.warn(`[PMTiles] Style ${response.status}, retry ${attempt + 1}/${MAX_ATTEMPTS}`);
          await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 500));
          continue;
        }
        throw err;
      }
      const style = await response.json();
      return patchAndCache(style, tilesUrl, cacheKey, tileTemplate);
    } catch (err) {
      // A 4xx rethrown above must not be retried or swallowed.
      if (err instanceof Error && /Failed to fetch style: 4/.test(err.message)) {
        console.error('Failed to fetch PMTiles style:', errorLine(err));
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < MAX_ATTEMPTS - 1) {
        console.warn(`[PMTiles] Style fetch failed, retry ${attempt + 1}/${MAX_ATTEMPTS}:`, errorLine(lastError));
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 500));
      }
    }
  }

  console.error('Failed to fetch PMTiles style:', errorLine(lastError));
  throw lastError || new Error('Failed to fetch PMTiles style after retries');
}

/**
 * Tile URL template.
 *
 * Prefers `tileTemplate` from `/api/config`, which is what lets the server move
 * the version segment. Tiles are served `immutable, max-age=31536000`, so with a
 * fixed version a cached tile could survive a rebuild for a year with no purge
 * path that reaches a browser; bumping PMTILES_TILE_PREFIX server-side hands
 * every client a fresh cache namespace on its next config fetch.
 *
 * Falls back to deriving the template from the archive URL when the field is
 * absent, so an older backend (or a cached config response that predates it)
 * still produces a working map. nginx accepts any `/tiles/v<N>/` and serves the
 * same archive, so the fallback's pinned v4 is always correct; it just misses
 * the cache bust.
 */
export function tileTemplateFor(tilesUrl: string, tileTemplate?: string): string {
  if (tileTemplate) return tileTemplate;
  const base = tilesUrl.replace(/\/[^/]*$/, '');
  return `${base}/tiles/v4/{z}/{x}/{y}.mvt`;
}

/** Zoom range of the archive behind the tile route, from its own header. Mandatory
 *  with `tiles`: reading `url` let MapLibre take these from the archive itself. */
const PMTILES_MIN_ZOOM = 0;
const PMTILES_MAX_ZOOM = 15;

/** Point the style's protomaps source at our tile route and cache the result. */
function patchAndCache(
  style: Record<string, any>,
  tilesUrl: string,
  cacheKey: string,
  tileTemplate?: string,
): object {
  // Individual tiles, not the archive.
  //
  // planet.pmtiles is 134 GB and Cloudflare will not cache an object that size,
  // so every range request comes back `BYPASS`: every directory walk and every
  // tile is an origin round trip, shared with nobody. Measured on iOS, a map
  // reading the archive this way took 125 seconds to first render on a cold
  // cache, and 2.5s through the tile route.
  //
  // A tile URL caches normally, in the browser and at the edge, so it needs no
  // range-keyed cache of its own.
  if (style.sources?.protomaps) {
    // `url` must be deleted, not overwritten: with both keys present MapLibre
    // prefers `url` and never uses `tiles`.
    delete style.sources.protomaps.url;
    style.sources.protomaps.tiles = [tileTemplateFor(tilesUrl, tileTemplate)];
    style.sources.protomaps.minzoom = PMTILES_MIN_ZOOM;
    style.sources.protomaps.maxzoom = PMTILES_MAX_ZOOM;
  }

  // Glyphs and sprites URLs are already set correctly in the R2 style JSON
  // Users download directly from R2 for better performance

  cacheSet(cacheKey, style);
  return style;
}

// Get map style async: fetches and patches PMTiles style with correct source URL
export async function getMapStyleAsync(isDark: boolean): Promise<object> {
  const mapConfig = getMapConfig();

  if (!mapConfig.pmtiles) {
    throw new Error('PMTiles not configured - map tiles unavailable');
  }

  // Fetch style directly from R2 for better performance
  const styleUrl = isDark ? mapConfig.pmtiles.darkStyle : mapConfig.pmtiles.lightStyle;
  const tilesUrl = mapConfig.pmtiles.tilesUrl;

  return await fetchAndPatchPMTilesStyle(styleUrl, tilesUrl, mapConfig.pmtiles.tileTemplate);
}

// Check if PMTiles is configured
export function hasPMTilesConfig(): boolean {
  return !!getMapConfig().pmtiles;
}

export function isConfigLoading(): boolean {
  return configLoading();
}

export function getConfigError(): string | null {
  return configError();
}

// Ensure config is loaded before using
export async function ensureConfigLoaded(): Promise<RuntimeConfig> {
  return fetchConfig();
}
