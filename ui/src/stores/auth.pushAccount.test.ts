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
 * Push belongs to an account, not to the browser: when another account signs
 * in here (or none is recorded), the push subscription this browser holds,
 * registered for the previous account, is ended in the browser before this
 * account's page runs. Nothing is sent as the account signed in now. The
 * previous account's row then dies at its next send (410). The same account
 * keeps it.
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';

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

describe('at an account change the browser\'s push subscription ends', () => {
  let authStore: typeof import('./auth').authStore;
  let me: string;
  let ended: number;
  let requests: string[];

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    ended = 0;
    requests = [];
    const subscription = { endpoint: 'https://push.example/a', unsubscribe: async () => { ended += 1; return true; } };
    vi.stubGlobal('navigator', {
      // A moment to answer, as a real service worker takes: the sign-in waits for it.
      serviceWorker: { getRegistration: () => new Promise((r) => setTimeout(() => r({ pushManager: { getSubscription: async () => subscription } }), 50)) },
      userAgent: 'test',
    });
    vi.stubGlobal('window', { PushManager: function () {}, location: { href: 'https://track.pingolindev.com/', hash: '', pathname: '/', search: '', hostname: 'track.pingolindev.com' }, addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      requests.push(String(url));
      return (String(url).endsWith('/auth/me')
        ? { ok: true, status: 200, json: async () => ({ data: { id: me } }) }
        : { ok: false, status: 404, json: async () => ({}) }) as unknown as Response;
    }));
    ({ authStore } = await import('./auth'));
  }, STORE_MS);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('another account signed in: ended before the sign-in returns, and nothing asked of the server', async () => {
    localStorage.setItem('pingolin.last_account', A);
    me = B;
    await authStore.checkAuth();
    expect(ended).toBe(1);
    expect(requests.filter((u) => u.includes('/push/'))).toEqual([]);
  });

  it('none recorded (whose it is can\'t be told): ended', async () => {
    me = B;
    await authStore.checkAuth();
    expect(ended).toBe(1);
  });

  it('the same account: kept', async () => {
    localStorage.setItem('pingolin.last_account', A);
    me = A.toUpperCase();
    await authStore.checkAuth();
    expect(ended).toBe(0);
  });

  it('the browser-wide device id goes with another account, and is the same account\'s own', async () => {
    localStorage.setItem('pingolin.track.web_device_id', 'old-id');
    localStorage.setItem('pingolin.last_account', A);
    me = A;
    await authStore.checkAuth();
    expect(localStorage.getItem(`pingolin.track.web_device_id.${A}`)).toBe('old-id');
    expect(localStorage.getItem('pingolin.track.web_device_id')).toBeNull();

    localStorage.setItem('pingolin.track.web_device_id', 'old-id-2');
    me = B;
    await authStore.checkAuth();
    expect(localStorage.getItem(`pingolin.track.web_device_id.${B}`)).toBeNull();
    expect(localStorage.getItem('pingolin.track.web_device_id')).toBeNull();
  });
});
