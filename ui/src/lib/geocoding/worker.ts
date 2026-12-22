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
 * Web Worker for offline geocoding using SQLite compiled to WebAssembly
 * (in-memory). Queries run off the UI thread; each tile is loaded whole.
 *
 * IMPORTANT: Messages are serialized via a queue to prevent race conditions.
 * Without this, async onmessage handlers would process writeTile before
 * initAbsurdSql completes (since each message event fires independently).
 *
 * ## The official SQLite build rather than sql.js
 *
 * Every tile the pipeline ships contains FTS5 and R-Tree indexes
 * (`addresses_fts`, `pois_fts`, `addresses_geo`, `pois_geo`), roughly 47% of
 * each tile's bytes. sql.js cannot read them: its wasm is built with
 * `ENABLE_FTS3` only, so `USING fts5` fails with "no such module: fts5", and a
 * search has to scan past the indexes it downloaded.
 *
 * `@sqlite.org/sqlite-wasm` has both compiled in and reads the shipped
 * tiles unchanged. Measured in a browser against the `9q9y` tile, warm,
 * best of 5, sql.js first:
 *
 *   no-match query   28.4 ms  ->  0.1 ms   (284x)
 *   matching query    1.2 ms  ->  0.2 ms   (6x)
 *   reverse bbox      5.3 ms  ->  ~0 ms
 *
 * The no-match case matters most: a partial address matches nothing, so `LIMIT`
 * is never reached and a scan runs to the end of the table, on every tile, on
 * every keystroke.
 *
 * ## What it costs over sql.js
 *
 *   sqlite wasm     659,806 -> 868,907 raw   (gzip 322,172 -> 402,500, +78 KB)
 *   this worker's chunk  51.7 KB -> 229.0 KB raw   (gzip 69.6 KB)
 *   main bundle     2,860.62 KB -> 2,860.34 KB     (unchanged)
 *
 * The worker fetches both, off the main thread. They are hashed assets, so a
 * returning visitor pays for neither.
 *
 * Vite also emits `sqlite3-worker1-*.js` (213 KB) and
 * `sqlite3-opfs-async-proxy-*.js` (32 KB). Neither is ever fetched: both are
 * referenced only inside lazy `new Worker(...)` constructors for the promiser
 * and OPFS APIs, which this file does not use. They cost CDN storage and no
 * bandwidth.
 */

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
// Resolved by Vite to an emitted asset URL. The worker fetches its own wasm,
// off the main thread.
import wasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import { Decompress } from 'fzstd';
import type { GeocodingResult, GeocodingWorkerRequest, GeocodingWorkerResponse, LandmarkTier } from './types';
import { namesSeenFarApart, sameName } from './placeName';
import { fold, searchPlaces as searchWellKnown, searchTowns, type TownSearchContext } from './townSearch';
import {
  alternatives, correctionGroups, ftsQuery, likeCondition, namesStreet, numbers, osaDistanceWithin, typoBudget, words,
  type Token as Word,
} from './tileSearch';
import { cellDatabase, decodeCell } from './compact';
import { errorLine } from '../errorLine';

/**
 * Inflate a zstd tile inside the worker.
 *
 * This deliberately duplicates the helper in service.ts rather than sharing
 * one: importing it would pull service.ts's module graph (the config store,
 * IndexedDB, the geohash helpers) into the worker bundle, and the worker is
 * loaded on a path where none of that exists.
 *
 * Decompression on the main thread would block it for
 * 119.7 ms per tile (5.3 s for a New York 3x3), and the
 * resulting 19.6 MB buffer would then have to cross the
 * thread boundary. The compressed object is transferred
 * in and expanded here instead, so the main thread
 * never allocates, copies or touches the decompressed
 * bytes.
 */
function inflateZstd(data: ArrayBuffer): ArrayBuffer {
  const chunks: Uint8Array[] = [];
  const d = new Decompress((chunk) => { chunks.push(new Uint8Array(chunk)); });
  d.push(new Uint8Array(data), true);
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out.buffer;
}

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
let sqlite3: Sqlite3 | null = null;

/**
 * The package's `index.d.mts` declares `init(): Promise<Sqlite3Static>`, with
 * no parameters, but the runtime is an Emscripten module factory that takes
 * the standard options object. `locateFile` is the only supported way to tell
 * it where the .wasm lives, and without it the loader guesses a path relative
 * to the worker and 404s under Vite. This cast exists because the types are
 * incomplete; the call itself is supported.
 */
const initSqlite = sqlite3InitModule as unknown as (
  opts?: { locateFile?: (file: string) => string },
) => Promise<Sqlite3>;

/**
 * The subset of sql.js's `Database` this file uses.
 *
 * The call sites keep sql.js's shape. Only `free()` needs aliasing (the
 * official Stmt calls it `finalize()`), and `get()` needs `get([])` to yield a
 * positional row.
 */
interface Stmt {
  bind(binds: unknown[]): void;
  step(): boolean;
  get(): unknown[];
  /** One column of the row, read when asked for. */
  value(column: number): unknown;
  free(): void;
}
interface Database {
  prepare(sql: string): Stmt;
  exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
  /** A deterministic SQL function of one argument. */
  createFunction(name: string, fn: (value: unknown) => unknown): void;
  close(): void;
}

/** Wrap an official oo1 DB in the sql.js-shaped surface above. Exported for tests. */
export function wrapDb(raw: any): Database {
  return {
    prepare(sql: string): Stmt {
      const st = raw.prepare(sql);
      return {
        bind: (binds: unknown[]) => st.bind(binds),
        step: () => st.step(),
        get: () => st.get([]),
        value: (column: number) => st.get(column),
        free: () => st.finalize(),
      };
    },
    // sql.js returns [{columns, values}]; oo1's exec with these flags returns
    // rows as arrays, so shape it the same way for the two existing callers.
    exec(sql: string) {
      const values = raw.exec({ sql, rowMode: 'array', returnValue: 'resultRows' }) as unknown[][];
      return values.length ? [{ columns: [], values }] : [];
    },
    createFunction: (name: string, fn: (value: unknown) => unknown) =>
      raw.createFunction({ name, xFunc: (_ctx: unknown, value: unknown) => fn(value), arity: 1, deterministic: true }),
    close: () => raw.close(),
  };
}

/** Deserialize raw SQLite bytes into an in-memory database. */
function openDatabase(data: ArrayBuffer): Database {
  if (!sqlite3) throw new Error('SQLite not initialized');
  const bytes = new Uint8Array(data);
  const ptr = (sqlite3 as any).wasm.allocFromTypedArray(bytes);
  const raw = new (sqlite3 as any).oo1.DB();
  const capi = (sqlite3 as any).capi;
  const rc = capi.sqlite3_deserialize(
    raw.pointer,
    'main',
    ptr,
    bytes.length,
    bytes.length,
    // FREEONCLOSE hands the buffer's lifetime to SQLite, so close() releases
    // it; without it every evicted tile leaks its full decompressed size.
    capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE,
  );
  if (rc) throw new Error(`sqlite3_deserialize failed (rc=${rc})`);
  return wrapDb(raw);
}

/**
 * A zstd-packed SQLite file, unpacked into SQLite's own memory and opened there. With `size` (its unpacked bytes, as
 * the manifest gives them) each piece goes straight in as it is unpacked, so the file is never held twice: a list of
 * well-known places is 17 to 53 MB unpacked.
 */
