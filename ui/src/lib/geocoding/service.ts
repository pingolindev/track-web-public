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
 * Geocoding service for offline address search using sql.js.
 *
 * Privacy: searches run in the browser, on SQLite files it downloads. Neither
 * the text nor a coordinate is sent. Which files it fetches follows the area
 * and, in some searches, the words.
 *
 * Uses tile-based geocoding with automatic tile downloads based on user
 * interactions and member locations. Tiles are cached in IndexedDB for
 * persistence across sessions.
 */

import { homeCountry } from './townRegion';
import { openDB, IDBPDatabase } from 'idb';
import { Decompress } from 'fzstd';
import { getGeocodingCdnUrl } from '../../stores/config';
import { encode as encodeGeohash, decode as decodeGeohash, neighbors as getGeohashNeighbors } from './geohash';
import { poiRingTileIds as ringTileIds } from './poiRing';
import { RINGS as FARTHER_RINGS, fartherRings } from './farther';
import type { TownSearchContext } from './townSearch';
import type {
  CityResult,
  GeocodingResult,
  GeocodingWorkerRequest,
  GeocodingWorkerResponse,
  LandmarkTier,
  TileManifest,
  TileInfo,
  TileState,
} from './types';
import { onBackOnline } from './connection';
import {
  COMPACT_MANIFEST_PATH, compactFilesEnabled, fetchDirectory, fetchFrame, fetchRange, landmarkFamily,
  type CompactEntry, type CompactManifest,
} from './compact';
import { onMeteredConnection } from './connection';
import {
  HEADER_BYTES, NAMES_MANIFEST_PATH, lookup as nameIndexLookup, nameIndexEnabled, packName, rank as rankNamedCells,
  slotRange, type NamesManifest,
} from './nameIndex';
import { errorLine } from '../errorLine';

// Fallback CDN URL if not configured: use relative path to go through nginx proxy
const DEFAULT_CDN_URL = '/geocoding';

function getCdnUrl(): string {
  return getGeocodingCdnUrl() || DEFAULT_CDN_URL;
}

const DB_NAME = 'geocoding-tiles';
const DB_VERSION = 5; // v5: tiles store holds compressed blobs (see upgrade)
const STORE_TILES = 'tiles';
const STORE_MANIFEST = 'manifest';
const STORE_CITY_TIERS = 'city_tiers';
const STORE_CITY_SHARDS = 'city_shards';

// Schema version of the city-tier SQLite blobs. Bump when the build
// pipeline adds/renames a column the worker reads: old cached blobs
// keyed under the previous version get orphaned (their keys no longer
// match what we look up) and the next search redownloads.
//
// v2: tile_ids and has_shard columns added to cities table. Pre-v2
// blobs cached in IndexedDB lacked tile_ids and made forwardCity
// throw "no such column: tile_ids" on tier3 queries.
const CITY_TIER_SCHEMA = 'v2';

// City index URLs, in the form the published manifest has them (`cities.base_url`
// + tier filenames). They are at fixed paths, so the manifest need not be read
// first.
const CITY_TIER1_URL = 'https://geocoding.pingolin.com/cities/cities-tier1.sqlite.zst';
const CITY_TIER2_URL = 'https://geocoding.pingolin.com/cities/cities-tier2.sqlite.zst';
const CITY_TIER3_URL = 'https://geocoding.pingolin.com/cities/cities-tier3.sqlite.zst';

/**
 * Per-country fast-path file URL. The file holds the tier 1+2+3 rows of
 * one country in a single SQLite. Loaded ahead of the global tier
 * cascade when the user's locale resolves to a country code, so the
 * typical "user searches their own country" case downloads ~500 KB-2 MB
 * instead of 7+5+3 = 15 MB across three files.
 */
/**
 * The lists of well-known places, where the compact manifest names none (it gives their version and checksums):
 * landmarks-1 (popularity 15,000 and up, 6.3 MB) and landmarks-2 (10,000 to 14,999, 19.8 MB).
 */
const LANDMARK_PATHS: Record<LandmarkTier, string> = {
  1: 'compact-v1/landmarks/landmarks-1.sqlite.zst',
  2: 'compact-v1/landmarks/landmarks-2.sqlite.zst',
};

/**
 * A search found nothing, and the lists of well-known places are to be downloaded (on an unmetered connection): kept
 * across reloads until both are here (localStorage, nobody's: lib/localState OWNERLESS).
 */
export const LANDMARKS_WANTED = 'pingolin.landmark_lists_wanted';

function cityCountryUrl(cc: string): string {
  return `https://geocoding.pingolin.com/cities/by-country/${cc.toLowerCase()}.sqlite.zst`;
}

/**
 * Two-letter ISO country code from the user's locale. navigator.language
 * gives "en-US" → "US". Returns null when no country is encoded (e.g.
 * raw "en"). Used to pick the per-country fast-path file.
 */

/** The languages the person uses: the one the page is in, then the browser's. */
function userLanguages(): string[] {
  const page = typeof document === 'undefined' ? '' : document.documentElement.lang;
  const browser = typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);
  return [page, ...browser].filter(Boolean);
}

// Manifest cache validity. Kept short so a freshly published build
// reaches clients within minutes: with the `Cache-Control: max-age=60`
// the manifest is served with, the worst-case time from publish to
// client refresh is roughly TTL + edge cache age.
//
// The manifest itself is small (~few MB JSON), so re-fetching every few
// minutes is cheap. What this browser keeps of the big files is checked
// against the manifest's version of their family.
const MANIFEST_CACHE_VALIDITY_MS = 5 * 60 * 1000;

/**
 * A file's URL for one build of its family. A rebuild overwrites the files under
 * the names they had, so without the version a browser or the CDN can answer
 * with an earlier build's copy, and this page would then keep that copy as the
 * new one.
 */
function versioned(url: string, version: string | undefined): string {
  return version ? `${url}?v=${encodeURIComponent(version)}` : url;
}

/**
 * Compressed-byte ceiling for the neighbour tiles of a 9-cell fan-out.
 *
 * The cell the user asked about is always loaded, whatever it costs. This
 * bounds only the eight neighbours, which are a best-effort widening of the
 * search and are individually worth far less than the centre.
 *
 * Measured against the live CDN:
 *
 *   Los Angeles  9q5c   own tile 53,112,888 B    9-cell total 204,255,044 B
 *   New York     dr5r   own tile 47,490,708 B    9-cell total 201,075,233 B
 *   Amsterdam    u173   own tile 39,145,827 B    9-cell total 186,180,663 B
 *
 * With no budget a fan-out downloads all nine (up to eighteen with the POI
 * family) in parallel and awaits every one: a single geocode in Sydney pulled
 * 270 MB compressed, 1.28 GB decompressed. The tiles are very uneven in size.
 * The top 1% hold 52.7% of all bytes, and the largest is 746,467,328 B raw
 * (Taipei), so the cost depends on where the user happens to be, which a
 * client cannot predict.
 *
 * The sibling fallback in smartSearch.ts is capped by count; this is the
 * same guard in bytes, because nine sparse tiles cost ~15 KB and two dense
 * ones cost 100 MB.
 *
 * Budgeting compressed bytes, because that is the number available from a
 * response header before the body is read, so an over-budget tile can be
 * declined without transferring it. Decompressed cost follows at the measured
 * ~5x zstd ratio, so this ceiling is roughly 80 MB of heap.
 */
const NEIGHBOR_TILE_BYTE_BUDGET = 16 * 1024 * 1024;

/**
 * The area search's ring (lib/geocoding/poiRing): the enriched POI tiles of the
 * cells within 10 km beyond the 3×3, nearest first, at most 8 (the worker holds
 * 30 tiles; the 3×3 with its POI tiles is 18), on a budget of their own.
 * Measured for all of them, compressed: SF 0.87 MB, Chicago 2.0, Cupertino 2.2,
 * Taipei 4.2, LA 4.5, NYC 6.9, London 14 (cut by the cap and the budget).
 */
const POI_RING_KM = 10;
const POI_RING_MAX_TILES = 8;
const POI_RING_BYTE_BUDGET = 8 * 1024 * 1024;

/** Place files the farther-away step loads at once (ensurePlaceTilesLoadedWithin), as the SDK's LOAD_WORKERS. */
const PLACE_LOADS = 6;

/** Mutable budget shared across one fan-out's concurrent downloads. */
export interface ByteBudget {
  remaining: number;
  declined: string[];
}

/**
 * Thrown when a tile is declined for exceeding the fan-out budget. Distinct
 * from a real failure so callers can stay quiet about it: the tile was never
 * broken, it was simply not worth its bytes.
 */
class TileBudgetExceeded extends Error {
  constructor(tileId: string, size: number, remaining: number) {
    super(`tile ${tileId} needs ${size} B, ${remaining} B of budget left`);
    this.name = 'TileBudgetExceeded';
  }
}

/**
 * Charge a download against a fan-out budget before its body is read.
 *
 * Returns true when the tile may proceed. On refusal the response body is
 * cancelled, so the bytes are not pulled over the wire.
 *
 * A response with no usable content-length is allowed through and charged
 * nothing: R2 always sends one, and a tile whose size a proxy hides is not
 * refused for being unmeasurable.
 */
function chargeBudget(tileId: string, response: Response, budget: ByteBudget | undefined): boolean {
  if (!budget) return true;
  const raw = response.headers.get('content-length');
  const size = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(size) || size <= 0) return true;
  if (size > budget.remaining) {
    budget.declined.push(tileId);
    response.body?.cancel().catch(() => {});
    return false;
  }
  budget.remaining -= size;
  return true;
}

/**
 * Told when the search worker's file fails to load. A tab left open across a
 * deploy asks for its own build's worker file, which the deploy removed: the
 * Worker fires 'error' at once. Set at startup (main.tsx: reload once if the
 * server now serves another build); absent in tests.
 */
let onWorkerLoadFailed: ((event: Event) => void) | null = null;

/**
 * After the worker's file failed to load, the wait before its one more start.
 * While a new version rolls out, a page can get the new index.html from one
 * server and a 404 for the new worker file from another that is still on the
 * old one; half a minute later every server has it. The 404 comes back at
 * once, so the try costs one request.
 */
export const WORKER_LOAD_RETRY_MS = 30_000;
export function configureWorkerLoadFailure(handler: ((event: Event) => void) | null): void {
  onWorkerLoadFailed = handler;
}

// Monotonic counter for per-request ids on the worker channel. Module-
// scoped so all GeocodingService instances share the namespace (there's
// only one anyway, but this keeps it simple and overflow-safe for the
// life of the page).
let nextWorkerRequestId = 1;

// IndexedDB schema for cached tiles
interface CachedTile {
  id: string;
  /** The compressed file, or a compact cell's zstd frame when `format` is 'compact'. */
  data: ArrayBuffer;
  format?: 'compact';
  downloadedAt: Date;
  size: number;
  // The manifest's `updated_at` value at the time this tile was
  // downloaded. Used as a coarse cache-invalidation sweep key: any
  // mismatch with the current manifest's `updated_at` discards the
  // cached blob and triggers a re-download. Coarser than per-tile
  // size or hash (any pipeline run invalidates every cached tile),
  // but small on the wire: the manifest only carries one timestamp
  // instead of 200K per-tile sizes.
  manifestUpdatedAt?: string;
}

// IndexedDB schema for cached manifest
interface CachedManifest {
  id: string; // 'v2' for the current manifest
  data: TileManifest;
  cachedAt: number;
}

/**
 * Format file size for display.
 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Synchronously decompress zstd-compressed bytes into a single
 * ArrayBuffer. fzstd's Decompress streams chunks via a callback; we
 * accumulate them into a freshly-allocated ArrayBuffer (not a typed-
 * array's `.buffer`, which TS now types as ArrayBufferLike and would
 * fail downstream consumers that take `ArrayBuffer`).
 */
