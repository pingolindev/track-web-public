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
 * Types for offline geocoding functionality.
 *
 * Uses geo-tiles based on geohash (precision 4, ~40km x 20km tiles).
 */

import type { TownSearchContext } from './townSearch';

export interface GeocodingResult {
  text: string;
  lat: number;
  lng: number;
  // 'city' is used by the map-search hook to fold cities-tier hits
  // (CityResult) into the unified result list as synthetic rows. The
  // tile/forward worker only emits 'address' and 'poi'.
  // 'postcode': a postcode searched for alone, placed at its addresses (service.postcodeArea); its text is the postcode.
  resultType: 'address' | 'poi' | 'city' | 'postcode';
  confidence: number;
  // POI name (e.g., "Starbucks", "Central Park"), only for POI results
  name?: string;
  // Additional address components
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
  // Street line for POI results ("1500 McHenry Avenue"), derived from the
  // nearest address in the cell: the pois table carries no street. Lets the UI
  // show a POI's address to disambiguate same-named places (multiple "Togo's").
  address?: string;
  // Where a POI row comes from: OpenStreetMap, or Overture Places, whose
  // rows can carry a landmark's name at the wrong point. Unknown for a tile
  // built before the column existed.
  source?: 'osm' | 'overture';
  // OpenStreetMap places of this POI's name were seen more than 1 km apart in
  // the search: a chain's stores, not one place, so the ranking gives an exact
  // name no lift.
  nameSpread?: boolean;
}

export interface TileInfo {
  file: string;
  size: number;
}

export interface TileManifest {
  version: string;  // "2.0"
  updated_at: string;
  // Computed/flattened fields for easier access
  precision: number;
  tiles: Record<string, TileInfo>;
  baseUrl: string;
  // v4: the enriched POI tile family (Overture + OSM, deduped), served at
  // pois/<id>.sqlite.zst. Empty/undefined under a v3 manifest. poisVersion is
  // the per-family cache key (a POI refresh bumps only this).
  pois?: Record<string, TileInfo>;
  poisVersion?: string;
  // v4: one version per family of files, which changes when the family does. It
  // goes in the URL, and the city lists and shards this browser keeps are kept
  // under it. Absent from a manifest written before the field existed.
  tilesVersion?: string;
  citiesVersion?: string;
  addrVersion?: string;
}

export type TileStatus = 'not_downloaded' | 'downloading' | 'ready' | 'error';

export interface TileState {
  id: string;
  status: TileStatus;
  progress?: number;
  error?: string;
}

// City index result type, separate from GeocodingResult because it
// surfaces semantic location fields (admin1, country code, population,
// tile_id) that the address-level GeocodingResult doesn't have. Used in
// the create-place flow's "Other locations" section.
export interface CityResult {
  geonameId: number;
  name: string;
  asciiName: string;
  countryCode: string;
  admin1: string;
  population: number;
  lat: number;
  lng: number;
  /** Geohash of the city centroid, matching the live tile manifest's
   *  `tiles.precision`. Caller can pass this to the tile geocoder to
   *  prime that area for street-level reverse-geocoding after pick. */
  tileId: string;
  /** Tile IDs that overlap this city's extent, ordered by distance
   *  from the centroid and capped at the build-time max. Lets the
   *  smart-fallback load only the tiles the city occupies
   *  instead of the centroid + 8 geohash neighbors. Empty
   *  when no manifest tiles intersect (rare; falls back to neighbors). */
  tileIds: string[];
  /** True when this city has a per-city addr+POI shard at
   *  `addr/<geoname_id>.sqlite.zst`. Lets the smart-fallback skip the
   *  shard-fetch round-trip for ~40K small cities that wouldn't have
   *  one anyway and go straight to the tile_ids fallback. */
  hasShard: boolean;
  /** How well its names match what was typed, 0 the best to 4 (TownOrder.rank). Set by the city search. */
  matchRank?: number;
  /** It is called what was typed, in its own language, in English or in one of the person's: "München" for Munich. Set by
   *  the city search. */
  called?: boolean;
  /** Where it stands in the town search's order (TownOrder.score): its size against its distance and the person's own
   *  country, less what its match costs. Set by the city search. */
  score?: number;
  /** Where it stands without what its match costs: its size against its distance and the person's own country, `score`
   *  at rank 0. Set by the city search. */
  standing?: number;
  /** The name of the region `admin1` stands for: "England" for ENG, "Leinster" for L, "Bavaria" for 02. Set by the city
   *  search from the list's regions table; absent where the list has none (older lists). */
  admin1Name?: string;
  /** A well-known place's kinds, as the index has them, comma-separated ("transport,transport:station"). Set by the
   *  search of the lists of well-known places (townSearch.searchPlaces). */
  category?: string;
}

