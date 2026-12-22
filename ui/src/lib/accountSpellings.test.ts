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

import { describe, it, expect } from 'vitest';
import { adoptSpellings, otherSpellings, PREMERGE_SUFFIX, type SpellingStore } from './accountSpellings';

/**
 * A per-account store kept under another spelling of the account is adopted
 * into the canonical key, restrictively and with nothing dropped. The store
 * here is a map of names to numbers whose clashes keep the first read (the
 * canonical key's).
 */

const ME = 'abcdef12-3456-4789-abcd-ef0123456789';
const ME_UPPER = ME.toUpperCase();
const ME_BARE = ME.replace(/-/g, '');
const PREFIX = 'pingolin.test_store';
const KEY = `${PREFIX}.${ME}`;

function memoryStorage(opts: { dropWritesTo?: string } = {}): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    // A write the storage swallows: the key keeps what it held.
    setItem: (k: string, v: string) => { if (k !== opts.dropWritesTo) map.set(k, String(v)); },
  };
}

const store: SpellingStore<Record<string, number>> = {
  prefix: PREFIX,
  parse: (text) => {
    try {
      const v: unknown = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : null;
    } catch {
      return null;
    }
  },
  text: (v) => JSON.stringify(v),
  fold: (sources) => {
    const value: Record<string, number> = {};
    const lost = new Set<string>();
    for (const s of sources) {
      for (const [k, n] of Object.entries(s.value)) {
        if (!(k in value)) value[k] = n;
        else if (value[k] !== n) lost.add(s.key);
      }
    }
    return { value, lost };
  },
  settled: () => true,
};

