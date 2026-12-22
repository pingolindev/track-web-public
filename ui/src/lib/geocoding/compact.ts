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
 * The compact geocoding files, read in the browser.
 *
 * A region's pack holds its cells, each one zstd frame fetched on its own by byte
 * range. This module reads a pack's directory, checks and decodes a cell, and builds
 * from it the same in-memory SQLite database an area or place file opens to: the
 * same tables, full-text and spatial indexes built here instead of downloaded. A
 * cell is about an eighth of the area file it replaces. mobile-sdk compact.rs is the
 * same reader; both are checked against the same sample files (SHA-256 pinned in
 * compact.test.ts).
 */
export const HEADER_LEN = 16;
export const ENTRY_LEN = 28;
export const KIND_AREA = 1;
export const KIND_PLACES = 2;
export const COMPACT_MANIFEST_PATH = 'compact-v1/manifest-compact-v1.json';
const FORMAT_VERSION = 1;
const COORD_SCALE = 1_000_000;
const CONFIDENCE_SCALE = 10_000;
const MAX_CELLS = 1 << 16;
const PACK_MAGIC = [0x50, 0x47, 0x52, 0x31]; // PGR1
const CELL_MAGIC = [0x50, 0x47, 0x41, 0x31]; // PGA1

export interface CompactRegion { bytes: number; sha256: string; cells: number }
export interface CompactFamily { version: string; path: string; source_version?: string; regions: Record<string, CompactRegion> }
export interface CompactManifest { families: Record<string, CompactFamily> }
/** A list of well-known places as the compact manifest names it. */
export interface LandmarkFile { tier: number; path: string; bytes?: number; sqlite_bytes?: number; sha256?: string; rows?: number }
export interface LandmarkFamily { version: string; tiers: LandmarkFile[] }

/** The manifest's lists of well-known places, or null when it names none (or names them in a shape not known here). */
export function landmarkFamily(manifest: CompactManifest | null | undefined): LandmarkFamily | null {
  const fam = (manifest?.families as Record<string, unknown> | undefined)?.landmarks as Partial<LandmarkFamily> | undefined;
  if (!fam || typeof fam.version !== 'string' || !Array.isArray(fam.tiers)) return null;
  const tiers = fam.tiers.filter((t): t is LandmarkFile => !!t && typeof t.tier === 'number' && typeof t.path === 'string');
  return { version: fam.version, tiers };
}
export interface CompactEntry { cell: string; offset: number; length: number; hash8: Uint8Array }
export interface CompactAddress {
  houseNumber: string; street: string; city: string; state: string; postcode: string; country: string;
  latE6: number; lngE6: number; source: string; confidenceE4: number; text: string;
}
export interface CompactPlace {
  name: string; category: string; city: string; state: string; country: string;
  latE6: number; lngE6: number; source: string; housenumber: string; street: string; postcode: string;
}
export interface CompactCell { kind: number; meta: [string, string][]; addresses: CompactAddress[]; places: CompactPlace[] }

const LOCAL_SWITCH = 'geocoding-compact';

/**
 * Take area and place files as compact cells? Only when switched on (localStorage
 * `geocoding-compact` = `true`). Where the connection is good the files are faster: a cell's
 * indexes take up to 2.4 s to build here (9q9y, 100,436 addresses, in Chrome) and are built again
 * whenever the cell comes back from IndexedDB, while a downloaded file opens at once. "10 Downing
 * St, London" took 12.7 s with cells, 3.6 s with files.
 */
export function compactFilesEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(LOCAL_SWITCH) === 'true';
  } catch {
    return false; // No storage (a worker, private mode).
  }
}

// ---------------------------------------------------------------- a pack

const u32 = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + b[at + 3] * 0x1000000;

