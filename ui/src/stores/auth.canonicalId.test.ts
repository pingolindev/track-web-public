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

/**
 * The signed-in account is keyed by its canonical id: /auth/me serving the
 * same account in another spelling reads the same per-account stores, and
 * can't open a fresh, empty one; an id that isn't a UUID signs nobody in, and
 * nothing is loaded or cleared.
 */

const ME = 'abcdef12-3456-4789-abcd-ef0123456789';
const RECORDS = `pingolin.circle_refresh_records.${ME}`;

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

/**
 * The hook below loads the real auth store fresh (vi.resetModules, then import),
 * and its module graph is the app's largest: on a busy machine the import can
 * take longer than vitest's 10 s hook limit, so it gets the time it needs, as
 * auth.premiumTier.test.ts's cases do.
 */
const STORE_MS = 30000;

describe('the signed-in account is its canonical id', () => {
  let authStore: typeof import('./auth').authStore;
  let storeHealth: typeof import('../lib/storeHealth');
  let served: unknown;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'] });
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).endsWith('/auth/me')
      ? { ok: true, status: 200, json: async () => ({ data: { id: served, email: 'me@example.com' } }) }
      : { ok: false, status: 404, json: async () => ({}) }) as unknown as Response));
    ({ authStore } = await import('./auth'));
    storeHealth = await import('../lib/storeHealth');
  }, STORE_MS);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('another spelling of the account signs in as the canonical id, and its sign-out mark is taken as its own', async () => {
    for (const spelling of [ME.toUpperCase(), ME.replace(/-/g, ''), ME]) {
      served = spelling;
      localStorage.setItem(RECORDS, '{not json');
      storeHealth.markSignedOutHere(ME);
      await authStore.checkAuth();
      expect(authStore.isAuthenticated(), spelling).toBe(true);
      expect(authStore.user()?.id, spelling).toBe(ME);
      // The explicit sign-in after this browser's own sign-out: taken for this account.
      expect(localStorage.getItem(RECORDS), spelling).toBeNull();
      expect(storeHealth.takeSignedOutHere(ME), spelling).toBe(false);
    }
  });

  it('an id that isn\'t a UUID signs nobody in, and nothing is cleared', async () => {
    for (const bad of ['not-a-uuid', '', null, 42]) {
      served = bad;
      localStorage.setItem(RECORDS, '{not json');
      // What a sign-out or a failed check would clear: none of it goes.
      localStorage.setItem('track_map_position', 'kept');
      sessionStorage.setItem('pingolin_session_key', 'kept');
      storeHealth.markSignedOutHere(ME);
      await authStore.checkAuth();
      expect(authStore.isAuthenticated(), String(bad)).toBe(false);
      expect(authStore.user(), String(bad)).toBeNull();
      expect(authStore.isReady(), String(bad)).toBe(true);
      expect(localStorage.getItem(RECORDS), String(bad)).toBe('{not json');
      expect(localStorage.getItem('track_map_position'), String(bad)).toBe('kept');
      expect(sessionStorage.getItem('pingolin_session_key'), String(bad)).toBe('kept');
      expect(storeHealth.takeSignedOutHere(ME), `${String(bad)}: the mark stays for the account's own sign-in`).toBe(true);
    }
  });
});