function decompressZstd(compressedData: ArrayBufferLike): ArrayBuffer {
  const compressed = new Uint8Array(compressedData);
  const chunks: Uint8Array[] = [];
  const decompressor = new Decompress((chunk) => {
    chunks.push(new Uint8Array(chunk));
  });
  decompressor.push(compressed, true);
  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const buffer = new ArrayBuffer(totalLength);
  const out = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer;
}

class GeocodingService {
  private db: IDBPDatabase | null = null;
  private worker: Worker | null = null;
  private sqlJsReady = false;
  /**
   * The worker could not start on this page: its file failed to load, or it
   * never said it was ready. The page then stops asking, and the searches say
   * the service isn't available; otherwise every call would fail only after
   * another 15 s wait.
   */
  private workerFailed = false;
  /** When the worker's file last failed to load, and whether that has had its one more start. */
  private loadFailedAt: number | null = null;
  private loadRetried = false;

  // Tile-based geocoding
  private tileManifest: TileManifest | null = null;
  private loadedTiles = new Set<string>();
  private tileDownloadsInProgress = new Map<string, Promise<void>>();
  /** The compact files' manifest (compact.ts) and when it was asked for; the pack directories read so far. */
  private compactManifest: { manifest: CompactManifest | null; checkedAt: number } | null = null;
  /**
   * The worldwide name index as far as this page has asked (nameIndexCells): its manifest, the pack headers read (by
   * version and pack), and the tile list it numbers. Forgotten at shutDown: the headers read tell which words were
   * searched.
   */
  private names: { manifest: NamesManifest | null; checkedAt: number } | null = null;
  private namesHeaders = new Map<string, Uint8Array>();
  private namesCells: { tilesVersion: string; cells: string[] } | null = null;
  private compactDirectories = new Map<string, { sha: string; entries: CompactEntry[] }>();
  private tileStateListeners: Array<(states: Map<string, TileState>) => void> = [];

  // Region-based geocoding (offline maps)

  // City index: global FTS5 over GeoNames cities, two-tier on-demand.
  // We track which tiers have been written to the worker so concurrent
  // calls to searchCities() don't race a tier load.
  private loadedCityTiers = new Set<'tier1' | 'tier2' | 'tier3' | 'country'>();
  private cityTierLoadsInProgress = new Map<'tier1' | 'tier2' | 'tier3', Promise<boolean>>();

  /**
   * Initialize the service (open IndexedDB and pre-initialize the worker).
   */
  async init(): Promise<void> {
    await this.ensureDb();
    // Pre-initialize the worker so sql.js WASM is ready before the first geocode request
    this.ensureWorker().catch(() => {});
    // The lists of well-known places already in this browser, opened in their own worker behind the first search.
    this.resumeLandmarks();
  }

  /**
   * Ensure IndexedDB is open.
   */
  private ensureDb(): Promise<boolean> {
    if (this.closedForGood) return Promise.resolve(false);
    if (this.db) return Promise.resolve(true);
    // One connection: with two opens at once the first would stay open behind the second, holding
    // off a delete for good.
    this.dbOpening ??= this.openDb().finally(() => {
      this.dbOpening = null;
    });
    return this.dbOpening;
  }

  private dbOpening: Promise<boolean> | null = null;

  /** Let go of the database connection, if there is one. The next use opens it again (unless shut down). */
  private releaseDb(): void {
    const db = this.db;
    this.db = null;
    try {
      db?.close();
    } catch {
      // Closed already.
    }
  }

  private async openDb(): Promise<boolean> {
    try {
      const db = await openDB(DB_NAME, DB_VERSION, {
        // A delete (a sign-out here or in another tab, the forget route) or an upgrade waits on this connection: let go
        // of it at once, rather than hold the delete until the page goes. The next use opens the database again.
        blocking: () => this.releaseDb(),
        // The browser closed it (storage cleared, the disk gone): it is not used again.
        terminated: () => {
          this.db = null;
        },
        upgrade(db, oldVersion) {
          if (!db.objectStoreNames.contains(STORE_TILES)) {
            db.createObjectStore(STORE_TILES, { keyPath: 'id' });
          }
          // Added in version 2
          if (oldVersion < 2 && !db.objectStoreNames.contains(STORE_MANIFEST)) {
            db.createObjectStore(STORE_MANIFEST, { keyPath: 'id' });
          }
          // Added in version 3: city index tier blobs (id: 'tier1' |
          // 'tier2' | 'tier3', data: ArrayBuffer)
          if (oldVersion < 3 && !db.objectStoreNames.contains(STORE_CITY_TIERS)) {
            db.createObjectStore(STORE_CITY_TIERS, { keyPath: 'id' });
          }
          // Added in version 4: per-city addr+POI index shards (id:
          // <geoname_id>, data: ArrayBuffer of decompressed sqlite)
          if (oldVersion < 4 && !db.objectStoreNames.contains(STORE_CITY_SHARDS)) {
            db.createObjectStore(STORE_CITY_SHARDS, { keyPath: 'id' });
          }
          // Version 5: the tiles store holds the compressed zstd object rather
          // than the decompressed SQLite, so every pre-v5 entry is a blob the
          // read path would hand to the decompressor as if it were zstd. Drop
          // them; they re-download on demand and cost 5.3x less space once they
          // come back.
          if (oldVersion < 5 && oldVersion > 0 && db.objectStoreNames.contains(STORE_TILES)) {
            db.deleteObjectStore(STORE_TILES);
            db.createObjectStore(STORE_TILES, { keyPath: 'id' });
          }
        },
      });
      // Shut down while it opened: not kept, so it holds off no delete.
      if (this.closedForGood) {
        db.close();
        return false;
      }
      this.db = db;
      return true;
    } catch (err) {
      console.error('[Geocoding] Failed to open IndexedDB:', errorLine(err));
      return false;
    }
  }

  /** Shut down for this page (shutDown): no database, worker or download is started again. */
  private closedForGood = false;

  /**
   * This page's geocoding is over: the account signed out, or its session ended here (authStore.clearDurableArtifacts,
   * through stores/geocoding). The database is let go of, so its delete does not wait on this page; both workers stop,
   * with the account's tiles, town lists and well-known places they held; and nothing is opened or downloaded again
   * here, so nothing is written back after the delete. A sign-in loads the page again.
   */
  shutDown(): void {
    this.closedForGood = true;
    this.releaseDb();
    this.worker?.terminate();
    this.worker = null;
    this.sqlJsReady = false;
    this.landmarkWorker?.terminate();
    this.landmarkWorker = null;
    this.loadedTiles.clear();
    this.loadedCityTiers.clear();
    this.cityTierLoadsInProgress.clear();
    this.cityShardFetchesInProgress.clear();
    this.tileDownloadsInProgress.clear();
    this.tileManifest = null;
    this.compactManifest = null;
    this.compactDirectories.clear();
    this.names = null;
    this.namesHeaders.clear();
    this.namesCells = null;
    this.landmarkOpen.clear();
    this.landmarkLoads.clear();
    this.landmarkDownload = null;
  }

  /** Whether this page's geocoding was shut down (shutDown). */
  isShutDown(): boolean {
    return this.closedForGood;
  }

  // Mutex for ensureWorker to prevent concurrent init attempts
  private workerInitPromise: Promise<boolean> | null = null;

  /**
   * Ensure web worker is initialized with sql.js.
   */
  private async ensureWorker(): Promise<boolean> {
    if (this.closedForGood) return false;
    if (this.worker && this.sqlJsReady) return true;
    if (this.workerFailed && !this.mayRetryLoad()) return false;

    // Prevent concurrent init attempts: reuse in-flight promise
    if (this.workerInitPromise) return this.workerInitPromise;

    this.workerInitPromise = this.initWorker();
    try {
      return await this.workerInitPromise;
    } finally {
      this.workerInitPromise = null;
    }
  }

  private async initWorker(): Promise<boolean> {
    let loadFailure: Event | null = null;
    try {
      // The worker loads its own wasm.
      //
      // Vite resolves the official SQLite build to an emitted asset URL, so the
      // worker fetches it off the main thread and the browser caches it like
      // any other hashed asset, instead of a 660 KB main-thread fetch on every
      // cold start.

      // Create worker
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

      // Wait for worker to be ready
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Worker init timeout')), 15000);

        // Its file failed to load: at once, not after the timeout.
        const onError = (event: Event) => {
          clearTimeout(timeout);
          this.worker?.removeEventListener('message', handler);
          loadFailure = event;
          reject(new Error('Worker failed to load'));
        };
        const handler = (event: MessageEvent<GeocodingWorkerResponse>) => {
          if (event.data.type === 'absurdSqlReady') { // Keep message type for compatibility
            clearTimeout(timeout);
            this.worker?.removeEventListener('message', handler);
            this.worker?.removeEventListener('error', onError);
            this.sqlJsReady = true;
            resolve();
          } else if (event.data.type === 'error') {
            clearTimeout(timeout);
            this.worker?.removeEventListener('message', handler);
            this.worker?.removeEventListener('error', onError);
            reject(new Error(event.data.message));
          }
        };

        this.worker!.addEventListener('message', handler);
        this.worker!.addEventListener('error', onError);

        // No wasmBinary: the worker resolves and fetches its own. The field
        // stays optional on the message type so a stale worker bundle served
        // from cache mid-deploy still receives a shape it understands.
        const initMsg: GeocodingWorkerRequest = { type: 'initAbsurdSql' };
        this.worker!.postMessage(initMsg);
      });