describe('adoptSpellings', () => {
  it('finds only this account\'s other spellings: not the canonical key, another account, a .premerge copy or a legacy suffix', () => {
    const s = memoryStorage();
    for (const k of [KEY, `${PREFIX}.${ME_UPPER}`, `${PREFIX}.${ME_BARE}`, `${PREFIX}.11111111-2222-4333-8444-555555555555`, `${PREFIX}.${ME_UPPER}${PREMERGE_SUFFIX}`, `${PREFIX}.nonce`, `other.${ME_UPPER}`]) {
      s.setItem(k, '{}');
    }
    expect(otherSpellings(s, PREFIX, ME)).toEqual([`${PREFIX}.${ME_UPPER}`, `${PREFIX}.${ME_BARE}`].sort());
  });

  it('another spelling alone is adopted, and removed once the canonical key reads back', () => {
    const s = memoryStorage();
    s.setItem(`${PREFIX}.${ME_UPPER}`, JSON.stringify({ a: 1 }));
    expect(adoptSpellings(s, store, ME)).toEqual({ a: 1 });
    expect(s.getItem(KEY)).toBe(JSON.stringify({ a: 1 }));
    expect(s.getItem(`${PREFIX}.${ME_UPPER}`)).toBeNull();
    expect(Array.from(s.map.keys()).some((k) => k.endsWith(PREMERGE_SUFFIX))).toBe(false);
  });

  it('spellings with nothing in conflict: the union, and every other spelling removed', () => {
    const s = memoryStorage();
    s.setItem(KEY, JSON.stringify({ a: 1 }));
    s.setItem(`${PREFIX}.${ME_UPPER}`, JSON.stringify({ b: 2 }));
    s.setItem(`${PREFIX}.${ME_BARE}`, JSON.stringify({ a: 1, c: 3 }));
    expect(adoptSpellings(s, store, ME)).toEqual({ a: 1, b: 2, c: 3 });
    expect(JSON.parse(s.getItem(KEY)!)).toEqual({ a: 1, b: 2, c: 3 });
    expect(s.getItem(`${PREFIX}.${ME_UPPER}`)).toBeNull();
    expect(s.getItem(`${PREFIX}.${ME_BARE}`)).toBeNull();
  });

  it('a conflict: every source copied verbatim to .premerge first, the canonical key\'s value kept, and the conflicting spelling never removed', () => {
    const s = memoryStorage();
    const canonicalText = JSON.stringify({ a: 1 });
    const conflictText = JSON.stringify({ a: 2, b: 5 });
    const quietText = JSON.stringify({ c: 3 });
    s.setItem(KEY, canonicalText);
    s.setItem(`${PREFIX}.${ME_UPPER}`, conflictText);
    s.setItem(`${PREFIX}.${ME_BARE}`, quietText);
    expect(adoptSpellings(s, store, ME)).toEqual({ a: 1, b: 5, c: 3 });
    expect(s.getItem(`${KEY}${PREMERGE_SUFFIX}`)).toBe(canonicalText);
    expect(s.getItem(`${PREFIX}.${ME_UPPER}${PREMERGE_SUFFIX}`)).toBe(conflictText);
    expect(s.getItem(`${PREFIX}.${ME_BARE}${PREMERGE_SUFFIX}`)).toBe(quietText);
    expect(s.getItem(`${PREFIX}.${ME_UPPER}`), 'a spelling something was discarded from stays').toBe(conflictText);
    expect(s.getItem(`${PREFIX}.${ME_BARE}`), 'one nothing was discarded from goes').toBeNull();
    // A .premerge copy is never overwritten: the first one stays.
    s.setItem(KEY, JSON.stringify({ a: 9 }));
    adoptSpellings(s, store, ME);
    expect(s.getItem(`${KEY}${PREMERGE_SUFFIX}`)).toBe(canonicalText);
  });

  it('a merged write that doesn\'t read back removes nothing', () => {
    const s = memoryStorage({ dropWritesTo: KEY });
    s.setItem(`${PREFIX}.${ME_UPPER}`, JSON.stringify({ a: 1 }));
    expect(adoptSpellings(s, store, ME), 'this load still uses it').toEqual({ a: 1 });
    expect(s.getItem(KEY)).toBeNull();
    expect(s.getItem(`${PREFIX}.${ME_UPPER}`)).toBe(JSON.stringify({ a: 1 }));
  });

  it('an unreadable canonical key takes nothing and loses nothing; an unreadable other spelling is left as it is', () => {
    const s = memoryStorage();
    s.setItem(KEY, '{not json');
    s.setItem(`${PREFIX}.${ME_UPPER}`, JSON.stringify({ a: 1 }));
    expect(adoptSpellings(s, store, ME)).toBeNull();
    expect(s.getItem(KEY)).toBe('{not json');
    expect(s.getItem(`${PREFIX}.${ME_UPPER}`)).toBe(JSON.stringify({ a: 1 }));

    const t = memoryStorage();
    t.setItem(`${PREFIX}.${ME_UPPER}`, '[broken');
    t.setItem(`${PREFIX}.${ME_BARE}`, JSON.stringify({ b: 2 }));
    expect(adoptSpellings(t, store, ME)).toEqual({ b: 2 });
    expect(t.getItem(`${PREFIX}.${ME_UPPER}`)).toBe('[broken');
    expect(t.getItem(`${PREFIX}.${ME_BARE}`)).toBeNull();
  });

  it('a canonical key alone that is settled is only read: nothing written', () => {
    const s = memoryStorage();
    const text = JSON.stringify({ a: 1 });
    s.setItem(KEY, text);
    let writes = 0;
    const counting = { ...s, get length() { return s.length; }, setItem: (k: string, v: string) => { writes++; s.setItem(k, v); } } as Storage;
    expect(adoptSpellings(counting, store, ME)).toEqual({ a: 1 });
    expect(writes).toBe(0);
    expect(s.getItem(KEY)).toBe(text);
  });

  it('a storage that throws adopts nothing and removes nothing', () => {
    const s = memoryStorage();
    s.setItem(`${PREFIX}.${ME_UPPER}`, JSON.stringify({ a: 1 }));
    const throwing = { ...s, get length() { return s.length; }, key: () => { throw new Error('blocked'); }, getItem: s.getItem, setItem: s.setItem, removeItem: s.removeItem } as Storage;
    expect(adoptSpellings(throwing, store, ME)).toBeNull();
    expect(s.getItem(`${PREFIX}.${ME_UPPER}`)).toBe(JSON.stringify({ a: 1 }));
    expect(s.getItem(KEY)).toBeNull();
  });
});
