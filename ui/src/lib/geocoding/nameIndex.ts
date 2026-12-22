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
 * The worldwide name index: which cells hold what was typed, for a search that names no town and
 * finds nothing on the map ("zuni cafe", "1 infinite loop", "94133"). The keys of what was typed,
 * where each key lives, the cells the index names for it, and which of them to search; the SDK's
 * name_index.rs alike. The service reads the published packs with it (nameIndexCells).
 */
import { fold } from './townSearch';
import { trustedFamilyForPage } from '../origins';

export const SLOTS = 1024;
/** A pack's header and directory: what is read first, and kept for the version. */
export const HEADER_BYTES = 16 + SLOTS * 8;
/** How many of the cells a search loads. */
export const SEARCHED = 3;
export const NAMES_MANIFEST_PATH = 'names-v1/manifest-names-v1.json';

/** `names-v1/manifest-names-v1.json`, what is read of it. */
export interface NamesManifest {
  format: number;
  version: string;
  tiles_version?: string;
  path: string;
}

const LOCAL_SWITCH = 'geocoding-names';

/**
 * Ask the index? On Pingolin's own sites (pingolin.com and pingolindev.com), unless localStorage
 * `geocoding-names` says otherwise (`true` or `false`); on any other page only when it says `true`.
 */
export function nameIndexEnabled(): boolean {
  try {
    const set = globalThis.localStorage?.getItem(LOCAL_SWITCH);
    if (set === 'true' || set === 'false') return set === 'true';
  } catch {
    // No storage (a worker, private mode).
  }
  const host = (globalThis as { location?: { hostname?: unknown } }).location?.hostname;
  return typeof host === 'string' && trustedFamilyForPage(host) !== null;
}

function words(text: string): string[] {
  return fold(text).split(' ').filter((w) => w.length > 0);
}

const isNumber = (w: string) => /^[0-9]+$/.test(w);
const couldBePostcode = (w: string) => /^(?=.*[0-9])[0-9a-z]{3,10}$/.test(w);

/** The keys of what was typed, in the rule's order. `home`: the person's ISO alpha-2 country. */
export function queryKeys(query: string, home?: string | null): string[] {
  const ws = words(query);
  const keys: string[] = [];
  if (ws.length === 1) {
    keys.push(ws[0]);
  } else {
    const pairs = ws.slice(1).map((w, i) => `${ws[i]} ${w}`);
    const named = pairs.filter((p) => !isNumber(p.split(' ')[0]));
    keys.push(...(named.length > 0 ? named : pairs));
  }
  const h = home ? home.toLowerCase() : '';
  ws.forEach((w, i) => {
    if ((ws.length === 1 || i > 0) && couldBePostcode(w)) {
      for (const k of h ? [`${h} ${w}`, w] : [w]) if (!keys.includes(k)) keys.push(k);
    }
  });
  return keys;
}

/** A key's chunk (0 to 262,143) and its fingerprint in the chunk. */
export async function place(key: string): Promise<[number, number]> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  const first = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const second = ((h[4] << 24) | (h[5] << 16) | (h[6] << 8) | h[7]) >>> 0;
  return [first >>> 14, second];
}

const B32 = '0123456789bcdefghjkmnpqrstuvwxyz';

/** The centre of geohash cell `cell`, or null for what is not one. */
function centre(cell: string): { lat: number; lng: number } | null {
  const la = [-90, 90];
  const lo = [-180, 180];
  let even = true;
  for (const c of cell) {
    const v = B32.indexOf(c);
    if (v < 0) return null;
    for (let bit = 4; bit >= 0; bit--) {
      const rng = even ? lo : la;
      const mid = (rng[0] + rng[1]) / 2;
      if ((v >> bit) & 1) rng[0] = mid;
      else rng[1] = mid;
      even = !even;
    }
  }
  return { lat: (la[0] + la[1]) / 2, lng: (lo[0] + lo[1]) / 2 };
}

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const [la1, lo1, la2, lo2] = [a.lat * rad, a.lng * rad, b.lat * rad, b.lng * rad];
  const h = Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(h, 1)));
}

/**
 * The cells to search, best first: those holding more of the keys, then the nearer to `at`, then by
 * id; at most `limit`.
 */