/** How many bytes the header and directory take, from a pack's first 16: what to ask for to read the directory. */
export function directoryLength(head: Uint8Array): number {
  if (head.length < HEADER_LEN) throw new Error('pack header cut short');
  if (PACK_MAGIC.some((m, i) => head[i] !== m)) throw new Error('not a compact pack');
  const version = head[4] | (head[5] << 8);
  if (version !== FORMAT_VERSION) throw new Error(`pack format ${version}, this reader knows ${FORMAT_VERSION}`);
  const count = u32(head, 8);
  const size = u32(head, 12);
  if (count > MAX_CELLS || size !== count * ENTRY_LEN) throw new Error(`a directory of ${count} cells cannot be ${size} bytes`);
  return HEADER_LEN + size;
}

/** A pack's directory, from its first bytes (at least directoryLength). */
export function parseDirectory(bytes: Uint8Array): CompactEntry[] {
  const len = directoryLength(bytes);
  if (bytes.length < len) throw new Error('pack directory cut short');
  const out: CompactEntry[] = [];
  let end = len;
  for (let at = HEADER_LEN; at < len; at += ENTRY_LEN) {
    let idLen = 0;
    while (idLen < 8 && bytes[at + idLen] !== 0) idLen++;
    const cell = String.fromCharCode(...bytes.subarray(at, at + idLen));
    if (!/^[0-9A-Za-z]+$/.test(cell)) throw new Error(`not a cell id: ${JSON.stringify(cell)}`);
    // Offsets are written as 64 bits; a pack never nears 2^32 bytes, and the high half must be zero.
    if (u32(bytes, at + 12) !== 0) throw new Error(`cell ${cell}: an offset beyond 4 GB`);
    const offset = u32(bytes, at + 8);
    const length = u32(bytes, at + 16);
    // Back to back, in order: anything else is a damaged or foreign directory.
    if (offset !== end) throw new Error(`cell ${cell} is not where the directory says`);
    end = offset + length;
    out.push({ cell, offset, length, hash8: bytes.slice(at + 20, at + 28) });
  }
  for (let i = 1; i < out.length; i++) {
    if (out[i - 1].cell >= out[i].cell) throw new Error('the directory is not in cell order');
  }
  return out;
}

/** Whether a frame's bytes are the ones the directory names. */
export async function frameMatches(frame: Uint8Array, hash8: Uint8Array): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', frame as BufferSource));
  return hash8.length === 8 && hash8.every((b, i) => digest[i] === b);
}

// ---------------------------------------------------------------- a cell

const utf8 = new TextDecoder('utf-8', { fatal: true });

class Reader {
  pos: number;
  constructor(private readonly data: Uint8Array, pos: number) { this.pos = pos; }

  varint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      if (this.pos >= this.data.length) throw new Error('cell cut short');
      const b = this.data[this.pos++];
      n += (b & 0x7f) * scale;
      if (b < 0x80) return n;
      scale *= 128;
      if (scale > 2 ** 56) throw new Error('a number longer than 56 bits');
    }
  }

  zigzag(): number {
    const z = this.varint();
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  }

  count(): number {
    const n = this.varint();
    // Each counted item takes at least a byte: more than are left is damage.
    if (n > this.data.length - this.pos) throw new Error('a count larger than the cell');
    return n;
  }

  take(n: number): Uint8Array {
    if (this.pos + n > this.data.length) throw new Error('cell cut short');
    const b = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
}

/** An address's text as the export writes it: "1220 Canal Drive". */
const derivedText = (houseNumber: string, street: string) => (houseNumber ? `${houseNumber} ${street}` : street);