function openZstdDatabase(data: ArrayBuffer, size?: number): Database {
  if (!sqlite3) throw new Error('SQLite not initialized');
  const wasm = (sqlite3 as any).wasm;
  const capi = (sqlite3 as any).capi;
  let ptr = 0;
  let length = 0;
  if (size && size > 0) {
    ptr = wasm.alloc(size);
    try {
      const d = new Decompress((chunk) => {
        if (length + chunk.length > size) throw new Error(`unpacks to more than ${size} bytes`);
        wasm.heap8u().set(chunk, ptr + length);
        length += chunk.length;
      });
      d.push(new Uint8Array(data), true);
      if (length !== size) throw new Error(`unpacked ${length} bytes, not ${size}`);
    } catch (e) {
      wasm.dealloc(ptr);
      throw e;
    }
  } else {
    const bytes = new Uint8Array(inflateZstd(data));
    length = bytes.length;
    ptr = wasm.allocFromTypedArray(bytes);
  }
  const raw = new (sqlite3 as any).oo1.DB();
  // FREEONCLOSE: SQLite owns the bytes from here, and close() releases them.
  const rc = capi.sqlite3_deserialize(raw.pointer, 'main', ptr, length, length,
    capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE);
  if (rc) {
    raw.close();
    throw new Error(`sqlite3_deserialize failed (rc=${rc})`);
  }
  return wrapDb(raw);
}

/**
 * The lists of well-known places (landmarks-1, landmarks-2), held by the landmark worker: the service starts a worker of
 * its own for them, so unpacking one never holds up a search.
 */
const landmarkDatabases = new Map<LandmarkTier, Database>();

function handleWriteLandmarks(tier: LandmarkTier, data: ArrayBuffer, size?: number) {
  try {
    const db = openZstdDatabase(data, size);
    landmarkDatabases.get(tier)?.close();
    landmarkDatabases.set(tier, db);
    sendMessage({ type: 'landmarksWritten', tier });
  } catch (error) {
    sendMessage({ type: 'error', message: `Landmark list ${tier} could not be opened: ${error}` });
  }
}

/** The well-known places a search finds in the lists held, best first (townSearch.searchPlaces). */
function handleSearchLandmarks(query: string, limit: number, context: TownSearchContext) {
  try {
    const lists = ([1, 2] as const).flatMap((tier) => landmarkDatabases.get(tier) ?? []);
    sendMessage({ type: 'landmarksResult', results: lists.length > 0 ? searchWellKnown(lists, query, limit, context) : [] });
  } catch (error) {
    sendMessage({ type: 'error', message: `Landmark search failed: ${error}` });
  }
}

// Tile databases (in-memory). Bounded LRU: long sessions across many
// cities would otherwise accumulate dozens of decompressed tiles (~3 MB
// each) until the worker process gets killed for memory. Cap is a soft
// target: anything over MAX_LOADED_TILES gets evicted oldest-first on
// the next load, where "oldest" = least-recently used by either a
// search or an open. Using a Map gives us insertion-order iteration, so
// refreshing recency means delete + re-set on access.
const MAX_LOADED_TILES = 30;
const tileDatabases = new Map<string, Database>();
function touchTile(tileId: string): void {
  // Move to end of insertion order = most recent.
  const db = tileDatabases.get(tileId);
  if (!db) return;
  tileDatabases.delete(tileId);
  tileDatabases.set(tileId, db);
}
/**
 * Close the least recently used tiles past MAX_LOADED_TILES, and say which: the
 * load's reply carries them back, so the service forgets them too and loads one
 * again when it is next needed. Otherwise every lookup in an evicted tile would
 * fail with "Tile X not loaded" for the rest of the session.
 */
export function evictLeastRecent<T>(dbs: Map<string, T>, max: number, close: (db: T) => void): string[] {
  const evicted: string[] = [];
  while (dbs.size > max) {
    const oldestKey = dbs.keys().next().value;
    if (oldestKey === undefined) break;
    const db = dbs.get(oldestKey);
    dbs.delete(oldestKey);
    evicted.push(oldestKey);
    if (db !== undefined) close(db);
  }
  return evicted;
}

function evictExcessTiles(): string[] {
  return evictLeastRecent(tileDatabases, MAX_LOADED_TILES, (db) => {
    try { db.close(); } catch { /* already closed */ }
  });
}

// City index databases, keyed by tier ('tier1' or 'tier2').
// Schema:
//   cities(geoname_id PK, name, ascii_name, alt_names, country_code,
//          admin1, lat, lng, population, tile_id)
//   cities_fts FTS5(name, ascii_name, alt_names) tokenize=unicode61
const cityTierDatabases = new Map<'tier1' | 'tier2' | 'tier3' | 'country', Database>();

// Message queue for serialization: ensures init completes before tile ops
let processingChain: Promise<void> = Promise.resolve();

// Tracks the requestId of the message currently being dispatched so any
// sendMessage() calls inside the handler tag their response with the same
// id. Service-side listener uses that id to match its promise to the
// right response. See types.ts for the rationale.
let currentRequestId: string | undefined;

function sendMessage(msg: GeocodingWorkerResponse) {
  self.postMessage({ ...msg, requestId: currentRequestId });
}

/**
 * Initialize SQLite.
 *
 * `wasmBinary` is accepted and ignored. Vite resolves the official build to an
 * emitted asset URL (`wasmUrl`), so the worker loads it itself, off the main
 * thread and cacheable by the browser like any other asset. The parameter stays
 * so the existing message shape keeps working during a rollout.
 */
async function handleInit(_wasmBinary?: ArrayBuffer) {
  try {
    console.log('[Geocoding Worker] Initializing SQLite...');

    sqlite3 = await initSqlite({ locateFile: () => wasmUrl });

    console.log(`[Geocoding Worker] SQLite ${(sqlite3 as any).version.libVersion} initialized`);
    sendMessage({ type: 'absurdSqlReady' }); // Keep same message type for compatibility
  } catch (error) {
    console.error('[Geocoding Worker] Failed to initialize SQLite:', errorLine(error));
    sendMessage({ type: 'error', message: `Failed to initialize sql.js: ${error}` });
  }
}

/**
 * Load a tile database from raw SQLite data.
 */
