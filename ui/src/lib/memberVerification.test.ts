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

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  LEGACY_PREFIX, VIEWER_PREFIX, verifiedTick, isVerified, setVerified, clearVerified, forgetViewerTicks,
} from './memberVerification';

/**
 * The "I compared this member's safety number out of band" tick.
 *
 * A tick means that this account compared these keys. Kept per browser, on a
 * shared browser B would see ticks A made for members of a circle they share;
 * bound to no keys, it would outlive a pin forgotten and made again. So it is
 * kept per viewing account, under canonical ids, shown only while the compared
 * keys are the pinned keys and the keys on screen, kept across a sign-out and
 * taken with the account's erasure, and an older build's ticks (no viewer, no
 * keys) are dropped unread.
 *
 * The suite runs under vitest's `node` environment (see vitest.config.ts), with
 * no DOM and no localStorage: a minimal in-memory Storage stands in. The last
 * case drops the stub entirely, as in a storage-blocked context (Safari private
 * browsing, a third-party-storage-denied frame), which the module's try/catch
 * guards are for.
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';
const CIRCLE = 'c0ffee00-0000-4000-8000-000000000001';
const USER = 'deadbeef-0000-4000-8000-000000000002';
const OTHER_USER = 'deadbeef-0000-4000-8000-000000000003';
const KEYS = { sharing: 'ab'.repeat(32), signing: 'cd'.repeat(32) };
const OTHER_KEYS = { sharing: 'ef'.repeat(32), signing: 'cd'.repeat(32) };

function installStorage(): Map<string, string> {
  const backing = new Map<string, string>();
  const stub: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
  (globalThis as { localStorage?: Storage }).localStorage = stub;
  return backing;
}

describe('member verification ticks', () => {
  let backing: Map<string, string>;

  beforeEach(() => { backing = installStorage(); });
  afterEach(() => { delete (globalThis as { localStorage?: Storage }).localStorage; });

  it('round-trips a tick for the keys compared, in epoch seconds', () => {
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(false);
    setVerified(A, CIRCLE, USER, KEYS);
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(true);
    const tick = verifiedTick(A, CIRCLE, USER)!;
    expect([tick.sharing, tick.signing]).toEqual([KEYS.sharing, KEYS.signing]);
    expect(tick.at).toBeGreaterThan(1_700_000_000);
    expect(tick.at).toBeLessThan(Date.now()); // seconds, not millis
  });

  it('is the viewing account\'s: A\'s tick never shows for B', () => {
    setVerified(A, CIRCLE, USER, KEYS);
    expect(isVerified(B, CIRCLE, USER, KEYS, KEYS)).toBe(false);
    expect(verifiedTick(B, CIRCLE, USER)).toBeNull();
    expect([...backing.keys()]).toEqual([`${VIEWER_PREFIX}${A}`]);
  });

  it('shows only while the keys compared are the pinned keys and the keys on screen', () => {
    setVerified(A, CIRCLE, USER, KEYS);
    expect(isVerified(A, CIRCLE, USER, OTHER_KEYS, KEYS), 'another pin').toBe(false);
    expect(isVerified(A, CIRCLE, USER, KEYS, OTHER_KEYS), 'other keys on screen').toBe(false);
    expect(isVerified(A, CIRCLE, USER, null, KEYS), 'no pin').toBe(false);
    expect(isVerified(A, CIRCLE, USER), 'nothing to compare with').toBe(false);
    // Hex in another case is the same key.
    expect(isVerified(A, CIRCLE, USER, { sharing: KEYS.sharing.toUpperCase(), signing: KEYS.signing }, KEYS)).toBe(true);
  });

  it('every id in any spelling is the same tick; an id that isn\'t a UUID has none, and writes none', () => {
    setVerified(A.toUpperCase(), CIRCLE.replace(/-/g, ''), USER.toUpperCase(), KEYS);
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(true);
    for (const [viewer, circle, user] of [['not-a-uuid', CIRCLE, USER], [A, 'circle-1', USER], [A, CIRCLE, 'bob']]) {
      setVerified(viewer, circle, user, KEYS);
      expect(isVerified(viewer, circle, user, KEYS, KEYS), `${viewer} ${circle} ${user}`).toBe(false);
    }
    expect([...backing.keys()]).toEqual([`${VIEWER_PREFIX}${A}`]);
  });

  it('clearing one leaves the others; the last one leaves no entry', () => {
    setVerified(A, CIRCLE, USER, KEYS);
    setVerified(A, CIRCLE, OTHER_USER, KEYS);
    clearVerified(A, CIRCLE, USER);
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(false);
    expect(isVerified(A, CIRCLE, OTHER_USER, KEYS, KEYS)).toBe(true);
    clearVerified(A, CIRCLE, OTHER_USER);
    expect(backing.has(`${VIEWER_PREFIX}${A}`)).toBe(false);
  });

  it('the account\'s erasure takes its ticks, and no other account\'s', () => {
    setVerified(A, CIRCLE, USER, KEYS);
    setVerified(B, CIRCLE, USER, KEYS);
    forgetViewerTicks(A.toUpperCase());
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(false);
    expect(isVerified(B, CIRCLE, USER, KEYS, KEYS)).toBe(true);
  });

  it('an older build\'s ticks (no viewer, no keys) are dropped unread', () => {
    backing.set(`${LEGACY_PREFIX}${CIRCLE}.${USER}`, '1790000000');
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(false);
    expect(backing.has(`${LEGACY_PREFIX}${CIRCLE}.${USER}`)).toBe(false);
  });

  it('an entry that doesn\'t hold together reads as none', () => {
    for (const kept of ['{not json', '[]', JSON.stringify({ [`${CIRCLE}:${USER}`]: { sharing: 'xx', signing: KEYS.signing, at: 1 } }),
      JSON.stringify({ [`${CIRCLE}:${USER}`]: { ...KEYS, at: 0 } })]) {
      backing.set(`${VIEWER_PREFIX}${A}`, kept);
      expect(isVerified(A, CIRCLE, USER, KEYS, KEYS), kept).toBe(false);
    }
  });

  it('degrades to "not verified" when storage is unavailable', () => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
    expect(() => setVerified(A, CIRCLE, USER, KEYS)).not.toThrow();
    expect(() => clearVerified(A, CIRCLE, USER)).not.toThrow();
    expect(() => forgetViewerTicks(A)).not.toThrow();
    expect(isVerified(A, CIRCLE, USER, KEYS, KEYS)).toBe(false);
  });
});