/** A cell's payload (after zstd). */
export function decodeCell(payload: Uint8Array): CompactCell {
  if (payload.length < 6 || CELL_MAGIC.some((m, i) => payload[i] !== m)) throw new Error('not a compact cell');
  if (payload[4] !== FORMAT_VERSION) throw new Error(`cell format ${payload[4]}, this reader knows ${FORMAT_VERSION}`);
  const kind = payload[5];
  if (kind !== KIND_AREA && kind !== KIND_PLACES) throw new Error(`a cell of kind ${kind}`);
  const rd = new Reader(payload, 6);
  const table = [''];
  for (let n = rd.count(); n > 0; n--) table.push(utf8.decode(rd.take(rd.varint())));
  const s = (i: number) => {
    if (i >= table.length) throw new Error(`string ${i} of ${table.length}`);
    return table[i];
  };
  const meta: [string, string][] = [];
  for (let n = rd.count(); n > 0; n--) meta.push([s(rd.varint()), s(rd.varint())]);
  const addresses: CompactAddress[] = [];
  let lat = 0;
  let lng = 0;
  for (let g = rd.count(); g > 0; g--) {
    const street = s(rd.varint());
    const city = s(rd.varint());
    const state = s(rd.varint());
    const country = s(rd.varint());
    for (let n = rd.count(); n > 0; n--) {
      const h = rd.varint();
      const houseNumber = h % 2 === 0 ? String(h / 2) : s((h - 1) / 2);
      const postcode = s(rd.varint());
      const source = s(rd.varint());
      const flags = rd.varint();
      const confidenceE4 = flags & 1 ? rd.zigzag() : CONFIDENCE_SCALE;
      const text = flags & 2 ? s(rd.varint()) : derivedText(houseNumber, street);
      lat += rd.zigzag();
      lng += rd.zigzag();
      addresses.push({ houseNumber, street, city, state, postcode, country, latE6: lat, lngE6: lng, source, confidenceE4, text });
    }
  }
  const places: CompactPlace[] = [];
  lat = 0;
  lng = 0;
  for (let n = rd.count(); n > 0; n--) {
    const [name, category, city, state, country, source, housenumber, street, postcode] = Array.from({ length: 9 }, () => s(rd.varint()));
    lat += rd.zigzag();
    lng += rd.zigzag();
    places.push({ name, category, city, state, country, latE6: lat, lngE6: lng, source, housenumber, street, postcode });
  }
  if (rd.pos !== payload.length) throw new Error(`${payload.length - rd.pos} bytes after the last place`);
  if (kind === KIND_PLACES && addresses.length) throw new Error('a places cell with addresses');
  return { kind, meta, addresses, places };
}

// ---------------------------------------------------------------- the database

/** The area file's tables and indexes, as the export writes them (and mobile-sdk compact.rs). */
const AREA_SCHEMA = `
  CREATE TABLE addresses (
    id INTEGER PRIMARY KEY, text TEXT NOT NULL, house_number TEXT, street TEXT, city TEXT,
    state TEXT, postcode TEXT, country TEXT, lat REAL NOT NULL, lng REAL NOT NULL,
    source TEXT NOT NULL, confidence REAL DEFAULT 1.0);
  CREATE VIRTUAL TABLE addresses_fts USING fts5(text, street, city, content='addresses', content_rowid='id');
  CREATE VIRTUAL TABLE addresses_geo USING rtree(id, min_lat, max_lat, min_lng, max_lng);`;

/** The places table of both kinds of file. */
const PLACES_SCHEMA = `
  CREATE TABLE pois (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, city TEXT, state TEXT, country TEXT,
    lat REAL NOT NULL, lng REAL NOT NULL, source TEXT, housenumber TEXT, street TEXT, postcode TEXT);
  CREATE VIRTUAL TABLE pois_fts USING fts5(name, category, city, content='pois', content_rowid='id');
  CREATE VIRTUAL TABLE pois_geo USING rtree(id, min_lat, max_lat, min_lng, max_lng);
  CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);`;

/** NULL where the export writes NULL: a cell keeps an empty text for both. */
const nullable = (v: string) => (v === '' ? null : v);

/**
 * The in-memory SQLite database (official sqlite-wasm oo1 DB) of a cell: what the area or place file would
 * open to, its indexes built here.
 */