function handleWriteTile(tileId: string, data: ArrayBuffer, compressed = false, format?: 'compact') {
  try {
    if (!sqlite3) {
      throw new Error('SQLite not initialized');
    }

    // A compact cell: the same database, built here from its rows (compact.ts).
    if (format === 'compact') {
      const started = performance.now();
      const cell = decodeCell(new Uint8Array(inflateZstd(data)));
      const db = wrapDb(cellDatabase(sqlite3, cell));
      tileDatabases.get(tileId)?.close();
      tileDatabases.set(tileId, db);
      console.log(
        `[Geocoding Worker] Tile ${tileId} built from its compact cell (${data.byteLength} bytes): ` +
          `${cell.addresses.length} addresses, ${cell.places.length} places in ${Math.round(performance.now() - started)} ms`,
      );
      sendMessage({ type: 'tileWritten', tileId, evicted: evictExcessTiles() });
      return;
    }

    if (compressed) {
      const before = data.byteLength;
      data = inflateZstd(data);
      console.log(
        `[Geocoding Worker] Inflated tile ${tileId}: ${before} -> ${data.byteLength} bytes`,
      );
    }

    console.log(`[Geocoding Worker] Loading tile ${tileId} (${data.byteLength} bytes)`);

    // Close existing if any
    const existing = tileDatabases.get(tileId);
    if (existing) {
      existing.close();
    }

    // Create in-memory database from the data
    const db = openDatabase(data);

    // Log info. Two different shard schemas arrive through here: address tiles
    // (tiles/<id>.sqlite.zst) have an `addresses` table, POI shards
    // (pois/<id>.sqlite.zst) have `pois` and no `addresses` at all. Counting
    // `addresses` unconditionally would log "Error checking tile: no such table:
    // addresses" for a POI shard that loaded perfectly well, so probe for the
    // table that is there.
    try {
      const table = db.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('addresses','pois') LIMIT 1",
      )[0]?.values?.[0]?.[0] as string | undefined;
      if (table) {
        const count = db.exec(`SELECT COUNT(*) FROM ${table}`)[0]?.values?.[0]?.[0];
        console.log(`[Geocoding Worker] Tile ${tileId} loaded: ${count} ${table}`);
      } else {
        console.warn(`[Geocoding Worker] Tile has neither an addresses nor a pois table`);
      }
    } catch (e) {
      console.warn('[Geocoding Worker] Could not read tile row count:', errorLine(e));
    }

    tileDatabases.set(tileId, db);
    // Cap memory growth: evict the oldest tiles if we're over the soft
    // limit. The newly-set tile is the most recent so it survives.
    const evicted = evictExcessTiles();
    sendMessage({ type: 'tileWritten', tileId, evicted });
  } catch (error) {
    console.error('[Geocoding Worker] Failed to load tile:', errorLine(error));
    sendMessage({ type: 'error', message: `Failed to load tile: ${error}` });
  }
}

/**
 * Open a tile (for compatibility: tiles are loaded immediately with writeTile).
 */
function handleOpenTile(tileId: string) {
  if (tileDatabases.has(tileId)) {
    sendMessage({ type: 'tileReady', tileId });
  } else {
    sendMessage({ type: 'error', message: `Tile ${tileId} not loaded` });
  }
}

/**
 * Close a tile database.
 */
function handleCloseTile(tileId: string) {
  const db = tileDatabases.get(tileId);
  if (db) {
    db.close();
    tileDatabases.delete(tileId);
  }
  sendMessage({ type: 'tileClosed', tileId });
}

/**
 * Whether a tile's pois table carries `source`. The tiles published now all do
 * ('osm' / 'overture' in the enriched pois/ family, 'openstreetmap' in a
 * combined tile), but one built before the column existed has none, and naming
 * a missing column fails the tile's whole POI query. Asked once per open
 * database.
 */
const poiSourceColumn = new WeakMap<Database, boolean>();
export function poisHaveSource(db: Database): boolean {
  let has = poiSourceColumn.get(db);
  if (has === undefined) {
    try {
      has = (db.exec("SELECT 1 FROM pragma_table_info('pois') WHERE name = 'source'")[0]?.values?.length ?? 0) > 0;
    } catch {
      has = false;
    }
    poiSourceColumn.set(db, has);
  }
  return has;
}

/** A POI row's source as the search ranks it; a combined tile's own pois are OpenStreetMap's. */
export function poiSource(raw: unknown): 'osm' | 'overture' | undefined {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'osm' || s === 'openstreetmap') return 'osm';
  if (s === 'overture') return 'overture';
  return undefined;
}

/**
 * Whether a POI row found under `key` (its name in its locality) is kept: the
 * first copy is, and so is a later copy from OpenStreetMap when the kept one is
 * not. The enriched tiles hold Overture rows with a landmark's name km from it
 * ("Golden Gate Park" at Geary & Franklin, with the city the park's own row
 * has), so the first tile read must not decide. `seen` maps a dedup key to the
 * kept row's index in `results`.
 */
export function poiCopyWins(
  results: GeocodingResult[],
  seen: Map<string, number>,
  key: string,
  source: GeocodingResult['source'],
): boolean {
  const at = seen.get(key);
  return at === undefined || (source === 'osm' && results[at].resultType === 'poi' && results[at].source !== 'osm');
}

/** Keep a POI row `poiCopyWins` allowed: added, or in place of the copy it beat. */
export function keepPoiRow(results: GeocodingResult[], seen: Map<string, number>, key: string, poi: GeocodingResult): void {
  const at = seen.get(key);
  if (at === undefined) {
    seen.set(key, results.length);
    results.push(poi);
  } else {
    results[at] = poi;
  }
}

/**
 * Nearest address street line to (lat,lng) from a combined tile's `addresses`
 * table. Attaches a street to POI rows (the pois table carries none) so the UI
 * can show a POI's address + disambiguate same-named places. ~165 m cap;
 * returns the `text` column, or undefined when none is near / on error.
 */
