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
 * Kept records this browser can't read are never written over, and only the
 * person can have them replaced: the first sign-in after this browser's own
 * sign-out replaces kept text that still doesn't decode (the refresh record
 * state and the trust records) and nothing else, and no other sign-in does.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const RECORDS = `pingolin.circle_refresh_records.${ME}`;
const TRUST = `pingolin.circle_delivery_approvals.${ME}`;
const LEDGER = `pingolin.refresh_ledger.${ME}`;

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

describe('the first sign-in after a sign-out here replaces what still doesn\'t decode', () => {
  let authStore: typeof import('./auth').authStore;
  let storeHealth: typeof import('../lib/storeHealth');

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'] });
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    // /auth/me answers this account; everything else is refused (nothing else is under test).
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).endsWith('/auth/me')
      ? { ok: true, status: 200, json: async () => ({ data: { id: ME, email: 'me@example.com' } }) }
      : { ok: false, status: 404, json: async () => ({}) }) as unknown as Response));
    ({ authStore } = await import('./auth'));
    storeHealth = await import('../lib/storeHealth');
  }, STORE_MS);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('text that doesn\'t decode stays through a sign-in with no sign-out before it', async () => {
    localStorage.setItem(RECORDS, '{not json');
    localStorage.setItem(TRUST, '[]');
    localStorage.setItem(LEDGER, 'not json');
    await authStore.checkAuth();
    expect(localStorage.getItem(RECORDS)).toBe('{not json');
    expect(localStorage.getItem(TRUST)).toBe('[]');
    expect(localStorage.getItem(LEDGER)).toBe('not json');
  });

  it('after this browser\'s own sign-out, the next sign-in replaces both (and the refresh ledger); the mark is taken once', async () => {
    localStorage.setItem(RECORDS, '{not json');
    localStorage.setItem(TRUST, '[]');
    localStorage.setItem(LEDGER, 'not json');
    storeHealth.markSignedOutHere(ME);
    await authStore.checkAuth();
    expect(localStorage.getItem(RECORDS)).toBeNull();
    expect(localStorage.getItem(TRUST)).toBeNull();
    expect(localStorage.getItem(LEDGER)).toBeNull();
    // Damaged again later: the sign-in after it (no sign-out) leaves it.
    localStorage.setItem(RECORDS, '{not json');
    await authStore.checkAuth();
    expect(localStorage.getItem(RECORDS)).toBe('{not json');
  });

  it('readable text with a bad entry: the banner shows; at that sign-in only the bad entries go, every other entry byte for byte', async () => {
    const goodRecords = { 'd2d2d2d2-2222-4333-8444-555555555555': { left: true } };
    const goodTrust = { 'dddddddd-dddd-dddd-dddd-dddddddddddd': { seeded: true, approved: ['22222222-2222-2222-2222-222222222222'] } };
    localStorage.setItem(RECORDS, JSON.stringify({ ...goodRecords, 'c1c1c1c1-2222-4333-8444-555555555555': { head: null, sealing: 'x' } }));
    localStorage.setItem(TRUST, JSON.stringify({ 'cccccccc-cccc-cccc-cccc-cccccccccccc': { v: 2, tombstones: { x: { at: 1 } } }, ...goodTrust }));
    // Read once (as the page does): the banner shows for a bad entry too.
    const [{ recordStateBad }, { trustStrict }] = await Promise.all([import('../lib/refreshState'), import('../lib/deliveryApprovals')]);
    expect(recordStateBad(ME, 'c1c1c1c1-2222-4333-8444-555555555555')).toBe(true);
    expect(trustStrict(ME, 'cccccccc-cccc-cccc-cccc-cccccccccccc')).toBe(true);
    expect(storeHealth.storeUnreadable()).toBe(true);
    // A sign-in with no sign-out before it replaces nothing.
    const before = [localStorage.getItem(RECORDS), localStorage.getItem(TRUST)];
    await authStore.checkAuth();
    expect([localStorage.getItem(RECORDS), localStorage.getItem(TRUST)]).toEqual(before);
    storeHealth.markSignedOutHere(ME);
    await authStore.checkAuth();
    expect(localStorage.getItem(RECORDS)).toBe(JSON.stringify(goodRecords));
    expect(localStorage.getItem(TRUST)).toBe(JSON.stringify(goodTrust));
  });

  it('one bad entry in either store alone raises the banner', async () => {
    const { recordStateBad } = await import('../lib/refreshState');
    localStorage.setItem(RECORDS, JSON.stringify({ 'c1c1c1c1-2222-4333-8444-555555555555': { head: null, sealing: 'x' } }));
    expect(storeHealth.storeUnreadable()).toBe(false);
    recordStateBad(ME, 'c1c1c1c1-2222-4333-8444-555555555555');
    expect(storeHealth.storeUnreadable(), 'the record state').toBe(true);
  });

  it('…the trust records too', async () => {
    const { trustStrict } = await import('../lib/deliveryApprovals');
    localStorage.setItem(TRUST, JSON.stringify({ 'cccccccc-cccc-cccc-cccc-cccccccccccc': { v: 2, tombstones: { x: { at: 1 } } } }));
    expect(storeHealth.storeUnreadable()).toBe(false);
    trustStrict(ME, 'cccccccc-cccc-cccc-cccc-cccccccccccc');
    expect(storeHealth.storeUnreadable(), 'the trust records').toBe(true);
  });

  it('a sign-out here leaves the mark for this account only', () => {
    storeHealth.markSignedOutHere(ME);
    expect(storeHealth.takeSignedOutHere('22222222-2222-4222-8222-222222222222')).toBe(false);
    expect(storeHealth.takeSignedOutHere(ME.toUpperCase())).toBe(true);
    expect(storeHealth.takeSignedOutHere(ME)).toBe(false);
  });
});
