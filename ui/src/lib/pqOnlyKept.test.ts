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

// The add-only store of "this identity is post-quantum only": an entry per identity, written
// once, never rewritten, and an entry that does not read is `unreadable`, never `none`.

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { keepPqOnly, keptEntryAccount, keptKey, keptPqOnly } from './pqOnlyKept';
import { readCode } from './readCode.fixture';

const ME = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SIGNING = 'ab'.repeat(32);
const identity = (fill: string) => ({ sharingPubkeyHex: fill.repeat(32), kemPubkeyHex: fill.repeat(1216), mldsaPubkeyHex: fill.repeat(1952) });

function memory(): Storage & { writes: string[] } {
  const m = new Map<string, string>();
  const writes: string[] = [];
  return {
    writes,
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { writes.push(k); m.set(k, String(v)); },
  };
}

describe('keeping the fact', () => {
  it('keeps an identity once, with the keys its statement named, and reads it back', () => {
    const store = memory();
    expect(keptPqOnly(ME, BOB, SIGNING, store)).toEqual({ state: 'none' });
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1_800_000_000.9, store)).toBe('kept');
    expect(keptPqOnly(ME, BOB, SIGNING, store)).toEqual({ state: 'kept', identity: { ...identity('01'), keptAt: 1_800_000_000 } });
    // Again with the same keys: nothing is written a second time, and the first time stays.
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1_900_000_000, store)).toBe('already');
    expect(store.writes).toHaveLength(1);
    expect(keptPqOnly(ME, BOB, SIGNING, store)).toMatchObject({ state: 'kept', identity: { keptAt: 1_800_000_000 } });
  });

  it('never replaces a kept identity with other keys', () => {
    const store = memory();
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1, store)).toBe('kept');
    for (const other of [
      { ...identity('01'), mldsaPubkeyHex: '02'.repeat(1952) },
      { ...identity('01'), kemPubkeyHex: '02'.repeat(1216) },
      { ...identity('01'), sharingPubkeyHex: '02'.repeat(32) },
    ]) {
      expect(keepPqOnly(ME, BOB, SIGNING, other, 2, store)).toBe('conflict');
    }
    expect(store.writes).toHaveLength(1);
    expect(keptPqOnly(ME, BOB, SIGNING, store)).toMatchObject({ state: 'kept', identity: identity('01') });
  });

  it('keeps each identity apart: another signing key, another person, another signed-in account', () => {
    const store = memory();
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1, store)).toBe('kept');
    // Bob after an approved key change is another identity, which has made no statement.
    expect(keptPqOnly(ME, BOB, 'cd'.repeat(32), store)).toEqual({ state: 'none' });
    expect(keptPqOnly(ME, ME, SIGNING, store)).toEqual({ state: 'none' });
    expect(keptPqOnly(BOB, BOB, SIGNING, store)).toEqual({ state: 'none' });
    expect(keepPqOnly(ME, BOB, 'cd'.repeat(32), identity('03'), 2, store)).toBe('kept');
    expect(keptPqOnly(ME, BOB, SIGNING, store)).toMatchObject({ state: 'kept', identity: identity('01') });
    expect(keptPqOnly(ME, BOB, 'cd'.repeat(32), store)).toMatchObject({ state: 'kept', identity: identity('03') });
  });

  it('two tabs keeping different identities do not lose each other\'s, as they would in one shared blob', () => {
    const store = memory();
    // Both read "none" for their own identity, then both write.
    expect(keptPqOnly(ME, BOB, SIGNING, store).state).toBe('none');
    expect(keptPqOnly(ME, ME, SIGNING, store).state).toBe('none');
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1, store)).toBe('kept');
    expect(keepPqOnly(ME, ME, SIGNING, identity('02'), 1, store)).toBe('kept');
    expect(keptPqOnly(ME, BOB, SIGNING, store).state).toBe('kept');
    expect(keptPqOnly(ME, ME, SIGNING, store).state).toBe('kept');
    expect(new Set(store.writes).size).toBe(2);
  });
});