function nearestAddressText(db: Database, lat: number, lng: number): string | undefined {
  const delta = 0.0015; // ~165 m
  try {
    // R-Tree prefilter, then nearest by distance.
    //
    // This runs once per POI row rendered, and scanning the whole `addresses`
    // table each time is slow: geohash tiling narrows which tile, never where
    // in it, and a precision-4 tile is ~40x20 km holding ~100k addresses.
    // `addresses_geo` is an R-Tree the tiles already ship: 5.30 ms -> ~0.1 ms
    // on one of them.
    const stmt = db.prepare(`
      SELECT a.text FROM addresses_geo
      JOIN addresses a ON a.id = addresses_geo.id
      WHERE addresses_geo.min_lat <= ? AND addresses_geo.max_lat >= ?
        AND addresses_geo.min_lng <= ? AND addresses_geo.max_lng >= ?
      ORDER BY (a.lat - ?) * (a.lat - ?) + (a.lng - ?) * (a.lng - ?)
      LIMIT 1
    `);
    // R-Tree bounds are an overlap test, so the max/min operands are swapped
    // relative to a BETWEEN: a stored box overlaps the query box when its
    // min is below our max and its max above our min.
    stmt.bind([lat + delta, lat - delta, lng + delta, lng - delta, lat, lat, lng, lng]);
    let text: string | undefined;
    if (stmt.step()) text = stmt.get()[0] as string;
    stmt.free();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * SQL `ORDER BY` that sorts rows by distance from a focus point, or empty when there is none: each tile's nearest rows
 * come first, so its LIMIT keeps them. Longitude is scaled by cos(latitude). The SDK's `order_by_distance`.
 */
function orderByDistance(focus?: { lat: number; lng: number } | null): string {
  if (!focus || !Number.isFinite(focus.lat) || !Number.isFinite(focus.lng)) return '';
  const lat = focus.lat.toFixed(6);
  const lng = focus.lng.toFixed(6);
  const k = Math.max(Math.abs(Math.cos((focus.lat * Math.PI) / 180)), 0.01).toFixed(6);
  return ` ORDER BY ((lat - ${lat}) * (lat - ${lat}) + ((lng - ${lng}) * ${k}) * ((lng - ${lng}) * ${k}))`;
}

/** Rows found by a forward search, before the post-passes: kept in order, deduplicated as the worker does it. */
interface Found {
  results: GeocodingResult[];
  seen: Map<string, number>;
  osmPoints: Map<string, Array<{ lat: number; lng: number }>>;
}

/**
 * Same address text in the same locality is the same place, whichever OpenAddresses source gave it (their coordinates
 * differ by 5 to 50 m); the same text in another town is another. A POI carries no postcode in the key.
 */
const dedupKey = (text: string, city: string | undefined, state: string | undefined, postcode: string | undefined) =>
  `${text.trim().toLowerCase()}|${(city ?? '').toLowerCase()}|${(state ?? '').toLowerCase()}|${postcode ?? ''}`;

/** The addresses of one tile that match (and carry `postcode`), nearest first. */
function searchAddresses(db: Database, match: string, postcode: string | null, order: string, limit: number, found: Found): void {
  const stmt = db.prepare(`
    SELECT text, lat, lng, city, state, postcode, country FROM addresses
    WHERE id IN (SELECT rowid FROM addresses_fts WHERE addresses_fts MATCH ?)${postcode ? ' AND postcode = ?' : ''}${order}
    LIMIT ?
  `);
  try {
    stmt.bind(postcode ? [match, postcode, limit] : [match, limit]);
    while (stmt.step()) {
      const row = stmt.get();
      const text = row[0] as string;
      const city = (row[3] as string | null) || undefined;
      const state = (row[4] as string | null) || undefined;
      const rowPostcode = (row[5] as string | null) || undefined;
      const key = dedupKey(text, city, state, rowPostcode);
      if (found.seen.has(key)) continue;
      found.seen.set(key, found.results.length);
      found.results.push({
        text,
        lat: row[1] as number,
        lng: row[2] as number,
        resultType: 'address',
        confidence: 0.8,
        city,
        state,
        postcode: rowPostcode,
        country: (row[6] as string | null) || undefined,
      });
    }
  } finally {
    stmt.free();
  }
}

/**
 * The places of one tile (a combined tile's `pois`, or a `poi_<id>` tile) that match (and carry `postcode`), nearest
 * first. Three generations of the table are in use; the widest shape is asked first. A POI's own house number and
 * street, where the tile has them, is its address line.
 */
function searchPlaces(db: Database, match: string, postcode: string | null, order: string, limit: number, found: Found): void {
  const source = poisHaveSource(db) ? 'source' : 'NULL';
  const where = `id IN (SELECT rowid FROM pois_fts WHERE pois_fts MATCH ?)${postcode ? ' AND postcode = ?' : ''}`;
  const shapes = [
    `SELECT name, lat, lng, city, state, country, ${source}, housenumber, street, postcode FROM pois WHERE ${where}${order} LIMIT ?`,
    `SELECT name, lat, lng, city, state, country, ${source}, housenumber, street, NULL FROM pois WHERE ${where}${order} LIMIT ?`,
    `SELECT name, lat, lng, city, state, country, ${source}, NULL, NULL, NULL FROM pois WHERE ${where}${order} LIMIT ?`,
  ];
  // A postcode typed: only a table with the column can carry it.
  const prepared = prepareFirst(db, postcode ? shapes.slice(0, 1) : shapes);
  if (!prepared) return;
  const { stmt } = prepared;
  try {
    stmt.bind(postcode ? [match, postcode, limit] : [match, limit]);
    while (stmt.step()) {
      const row = stmt.get();
      const poiName = row[0] as string;
      const lat = row[1] as number;
      const lng = row[2] as number;
      const city = (row[3] as string | null) || undefined;
      const state = (row[4] as string | null) || undefined;
      const country = (row[5] as string | null) || undefined;
      const poiSourceValue = poiSource(row[6]);
      if (poiSourceValue === 'osm') {
        const name = sameName(poiName);
        found.osmPoints.set(name, [...(found.osmPoints.get(name) ?? []), { lat, lng }]);
      }
      // "Name, City, State", so two Starbucks in different towns don't look alike.
      const locality = [city, state].filter(Boolean).join(', ');
      const key = dedupKey(poiName, city, state, undefined);
      // The same name in the same locality is the same place; of its copies OpenStreetMap's is
      // kept.
      if (!poiCopyWins(found.results, found.seen, key, poiSourceValue)) continue;
      keepPoiRow(found.results, found.seen, key, {
        text: locality ? `${poiName}, ${locality}` : poiName,
        lat,
        lng,
        resultType: 'poi',
        confidence: 1.5, // Above an address matching the same words.
        name: poiName,
        city,
        state,
        country,
        postcode: (row[9] as string | null) || undefined,
        address: joinStreet(row[7] as string | null, row[8] as string | null),
        source: poiSourceValue,
      });
    }
  } finally {
    stmt.free();
  }
}

/**
 * A name a typo away, as a whole ("starbcks"), in one tile's places: only when nothing else matched, so a real match is
 * never displaced. Nearest first, below anything exact. The SDK's `fuzzy_pois_in_tile`.
 */
function fuzzyPlaces(db: Database, query: string, limit: number, order: string, found: Found): void {
  const q = query.trim().toLowerCase();
  const budget = typoBudget(Array.from(q).length);
  if (budget === 0) return;
  // A number typed is never nearly another: "1311 union street" is not the place called 1901 Union Street, nor "pier 93"
  // Pier 39.
  const typedNumbers = numbers(q).join(' ');
  const hits: Array<[number, number]> = [];
  try {
    const all = db.prepare("SELECT id, name FROM pois WHERE name IS NOT NULL AND name <> ''");
    try {
      while (all.step()) {
        const name = (all.value(1) as string).toLowerCase().replace(/['’]/g, '');
        if (numbers(name).join(' ') !== typedNumbers) continue;
        const d = osaDistanceWithin(q, name, budget);
        if (d !== null) hits.push([d, all.value(0) as number]);
      }
    } finally {
      all.free();
    }
  } catch {
    return;
  }
  if (hits.length === 0) return;
  hits.sort((a, b) => a[0] - b[0]);
  const ids = hits.slice(0, limit).map(([, id]) => id).join(',');
  try {
    const stmt = db.prepare(`SELECT name, lat, lng, city, state, country FROM pois WHERE id IN (${ids})${order}`);
    try {
      while (stmt.step()) {
        const row = stmt.get();
        const poiName = row[0] as string;
        const city = (row[3] as string | null) || undefined;
        const state = (row[4] as string | null) || undefined;
        const key = dedupKey(poiName, city, state, undefined);
        if (found.seen.has(key)) continue;
        found.seen.set(key, found.results.length);
        const locality = [city, state].filter(Boolean).join(', ');
        found.results.push({
          text: locality ? `${poiName}, ${locality}` : poiName,
          lat: row[1] as number,
          lng: row[2] as number,
          resultType: 'poi',
          confidence: 0.4,
          name: poiName,
          city,
          state,
          country: (row[5] as string | null) || undefined,
        });
      }
    } finally {
      stmt.free();
    }
  } catch {
    // A table of an older shape: nothing from it.
  }
}

/**
 * Forward geocoding across tiles, as the phones search (mobile-sdk `search_tiles`): every word in one of its forms
 * (tileSearch.ts) through each tile's full-text indexes, rows carrying the postcode a query names, each tile's nearest
 * rows first. On a miss, each word as what it may also be (a typo of a street type, compass point or ordinal, or the
 * nearest words the indexes hold: "colefax" Colfax, "cosco" Costco), the likeliest reading first, then a place's name a
 * typo away as a whole. An address starting with the house number typed first comes before places, and with no house
 * number, rows on the street the words name come first ("champs elysees", "10th st").
 *
 * Enriched POI tiles arrive as `poi_<id>` entries; a cell that has one is searched for its places there, not in the
 * combined tile's own (the enriched set is the deduped superset), and its addresses in the combined tile.
 */
function handleForwardTile(query: string, limit: number, tileIds: string[], focus?: { lat: number; lng: number } | null) {
  try {
    const w = words(query);
    if (w.tokens.length === 0) {
      sendMessage({ type: 'forwardTileResult', results: [] });
      return;
    }
    const order = orderByDistance(focus);
    const poiCells = new Set(tileIds.filter((t) => t.startsWith('poi_')).map((t) => t.slice(4)));
    const tiles = tileIds.flatMap((tileId) => {
      const db = tileDatabases.get(tileId);
      if (!db) return [];
      // This tile was just used: it should survive the next eviction sweep.
      touchTile(tileId);
      return [{ tileId, db, isPoiTile: tileId.startsWith('poi_') }];
    });
    const addressDbs = tiles.filter((t) => !t.isPoiTile).map((t) => t.db);
    const placeDbs = tiles.filter((t) => t.isPoiTile || !poiCells.has(t.tileId)).map((t) => t.db);

    const search = (moreAddresses: string[][], morePlaces: string[][]): Found => {
      const found: Found = { results: [], seen: new Map(), osmPoints: new Map() };
      const addressMatch = ftsQuery('text', w.tokens, moreAddresses);
      const placeMatch = ftsQuery('name', w.tokens, morePlaces);
      for (const { tileId, db, isPoiTile } of tiles) {
        if (!isPoiTile) {
          try {
            searchAddresses(db, addressMatch, w.postcode, order, limit, found);
          } catch (e) {
            console.log(`[Geocoding Worker] Error querying addresses in tile ${tileId}:`, errorLine(e));
          }
        }
        if (isPoiTile || !poiCells.has(tileId)) {
          try {
            searchPlaces(db, placeMatch, w.postcode, order, limit, found);
          } catch (e) {
            console.log(`[Geocoding Worker] Error querying pois in tile ${tileId}:`, errorLine(e));
          }
        }
      }
      if (w.postcode) found.results = found.results.filter((r) => r.postcode === w.postcode);
      return found;
    };

    let found = search([], []);
    if (found.results.length === 0) {
      const addresses = correctionGroups(addressDbs, 'addresses_fts', w.tokens);
      const places = correctionGroups(placeDbs, 'pois_fts', w.tokens);
      // The likeliest reading of each word first ("cosco" as Costco, not also as Coco and Cosmo), then all of them.
      if ([...addresses, ...places].some((g) => g.length > 0)) {
        found = search(alternatives(addresses, true), alternatives(places, true));
        if (found.results.length === 0) found = search(alternatives(addresses, false), alternatives(places, false));
      }
    }
    if (found.results.length === 0) {
      for (const t of tiles.filter((t) => t.isPoiTile)) fuzzyPlaces(t.db, query, limit, order, found);
      if (found.results.length === 0) for (const t of tiles.filter((t) => !t.isPoiTile)) fuzzyPlaces(t.db, query, limit, order, found);
    }

    // A POI with no street of its own gets the nearest address line of its cell's combined tile, so same-named places
    // ("Togo's") can be told apart. Enriched poi tiles live under poi_<id>, their addresses in the <id> tile, loaded
    // whether or not this search reads it.
    const results = found.results;
    for (const r of results) {
      if (r.resultType !== 'poi' || r.address) continue;
      for (const [id, db] of tileDatabases) {
        if (!id.startsWith('poi_') && cellHolds(id, r.lat, r.lng)) {
          r.address = nearestAddressText(db, r.lat, r.lng);
          break;
        }
      }
    }

    // An address that starts with the house number typed first comes before places: "1 market st" heads with
    // 1 Market Street, not a place whose name holds the words.
    const first = w.tokens[0];
    if (first?.kind === 'number') {
      const head = `${first.text} `;
      for (const r of results) if (r.resultType === 'address' && r.text.toLowerCase().startsWith(head)) r.confidence = 1.6;
    }
    // No house number, and words that name a street: the street. Rows on it come first, places and addresses alike, so
    // "champs elysees" heads with the avenue's, not a clinic named after it nearer the town's centre.
    if (!w.tokens.some((t: Word) => t.kind === 'number')) {
      for (const r of results) {
        const street = r.resultType === 'address' ? r.text : r.address;
        if (street && namesStreet(street, w.tokens)) r.confidence = Math.max(r.confidence, 1.55);
      }
    }

    const spread = namesSeenFarApart(found.osmPoints);
    for (const r of results) {
      if (r.resultType === 'poi' && spread.has(sameName(r.name ?? ''))) r.nameSpread = true;
    }
    const distance = (r: GeocodingResult) => {
      if (!focus) return 0;
      const k = Math.max(Math.abs(Math.cos((focus.lat * Math.PI) / 180)), 0.01);
      return (r.lat - focus.lat) ** 2 + ((r.lng - focus.lng) * k) ** 2;
    };
    results.sort((a, b) => b.confidence - a.confidence || distance(a) - distance(b));
    results.splice(limit);
    console.log(`[Geocoding Worker] forwardTile tiles=${tileIds.length} results=${results.length}`);
    sendMessage({ type: 'forwardTileResult', results });
  } catch (error) {
    sendMessage({ type: 'error', message: `Forward geocoding failed: ${error}` });
  }
}

/** Whether a tile id (a geohash at its precision) holds the point. */
function cellHolds(tileId: string, lat: number, lng: number): boolean {
  return geohashOf(lat, lng, tileId.length) === tileId;
}

const GEOHASH = '0123456789bcdefghjkmnpqrstuvwxyz';

/** The geohash of a point at `precision` characters. */
function geohashOf(lat: number, lng: number, precision: number): string {
  let latLo = -90;
  let latHi = 90;
  let lngLo = -180;
  let lngHi = 180;
  let hash = '';
  let bits = 0;
  let ch = 0;
  let even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lngLo + lngHi) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngLo = mid;
      } else {
        ch <<= 1;
        lngHi = mid;
      }
    } else {
      const mid = (latLo + latHi) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latLo = mid;
      } else {
        ch <<= 1;
        latHi = mid;
      }
    }
    even = !even;
    if (++bits === 5) {
      hash += GEOHASH[ch];
      bits = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Join a POI's own house number + street into a display line, dropping a bare
 * number with no street. Mirrors the SDK's `join_street`.
 */
function joinStreet(housenumber: string | null, street: string | null): string | undefined {
  const st = street?.trim();
  if (!st) return undefined;
  const hn = housenumber?.trim();
  return hn ? `${hn} ${st}` : st;
}

/**
 * Prepare the first spelling of a query the database accepts.
 *
 * The `pois` table gained `housenumber`/`street`/`postcode` after the first
 * tiles were exported, and prepare() throws on a missing column. Swallowing
 * that error would let a single wrong column name turn POI results off
 * entirely, unnoticed.
 */
/**
 * Prepare the first statement that compiles, and say which one did.
 *
 * The index matters: the candidate list mixes an R-Tree form and a table-scan
 * fallback, and the two take their bounds in different orders (an R-Tree
 * overlap test wants max/min where a BETWEEN wants min/max). With only the
 * statement, the caller could not know which order to bind.
 */
function prepareFirst(db: Database, sqls: string[]): { stmt: Stmt; index: number } | null {
  for (let i = 0; i < sqls.length; i++) {
    try {
      return { stmt: db.prepare(sqls[i]), index: i };
    } catch {
      // Try the next spelling.
    }
  }
  return null;
}

/**
 * Nearest POI to (lat,lng) within `delta` degrees.
 *
 * `poiDb` is the enriched pois/ tile when the cell has one, else the combined
 * tile. `addrDb` is always the combined tile (the enriched tile carries no
 * addresses table) and supplies the street line for a POI that has none of
 * its own. Mirrors the SDK's `TileGeocoder::reverse` POI stage.
 */
function reverseNearestPoi(
  poiDb: Database,
  addrDb: Database,
  lat: number,
  lng: number,
  delta: number,
): GeocodingResult | null {
  // R-Tree prefilter (`pois_geo`), then nearest by distance.
  // `pois_fts`/`pois_geo` ship in every tile, so `pois` need not be scanned
  // whole.
  const select = (extra: string) => `
    SELECT p.name, p.lat, p.lng, p.city, p.state, p.country, ${extra}
    FROM pois_geo
    JOIN pois p ON p.id = pois_geo.id
    WHERE pois_geo.min_lat <= ? AND pois_geo.max_lat >= ?
      AND pois_geo.min_lng <= ? AND pois_geo.max_lng >= ?
    ORDER BY (p.lat - ?) * (p.lat - ?) + (p.lng - ?) * (p.lng - ?)
    LIMIT 1
  `;
  // Older shards may predate pois_geo; fall back to the plain scan rather than
  // returning nothing. prepareFirst() takes the first statement that compiles.
  const scanSelect = (extra: string) => `
    SELECT name, lat, lng, city, state, country, ${extra}
    FROM pois
    WHERE lat BETWEEN ? AND ?
      AND lng BETWEEN ? AND ?
    ORDER BY (lat - ?) * (lat - ?) + (lng - ?) * (lng - ?)
    LIMIT 1
  `;
  const prepared = prepareFirst(poiDb, [
    select('p.housenumber, p.street, p.postcode'),
    select('NULL, NULL, NULL'),
    scanSelect('housenumber, street, postcode'),
    scanSelect('NULL, NULL, NULL'),
  ]);
  if (!prepared) return null; // no pois table at all
  const { stmt } = prepared;
  // Bind order differs by shape: the R-Tree form is an overlap test, so its
  // bounds go (max, min, max, min); the scan fallback keeps (min, max, ...).
  // Indices 0-1 are the R-Tree spellings, 2-3 the scan fallbacks.
  const usesRtree = prepared.index < 2;

  try {
    stmt.bind(usesRtree
      ? [lat + delta, lat - delta, lng + delta, lng - delta, lat, lat, lng, lng]
      : [lat - delta, lat + delta, lng - delta, lng + delta, lat, lat, lng, lng]);
    if (!stmt.step()) return null;

    const row = stmt.get();
    const name = row[0] as string;
    const poiLat = row[1] as number;
    const poiLng = row[2] as number;
    const city = (row[3] as string) || undefined;
    const state = (row[4] as string) || undefined;
    const country = (row[5] as string) || undefined;

    // Locality suffix follows the SDK: a state with no city never widens the
    // label, so a POI row missing `city` reads as the bare venue name.
    const locality = city ? (state ? `${city}, ${state}` : city) : '';

    return {
      text: locality ? `${name}, ${locality}` : name,
      lat: poiLat,
      lng: poiLng,
      resultType: 'poi',
      confidence: 1.5, // Boost POI results slightly above addresses
      name,
      city,
      state,
      postcode: (row[8] as string) || undefined,
      country,
      // The venue's own street where the source knows it (Overture 90.9% of
      // rows, OSM 20.0%); otherwise the nearest address in the cell, which is
      // an approximation.
      address:
        joinStreet(row[6] as string | null, row[7] as string | null) ??
        nearestAddressText(addrDb, poiLat, poiLng),
    };
  } catch (e) {
    console.log('[Geocoding Worker] Error querying pois:', errorLine(e));
    return null;
  } finally {
    stmt.free();
  }
}

/**
 * Reverse geocoding on a specific tile.
 * Checks for nearby POIs first, then falls back to addresses.
 */
/**
 * A postcode searched for alone ("94133", "SW1A 2AA"), placed from the loaded tiles `tileIds`: the middle of the
 * addresses that carry it, in the town most of them are in; the typed and the written postcode compared without
 * spaces, dashes or capitals. The SDK's postcode_area: the row's text is the postcode as written and its postcode is
 * empty, so the locality line does not repeat it. Null when no tile holds it.
 */
export function postcodeArea(postcode: string, tileIds: string[], dbs: Map<string, Database> = tileDatabases): GeocodingResult | null {
  const typed = postcode.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  if (!typed) return null;
  const towns = new Map<string, { city: string; state: string; country: string; n: number; lat: number; lng: number; written: string }>();
  for (const id of tileIds) {
    const db = dbs.get(id);
    if (!db) continue;
    try {
      const stmt = db.prepare(
        `SELECT COALESCE(city, ''), COALESCE(state, ''), COALESCE(country, ''), COUNT(*), SUM(lat), SUM(lng), MIN(postcode)
         FROM addresses WHERE replace(replace(upper(postcode), ' ', ''), '-', '') = ? GROUP BY 1, 2, 3`,
      );
      stmt.bind([typed]);
      while (stmt.step()) {
        const [city, state, country, n, lat, lng, written] = stmt.get() as [string, string, string, number, number, number, string];
        const key = `${city}\u0000${state}\u0000${country}`;
        const town = towns.get(key) ?? { city, state, country, n: 0, lat: 0, lng: 0, written };
        town.n += n;
        town.lat += lat;
        town.lng += lng;
        towns.set(key, town);
      }
      stmt.free();
    } catch {
      // A tile without these columns holds no postcode to place.
    }
  }
  let best: [string, { city: string; state: string; country: string; n: number; lat: number; lng: number; written: string }] | null = null;
  for (const entry of towns) {
    if (!best || entry[1].n > best[1].n || (entry[1].n === best[1].n && entry[0] < best[0])) best = entry;
  }
  if (!best) return null;
  const t = best[1];
  return {
    text: t.written,
    lat: t.lat / t.n,
    lng: t.lng / t.n,
    resultType: 'postcode',
    confidence: 1,
    name: t.written,
    city: t.city || undefined,
    state: t.state || undefined,
    country: t.country || undefined,
  };
}

function handleReverseTile(lat: number, lng: number, tileId: string) {
  const db = tileDatabases.get(tileId);
  if (!db) {
    sendMessage({ type: 'error', message: `Tile ${tileId} not loaded` });
    return;
  }

  // Do not log the user's precise coordinates (tileId is a coarse region id).
  console.log(`[Geocoding Worker] Reverse geocode tile ${tileId}`);

  try {
    let result: GeocodingResult | null = null;

    // Prefer a POI when the point lands essentially on one (~44 m): the
    // "tap a place, get the place" behavior. Same radius as the SDK's
    // `poi_delta`, so one tap answers the same on web and mobile; a cap
    // of ~200 m would name a venue across the street from the tapped
    // point.
    //
    // Reads the enriched pois/ tile that ensureTileLoaded already fetched
    // alongside the address tile (loaded under `poi_<id>`), falling back to
    // the combined tile's own OSM pois when the cell has no enriched tile.
    const enriched = tileDatabases.get(`poi_${tileId}`);
    result = reverseNearestPoi(enriched ?? db, db, lat, lng, 0.0004);
    if (result) {
      console.log(
        `[Geocoding Worker] POI at the tapped point (${enriched ? 'enriched' : 'combined'} tile)`,
      );
    }

    // No POI under the point: nearest address, with an expanding radius.
    if (!result) {
      const radii = [0.005, 0.01, 0.02]; // ~500m, ~1km, ~2km

      for (const delta of radii) {
        // R-Tree, with the plain scan kept as a fallback for older shards.
        // This loop runs up to three times per map tap (expanding radius), and
        // a scan would read the whole addresses table on each pass.
        const prepared = prepareFirst(db, [
          `SELECT a.text, a.lat, a.lng, a.city, a.state, a.postcode, a.country
           FROM addresses_geo
           JOIN addresses a ON a.id = addresses_geo.id
           WHERE addresses_geo.min_lat <= ? AND addresses_geo.max_lat >= ?
             AND addresses_geo.min_lng <= ? AND addresses_geo.max_lng >= ?
           ORDER BY ((a.lat - ?) * (a.lat - ?) + (a.lng - ?) * (a.lng - ?))
           LIMIT 1`,
          `SELECT text, lat, lng, city, state, postcode, country
           FROM addresses
           WHERE lat BETWEEN ? AND ?
             AND lng BETWEEN ? AND ?
           ORDER BY ((lat - ?) * (lat - ?) + (lng - ?) * (lng - ?))
           LIMIT 1`,
        ]);
        if (!prepared) break; // no addresses table at all
        const { stmt } = prepared;
        // Index 0 is the R-Tree overlap form (max, min, ...); index 1 the scan.
        stmt.bind(prepared.index === 0
          ? [lat + delta, lat - delta, lng + delta, lng - delta, lat, lat, lng, lng]
          : [lat - delta, lat + delta, lng - delta, lng + delta, lat, lat, lng, lng]);

        if (stmt.step()) {
          const row = stmt.get();
          result = {
            text: row[0] as string,
            lat: row[1] as number,
            lng: row[2] as number,
            resultType: 'address',
            confidence: 1.0,
            city: row[3] as string | undefined,
            state: row[4] as string | undefined,
            postcode: row[5] as string | undefined,
            country: row[6] as string | undefined,
          };
          console.log('[Geocoding Worker] An address was found');
          stmt.free();
          break;
        }
        stmt.free();
      }
    }

    sendMessage({ type: 'reverseTileResult', result });
  } catch (error) {
    console.log('[Geocoding Worker] Reverse geocoding error:', errorLine(error));
    sendMessage({ type: 'error', message: `Reverse geocoding failed: ${error}` });
  }
}

/**
 * Get list of loaded tile IDs.
 */
function handleGetLoadedTiles() {
  const tileIds = Array.from(tileDatabases.keys());
  sendMessage({ type: 'loadedTiles', tileIds });
}

// ============================================================================
// City index: FTS5 over GeoNames cities, two-tier on-demand. Mirrors the
// mobile-sdk's CityIndex behavior: tier 1 covers ≥5k pop, tier 2 is the
// delta for 1k-5k. Either tier can be loaded independently; search() uses
// whichever are present and skips the other.
// ============================================================================

function handleWriteCityTier(tier: 'tier1' | 'tier2' | 'tier3' | 'country', data: ArrayBuffer) {
  try {
    if (!sqlite3) throw new Error('SQLite not initialized');

    console.log(`[Geocoding Worker] Loading city index ${tier} (${data.byteLength} bytes)`);

    // Replace any existing tier: version bumps need clean state.
    const existing = cityTierDatabases.get(tier);
    if (existing) existing.close();

    const db = openDatabase(data);

    // Sanity log: confirms the schema matches what the build pipeline
    // emits.
    try {
      const cnt = db.exec('SELECT COUNT(*) FROM cities');
      console.log(
        `[Geocoding Worker] City index ${tier} loaded: ${cnt[0]?.values?.[0]?.[0]} cities`,
      );
    } catch (e) {
      console.warn('[Geocoding Worker] City index sanity query failed:', errorLine(e));
    }

    cityTierDatabases.set(tier, db);
    sendMessage({ type: 'cityTierWritten', tier });
  } catch (error) {
    console.error('[Geocoding Worker] Failed to load city tier:', errorLine(error));
    sendMessage({ type: 'error', message: `Failed to load city tier: ${error}` });
  }
}

function handleIsCityTierLoaded(tier: 'tier1' | 'tier2' | 'tier3' | 'country') {
  sendMessage({
    type: 'cityTierLoaded',
    tier,
    loaded: cityTierDatabases.has(tier),
  });
}

/**
 * Look up tile IDs for a free-text term inside a city's per-city
 * addr+POI shard. The shard ships two indexed tables:
 *   addr_index(street_norm, tile_id)
 *   poi_index(poi_norm, tile_id)
 *
 * Both are queried with token-AND'd LIKE, with the same recall logic as
 * forwardTile so the same query rules apply ("starbucks" hits POI;
 * "manor rd" hits addr; abbreviations don't kill recall). The tile
 * union is returned so the caller can load just those tiles instead of
 * the 9-neighbors heuristic.
 *
 * The shard is opened transiently per call. They're tiny (a few KB
 * to ~hundreds of KB) and the open is cheap; keeping a long-lived
 * map of every visited city's shard would balloon worker memory for
 * no real win since the same lookup never repeats with new tokens.
 */
/**
 * Towns' address indexes, each kept as its names folded (town_search's fold) with their tiles: `street_fold` in
 * addr_index, `poi_fold` in poi_index. Folding every name at every lookup took 165 to 230 ms for a city's 72,000 to
 * 98,000 rows on a desktop, against 7 to 12 ms for the plain names (which missed accented ones); the folded names are
 * looked up as fast. Only they and their tiles are kept: 2 to 3 MB of a town's 6 to 8 MB. Kept by town and version
 * (the manifest's addrVersion, which names the bytes: two versions of a small index can be the same size), the last
 * few towns only. Without a version, an index is read for its one lookup.
 */
const shardDatabases = new Map<string, Database>();
const MAX_SHARDS = 4;
const SHARD_FOLDED = [
  ['addr_index', 'street_norm', 'street_fold'],
  ['poi_index', 'poi_norm', 'poi_fold'],
] as const;

/** A town's address index as a database of its folded names and their tiles. */
function foldedShard(data: ArrayBuffer): Database {
  if (!sqlite3) throw new Error('SQLite not initialized');
  const raw = new (sqlite3 as any).oo1.DB();
  const db = wrapDb(raw);
  try {
    db.createFunction('pgn_fold', (value) => (typeof value === 'string' ? fold(value) : value));
    db.exec("ATTACH ':memory:' AS shard");
    const capi = (sqlite3 as any).capi;
    const bytes = new Uint8Array(data);
    const ptr = (sqlite3 as any).wasm.allocFromTypedArray(bytes);
    // FREEONCLOSE: the index's bytes go when it is detached below (or when this fails).
    const rc = capi.sqlite3_deserialize(
      raw.pointer,
      'shard',
      ptr,
      bytes.length,
      bytes.length,
      capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE,
    );
    if (rc) throw new Error(`sqlite3_deserialize failed (rc=${rc})`);
    for (const [table, name, folded] of SHARD_FOLDED) {
      try {
        db.exec(`CREATE TABLE main.${table} AS SELECT pgn_fold(${name}) AS ${folded}, tile_id FROM shard.${table}`);
      } catch {
        // An index from before poi_index has only the street table.
      }
    }
    db.exec('DETACH shard');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

function openShard(geonameId: number, data: ArrayBuffer, version: string | undefined): { db: Database; kept: boolean } {
  const key = version ? `${geonameId}@${version}` : undefined;
  const kept = key ? shardDatabases.get(key) : undefined;
  if (key && kept) {
    shardDatabases.delete(key);
    shardDatabases.set(key, kept);
    return { db: kept, kept: true };
  }
  const db = foldedShard(data);
  if (!key) return { db, kept: false };
  for (const k of [...shardDatabases.keys()].filter((k) => k.startsWith(`${geonameId}@`))) {
    shardDatabases.get(k)!.close();
    shardDatabases.delete(k);
  }
  shardDatabases.set(key, db);
  while (shardDatabases.size > MAX_SHARDS) {
    const [oldest, old] = shardDatabases.entries().next().value!;
    old.close();
    shardDatabases.delete(oldest);
  }
  return { db, kept: true };
}

function handleLookupCityShard(geonameId: number, term: string, data: ArrayBuffer, version?: string) {
  try {
    if (!sqlite3) throw new Error('SQLite not initialized');

    const tokens = words(term).tokens;
    if (tokens.length === 0) {
      sendMessage({ type: 'cityShardTilesResult', tileIds: [] });
      return;
    }

    const { db, kept } = openShard(geonameId, data, version);
    try {
      const tileIds = new Set<string>();
      // As the phones read a shard (mobile-sdk `shard_tiles`): of the streets that hold every word, a house number aside
      // (no street's name holds one: "unter den linden 77" found no tile in Berlin's), and of the places whose names hold
      // every word, a number too ("Pier 39", "Studio 54"). Each word in one of its forms ("n" north, "st" street, "10th"
      // tenth), a number or an ordinal whole (New York's index named 64 tiles for "5th" as any street holding it), and a
      // word of four letters or more also with the name's spaces gone ("lasalle", La Salle). Accents are no matter on
      // either side (fold, the town search's): the shard writes "kurfürstendamm". The index's names are read folded
      // (foldedShard). An index from before poi_index has only the street table.
      const folded = (keep: (t: Word) => boolean): Word[] =>
        tokens.filter(keep).map((t) => ({ text: fold(t.text), kind: t.kind })).filter((t) => t.text.length > 0);
      const queries: { table: string; col: string; words: Word[] }[] = [
        // A house number with a letter or a range ("12a", "43-45") is one too.
        { table: 'addr_index', col: 'street_fold', words: folded((t) => t.kind !== 'number' && !/^\d+[a-z]?(?:-\d+[a-z]?)?$/.test(t.text)) },
        { table: 'poi_index', col: 'poi_fold', words: folded(() => true) },
      ];
      for (const { table, col, words: wanted } of queries) {
        if (wanted.length === 0) continue;
        const clause = likeCondition(col, wanted, [], true);
        try {
          const stmt = db.prepare(`SELECT DISTINCT tile_id FROM ${table} WHERE ${clause.where}`);
          stmt.bind(clause.binds);
          while (stmt.step()) {
            tileIds.add(stmt.get()[0] as string);
          }
          stmt.free();
        } catch (e) {
          // Table missing (pre-v2 shard) or other schema mismatch: continue with whatever did succeed.
          console.log(`[Geocoding Worker] City shard ${geonameId} ${table} query skipped:`, errorLine(e));
        }
      }
      console.log(
        `[Geocoding Worker] cityShard geoname=${geonameId} words=${tokens.length} → ${tileIds.size} tile(s)`,
      );
      sendMessage({ type: 'cityShardTilesResult', tileIds: Array.from(tileIds) });
    } finally {
      if (!kept) db.close();
    }
  } catch (error) {
    console.error('[Geocoding Worker] City shard lookup failed:', errorLine(error));
    sendMessage({ type: 'error', message: `City shard lookup failed: ${error}` });
  }
}

/**
 * The towns a search finds, best first (townSearch.ts). Every loaded list is asked, the person's
 * own country first: stopping at a list that fills the page would keep London, GB from anyone with
 * a London of their own.
 */
function handleForwardCity(query: string, limit: number, context: TownSearchContext) {
  try {
    const lists = (['country', 'tier1', 'tier2', 'tier3'] as const).flatMap((tier) => cityTierDatabases.get(tier) ?? []);
    sendMessage({ type: 'forwardCityResult', results: searchTowns(lists, query, limit, context) });
  } catch (error) {
    sendMessage({ type: 'error', message: `City forward search failed: ${error}` });
  }
}

// Serialize all message processing to prevent race conditions.
// Without this, a writeTile message can execute while initAbsurdSql's
// async WASM fetch is still in progress, finding SQL === null.
self.onmessage = (event: MessageEvent<GeocodingWorkerRequest>) => {
  const { data } = event;

  processingChain = processingChain.then(async () => {
    currentRequestId = data.requestId;
    try {
      switch (data.type) {
        case 'initAbsurdSql': // Keep same message type for compatibility
          await handleInit(data.wasmBinary);
          break;
        case 'writeTile':
          handleWriteTile(data.tileId, data.data, data.compressed, data.format);
          break;
        case 'openTile':
          handleOpenTile(data.tileId);
          break;
        case 'touchTiles':
          for (const id of data.tileIds) touchTile(id);
          sendMessage({ type: 'tilesTouched' });
          break;
        case 'closeTile':
          handleCloseTile(data.tileId);
          break;
        case 'forwardTile':
          handleForwardTile(data.query, data.limit, data.tileIds, data.focus);
          break;
        case 'postcodeArea':
          sendMessage({ type: 'postcodeAreaResult', result: postcodeArea(data.postcode, data.tileIds) });
          break;
        case 'reverseTile':
          handleReverseTile(data.lat, data.lng, data.tileId);
          break;
        case 'getLoadedTiles':
          handleGetLoadedTiles();
          break;
        case 'writeCityTier':
          handleWriteCityTier(data.tier, data.data);
          break;
        case 'forwardCity':
          handleForwardCity(data.query, data.limit, data.context);
          break;
        case 'isCityTierLoaded':
          handleIsCityTierLoaded(data.tier);
          break;
        case 'writeLandmarks':
          handleWriteLandmarks(data.tier, data.data, data.size);
          break;
        case 'searchLandmarks':
          handleSearchLandmarks(data.query, data.limit, data.context);
          break;
        case 'lookupCityShard':
          handleLookupCityShard(data.geonameId, data.term, data.data, data.version);
          break;
      }
    } finally {
      currentRequestId = undefined;
    }
  });
};
