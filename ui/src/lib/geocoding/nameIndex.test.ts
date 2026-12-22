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

import { describe, expect, it, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  HEADER_BYTES, SEARCHED, chunkCells, looksLikePostcode, lookup, nameIndexEnabled, packName, place, queryKeys, rank,
  slotRange, type PackRead,
} from './nameIndex';

// The rule's answers, the same file here and in mobile-sdk crates/mobile-sdk/tests/data, pinned in
// both.
const VECTORS = readFileSync(join(__dirname, 'name-index-vectors.json'), 'utf8');
const v = JSON.parse(VECTORS) as {
  queries: [string, string | null, string[]][];
  places: [string, number, number][];
  ranks: [Record<string, string[]>, [number, number] | null, string[]][];
};

// A small index in the published layout: six made-up cells, the packs a lookup reads, and what each
// search loads.
const FIXTURE = join(__dirname, '__fixtures__', 'name-index');
const manifest = JSON.parse(readFileSync(join(FIXTURE, 'manifest-names-v1.json'), 'utf8')) as { version: string };
const cells = JSON.parse(readFileSync(join(FIXTURE, 'cells.json'), 'utf8')) as string[];
const lookups = (JSON.parse(readFileSync(join(FIXTURE, 'lookups.json'), 'utf8')) as {
  lookups: [string, string | null, [number, number] | null, string[]][];
}).lookups;
const packs = new Map(
  readdirSync(join(FIXTURE, manifest.version)).map((f) => [f, new Uint8Array(readFileSync(join(FIXTURE, manifest.version, f)))]),
);

function reader(asked: PackRead[] = []) {
  return async (what: PackRead): Promise<Uint8Array> => {
    asked.push(what);
    const body = packs.get(packName(what.pack));
    if (!body) throw new Error('no such pack');
    return what.kind === 'header' ? body.slice(0, HEADER_BYTES) : body.slice(what.offset, what.offset + what.length);
  };
}

describe('the worldwide name index', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the vectors the SDK reads', () => {
    expect(createHash('sha256').update(VECTORS).digest('hex')).toBe('41f82a2450868a910948594d73004c53046ece0e9844c9c63fd565c2622398a0');
  });

  it('takes the keys of a search as the rule does', () => {
    for (const [typed, home, want] of v.queries) expect(queryKeys(typed, home), typed).toEqual(want);
  });

  it('places each key in its chunk as the rule does', async () => {
    for (const [key, chunk, fp] of v.places) expect(await place(key), key).toEqual([chunk, fp]);
  });

  it('ranks the cells as the rule does', () => {
    for (const [byKey, at, want] of v.ranks) {
      expect(rank(Object.entries(byKey), at ? { lat: at[0], lng: at[1] } : null, SEARCHED)).toEqual(want);
    }
  });

  it('loads for each search the cells the rule says, from the packs as published', async () => {
    for (const [typed, home, at, want] of lookups) {
      const found = await lookup(typed, home, cells, reader());
      expect(rank(found, at ? { lat: at[0], lng: at[1] } : null, SEARCHED), typed).toEqual(want);
    }
  });

  it('reads one header and one chunk a key', async () => {
    const asked: PackRead[] = [];
    await lookup('zuni cafe', 'US', cells, reader(asked));
    expect(asked.map((a) => a.kind)).toEqual(['header', 'chunk']);
  });

  it('leaves out a key whose read fails, and names nothing from bytes that do not read', async () => {
    const found = await lookup('zuni cafe', 'US', cells, async () => {
      throw new Error('offline');
    });
    expect(found).toEqual([]);
    expect(chunkCells(new Uint8Array([1, 2, 3]), 7)).toBeNull();
    expect(chunkCells(new Uint8Array([7, 0, 0, 0, 2, 5, 0x80]), 7)).toBeNull();
    expect(chunkCells(new Uint8Array([7, 0, 0, 0, 2, 5, 3]), 7)).toEqual([5, 8]);
    expect(chunkCells(new Uint8Array([7, 0, 0, 0, 2, 5, 3]), 6)).toBeNull();
    expect(() => slotRange(new Uint8Array([80, 71, 78, 49]), 0)).toThrow();
  });

  it('is on for both Pingolin sites, off elsewhere, unless the page says otherwise', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null });
    vi.stubGlobal('location', { hostname: 'track.pingolindev.com' });
    expect(nameIndexEnabled()).toBe(true);
    vi.stubGlobal('location', { hostname: 'track.pingolin.com' });
    expect(nameIndexEnabled()).toBe(true);
    vi.stubGlobal('location', { hostname: 'example.org' });
    expect(nameIndexEnabled()).toBe(false);
    store.set('geocoding-names', 'true');
    expect(nameIndexEnabled()).toBe(true);
    vi.stubGlobal('location', { hostname: 'track.pingolindev.com' });
    store.set('geocoding-names', 'false');
    expect(nameIndexEnabled()).toBe(false);
  });

  it('tells what could be a postcode alone', () => {
    for (const q of ['94133', 'SW1A 2AA', '1010 AB', '75008', 'M5V-2T6', 'k1a0b1']) expect(looksLikePostcode(q), q).toBe(true);
    for (const q of ['1 infinite loop', 'zuni cafe', '12', 'starbucks', '12345678901', '94133 san francisco', '9413é']) {
      expect(looksLikePostcode(q), q).toBe(false);
    }
  });
});
