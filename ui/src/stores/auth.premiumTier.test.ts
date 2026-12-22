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
import { join } from 'path';
import { readCode } from '../lib/readCode.fixture';

/**
 * The own tier counts only a plan that holds Track: an active Note-only
 * subscription is not Track Premium, and MapView's isPremium() and the history
 * note trust this. auth's /me says which products a plan holds, bundles already
 * expanded (`entitled_products`). The real store, with /auth/me stubbed (as
 * auth.sessionEnd.test.ts).
 */

const ME = '11111111-1111-4111-8111-111111111111';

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

const sub = (product: string, status = 'active') => ({ service: product, plan: 'premium', status, product_slug: product });

/**
 * Each case loads the real auth store twice (vi.resetModules, then import), and
 * its module graph is the app's largest: on a busy machine one case can take
 * longer than vitest's 5 s, so these get the time a cold import needs.
 */
const STORE_MS = 30000;

describe('the own tier counts a plan that includes Track, and only that', () => {
  let me: Record<string, unknown>;

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    vi.stubGlobal('window', { location: { href: 'https://track.pingolindev.com/', reload: () => {} } });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const json = String(url).endsWith('/auth/me') ? { data: { id: ME, email: 'me@example.com', ...me } } : { success: false };
      return {
        ok: String(url).endsWith('/auth/me'),
        status: String(url).endsWith('/auth/me') ? 200 : 401,
        headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) },
        json: async () => json,
      } as unknown as Response;
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const tierFor = async (fields: Record<string, unknown>) => {
    me = fields;
    const { authStore } = await import('./auth');
    expect(await authStore.checkAuth()).toBe('signedIn');
    return authStore.subscriptionTier();
  };

  it('a Note-only plan, active or trialing, is Free here', async () => {
    expect(await tierFor({ subscriptions: [sub('note')], entitled_products: ['note'] })).toBe('Free');
    vi.resetModules();
    expect(await tierFor({ subscriptions: [sub('note', 'trialing')], entitled_products: ['note'] })).toBe('Free');
  }, STORE_MS);

  it('a Track plan, or a bundle that includes Track, is Premium', async () => {
    expect(await tierFor({ subscriptions: [sub('track')], entitled_products: ['track'] })).toBe('Premium');
    vi.resetModules();
    expect(await tierFor({ subscriptions: [sub('bundle')], entitled_products: ['note', 'track'] })).toBe('Premium');
  }, STORE_MS);

  it('a subscription row that holds no entitlement (or an answer without the list) is not Premium', async () => {
    expect(await tierFor({ subscriptions: [sub('track')], entitled_products: [] })).toBe('Free');
    vi.resetModules();
    expect(await tierFor({ subscriptions: [sub('track')] })).toBe('Free');
  }, STORE_MS);

  it('MapView gates on that tier (or the server\'s effective premium) alone, the history note too (source)', () => {
    const mapView = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
    expect(mapView).toContain("authStore.effectivePremium() || authStore.subscriptionTier() === 'Premium';");
    expect(mapView).toContain('(historyClamped() || !isPremium())');
    expect(mapView).not.toMatch(/subscriptions\?\.some\(/);
  });
});
