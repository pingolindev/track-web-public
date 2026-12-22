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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PERSONAL_LOCATION_KEY, readPersonalLocation, writePersonalLocation } from './personalLocationCache';

/**
 * The person's own decrypted location, kept in the tab, is read back only for
 * the account it is of: A's is never shown for B.
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';
const HERE = { lat: 52.37, lng: 4.89, timestamp: new Date('2026-09-29T05:00:00Z') };

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
  };
}

describe('the personal location kept in the tab', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', memoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is read back for its own account, in any spelling', () => {
    writePersonalLocation(A.toUpperCase(), HERE);
    expect(JSON.parse(sessionStorage.getItem(PERSONAL_LOCATION_KEY)!).account).toBe(A);
    expect(readPersonalLocation(A)).toEqual(HERE);
    expect(readPersonalLocation(A.replace(/-/g, ''))).toEqual(HERE);
  });

  it('is never read for another account, and goes', () => {
    writePersonalLocation(A, HERE);
    expect(readPersonalLocation(B)).toBeNull();
    expect(sessionStorage.getItem(PERSONAL_LOCATION_KEY)).toBeNull();
    expect(readPersonalLocation(A)).toBeNull();
  });

  it('one kept with no account (an older build), or unreadable, or out of range, is dropped unread', () => {
    for (const kept of [
      JSON.stringify({ lat: HERE.lat, lng: HERE.lng, timestamp: HERE.timestamp.toISOString() }),
      '{not json',
      JSON.stringify({ account: A, lat: 91, lng: 0, timestamp: HERE.timestamp.toISOString() }),
      JSON.stringify({ account: A, lat: '52', lng: 4, timestamp: HERE.timestamp.toISOString() }),
    ]) {
      sessionStorage.setItem(PERSONAL_LOCATION_KEY, kept);
      expect(readPersonalLocation(A), kept).toBeNull();
      expect(sessionStorage.getItem(PERSONAL_LOCATION_KEY), kept).toBeNull();
    }
  });

  it('nothing is written without an account, and nothing read', () => {
    for (const none of [null, undefined, '', 'not-a-uuid']) {
      writePersonalLocation(none, HERE);
      expect(sessionStorage.getItem(PERSONAL_LOCATION_KEY), String(none)).toBeNull();
    }
    writePersonalLocation(A, HERE);
    expect(readPersonalLocation(null)).toBeNull();
    expect(readPersonalLocation(A)).toEqual(HERE);
  });
});