/** One of the two lists of well-known places. */
export type LandmarkTier = 1 | 2;

// Worker message envelope: every request/response carries an optional
// requestId so concurrent calls into the worker can be matched 1:1.
// Without this, multiple parallel sendWorkerMessage callers cross-resolve
// on whichever response arrives first, and the smart-fallback search
// settles on a stale tileWritten/tileReady ack instead of waiting for its
// forwardTileResult.
type WithRequestId = { requestId?: string };

export type GeocodingWorkerRequest = WithRequestId & (
  | { type: 'initAbsurdSql'; wasmBinary?: ArrayBuffer }
  // `compressed` means `data` is the raw zstd object as fetched, and the worker decompresses it.
  // That keeps both the decompression and the decompressed bytes off the main thread: see
  // handleWriteTile in worker.ts. format 'compact': `data` is a compact cell's zstd frame
  // (compact.ts), built into the tile's database worker-side.
  | { type: 'writeTile'; tileId: string; data: ArrayBuffer; compressed?: boolean; format?: 'compact' }
  | { type: 'openTile'; tileId: string }
  // Mark these tiles as just used in the worker's LRU (those it holds).
  | { type: 'touchTiles'; tileIds: string[] }
  | { type: 'closeTile'; tileId: string }
  // `focus`: each tile's rows nearest it first, so its LIMIT keeps them (the SDK's forward_near).
  | { type: 'forwardTile'; query: string; limit: number; tileIds: string[]; focus?: { lat: number; lng: number } | null }
  | { type: 'reverseTile'; lat: number; lng: number; tileId: string }
  | { type: 'getLoadedTiles' }
  // City index: global FTS5 over GeoNames. Two tiers mirror the
  // mobile-sdk's CityIndex: tier 1 (~7 MB compressed) for cities ≥5k
  // pop, tier 2 (~5 MB delta) for 1k-5k. The worker holds whichever
  // blobs the store loaded; tier-2-on-miss orchestration is on the
  // store side.
  | { type: 'writeCityTier'; tier: 'tier1' | 'tier2' | 'tier3' | 'country'; data: ArrayBuffer }
  | { type: 'forwardCity'; query: string; limit: number; context: TownSearchContext }
  | { type: 'isCityTierLoaded'; tier: 'tier1' | 'tier2' | 'tier3' | 'country' }
  // Per-city addr+POI shard lookup. Given the city's geoname_id, the shard's bytes
  // (compressed-then-decompressed by the service), and a term to look up, the worker queries
  // addr_index and poi_index for the term tokens and returns the union of tile_ids that contain a
  // match. Used by the smart-fallback to load only the specific tiles that contain the user's
  // street/POI rather than 9 neighbors. `version`: the shard's (the manifest's addrVersion), under
  // which the worker keeps it open and folded.
  | { type: 'lookupCityShard'; geonameId: number; term: string; data: ArrayBuffer; version?: string }
  // A list of well-known places, its zstd file as fetched: unpacked and kept open by the worker (the landmark one).
  // `size`: its unpacked bytes, when known, so it is unpacked straight into SQLite's memory.
  | { type: 'writeLandmarks'; tier: LandmarkTier; data: ArrayBuffer; size?: number }
  // The well-known places a search finds in the lists the worker holds, by the town search's rule.
  | { type: 'searchLandmarks'; query: string; limit: number; context: TownSearchContext }
  // A postcode searched for alone, placed from the loaded tiles `tileIds` (the SDK's postcode_area).
  | { type: 'postcodeArea'; postcode: string; tileIds: string[] }
);

export type GeocodingWorkerResponse = WithRequestId & (
  | { type: 'absurdSqlReady' }
  // `evicted`: the tiles the worker closed to make room, which the service then
  // forgets (and loads again when next needed).
  | { type: 'tileWritten'; tileId: string; evicted?: string[] }
  | { type: 'tileReady'; tileId: string }
  | { type: 'tilesTouched' }
  | { type: 'tileClosed'; tileId: string }
  | { type: 'forwardTileResult'; results: GeocodingResult[] }
  | { type: 'reverseTileResult'; result: GeocodingResult | null }
  | { type: 'loadedTiles'; tileIds: string[] }
  | { type: 'cityTierWritten'; tier: 'tier1' | 'tier2' | 'tier3' | 'country' }
  | { type: 'forwardCityResult'; results: CityResult[] }
  | { type: 'cityTierLoaded'; tier: 'tier1' | 'tier2' | 'tier3' | 'country'; loaded: boolean }
  | { type: 'cityShardTilesResult'; tileIds: string[] }
  | { type: 'landmarksWritten'; tier: LandmarkTier }
  | { type: 'landmarksResult'; results: CityResult[] }
  | { type: 'postcodeAreaResult'; result: GeocodingResult | null }
  | { type: 'error'; message: string }
);