export function cellDatabase(sqlite3: any, cell: CompactCell): any {
  const db = new sqlite3.oo1.DB();
  try {
    db.exec((cell.kind === KIND_AREA ? AREA_SCHEMA : '') + PLACES_SCHEMA);
    db.exec('BEGIN');
    if (cell.kind === KIND_AREA) {
      const ins = db.prepare(
        'INSERT INTO addresses (text, house_number, street, city, state, postcode, country, lat, lng, source, confidence) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      );
      try {
        for (const a of cell.addresses) {
          ins.bind([a.text, nullable(a.houseNumber), nullable(a.street), nullable(a.city), nullable(a.state), nullable(a.postcode),
            nullable(a.country), a.latE6 / COORD_SCALE, a.lngE6 / COORD_SCALE, a.source, a.confidenceE4 / CONFIDENCE_SCALE]).stepReset();
        }
      } finally {
        ins.finalize();
      }
    }
    const ins = db.prepare(
      'INSERT INTO pois (name, category, city, state, country, lat, lng, source, housenumber, street, postcode) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    try {
      for (const p of cell.places) {
        ins.bind([p.name, nullable(p.category), nullable(p.city), nullable(p.state), nullable(p.country), p.latE6 / COORD_SCALE,
          p.lngE6 / COORD_SCALE, nullable(p.source), nullable(p.housenumber), nullable(p.street), nullable(p.postcode)]).stepReset();
      }
    } finally {
      ins.finalize();
    }
    const meta = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
    try {
      for (const [k, v] of cell.meta) meta.bind([k, v]).stepReset();
    } finally {
      meta.finalize();
    }
    if (cell.kind === KIND_AREA) {
      db.exec("INSERT INTO addresses_fts(addresses_fts) VALUES('rebuild'); INSERT INTO addresses_geo SELECT id, lat, lat, lng, lng FROM addresses;");
    }
    db.exec("INSERT INTO pois_fts(pois_fts) VALUES('rebuild'); INSERT INTO pois_geo SELECT id, lat, lat, lng, lng FROM pois;");
    db.exec('COMMIT');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

// ---------------------------------------------------------------- fetching

/** Bytes start..end (inclusive) of `url`. A server that answers the whole file is answered too: the range is cut out. */
export async function fetchRange(url: string, start: number, end: number, fetchImpl: typeof fetch = fetch): Promise<Uint8Array> {
  const want = end - start + 1;
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (resp.status === 206) {
        const b = new Uint8Array(await resp.arrayBuffer());
        if (b.length === want) return b;
        last = `${b.length} bytes for a range of ${want}`;
      } else if (resp.ok) {
        const b = new Uint8Array(await resp.arrayBuffer());
        if (b.length >= start + want) return b.slice(start, start + want);
        last = `a file of ${b.length} bytes for bytes ${start}-${end}`;
      } else {
        last = `HTTP ${resp.status}`;
      }
    } catch (e) {
      last = String(e);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  throw new Error(last);
}

/** A region pack's directory, with one range request. */
export async function fetchDirectory(url: string, region: CompactRegion, fetchImpl: typeof fetch = fetch): Promise<CompactEntry[]> {
  const len = HEADER_LEN + region.cells * ENTRY_LEN;
  if (len > region.bytes) throw new Error(`a directory of ${len} bytes in a pack of ${region.bytes}`);
  const entries = parseDirectory(await fetchRange(url, 0, len - 1, fetchImpl));
  if (entries.length !== region.cells) throw new Error(`${entries.length} cells in the directory, ${region.cells} in the manifest`);
  return entries;
}

/** One cell's frame, by range, its bytes checked against the directory. */
export async function fetchFrame(url: string, entry: CompactEntry, fetchImpl: typeof fetch = fetch): Promise<Uint8Array> {
  if (entry.length === 0) throw new Error(`cell ${entry.cell} has no bytes`);
  const frame = await fetchRange(url, entry.offset, entry.offset + entry.length - 1, fetchImpl);
  if (!(await frameMatches(frame, entry.hash8))) throw new Error(`cell ${entry.cell}: the bytes do not match the directory`);
  return frame;
}