describe('what does not read is not "none"', () => {
  it('an entry that is there and does not read is unreadable, and is never written over', () => {
    const key = keptKey(ME, BOB, SIGNING)!;
    for (const stored of [
      'not json', '', 'null', '[]', '{}',
      JSON.stringify({ ...identity('01') }),                                   // no time
      JSON.stringify({ ...identity('01'), keptAt: -1 }),
      JSON.stringify({ ...identity('01'), keptAt: 1, mldsaPubkeyHex: '01'.repeat(1951) }),
      JSON.stringify({ ...identity('01'), keptAt: 1, kemPubkeyHex: 'zz'.repeat(1216) }),
      JSON.stringify({ ...identity('01'), keptAt: 1, sharingPubkeyHex: 'AB'.repeat(32) }),   // not the one spelling
    ]) {
      const store = memory();
      store.setItem(key, stored);
      expect(keptPqOnly(ME, BOB, SIGNING, store), stored.slice(0, 20)).toEqual({ state: 'unreadable' });
      expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 5, store), stored.slice(0, 20)).toBe('unreadable');
      expect(store.getItem(key), 'left as it was').toBe(stored);
    }
  });

  it('storage that cannot be read is unreadable, and storage that refuses the write keeps nothing', () => {
    const broken = { ...memory(), getItem: () => { throw new Error('denied'); } } as Storage;
    expect(keptPqOnly(ME, BOB, SIGNING, broken)).toEqual({ state: 'unreadable' });
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1, broken)).toBe('unreadable');
    const full = { ...memory(), setItem: () => { throw new Error('quota'); } } as Storage;
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), 1, full)).toBe('failed');
    expect(keptPqOnly(ME, BOB, SIGNING, full)).toEqual({ state: 'none' });
  });

  it('names no entry for a spelling it does not know, and writes nothing that would not read back', () => {
    expect(keptKey(ME, BOB, SIGNING)).toBe(`pingolin.pq_only.v1.track.${ME}.${BOB}.${SIGNING}`);
    for (const [account, user, signing] of [
      ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', BOB, SIGNING], [ME, BOB.replace(/-/g, ''), SIGNING], [ME, BOB, SIGNING.toUpperCase()],
      [ME, BOB, SIGNING.slice(2)], ['', BOB, SIGNING], [ME, `${BOB}.x`, SIGNING],
    ]) {
      expect(keptKey(account, user, signing), `${account} ${user} ${signing}`).toBeNull();
      const store = memory();
      expect(keptPqOnly(account, user, signing, store)).toEqual({ state: 'none' });
      expect(keepPqOnly(account, user, signing, identity('01'), 1, store)).toBe('failed');
      expect(store.writes).toHaveLength(0);
    }
    const store = memory();
    expect(keepPqOnly(ME, BOB, SIGNING, { ...identity('01'), mldsaPubkeyHex: '01' }, 1, store)).toBe('failed');
    expect(keepPqOnly(ME, BOB, SIGNING, identity('01'), Number.NaN, store)).toBe('failed');
    expect(store.writes).toHaveLength(0);
  });
});

describe('whose an entry is, for the erasure of that account', () => {
  it('reads the signed-in account off an entry\'s key, and nothing off any other key', () => {
    expect(keptEntryAccount(keptKey(ME, BOB, SIGNING)!)).toBe(ME);
    expect(keptEntryAccount(keptKey(BOB, ME, SIGNING)!)).toBe(BOB);
    for (const other of [
      'pingolin.pinned_keys.' + ME, `pingolin.pq_only.v1.track.${ME}`, `pingolin.pq_only.v1.track.${ME}.${BOB}`,
      `pingolin.pq_only.v1.track.${ME}.${BOB}.${SIGNING}.more`, `pingolin.pq_only.v1.track.not-an-id.${BOB}.${SIGNING}`,
      `pingolin.pq_only.v2.track.${ME}.${BOB}.${SIGNING}`, `pingolin.pq_only.v1.Track.${ME}.${BOB}.${SIGNING}`, '',
    ]) {
      expect(keptEntryAccount(other), other).toBeNull();
    }
  });
});

describe('one-way by construction', () => {
  it('the module never removes or clears anything', () => {
    const source = readCode(join(__dirname, 'pqOnlyKept.ts'));
    const code = source.split('\n').filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*')).join('\n');
    expect(code).not.toMatch(/removeItem|\.clear\(/);
    expect(code.match(/setItem\(/g)).toHaveLength(1);
  });
});