      return true;
    } catch (err) {
      console.error('[Geocoding] Failed to initialize worker:', errorLine(err));
      this.worker?.terminate();
      this.worker = null;
      this.workerFailed = true;
      if (loadFailure) {
        this.loadFailedAt = Date.now();
        onWorkerLoadFailed?.(loadFailure);
      }
      return false;
    }
  }

  /** The worker could not start on this page: a search can't run, which is not "nothing found". */
  /**
   * One more start for a worker whose file failed to load, on the first call
   * WORKER_LOAD_RETRY_MS or more later; never for one that never said it was
   * ready (each such try waits out the 15 s timeout again).
   */
  private mayRetryLoad(): boolean {
    if (this.loadFailedAt === null || this.loadRetried) return false;
    if (Date.now() - this.loadFailedAt < WORKER_LOAD_RETRY_MS) return false;
    this.loadRetried = true;
    this.workerFailed = false;
    return true;
  }

  isUnavailable(): boolean {
    return this.workerFailed;
  }

  /**
   * Back online: the worker gets one more start, since a file that failed to
   * load offline may load now. (A deploy's missing file fails again at once,
   * and the reload for a new build has been used already.)
   */
  retryAfterReconnect(): void {
    if (!this.worker) this.workerFailed = false;
  }

  /**
   * Send a message to the worker and wait for response.
   */
  private async sendWorkerMessage(
    request: GeocodingWorkerRequest,
    transfer?: Transferable[],
    to: Worker | null = this.worker,
  ): Promise<GeocodingWorkerResponse> {
    if (!to) {
      throw new Error('Worker not initialized');
    }

    // Capture worker reference for use in Promise callback
    const worker = to;
    // Per-request id so concurrent calls don't cross-resolve. A listener
    // that took any reply would settle 18 parallel tile loads on the first
    // ack, and the next forwardTile call on a stale tileWritten/tileReady
    // ack, returning [] without running the search.
    const requestId = `r-${nextWorkerRequestId++}`;

    return new Promise((resolve, reject) => {
      const handler = (event: MessageEvent<GeocodingWorkerResponse>) => {
        if (event.data.requestId !== requestId) return;
        worker.removeEventListener('message', handler);
        if (event.data.type === 'error') {
          reject(new Error(event.data.message));
        } else {
          resolve(event.data);
        }
      };

      worker.addEventListener('message', handler);
      // A transfer list moves the buffer instead of structured-cloning it. Without
      // one, every tile is copied across the thread boundary: 19.6 MB for a typical
      // tile and up to 875 MB for the largest.
      worker.postMessage({ ...request, requestId }, transfer ?? []);
    });
  }

  // ============================================================================
  // Tile-based geocoding
  // ============================================================================

  /**
   * Get cached manifest from IndexedDB.
   */
  private async getCachedManifest(): Promise<CachedManifest | null> {
    if (!this.db) {
      await this.ensureDb();
    }
    if (!this.db) return null;

    try {
      const cached = await this.db.get(STORE_MANIFEST, 'v2');
      if (cached && Date.now() - cached.cachedAt < MANIFEST_CACHE_VALIDITY_MS) {
        return cached;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Cache manifest in IndexedDB.
   */
  private async cacheManifest(manifest: TileManifest): Promise<void> {
    if (!this.db) {
      await this.ensureDb();
    }
    if (!this.db) return;

    try {
      const cached: CachedManifest = {
        id: 'v2',
        data: manifest,
        cachedAt: Date.now(),
      };
      await this.db.put(STORE_MANIFEST, cached);
    } catch (err) {
      console.warn('[Geocoding] Failed to cache manifest:', errorLine(err));
    }
  }

  /**
   * Fetch tile manifest from CDN (with caching).
   */
  async fetchTileManifest(cdnUrl?: string): Promise<TileManifest | null> {
    // Try to load from cache first
    const cached = await this.getCachedManifest();
    if (cached) {
      // Validate cached manifest has required fields and enough tiles (not old format)
      const tileCount = Object.keys(cached.data.tiles).length;
      if (cached.data.baseUrl && cached.data.precision && tileCount > 100) {
        this.tileManifest = cached.data;
        const cacheAge = Math.round((Date.now() - cached.cachedAt) / 1000 / 60);
        console.log(`[Geocoding] Loaded manifest from cache (${tileCount} tiles, cached ${cacheAge}m ago)`);
        await this.loadCachedTilesCount();
        return this.tileManifest;
      } else {
        console.log(`[Geocoding] Cached manifest is invalid or old format, fetching fresh`);
      }
    }

    const baseUrl = cdnUrl || getCdnUrl();
    // Prefer manifest-v4.json (per-family versioning + the pois/ family); fall
    // back to manifest-v3.json for CDNs that haven't published v4. Address-tile
    // cache invalidation rides on the top-level `updated_at`; the pois family
    // uses `pois_version`.
    let m: any = null;
    for (const fname of ['manifest-v4.json', 'manifest-v3.json']) {
      try {
        const resp = await fetch(`${baseUrl}/${fname}`);
        if (!resp.ok) {
          console.warn(`[Geocoding] ${fname}: HTTP ${resp.status} ${resp.statusText}`);
          continue;
        }
        const parsed = await resp.json();
        if (
          (parsed.version === '4.0' || parsed.version === '3.0') &&
          Array.isArray(parsed.tiles) &&
          typeof parsed.precision === 'number'
        ) {
          m = parsed;
          break;
        }
        console.warn(`[Geocoding] ${fname}: invalid format`, parsed.version, typeof parsed.tiles);
      } catch (err) {
        console.warn(`[Geocoding] ${fname} fetch error:`, errorLine(err));
      }
    }
    if (!m) {
      console.error('[Geocoding] No usable manifest (v4 or v3)');
      return null;
    }
    // Materialise the per-tile maps the rest of the code expects. file is
    // derivable from the id; per-tile size isn't on the wire (populate 0).
    const tilesMap: Record<string, TileInfo> = {};
    for (const tileId of m.tiles) {
      tilesMap[tileId] = { file: `${tileId}.sqlite.zst`, size: 0 };
    }
    const poisMap: Record<string, TileInfo> = {};
    if (Array.isArray(m.pois)) {
      for (const id of m.pois) {
        poisMap[id] = { file: `${id}.sqlite.zst`, size: 0 };
      }
    }
    this.tileManifest = {
      version: m.version,
      updated_at: m.updated_at,
      precision: m.precision,
      tiles: tilesMap,
      baseUrl: 'tiles/',
      pois: poisMap,
      poisVersion: typeof m.pois_version === 'string' ? m.pois_version : '',
      tilesVersion: typeof m.tiles_version === 'string' ? m.tiles_version : undefined,
      citiesVersion: typeof m.cities_version === 'string' ? m.cities_version : undefined,
      addrVersion: typeof m.addr_version === 'string' ? m.addr_version : undefined,
    };
    await this.cacheManifest(this.tileManifest);
    console.log(
      `[Geocoding] Loaded manifest ${m.version}: ${m.tiles.length} tiles, ${Array.isArray(m.pois) ? m.pois.length : 0} poi tiles (updated_at=${m.updated_at})`,
    );
    await this.loadCachedTilesCount();
    return this.tileManifest;
  }

  /**
   * Check if tile system is available (manifest loaded).
   */
  hasTileManifest(): boolean {
    return this.tileManifest !== null;
  }

  /**
   * Get tile ID for coordinates using geohash.
   */
  findTileForCoordinates(lat: number, lng: number): { tileId: string; tileInfo: TileInfo } | null {
    if (!this.tileManifest) {
      return null;
    }

    const id = this.resolveTileIdForCoordinates(lat, lng);
    return id ? { tileId: id, tileInfo: this.tileManifest.tiles[id] } : null;
  }

  /**
   * The manifest's tile id covering (lat,lng), at whatever precision it is
   * held. Returns null when no tile covers the point.
   *
   * The manifest is variable-precision, and all three cases are real:
   *
   *   base (4)  the ordinary case.
   *   base + 1  a dense cell that the export subdivided. Precision 4 is a
   *             ~40x20 km cell, which in a metro can reach 746 MB raw, more than
   *             a phone can inflate; the pipeline re-exports any tile over
   *             20 MB as its 32 children and deletes the parent, so the parent
   *             id is simply absent from the manifest.
   *   base - 1  a sparse region collapsed into its parent. 64.8% of tiles are
   *             exactly the 77,824-byte empty schema and nothing else, so
   *             merging a rural parent's 32 children removes 31 redundant
   *             copies of that floor (measured: -72.3% raw and 32 objects to 1).
   *
   * Ordered most-specific first. In practice the cases are mutually exclusive
   * (a cell is split, or collapsed, or neither) so the order affects only how
   * many lookups a miss costs, not which tile is chosen.
   */
  private resolveTileIdForCoordinates(lat: number, lng: number): string | null {
    const m = this.tileManifest;
    if (!m) return null;
    const base = m.precision;
    for (const p of [base, base + 1, base - 1]) {
      if (p < 1) continue;
      const id = encodeGeohash(lat, lng, p);
      if (m.tiles[id]) return id;
    }
    return null;
  }

  /**
   * Get valid surrounding tile IDs that exist in the manifest.
   */
  private getSurroundingTileIds(tileId: string): string[] {
    if (!this.tileManifest) {
      return [];
    }

    // Resolve each neighbour through the same variable-precision lookup the
    // centre uses, rather than testing the neighbour's own id against the
    // manifest.
    //
    // Testing only the exact id getGeohashNeighbors returns, which is always at
    // the tile's own precision, drops any neighbour whose region was
    // subdivided: a split neighbour has no entry at base precision, only 32
    // children. That happens in dense metros, where a neighbouring cell is most
    // likely to hold the address being searched for. Collapsed neighbours fail
    // the same way.
    //
    // Resolving from the neighbour's centre point picks the one child that
    // covers it, instead of loading all 32. The mobile SDK does it this way
    // too (geocoding.rs find_neighbor_tile_ids).
    const seen = new Set<string>();
    const out: string[] = [];
    for (const hash of getGeohashNeighbors(tileId)) {
      const { lat, lng } = decodeGeohash(hash);
      const id = this.resolveTileIdForCoordinates(lat, lng);
      if (id && id !== tileId && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }

  /**
   * Ensure a tile is loaded (download if needed).
   */
  async ensureTileLoaded(tileId: string, budget?: ByteBudget): Promise<boolean> {
    // A page whose worker can't start can't use a tile: none is read from the
    // cache or fetched. Otherwise every search would read the area's tiles from
    // the cache, fetch each again from the tile server, and have the worker
    // refuse it.
    if (!(await this.ensureWorker())) return false;

    // Already loaded in worker, but its enriched POI tile may not be (e.g. the
    // address tile was loaded before manifest-v4 advertised a pois/ family, true
    // for every client upgrading to v4). Ensure the POI tile before returning,
    // or the enriched POIs never load. ensurePoiTileLoaded is idempotent.
    if (this.loadedTiles.has(tileId)) {
      // Asked for again: the most recently used now, or the next tile opened could close it before
      // the caller's search reads it (a town's tiles, asked for together, could close one of their
      // own). The SDK does the same.
      await this.touchLoaded([tileId, `poi_${tileId}`]);
      await this.ensurePoiTileLoaded(tileId, budget);
      return true;
    }

    // Download in progress: wait for it
    const inProgress = this.tileDownloadsInProgress.get(tileId);
    if (inProgress) {
      await inProgress;
      const ok = this.loadedTiles.has(tileId);
      if (ok) await this.ensurePoiTileLoaded(tileId, budget);
      return ok;
    }

    // Try to load from cache first, only when the cached blob's
    // recorded manifest version matches the live one. A pipeline rerun
    // bumps `updated_at`, so any tile cached against an earlier
    // manifest is treated as stale and re-downloaded.
    const cached = await this.getCachedTile(tileId);
    if (cached) {
      const manifestVersion = this.tileManifest?.updated_at;
      if (
        cached.manifestUpdatedAt !== undefined &&
        manifestVersion !== undefined &&
        cached.manifestUpdatedAt === manifestVersion
      ) {
        try {
          console.log(`[Geocoding] Loading tile ${tileId} from cache (${formatSize(cached.size)})`);
          await this.loadTileIntoWorker(tileId, cached.data, cached.format !== 'compact', cached.format);
          this.loadedTiles.add(tileId);
          console.log(`[Geocoding] Tile ${tileId} loaded from cache successfully`);
          await this.ensurePoiTileLoaded(tileId, budget);
          return true;
        } catch (err) {
          console.error(`[Geocoding] Failed to load cached tile:`, errorLine(err));
          // Fall through to download
        }
      } else {
        console.log(
          `[Geocoding] Discarding stale cache for tile ${tileId} (cached.manifestUpdatedAt=${cached.manifestUpdatedAt}, manifest.updated_at=${manifestVersion})`,
        );
        await this.deleteCachedTile(tileId);
      }
    }

    // Need to download
    const downloadPromise = this.downloadTile(tileId, budget);
    this.tileDownloadsInProgress.set(tileId, downloadPromise);

    try {
      await downloadPromise;
      const ok = this.loadedTiles.has(tileId);
      if (ok) await this.ensurePoiTileLoaded(tileId, budget);
      return ok;
    } finally {
      this.tileDownloadsInProgress.delete(tileId);
    }
  }

  /**
   * Best-effort load of the enriched POI tile (pois/<id>) alongside the address
   * tile, when the manifest advertises one. Mirrors ensureTileLoaded for the
   * pois family: cached against poisVersion, loaded into the worker under a
   * `poi_<id>` key (which forwardTile treats as the enriched POI source). All
   * failures are swallowed: the combined tile's own (OSM) pois stay a fallback.
   */
  private async ensurePoiTileLoaded(tileId: string, budget?: ByteBudget): Promise<void> {
    if (!this.tileManifest?.pois || !this.tileManifest.pois[tileId]) return;
    const poiKey = `poi_${tileId}`;
    if (this.loadedTiles.has(poiKey)) {
      await this.touchLoaded([poiKey]);
      return;
    }
    const inProgress = this.tileDownloadsInProgress.get(poiKey);
    if (inProgress) {
      await inProgress.catch(() => {});
      return;
    }
    const poisVersion = this.tileManifest.poisVersion;
    const work = (async () => {
      // Cache first (validated against poisVersion, not the address updated_at).
      const cached = await this.getCachedTile(poiKey);
      if (cached) {
        if (
          cached.manifestUpdatedAt !== undefined &&
          poisVersion !== undefined &&
          cached.manifestUpdatedAt === poisVersion
        ) {
          await this.loadTileIntoWorker(poiKey, cached.data, cached.format !== 'compact', cached.format);
          this.loadedTiles.add(poiKey);
          return;
        }
        await this.deleteCachedTile(poiKey);
      }
      const cell = await this.compactFrame('places', tileId, poisVersion, poiKey, budget);
      if (cell === 'declined') return;
      if (cell) {
        const forCache = cell.slice(0);
        await this.loadTileIntoWorker(poiKey, cell, false, 'compact');
        this.loadedTiles.add(poiKey);
        this.cacheTile(poiKey, forCache, poisVersion, 'compact').catch(() => {});
        return;
      }
      // Download pois/<id>.sqlite.zst.
      const url = versioned(`${getCdnUrl()}/pois/${tileId}.sqlite.zst`, poisVersion);
      const resp = await fetch(url);
      if (!resp.ok) {
        console.warn(`[Geocoding] poi tile: HTTP ${resp.status}`);
        return;
      }
      // The POI family doubles a fan-out's object count, so it draws on the
      // same budget as the address tiles rather than having its own. Declining
      // is silent and harmless: the combined tile's own OSM POIs remain as the
      // fallback this whole path is an enrichment of.
      if (!chargeBudget(poiKey, resp, budget)) return;
      const poiCompressed = await resp.arrayBuffer();
      // Copy for the cache before the original is transferred to the worker,
      // which detaches it. The copy is of the compressed object, so it costs a
      // fraction of what cloning the inflated tile would.
      const poiForCache = poiCompressed.slice(0);
      await this.loadTileIntoWorker(poiKey, poiCompressed, true);
      this.loadedTiles.add(poiKey);
      this.cacheTile(poiKey, poiForCache, poisVersion).catch(() => {});
    })();
    this.tileDownloadsInProgress.set(poiKey, work);
    try {
      await work;
    } catch (err) {
      console.warn(`[Geocoding] poi tile ensure failed:`, errorLine(err));
    } finally {
      this.tileDownloadsInProgress.delete(poiKey);
    }
  }

  /**
   * The tiles whose enriched POI tiles the area search reads beyond the 3×3
   * around `centreTileId`: within POI_RING_KM of the point, nearest first, at
   * most POI_RING_MAX_TILES (lib/geocoding/poiRing). Manifest lookups only;
   * nothing is downloaded.
   */
  poiRingTileIds(lat: number, lng: number, centreTileId: string): string[] {
    const pois = this.tileManifest?.pois;
    if (!pois) return [];
    return ringTileIds({ lat, lng }, centreTileId, {
      resolve: (la, lo) => this.resolveTileIdForCoordinates(la, lo),
      exclude: new Set([centreTileId, ...this.getSurroundingTileIds(centreTileId)]),
      hasPois: (id) => !!pois[id],
      radiusKm: POI_RING_KM,
      max: POI_RING_MAX_TILES,
    });
  }

  /**
   * Mark the tile, its eight neighbours and their POI tiles, those loaded, as
   * just used in the worker's LRU. The area search does this before it loads
   * its ring: ensureTileLoaded returns at once for a tile already loaded and
   * leaves its age alone, so in a long session the ring's POI tiles could close
   * the very 3×3 tiles the same search was about to read.
   */
  /** Tell the worker these loaded tiles were just used, so its LRU closes others first. */
  private async touchLoaded(keys: string[]): Promise<void> {
    const ids = keys.filter((id) => this.loadedTiles.has(id));
    if (ids.length === 0 || !this.worker) return;
    try {
      await this.sendWorkerMessage({ type: 'touchTiles', tileIds: ids });
    } catch {
      // A worker that cannot answer has closed its tiles anyway.
    }
  }

  async touchArea(tileId: string): Promise<void> {
    const ids = [tileId, ...this.getSurroundingTileIds(tileId)]
      .flatMap((id) => [id, `poi_${id}`])
      .filter((id) => this.loadedTiles.has(id));
    if (ids.length === 0 || !(await this.ensureWorker())) return;
    await this.sendWorkerMessage({ type: 'touchTiles', tileIds: ids });
  }

  /**
   * The area file `tileId` and its places file, each downloaded only when no larger than `maxBytes` (a compact cell, where
   * the compact files are on): the area on the map on a metered connection, as the phones load it (SDK
   * ensure_tile_for_coords_loaded_within, METERED_AREA_BYTES). A part over the limit is not downloaded, as a file or as
   * a cell. True when the area file is loaded.
   */
  async ensureTileLoadedWithin(tileId: string, maxBytes: number): Promise<boolean> {
    if (!(await this.ensureWorker())) return false;
    // Each part on a budget of its own: the places part first, so the area part's cannot take its share.
    await this.ensurePoiTileLoaded(tileId, { remaining: maxBytes, declined: [] }).catch(() => {});
    try {
      return await this.ensureTileLoaded(tileId, { remaining: maxBytes, declined: [] });
    } catch (err) {
      if (!(err instanceof TileBudgetExceeded)) console.warn(`[Geocoding] tile not loaded:`, errorLine(err));
      return false;
    }
  }

  /**
   * Load only the enriched POI tiles of these tiles, on their own byte budget
   * (POI_RING_BYTE_BUDGET): the area search's ring. Returns the tiles whose POI
   * tile is loaded.
   */
  async ensurePoiTilesLoaded(tileIds: string[]): Promise<string[]> {
    if (tileIds.length === 0 || !(await this.ensureWorker())) return [];
    const budget: ByteBudget = { remaining: POI_RING_BYTE_BUDGET, declined: [] };
    await Promise.all(tileIds.map((id) => this.ensurePoiTileLoaded(id, budget)));
    return tileIds.filter((id) => this.loadedTiles.has(`poi_${id}`));
  }

  /**
   * The tiles a place search reads when it found nothing near the map (farther.ts): those of rings
   * 2 and 3 around the point that have a place file, each ring nearest first. Manifest lookups
   * only; two empty rings without a manifest.
   */
  fartherRings(lat: number, lng: number): string[][] {
    const m = this.tileManifest;
    if (!m) return FARTHER_RINGS.map(() => []);
    return fartherRings([lat, lng], (id) => !!m.tiles[id], (id) => !!m.pois?.[id]);
  }

  /**
   * The place files of `tileIds` alone, never their area files, loaded in the order given, PLACE_LOADS at a time: the
   * farther-away step. With `partCap` (a metered connection, once the person asked) no part over it; with `budget` (one
   * for both rings, FARTHER_BYTES by itself on an unmetered one) no more than it holds in all, charged as each answer's
   * size arrives, so the nearest, asked first, are charged first. A place file already loaded costs nothing. The ids
   * whose places are loaded.
   */
  async ensurePlaceTilesLoadedWithin(tileIds: string[], partCap: number | null, budget: ByteBudget | null): Promise<string[]> {
    if (tileIds.length === 0 || !(await this.ensureWorker())) return [];
    const shared: ByteBudget | undefined = budget ?? undefined;
    let next = 0;
    const loadNext = async (): Promise<void> => {
      while (next < tileIds.length) {
        const id = tileIds[next++];
        const budget = partCap !== null ? { remaining: partCap, declined: [] } : shared;
        await this.ensurePoiTileLoaded(id, budget).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(PLACE_LOADS, tileIds.length) }, loadNext));
    return tileIds.filter((id) => this.loadedTiles.has(`poi_${id}`));
  }

  /**
   * Load surrounding tiles in the background (non-blocking).
   */
  /**
   * Ensure a tile and all 8 of its geohash neighbors are loaded,
   * awaiting every download. Used by the smart-fallback in the
   * create-place dialog: a city centroid often falls in one tile
   * but the address the user typed sits a few blocks away in an
   * adjacent tile. Loading just the centroid tile would miss those
   * addresses; loading the whole 9-tile cluster catches them.
   *
   * Returns the set of tile_ids that ended up loaded (best-effort: a
   * missing manifest entry or download failure is logged and skipped,
   * not thrown).
   */
  async ensureTileAndNeighborsLoaded(tileId: string): Promise<Set<string>> {
    const loaded = new Set<string>();

    // The centre cell is what the caller asked about, so it is loaded
    // unconditionally and charged nothing: a user standing in Taipei needs the
    // Taipei tile.
    try {
      if (await this.ensureTileLoaded(tileId)) loaded.add(tileId);
    } catch (err) {
      console.warn(`[Geocoding] centre tile load failed:`, errorLine(err));
    }

    // The eight neighbours share one budget. They load in parallel so the
    // HTTP/2 multiplexing still applies (measured 0.120 s for 9 concurrent
    // fetches). JS is single-threaded, so each charge against the shared
    // budget is atomic and whichever responses arrive first claim it. Which
    // neighbours load therefore depends on order, which is acceptable for a
    // best-effort widening: a failed neighbour is skipped as well.
    const budget: ByteBudget = { remaining: NEIGHBOR_TILE_BYTE_BUDGET, declined: [] };
    const results = await Promise.all(
      this.getSurroundingTileIds(tileId).map(async (id) => {
        try {
          const ok = await this.ensureTileLoaded(id, budget);
          return ok ? id : null;
        } catch (err) {
          if (err instanceof TileBudgetExceeded) return null;
          console.warn(`[Geocoding] neighbor tile load failed:`, errorLine(err));
          return null;
        }
      }),
    );
    for (const id of results) if (id !== null) loaded.add(id);

    if (budget.declined.length > 0) {
      console.log(
        `[Geocoding] fan-out for ${tileId}: declined ${budget.declined.length} ` +
          `oversized neighbour(s) [${budget.declined.join(', ')}], ` +
          `${formatSize(NEIGHBOR_TILE_BYTE_BUDGET - budget.remaining)} of ` +
          `${formatSize(NEIGHBOR_TILE_BYTE_BUDGET)} budget used`,
      );
    }
    return loaded;
  }

  /**
   * Download a single tile.
   */
  /**
   * The compact files' manifest, when they are on: switched on (compactFilesEnabled), or on a metered connection, where
   * a cell is about an eighth of a file's bytes, as the phones take them on a metered network.
   */
  private async getCompactManifest(): Promise<CompactManifest | null> {
    if (!compactFilesEnabled() && !onMeteredConnection()) return null;
    return this.readCompactManifest();
  }

  /**
   * The compact manifest, whether the compact files are on or not (it names the lists of well-known places too): kept
   * six hours, asked again after that, not again for 15 minutes when it could not be had.
   */
  private async readCompactManifest(): Promise<CompactManifest | null> {
    const now = Date.now();
    const known = this.compactManifest;
    if (known && now - known.checkedAt < (known.manifest ? 6 * 3600_000 : 15 * 60_000)) return known.manifest;
    try {
      const resp = await fetch(`${getCdnUrl()}/${COMPACT_MANIFEST_PATH}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      this.compactManifest = { manifest: (await resp.json()) as CompactManifest, checkedAt: now };
    } catch (err) {
      // A manifest read before stays in use: its packs are still there.
      console.warn('[Geocoding] Compact manifest not read:', errorLine(err));
      this.compactManifest = { manifest: known?.manifest ?? null, checkedAt: now };
    }
    return this.compactManifest.manifest;
  }

  /**
   * A compact cell's frame for `cellId` of `family`, when the compact files are on, were built from `sourceVersion`
   * (the version of the published files this page has) and hold the cell. 'declined' when it does not fit `budget`,
   * which it draws on as the file would; null otherwise and on any failure, and the caller downloads the file itself.
   */
  private async compactFrame(
    family: 'areas' | 'places',
    cellId: string,
    sourceVersion: string | undefined,
    budgetKey: string,
    budget?: ByteBudget,
  ): Promise<ArrayBuffer | 'declined' | null> {
    if (!sourceVersion || cellId.length < 4) return null;
    const fam = (await this.getCompactManifest())?.families?.[family];
    if (!fam || fam.source_version !== sourceVersion) return null;
    const regionId = cellId.slice(0, 3);
    const region = fam.regions?.[regionId];
    if (!region) return null;
    const url = versioned(`${getCdnUrl()}/${fam.path}${regionId}.bin`, fam.version);
    try {
      const key = `${family}/${regionId}`;
      let dir = this.compactDirectories.get(key);
      if (!dir || dir.sha !== region.sha256) {
        dir = { sha: region.sha256, entries: await fetchDirectory(url, region) };
        this.compactDirectories.set(key, dir);
      }
      const entry = dir.entries.find((e) => e.cell === cellId);
      if (!entry) return null;
      if (budget) {
        if (entry.length > budget.remaining) {
          budget.declined.push(budgetKey);
          return 'declined';
        }
        budget.remaining -= entry.length;
      }
      const frame = await fetchFrame(url, entry);
      return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
    } catch (err) {
      console.warn(`[Geocoding] Compact ${family} cell not read:`, errorLine(err));
      return null;
    }
  }

  private async downloadTile(tileId: string, budget?: ByteBudget): Promise<void> {
    if (!this.tileManifest) {
      throw new Error('Tile manifest not loaded');
    }

    const tileInfo = this.tileManifest.tiles[tileId];
    if (!tileInfo) {
      throw new Error(`Unknown tile: ${tileId}`);
    }

    const url = versioned(
      `${getCdnUrl()}/${this.tileManifest.baseUrl}${tileInfo.file}`,
      this.tileManifest.tilesVersion ?? this.tileManifest.updated_at,
    );
    console.log(`[Geocoding] Downloading tile ${tileId}`);

    this.notifyTileState(tileId, { id: tileId, status: 'downloading', progress: 0 });

    // The same database built from the tile's compact cell: about an eighth of the bytes.
    const cell = await this.compactFrame('areas', tileId, this.tileManifest.tilesVersion, tileId, budget);
    if (cell === 'declined') {
      this.notifyTileState(tileId, { id: tileId, status: 'not_downloaded' });
      throw new TileBudgetExceeded(tileId, 0, budget!.remaining);
    }
    if (cell) {
      const forCache = cell.slice(0);
      await this.loadTileIntoWorker(tileId, cell, false, 'compact');
      this.loadedTiles.add(tileId);
      this.notifyTileState(tileId, { id: tileId, status: 'ready' });
      this.cacheTile(tileId, forCache, this.tileManifest?.updated_at, 'compact').catch((err) => {
        console.warn(`[Geocoding] Failed to cache tile:`, errorLine(err));
      });
      console.log(`[Geocoding] Tile ${tileId} loaded from its compact cell (${formatSize(forCache.byteLength)})`);
      return;
    }

    try {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to download tile: ${response.statusText}`);
      }

      // Decline before reading the body, so an over-budget neighbour costs a
      // round trip rather than its bytes.
      if (!chargeBudget(tileId, response, budget)) {
        const size = Number(response.headers.get('content-length'));
        // 'not_downloaded', not 'error': nothing failed, and the tile stays
        // eligible for a later load that has budget for it.
        this.notifyTileState(tileId, { id: tileId, status: 'not_downloaded' });
        throw new TileBudgetExceeded(tileId, size, budget!.remaining);
      }

      const compressedData = await response.arrayBuffer();
      const compressedSize = compressedData.byteLength;
      this.notifyTileState(tileId, { id: tileId, status: 'downloading', progress: 0.5 });

      // Copy for the cache before the original is transferred to the worker,
      // which detaches it. Both the copy and the cached blob are the compressed
      // object: 5.3x less IndexedDB than the inflated tile.
      const forCache = compressedData.slice(0);

      this.notifyTileState(tileId, { id: tileId, status: 'downloading', progress: 0.7 });

      // Load into worker first (critical path) before caching to IndexedDB
      // (background). The worker inflates it: see handleWriteTile.
      await this.loadTileIntoWorker(tileId, compressedData, true);

      this.loadedTiles.add(tileId);
      this.notifyTileState(tileId, { id: tileId, status: 'ready' });

      // Cache in IndexedDB in the background (non-blocking). Passes
      // the manifest's `updated_at` as the validation key so the next
      // ensureTileLoaded can detect a stale cache after a future
      // pipeline run bumps the manifest.
      const manifestVersion = this.tileManifest?.updated_at;
      this.cacheTile(tileId, forCache, manifestVersion).catch((err) => {
        console.warn(`[Geocoding] Failed to cache tile:`, errorLine(err));
      });

      console.log(`[Geocoding] Tile ${tileId} loaded successfully (${formatSize(compressedSize)} compressed)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      // A budget decline already set its own state and is not a failure:
      // rethrow it untouched so it does not surface as a broken tile.
      if (err instanceof TileBudgetExceeded) throw err;
      console.error('[Geocoding] Failed to download tile:', errorLine(err));
      this.notifyTileState(tileId, { id: tileId, status: 'error', error: message });
      throw err;
    }
  }

  /**
   * Load tile data into the worker.
   */
  private async loadTileIntoWorker(
    tileId: string,
    data: ArrayBuffer,
    compressed = false,
    format?: 'compact',
  ): Promise<void> {
    if (!await this.ensureWorker()) {
      throw new Error('Failed to initialize worker');
    }

    // Send data to worker (it loads into in-memory SQLite), transferring the
    // buffer rather than copying it. `data` is detached once this returns, so
    // anything that still needs the bytes, such as the IndexedDB write, must
    // take its own copy first. Callers pass the compressed object, so both the
    // inflate and the decompressed allocation happen worker-side.
    const written = await this.sendWorkerMessage({
      type: 'writeTile',
      tileId,
      data,
      compressed,
      ...(format ? { format } : {}),
    }, [data]);
    // The worker holds MAX_LOADED_TILES (30) and closes the least recently used
    // past that, and says which. Forgotten here, the next use loads them again
    // (from IndexedDB); otherwise every reverse lookup in a closed one would
    // fail with "Tile X not loaded" for the rest of the session.
    if (written.type === 'tileWritten') {
      for (const id of written.evicted ?? []) this.loadedTiles.delete(id);
    }

    // Confirm tile is ready
    await this.sendWorkerMessage({
      type: 'openTile',
      tileId,
    });
  }

  /**
   * Cache tile in IndexedDB.
   */
  private async cacheTile(
    tileId: string,
    data: ArrayBuffer,
    manifestUpdatedAt: string | undefined,
    format?: 'compact',
  ): Promise<void> {
    if (!this.db) {
      await this.ensureDb();
    }
    if (!this.db) return;

    const cached: CachedTile = {
      id: tileId,
      data,
      downloadedAt: new Date(),
      size: data.byteLength,
      manifestUpdatedAt,
      ...(format ? { format } : {}),
    };

    await this.db.put(STORE_TILES, cached);
  }

  /**
   * Remove a stale cached tile.
   */
  private async deleteCachedTile(tileId: string): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.delete(STORE_TILES, tileId);
    } catch (err) {
      console.warn(`[Geocoding] Failed to delete stale tile:`, errorLine(err));
    }
  }

  /**
   * Get cached tile from IndexedDB.
   */
  private async getCachedTile(tileId: string): Promise<CachedTile | null> {
    if (!this.db) {
      await this.ensureDb();
    }
    if (!this.db) return null;

    const cached = await this.db.get(STORE_TILES, tileId);
    return cached || null;
  }

  /**
   * Load count of cached tiles.
   */
  private async loadCachedTilesCount(): Promise<void> {
    if (!this.db) {
      await this.ensureDb();
    }
    if (!this.db) return;

    const count = await this.db.count(STORE_TILES);
    console.log(`[Geocoding] Found ${count} cached tiles`);
  }

  /**
   * Preload tiles for a set of locations. One tile per unique geohash:
   * neighbor tiles get fetched lazily on demand when an actual
   * reverse-geocode straddles a tile boundary.
   */
  async preloadTilesForLocations(locations: Array<{ lat: number; lng: number }>): Promise<void> {
    if (!this.tileManifest) {
      await this.fetchTileManifest();
      if (!this.tileManifest) {
        console.error('[Geocoding] Cannot preload tiles: manifest not available');
        return;
      }
    }

    const primaryTiles = new Set<string>();
    for (const loc of locations) {
      const result = this.findTileForCoordinates(loc.lat, loc.lng);
      if (result && !this.loadedTiles.has(result.tileId)) {
        primaryTiles.add(result.tileId);
      }
    }
    if (primaryTiles.size === 0) return;

    console.log(`[Geocoding] Preloading ${primaryTiles.size} tiles`);
    const primaryIds = Array.from(primaryTiles);
    const batchSize = 3;
    for (let i = 0; i < primaryIds.length; i += batchSize) {
      const batch = primaryIds.slice(i, i + batchSize);
      await Promise.all(batch.map((id) => this.ensureTileLoaded(id).catch(() => {})));
    }
  }

  /**
   * Subscribe to tile state changes.
   */
  onTileStateChange(listener: (states: Map<string, TileState>) => void): () => void {
    this.tileStateListeners.push(listener);
    return () => {
      const index = this.tileStateListeners.indexOf(listener);
      if (index >= 0) {
        this.tileStateListeners.splice(index, 1);
      }
    };
  }

  /**
   * Notify listeners of tile state change.
   */
  private notifyTileState(tileId: string, state: TileState): void {
    const states = new Map<string, TileState>();
    states.set(tileId, state);
    for (const listener of this.tileStateListeners) {
      listener(states);
    }
  }

  /**
   * Get loaded tile IDs.
   */
  getLoadedTileIds(): string[] {
    return Array.from(this.loadedTiles);
  }

  // ============================================================================
  // Region-based geocoding (offline maps)
  // ============================================================================

  /**
   * Set whether to use downloaded regions instead of tiling.

  /**
   * Get whether regions are being used instead of tiles.

  /**
   * Load a region into the worker.
   * Regions use the same database format as tiles but with region IDs like "us-california".

  /**
   * Unload a region from the worker.

  /**
   * Check if a region is loaded.

  /**
   * Get loaded region IDs.

  /**
   * Check if any regions are loaded and should be used.

  // ============================================================================
  // Geocoding operations
  // ============================================================================

  /**
   * Search for addresses/places in the tiles already loaded in this tab.
   *
   * Local only, and only as wide as `loadedTiles`: a tile gets there when a
   * reverse lookup needed it or the smart fallback downloaded it. With `focus`,
   * each tile's rows nearest it come first, and ties go to the nearest.
   */
  async search(query: string, limit: number = 10, focus?: { lat: number; lng: number } | null): Promise<GeocodingResult[]> {
    if (!await this.ensureWorker()) {
      return [];
    }


    // Fall back to tile-based search
    if (!this.tileManifest) {
      console.error('[Geocoding] Cannot search: manifest not loaded');
      return [];
    }

    const loadedTileIds = Array.from(this.loadedTiles);
    if (loadedTileIds.length === 0) {
      console.log('[Geocoding] No tiles loaded for search');
      return [];
    }

    try {
      const response = await this.sendWorkerMessage({
        type: 'forwardTile',
        query,
        limit,
        tileIds: loadedTileIds,
        focus,
      });

      if (response.type === 'forwardTileResult') {
        return response.results;
      }
      return [];
    } catch (err) {
      console.error('[Geocoding] Search error:', errorLine(err));
      return [];
    }
  }

  /**
   * Search within an explicit set of tile IDs only. Used by the smart-
   * fallback path after it resolves a scope city: searching every
   * already-loaded tile would mix unrelated matches from prior queries
   * (e.g. previously-loaded Kentucky tiles bleeding into a fresh
   * "Hickman, CA" resolve), so the caller passes only the tiles it
   * just loaded for the new scope.
   */
  async searchInTiles(
    query: string,
    limit: number,
    tileIds: string[],
    focus?: { lat: number; lng: number } | null,
  ): Promise<GeocodingResult[]> {
    if (!await this.ensureWorker()) return [];
    if (tileIds.length === 0) return [];
    try {
      const response = await this.sendWorkerMessage({
        type: 'forwardTile',
        query,
        limit,
        tileIds,
        focus,
      });
      if (response.type === 'forwardTileResult') return response.results;
      return [];
    } catch (err) {
      console.error('[Geocoding] Scoped search error:', errorLine(err));
      return [];
    }
  }

  /**
   * The cells the worldwide name index names for `query` (nameIndex.ts), best first, at most `limit`: for a search that
   * names no town and finds nothing on the map. `home`: the person's ISO alpha-2 country, for a postcode. Empty while
   * the index is off (nameIndexEnabled), could not be read, or was built from other tiles than this page has. Reads a
   * pack's header (8 KB, kept for the version) and a chunk of a few KB a key.
   */
  async nameIndexCells(query: string, at: { lat: number; lng: number } | null | undefined, home: string | null, limit: number): Promise<string[]> {
    const tiles = this.tileManifest;
    if (this.closedForGood || !nameIndexEnabled() || !tiles?.tilesVersion) return [];
    const manifest = await this.readNamesManifest();
    if (!manifest || manifest.format !== 1 || !manifest.tiles_version || manifest.tiles_version !== tiles.tilesVersion) return [];
    if (this.namesCells?.tilesVersion !== tiles.tilesVersion) {
      // Numbered as the index numbers them: manifest-v4's tiles in byte order.
      this.namesCells = { tilesVersion: tiles.tilesVersion, cells: Object.keys(tiles.tiles).sort() };
    }
    const { cells } = this.namesCells;
    const base = `${getCdnUrl()}/${manifest.path}`;
    const found = await nameIndexLookup(query, home, cells, async (what) => {
      const url = `${base}${packName(what.pack)}`;
      if (what.kind === 'chunk') return fetchRange(url, what.offset, what.offset + what.length - 1);
      const key = `${manifest.version}:${what.pack}`;
      const kept = this.namesHeaders.get(key);
      if (kept) return kept;
      const header = await fetchRange(url, 0, HEADER_BYTES - 1);
      slotRange(header, 0);
      this.namesHeaders.set(key, header);
      return header;
    });
    return rankNamedCells(found, at ?? null, limit);
  }

  /** The name index's manifest: kept six hours, asked again after that, not again for 15 minutes when it could not be had. */
  private async readNamesManifest(): Promise<NamesManifest | null> {
    const now = Date.now();
    const known = this.names;
    if (known && now - known.checkedAt < (known.manifest ? 6 * 3600_000 : 15 * 60_000)) return known.manifest;
    try {
      const resp = await fetch(`${getCdnUrl()}/${NAMES_MANIFEST_PATH}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const manifest = (await resp.json()) as NamesManifest;
      if (known?.manifest && known.manifest.version !== manifest.version) this.namesHeaders.clear();
      this.names = { manifest, checkedAt: now };
    } catch (err) {
      // A manifest read before stays in use: its packs are never overwritten.
      console.warn('[Geocoding] Name index manifest not read:', errorLine(err));
      this.names = { manifest: known?.manifest ?? null, checkedAt: now };
    }
    return this.names.manifest;
  }

  /**
   * A postcode searched for alone ("94133", "SW1A 2AA"), placed from the loaded tiles `tileIds`: the middle of the
   * addresses that carry it, in the town most of them are in (the worker's postcodeArea). Null when none holds it.
   */
  async postcodeArea(postcode: string, tileIds: string[]): Promise<GeocodingResult | null> {
    if (tileIds.length === 0 || !await this.ensureWorker()) return null;
    try {
      const response = await this.sendWorkerMessage({ type: 'postcodeArea', postcode, tileIds });
      return response.type === 'postcodeAreaResult' ? response.result : null;
    } catch (err) {
      console.error('[Geocoding] Postcode area error:', errorLine(err));
      return null;
    }
  }

  /**
   * Reverse geocode coordinates.
   * Prefers regions over tiles when regions are enabled and loaded.
   * Falls back to tile-based geocoding when regions are not available.
   */
  async reverseGeocode(lat: number, lng: number): Promise<GeocodingResult | null> {
    // Do not log the user's precise coordinates.
    console.log('[Geocoding] reverseGeocode');

    if (!await this.ensureWorker()) {
      return null;
    }


    // Fall back to tile-based reverse geocoding
    if (!this.tileManifest) {
      console.error('[Geocoding] Cannot reverse geocode: manifest not loaded');
      return null;
    }

    const result = this.findTileForCoordinates(lat, lng);
    if (!result) {
      console.log('[Geocoding] No tile available for coordinates');
      return null;
    }

    console.log(`[Geocoding] Using tile ${result.tileId} for reverse geocoding`);

    // Ensure tile is loaded (auto-download if needed)
    const loaded = await this.ensureTileLoaded(result.tileId);
    if (!loaded) {
      console.error(`[Geocoding] Failed to load tile`);
      return null;
    }

    // Query the tile
    try {
      const response = await this.sendWorkerMessage({
        type: 'reverseTile',
        lat,
        lng,
        tileId: result.tileId,
      });

      if (response.type === 'reverseTileResult') {
        return response.result;
      }
      return null;
    } catch (err) {
      console.error('[Geocoding] Reverse geocode error:', errorLine(err));
      return null;
    }
  }

  /**
   * Get containing administrative boundary.
   */
  async getContainingBoundary(_lat: number, _lng: number, _boundaryType: string): Promise<string | null> {
    // Not implemented for tile-based system
    return null;
  }

  // ============================================================================
  // City index: global FTS5 over GeoNames, mirrors the mobile-sdk's CityIndex.
  // Tier 1 (~7 MB compressed) holds cities ≥5k pop and is fetched on the first
  // city search. Tier 2 (~5 MB compressed) is the 1k-5k delta and is only
  // fetched when tier 1 returns nothing for a non-empty query, so most users
  // never pay for it. These are whole files: the search runs here.
  // ============================================================================

  /**
   * Load a city tier from disk cache or fetch from the CDN. Idempotent
   * across concurrent callers: they share the same in-flight Promise so
   * we don't trigger two simultaneous downloads.
   */
  private async loadCityTier(tier: 'tier1' | 'tier2' | 'tier3'): Promise<boolean> {
    if (this.loadedCityTiers.has(tier)) return true;
    const inFlight = this.cityTierLoadsInProgress.get(tier);
    if (inFlight) return inFlight;

    const promise = this.loadCityTierImpl(tier);
    this.cityTierLoadsInProgress.set(tier, promise);
    try {
      return await promise;
    } finally {
      this.cityTierLoadsInProgress.delete(tier);
    }
  }

  /**
   * Load the per-country fast-path file for the user's locale. The file
   * contains tier1+2+3 rows for one country in a single SQLite (~500
   * KB-2 MB compressed depending on country), so a typical user
   * searching their own country gets the equivalent of all three global
   * tiers in one fetch instead of cascading. Returns true if the file
   * ended up loaded; returns false (silently) when the country is
   * unknown, has no file (404), or the fetch fails: the global tier
   * cascade is the fallback in all those cases.
   */
  async loadCountryTier(cc: string): Promise<boolean> {
    if (!(await this.ensureWorker())) return false;
    if (!(await this.ensureDb())) return false;
    if (this.loadedCityTiers.has('country')) return true;
    return this.loadCityFile(
      'country', `country-${CITY_TIER_SCHEMA}:${cc.toLowerCase()}`, cityCountryUrl(cc), `country ${cc}`,
    );
  }

  private async loadCityTierImpl(tier: 'tier1' | 'tier2' | 'tier3'): Promise<boolean> {
    if (!(await this.ensureWorker())) return false;
    if (!(await this.ensureDb())) return false;
    const url =
      tier === 'tier1' ? CITY_TIER1_URL :
      tier === 'tier2' ? CITY_TIER2_URL :
      CITY_TIER3_URL;
    return this.loadCityFile(tier, `${tier}-${CITY_TIER_SCHEMA}`, url, `city ${tier}`);
  }

  /**
   * One city list: this browser's copy, or the CDN's.
   *
   * A copy of an earlier build answers this search and is replaced behind it: the
   * lists are megabytes and change a few times a year. A copy kept for good would
   * hide everything published after the first search on a device.
   */
  private async loadCityFile(
    slot: 'tier1' | 'tier2' | 'tier3' | 'country', cacheKey: string, url: string, label: string,
  ): Promise<boolean> {
    const version = this.tileManifest?.citiesVersion;
    let cached: { data?: ArrayBuffer; version?: string } | undefined;
    try {
      cached = await this.db!.get(STORE_CITY_TIERS, cacheKey);
    } catch (err) {
      console.warn(`[Geocoding] ${label} cache read failed:`, errorLine(err));
    }
    if (cached?.data) {
      console.log(`[Geocoding] ${label} loaded from cache (${formatSize(cached.data.byteLength)})`);
      if (await this.giveCityFile(slot, cached.data, label)) {
        if (version !== undefined && cached.version !== version) {
          void this.refreshCityFile(slot, cacheKey, url, label, version);
        }
        return true;
      }
    }
    const raw = await this.fetchCityFile(cacheKey, url, label, version);
    return raw !== null && this.giveCityFile(slot, raw, label);
  }

  /** City lists being replaced, so a search per keystroke starts one download. */
  private cityRefreshes = new Set<string>();

  private async refreshCityFile(
    slot: 'tier1' | 'tier2' | 'tier3' | 'country', cacheKey: string, url: string, label: string, version: string,
  ): Promise<void> {
    if (this.cityRefreshes.has(cacheKey)) return;
    this.cityRefreshes.add(cacheKey);
    const raw = await this.fetchCityFile(cacheKey, url, label, version);
    if (raw) await this.giveCityFile(slot, raw, label);
  }

  /** Download, unpack and keep a city list. Null when there is none (404) or it failed. */
  private async fetchCityFile(
    cacheKey: string, url: string, label: string, version: string | undefined,
  ): Promise<ArrayBuffer | null> {
    const from = versioned(url, version);
    console.log(`[Geocoding] Downloading ${label} from ${from}`);
    try {
      const response = await fetch(from);
      if (response.status === 404) {
        // A country with no file of its own (an obscure ISO code): the search
        // goes on to the global tiers.
        console.log(`[Geocoding] ${label} not available`);
        return null;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const raw = decompressZstd(await response.arrayBuffer());
      console.log(`[Geocoding] ${label} decompressed: ${formatSize(raw.byteLength)}`);
      try {
        await this.db!.put(STORE_CITY_TIERS, {
          id: cacheKey,
          data: raw,
          version,
          downloadedAt: new Date().toISOString(),
        });
      } catch (err) {
        console.warn(`[Geocoding] ${label} cache write failed:`, errorLine(err));
      }
      return raw;
    } catch (err) {
      console.error(`[Geocoding] Failed to fetch ${label}:`, errorLine(err));
      return null;
    }
  }

  private async giveCityFile(
    slot: 'tier1' | 'tier2' | 'tier3' | 'country', data: ArrayBuffer, label: string,
  ): Promise<boolean> {
    try {
      await this.sendWorkerMessage({ type: 'writeCityTier', tier: slot, data });
      this.loadedCityTiers.add(slot);
      return true;
    } catch (err) {
      console.error(`[Geocoding] ${label} worker write failed:`, errorLine(err));
      return false;
    }
  }

  /**
   * Search the global city index. Lazy-fetches tier 1 on the first call;
   * if tier 1 returns nothing for a non-empty query, lazy-fetches tier 2
   * and re-runs. Both tiers stay loaded for the rest of the session.
   *
   * Privacy: the query is not sent. The only network traffic is the
   * download of the static lists, and only on first use (after that,
   * IndexedDB serves them).
   */
  /**
   * The towns come best first (townSearch.ts): callers show them, and try them,
   * in this order.
   *
   * @param allowDownloads when false, query only tiers already in memory and
   *   never fetch one. See the cascade note below.
   * @param from where the person looks, and whether they are still typing the
   *   name. A town taken out of an address is complete.
   */
  async searchCities(
    query: string,
    limit: number = 10,
    allowDownloads: boolean = true,
    from: Pick<TownSearchContext, 'at' | 'typing'> = {},
  ): Promise<CityResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    // City names need at least one 3+ letter word, in any alphabet ("Köln" has
    // no three English letters in a row, "Москва" none at all), or two
    // characters of a script that needs no more (東京, 서울). Without this guard,
    // smartSearch's parallel city call on a partial address like "900" or "900
    // e 11th st" cascades through country (5.6 MB) + tier1 (17.1 MB) + tier2
    // (12.9 MB) + tier3 (7.1 MB), and none can match because no city has "900"
    // in its name. ~42 MB downloaded for nothing. The candidate hints fed by
    // smartSearch's smart-fallback path always contain a real city token, so
    // they still pass.
    if (!/[\p{L}\p{M}]{3,}|[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]{2,}/u.test(trimmed)) return [];
    // Also skip the cascade when the query contains digit-prefixed
    // tokens (house numbers like "900", ordinals like "11th"). Cities
    // never have digits in their indexed columns, so the AND across all
    // tokens guarantees zero matches across every tier. Catches "900 e
    // 11th austin": the alphabetic guard above lets it through because
    // "austin" has 3+ letters, but the inclusion of "900" / "11th"
    // still means no city row can satisfy the AND. The smart-fallback's
    // leading-address-peel candidate strips these digit tokens and
    // calls searchCities("austin") separately, which does cascade and
    // resolves correctly.
    const queryTokens = trimmed.split(/\s+/).filter(Boolean);
    if (queryTokens.some((t) => /^\d/.test(t))) return [];
    if (!(await this.ensureWorker())) return [];

    // Locale fast-path: a one-file download covering the user's country,
    // sized 500 KB-2 MB depending on the country. When the user is
    // searching their own country (the typical case) this resolves the
    // query without ever hitting the global tier cascade. Cross-border
    // queries fall through. Every `loadCityTier`/`loadCountryTier` below is
    // gated on `allowDownloads`: with it off, no tier is fetched.
    //
    // smartSearch calls this at step 2, before its own `allowFallback` gate at
    // step 3. Without the gate here, a query that matches no city would
    // cascade country -> tier1 -> tier2 -> tier3 while the person is still
    // typing and pull 18.3 MB compressed in four blocking fetches.
    //
    // The digit guards above protect en-US address entry ("123 Main St" is
    // guarded from the first keystroke) but not locales where the house number
    // trails: measured, "Hauptstraße 5" leaves 10 of its 13 typing prefixes
    // exposed, "Rue de Rivoli 12" 12 of 16, against 0 of 11 for a US address.
    // The worst case lands on the most likely pause point, a fully-typed
    // street name, which misses every tier and pays the full 18.3 MB.
    //
    // With downloads off this still searches whatever is already cached, so a
    // user who has previously loaded a tier keeps getting city suggestions
    // while typing; they just do not pay a new download for them.
    const localeCountry = homeCountry();
    const context: TownSearchContext = {
      at: from.at,
      typing: from.typing ?? true,
      home: localeCountry,
      languages: userLanguages(),
    };
    if (allowDownloads && localeCountry) {
      await this.loadCountryTier(localeCountry);
    }

    // A bare city name also consults tier1, instead of stopping at whatever the
    // locale country happens to contain.
    //
    // The fast path above plus `if (results.length > 0) return results` below
    // means a hit in the user's own country ends the search. For a name with a
    // local homonym that would make the rest of the world unreachable: from a
    // US-locale browser "London" would return London OH / London KY /
    // Londontowne MD and never consult tier1, where London GB lives. "Tokyo"
    // and "Sydney" resolve either way, because the US has no city with those
    // exact names and the cascade runs.
    //
    // Scoped to 1-2 token queries so address-shaped input doesn't pull 17 MB:
    // longer queries only reach tier1 on a local miss. House numbers and
    // ordinals are already rejected by the digit guard above. tier1 is
    // disk-cached in IndexedDB (STORE_CITY_TIERS), so this is a one-time cost
    // per device, and the cascade fetches tier1+2+3 on any locale miss.
    if (allowDownloads && queryTokens.length <= 2) {
      await this.loadCityTier('tier1');
    }

    // A misspelling of another town only once no list still to be fetched can
    // have one called it: Fellbach, in tier 1, is nearly Ferlach, in tier 2.
    // The typing path fetches nothing, so what is loaded is all there is.
    let results = await this.runCitySearch(trimmed, limit, { ...context, nearly: !allowDownloads });
    if (results.length > 0) return results;

    // Typing path stops here: whatever is loaded has already been searched.
    if (!allowDownloads) return results;

    const called = { ...context, nearly: false };
    await this.loadCityTier('tier1');
    results = await this.runCitySearch(trimmed, limit, called);
    if (results.length === 0) {
      // Only pay for tier 2 when tier 1 has nothing: most users searching
      // for major cities never trigger this download.
      const tier2Loaded = await this.loadCityTier('tier2');
      if (tier2Loaded) {
        results = await this.runCitySearch(trimmed, limit, called);
      }
    }
    if (results.length === 0) {
      // Last resort: tier 3 covers small unincorporated communities
      // (≥500 pop) that the larger tiers miss. Lazy-fetched on a tier-2
      // miss for the same bandwidth-saving reason: most users will
      // never trigger this download.
      const tier3Loaded = await this.loadCityTier('tier3');
      if (tier3Loaded) {
        results = await this.runCitySearch(trimmed, limit, called);
      }
    }
    if (results.length === 0) {
      // No town anywhere is called it: the ones nearly called it.
      results = await this.runCitySearch(trimmed, limit, { ...context, nearly: true });
    }
    return results;
  }

  private async runCitySearch(query: string, limit: number, context: TownSearchContext): Promise<CityResult[]> {
    try {
      const response = await this.sendWorkerMessage({
        type: 'forwardCity',
        query,
        limit,
        context,
      });
      if (response.type === 'forwardCityResult') return response.results;
      return [];
    } catch (err) {
      console.warn('[Geocoding] City search error:', errorLine(err));
      return [];
    }
  }

  // ============================================================================
  // Per-city addr+POI shard lookup. The build pipeline ships a tiny
  // <geoname_id>.sqlite.zst per city under addr/, each containing
  // addr_index(street_norm, tile_id) and poi_index(poi_norm, tile_id).
  // The smart-fallback in PlaceCreateModal uses these to ask "for term
  // X in city Y, which tile_ids should I load?", so it fetches 1-2
  // tiles instead of nine.
  // ============================================================================

  /** Concurrent calls to lookupCityShardTiles for the same city share
   *  one in-flight fetch instead of hammering the CDN. */
  private cityShardFetchesInProgress = new Map<number, Promise<ArrayBuffer | null>>();

  private async getCityShardData(geonameId: number): Promise<ArrayBuffer | null> {
    if (!await this.ensureDb()) return null;
    // A shard names tiles, so one of an earlier build can name tiles that are
    // gone (a dense cell is split into its children). It is small: fetched again.
    const version = this.tileManifest?.addrVersion;
    let kept: ArrayBuffer | null = null;
    if (this.db) {
      try {
        const cached = await this.db.get(STORE_CITY_SHARDS, geonameId);
        if (cached) {
          if (version === undefined || cached.version === version) return cached.data as ArrayBuffer;
          kept = cached.data as ArrayBuffer;
        }
      } catch (err) {
        console.warn(`[Geocoding] city shard cache read failed:`, errorLine(err));
      }
    }

    const inFlight = this.cityShardFetchesInProgress.get(geonameId);
    if (inFlight) return inFlight;

    const fetchPromise = (async (): Promise<ArrayBuffer | null> => {
      const url = versioned(`${getCdnUrl()}/addr/${geonameId}.sqlite.zst`, version);
      try {
        const response = await fetch(url);
        if (response.status === 404) {
          // Not every city in cities-tier has an addr shard, for
          // example small cities with no OpenAddresses coverage. Treat
          // as soft miss; the smart-fallback will fall back to the
          // neighbors-load path.
          if (kept) await this.db?.delete(STORE_CITY_SHARDS, geonameId).catch(() => {});
          return null;
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }
        const compressed = await response.arrayBuffer();
        const decompressed = decompressZstd(compressed);
        // Persist for next time, under this build's version.
        if (this.db) {
          try {
            await this.db.put(STORE_CITY_SHARDS, {
              id: geonameId,
              data: decompressed,
              version,
              cachedAt: Date.now(),
            });
          } catch (err) {
            console.warn(`[Geocoding] city shard cache write failed:`, errorLine(err));
          }
        }
        return decompressed;
      } catch (err) {
        console.warn(`[Geocoding] city shard fetch failed:`, errorLine(err));
        return kept;
      } finally {
        this.cityShardFetchesInProgress.delete(geonameId);
      }
    })();

    this.cityShardFetchesInProgress.set(geonameId, fetchPromise);
    return fetchPromise;
  }

  /**
   * Look up tile IDs for a free-text term inside a city's per-city
   * addr+POI shard. Returns [] on network failure, missing shard, or a
   * shard with no matches: the caller treats those identically and
   * falls back to the neighbors-load path.
   */
  async lookupCityShardTiles(geonameId: number, term: string): Promise<string[]> {
    if (!term.trim()) return [];
    const data = await this.getCityShardData(geonameId);
    if (!data) return [];
    if (!await this.ensureWorker()) return [];

    try {
      const response = await this.sendWorkerMessage({
        type: 'lookupCityShard',
        geonameId,
        term,
        data,
        version: this.tileManifest?.addrVersion,
      });
      if (response.type === 'cityShardTilesResult') return response.tileIds;
      return [];
    } catch (err) {
      console.warn(`[Geocoding] city shard lookup failed :`, errorLine(err));
      return [];
    }
  }

  // ============================================================================
  // Well-known places
  // ============================================================================

  /** The worker the lists of well-known places are held in: one of their own, so unpacking one holds up no search. */
  private landmarkWorker: Worker | null = null;
  private landmarkWorkerStart: Promise<Worker | null> | null = null;
  private landmarkWorkerFailed = false;
  /** The lists open in it. */
  private landmarkOpen = new Set<LandmarkTier>();
  /** One open or download of each list at a time, and whether it may download. */
  private landmarkLoads = new Map<LandmarkTier, { load: Promise<boolean>; download: boolean }>();
  /** Lists being unpacked into the worker: meanwhile a search asks it nothing, rather than wait. */
  private landmarkWrites = 0;
  /** The background download after a miss, while it runs; and whether it waits for an unmetered connection. */
  private landmarkDownload: Promise<void> | null = null;
  /** Told when the lists downloaded after a miss are open (onLandmarksArrived). */
  private landmarkListeners = new Set<() => void>();
  private landmarkWaitingForConnection = false;
  /** The lists already in this browser were opened once this page, and a download wanted since a reload resumed. */
  private landmarksResumed = false;

  private ensureLandmarkWorker(): Promise<Worker | null> {
    if (this.closedForGood) return Promise.resolve(null);
    if (this.landmarkWorker) return Promise.resolve(this.landmarkWorker);
    if (this.landmarkWorkerFailed) return Promise.resolve(null);
    this.landmarkWorkerStart ??= this.startLandmarkWorker().finally(() => {
      this.landmarkWorkerStart = null;
    });
    return this.landmarkWorkerStart;
  }

  private async startLandmarkWorker(): Promise<Worker | null> {
    let worker: Worker | null = null;
    try {
      worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      const started = worker;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Landmark worker init timeout')), 15000);
        const done = (fn: () => void) => {
          clearTimeout(timeout);
          started.removeEventListener('message', handler);
          started.removeEventListener('error', onError);
          fn();
        };
        const onError = () => done(() => reject(new Error('Landmark worker failed to load')));
        const handler = (event: MessageEvent<GeocodingWorkerResponse>) => {
          if (event.data.type === 'absurdSqlReady') done(resolve);
          else if (event.data.type === 'error') done(() => reject(new Error(event.data.type === 'error' ? event.data.message : '')));
        };
        started.addEventListener('message', handler);
        started.addEventListener('error', onError);
        started.postMessage({ type: 'initAbsurdSql' } satisfies GeocodingWorkerRequest);
      });
      // Shut down while it started: it holds nothing, and stops.
      if (this.closedForGood) {
        worker.terminate();
        return null;
      }
      this.landmarkWorker = worker;
      return worker;
    } catch (err) {
      console.warn('[Geocoding] Landmark worker could not start:', errorLine(err));
      worker?.terminate();
      this.landmarkWorkerFailed = true;
      return null;
    }
  }

  /** Whether list `tier` of well-known places is open here. */
  isLandmarksOpen(tier: LandmarkTier): boolean {
    return this.landmarkOpen.has(tier);
  }

  /**
   * Whether list `tier` of well-known places is open: opened from this browser's copy when there is one, on any
   * connection, else downloaded when `download`. One open or download of a list at a time. The copy of an earlier
   * build answers and is replaced behind it on an unmetered connection.
   */
  loadLandmarks(tier: LandmarkTier, download: boolean): Promise<boolean> {
    if (this.landmarkOpen.has(tier)) return Promise.resolve(true);
    const running = this.landmarkLoads.get(tier);
    if (running) return running.load.then((open) => open || (download && !running.download ? this.loadLandmarks(tier, true) : open));
    const load = this.loadLandmarksOnce(tier, download).finally(() => this.landmarkLoads.delete(tier));
    this.landmarkLoads.set(tier, { load, download });
    return load;
  }

  private async loadLandmarksOnce(tier: LandmarkTier, download: boolean): Promise<boolean> {
    if (!(await this.ensureDb())) return false;
    const key = `landmarks-${tier}`;
    let cached: { data?: ArrayBuffer; version?: string; size?: number } | undefined;
    try {
      cached = await this.db!.get(STORE_CITY_TIERS, key);
    } catch (err) {
      console.warn(`[Geocoding] landmarks ${tier} cache read failed:`, errorLine(err));
    }
    // The copy IndexedDB handed over is this call's own, so it is moved to the worker, not copied.
    if (cached?.data && (await this.giveLandmarks(tier, cached.data, cached.size))) {
      if (!onMeteredConnection()) {
        void this.landmarkFile(tier).then((file) => {
          if (file && file.version !== cached!.version) void this.fetchLandmarks(tier, file).then((fresh) => fresh && this.giveLandmarks(tier, fresh.data, fresh.size));
        });
      }
      return true;
    }
    if (!download) return false;
    const file = await this.landmarkFile(tier);
    const fresh = file ? await this.fetchLandmarks(tier, file) : null;
    return fresh !== null && this.giveLandmarks(tier, fresh.data, fresh.size);
  }

  /** Where list `tier` is, its version and checksum: from the compact manifest, else its fixed path. */
  private async landmarkFile(tier: LandmarkTier): Promise<{ url: string; version?: string; sha256?: string; size?: number } | null> {
    const fam = landmarkFamily(await this.readCompactManifest().catch(() => null));
    const listed = fam?.tiers.find((t) => t.tier === tier);
    const path = listed?.path ?? LANDMARK_PATHS[tier];
    return {
      url: versioned(`${getCdnUrl()}/${path}`, fam?.version),
      version: fam?.version,
      sha256: listed?.sha256,
      size: listed?.sqlite_bytes,
    };
  }

  /** Download list `tier`, check it against the manifest's checksum, and keep it packed. Null when that failed. */
  private async fetchLandmarks(
    tier: LandmarkTier,
    file: { url: string; version?: string; sha256?: string; size?: number },
  ): Promise<{ data: ArrayBuffer; size?: number } | null> {
    try {
      console.log(`[Geocoding] Downloading landmarks ${tier}`);
      const response = await fetch(file.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.arrayBuffer();
      if (file.sha256 && globalThis.crypto?.subtle) {
        const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
        const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
        if (hex !== file.sha256.toLowerCase()) throw new Error('checksum does not match the manifest');
      }
      try {
        await this.db!.put(STORE_CITY_TIERS, {
          id: `landmarks-${tier}`,
          data,
          version: file.version,
          size: file.size,
          downloadedAt: new Date().toISOString(),
        });
      } catch (err) {
        console.warn(`[Geocoding] landmarks ${tier} cache write failed:`, errorLine(err));
      }
      return { data, size: file.size };
    } catch (err) {
      console.warn(`[Geocoding] landmarks ${tier} not downloaded:`, errorLine(err));
      return null;
    }
  }

  /** Hand list `tier`'s packed file to the landmark worker, which unpacks and opens it. */
  private async giveLandmarks(tier: LandmarkTier, data: ArrayBuffer, size?: number): Promise<boolean> {
    const worker = await this.ensureLandmarkWorker();
    if (!worker) return false;
    this.landmarkWrites++;
    try {
      await this.sendWorkerMessage({ type: 'writeLandmarks', tier, data, size }, [data], worker);
      this.landmarkOpen.add(tier);
      return true;
    } catch (err) {
      console.warn(`[Geocoding] landmarks ${tier} could not be opened:`, errorLine(err));
      return false;
    } finally {
      this.landmarkWrites--;
    }
  }

  /**
   * The well-known places a search finds ("eiffel tower", "tour eiffel"), best first, in the lists open now, by the town
   * search's rule (townSearch.searchPlaces). List 1 is opened from this browser's copy, or on first use downloaded when
   * `download`, as Android does. A list on its way (opening, or downloading in the background after a miss) is not
   * waited for, and while one is being unpacked the search gets nothing rather than wait. `nearly`: the places nearly
   * called it when none is called anything like it.
   */
  async searchLandmarks(
    query: string,
    limit: number,
    from: Pick<TownSearchContext, 'at' | 'typing' | 'nearly'>,
    download: boolean,
  ): Promise<CityResult[]> {
    if (!query.trim()) return [];
    this.resumeLandmarks();
    await this.listForSearch(1, download);
    return this.askLandmarks(query, limit, from);
  }

  /**
   * List `tier` for a search: opened from this browser's copy (a moment's wait), or downloaded when `download` and it is
   * not here; a download already on its way is not waited for.
   */
  private async listForSearch(tier: LandmarkTier, download: boolean): Promise<void> {
    if (this.landmarkOpen.has(tier) || this.landmarkLoads.get(tier)?.download) return;
    await this.loadLandmarks(tier, download);
  }

  /**
   * The well-known places whose names hold `words`, of both lists, nearest `at` first among those alike: for a town's
   * ranking (smartSearch rankScopedResults). Downloads list 1 when `download`, and list 2 in the background then.
   */
  async landmarksIn(words: string, at: { lat: number; lng: number }, download: boolean): Promise<CityResult[]> {
    if (!words.trim()) return [];
    this.resumeLandmarks();
    await this.listForSearch(1, download);
    // loadLandmarks keeps it to one download, after an open of the browser's copy on its way.
    if (download && !this.landmarkOpen.has(2)) void this.loadLandmarks(2, true);
    return this.askLandmarks(words, 100, { at, typing: false, nearly: false });
  }

  private async askLandmarks(query: string, limit: number, from: Pick<TownSearchContext, 'at' | 'typing' | 'nearly'>): Promise<CityResult[]> {
    if (this.landmarkOpen.size === 0 || this.landmarkWrites > 0 || !this.landmarkWorker) return [];
    const context: TownSearchContext = {
      at: from.at,
      typing: from.typing ?? true,
      home: homeCountry(),
      languages: userLanguages(),
      nearly: from.nearly ?? false,
    };
    try {
      const response = await this.sendWorkerMessage({ type: 'searchLandmarks', query, limit, context }, undefined, this.landmarkWorker);
      return response.type === 'landmarksResult' ? response.results : [];
    } catch (err) {
      console.warn('[Geocoding] Landmark search failed:', errorLine(err));
      return [];
    }
  }

  /**
   * After a search that found nothing: both lists of well-known places, downloaded in the background, as the place may be
   * one of them and the next search then finds it. On an unmetered connection only: now, or when the browser says it is
   * on one (a cellular or Save-Data connection waits). Kept across reloads until both are here. Nothing when both are.
   */
  /**
   * Be told once the lists of well-known places downloaded after a search that found nothing are both open, so a search
   * still showing that miss can run once more (both phones alike). The function returned stops it.
   */
  onLandmarksArrived(listener: () => void): () => void {
    this.landmarkListeners.add(listener);
    return () => {
      this.landmarkListeners.delete(listener);
    };
  }

  fetchLandmarksAfterMiss(): void {
    if (this.landmarkOpen.has(1) && this.landmarkOpen.has(2)) return;
    try {
      localStorage.setItem(LANDMARKS_WANTED, '1');
    } catch {
      // No storage: wanted for this page only.
    }
    this.downloadLandmarksWhenUnmetered();
  }

  /** Once a page: open the lists already in this browser, and resume a download wanted before a reload. */
  resumeLandmarks(): void {
    if (this.landmarksResumed) return;
    this.landmarksResumed = true;
    void this.loadLandmarks(1, false).then(() => this.loadLandmarks(2, false));
    let wanted = false;
    try {
      wanted = localStorage.getItem(LANDMARKS_WANTED) === '1';
    } catch {
      wanted = false;
    }
    if (wanted) this.downloadLandmarksWhenUnmetered();
  }

  private downloadLandmarksWhenUnmetered(): void {
    if (this.landmarkDownload) return;
    if (onMeteredConnection()) {
      if (this.landmarkWaitingForConnection) return;
      const connection = (globalThis.navigator as unknown as { connection?: EventTarget } | undefined)?.connection;
      if (!connection?.addEventListener) return;
      this.landmarkWaitingForConnection = true;
      const onChange = () => {
        if (onMeteredConnection()) return;
        connection.removeEventListener('change', onChange);
        this.landmarkWaitingForConnection = false;
        this.downloadLandmarksWhenUnmetered();
      };
      connection.addEventListener('change', onChange);
      return;
    }
    this.landmarkDownload = (async () => {
      const before = this.landmarkOpen.size;
      const first = await this.loadLandmarks(1, true);
      const second = await this.loadLandmarks(2, true);
      if (first && second) {
        try {
          localStorage.removeItem(LANDMARKS_WANTED);
        } catch {
          // No storage.
        }
        // A list opened that was not open before: a search that missed may find it now.
        if (this.landmarkOpen.size > before) for (const listener of [...this.landmarkListeners]) listener();
      }
    })().finally(() => {
      this.landmarkDownload = null;
    });
  }

  /**
   * Clean up resources.
   */
  destroy(): void {
    this.releaseDb();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.landmarkWorker?.terminate();
    this.landmarkWorker = null;
    this.landmarkOpen.clear();
    this.sqlJsReady = false;
    this.loadedTiles.clear();
    this.loadedCityTiers.clear();
    this.cityTierLoadsInProgress.clear();
    this.cityShardFetchesInProgress.clear();
    this.tileManifest = null;
  }
}

export const geocodingService = new GeocodingService();
// Registered here, before any search box's own listener, so the worker may
// start again before a box re-runs its query.
onBackOnline(() => geocodingService.retryAfterReconnect());