export function rank(cellsByKey: [string, string[]][], at: { lat: number; lng: number } | null, limit: number): string[] {
  const score = new Map<string, number>();
  for (const [, cells] of cellsByKey) {
    for (const c of new Set(cells)) score.set(c, (score.get(c) ?? 0) + 1);
  }
  const ranked = [...score].map(([c, s]) => {
    const middle = centre(c);
    return { c, s, d: at && middle ? km(at, middle) : 0 };
  });
  ranked.sort((a, b) => b.s - a.s || a.d - b.d || (a.c < b.c ? -1 : a.c > b.c ? 1 : 0));
  return ranked.slice(0, limit).map((r) => r.c);
}

const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + b[at + 3] * 0x1000000;

/** A chunk's offset and length in its pack, from the pack's header and directory. Throws for what is not one. */
export function slotRange(header: Uint8Array, slot: number): [number, number] {
  const magic = String.fromCharCode(header[0], header[1], header[2], header[3]);
  if (header.length < HEADER_BYTES || magic !== 'PGN1') throw new Error('not a name index pack');
  if (u16(header, 4) !== 1 || u32(header, 8) !== SLOTS || u32(header, 12) !== SLOTS * 8 || slot >= SLOTS) {
    throw new Error('a name index pack of another format');
  }
  const at = 16 + slot * 8;
  return [u32(header, at), u32(header, at + 4)];
}

/** The cell numbers a chunk holds for `fingerprint`: null when it holds no such key, or its bytes do not read. */
export function chunkCells(chunk: Uint8Array, fingerprint: number): number[] | null {
  let pos = 0;
  const varint = (): number | null => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (pos >= chunk.length || scale > 2 ** 49) return null;
      const b = chunk[pos++];
      value += (b & 0x7f) * scale;
      if (b < 0x80) return value;
      scale *= 128;
    }
  };
  while (pos < chunk.length) {
    if (pos + 4 > chunk.length) return null;
    const fp = u32(chunk, pos);
    pos += 4;
    const n = varint();
    if (n === null) return null;
    if (fp === fingerprint) {
      const cells: number[] = [];
      let last = 0;
      for (let i = 0; i < n; i++) {
        const d = varint();
        if (d === null) return null;
        last += d;
        cells.push(last);
      }
      return cells;
    }
    for (let i = 0; i < n; i++) if (varint() === null) return null;
    if (fp > fingerprint) return null; // keys are by fingerprint, ascending
  }
  return null;
}

/** What a pack read is asked for: the header and directory, or a chunk's bytes. */
export type PackRead = { kind: 'header'; pack: number } | { kind: 'chunk'; pack: number; offset: number; length: number };

/**
 * The cells of each key of `query`, from packs read through `read`; `cells` is the sorted cell list
 * the index was built on. A key whose read fails is left out.
 */
export async function lookup(
  query: string,
  home: string | null | undefined,
  cells: readonly string[],
  read: (what: PackRead) => Promise<Uint8Array>,
): Promise<[string, string[]][]> {
  const found: [string, string[]][] = [];
  for (const key of queryKeys(query, home)) {
    try {
      const [chunk, fp] = await place(key);
      const pack = chunk >>> 10;
      const [offset, length] = slotRange(await read({ kind: 'header', pack }), chunk & (SLOTS - 1));
      if (length === 0) continue;
      const nums = chunkCells(await read({ kind: 'chunk', pack, offset, length }), fp);
      const named = (nums ?? []).map((n) => cells[n]).filter((c): c is string => typeof c === 'string');
      if (named.length > 0) found.push([key, named]);
    } catch {
      // A read that failed: this key names nothing.
    }
  }
  return found;
}

/** A pack's file name: two hex digits. */
export function packName(pack: number): string {
  return `${pack.toString(16).padStart(2, '0')}.bin`;
}

/**
 * Whether `q` could be a postcode alone ("94133", "SW1A 2AA", "1010 AB"): one or two words, 3 to 10 letters and digits
 * (a dash aside), a digit among them. The worker then places it (postcodeArea), or finds no such postcode. Android's
 * looksLikePostcode.
 */
export function looksLikePostcode(q: string): boolean {
  const parts = q.trim().split(/\s+/).filter((w) => w.length > 0);
  const joined = parts.join('').replace(/-/g, '');
  return parts.length >= 1 && parts.length <= 2 && /^(?=.*[0-9])[0-9A-Za-z]{3,10}$/.test(joined);
}
