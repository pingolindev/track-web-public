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
 * What /auth/me's answer means for the session, as `checkAuth` reports it. Only
 * a confirmed answer is 'signedOut' (a JSON 401/403, after the one retry); a
 * server or network failure is 'unreachable' and says nothing about the
 * session, so start-up waits and asks again instead of leaving for the sign-in
 * page (lib/authStartup).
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

type Me = { status: number; json?: unknown; contentType?: string } | 'throw';
let answers: Me[] = [];
let meCalls = 0;

const response = (a: Exclude<Me, 'throw'>) => ({
  ok: a.status >= 200 && a.status < 300,
  status: a.status,
  headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? a.contentType ?? 'application/json' : null) },
  json: async () => a.json ?? {},
}) as unknown as Response;

/**
 * The hook below loads the real auth store fresh (vi.resetModules, then import),
 * and its module graph is the app's largest: on a busy machine the import can
 * take longer than vitest's 10 s hook limit, so it gets the time it needs, as
 * auth.premiumTier.test.ts's cases do.
 */
const STORE_MS = 30000;

describe('checkAuth says signed in, signed out, or unreachable', () => {
  let authStore: typeof import('./auth').authStore;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    answers = [];
    meCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!String(url).endsWith('/auth/me')) return response({ status: 404 });
      meCalls++;
      const a = answers.length > 1 ? answers.shift()! : answers[0];
      if (a === 'throw') throw new TypeError('Failed to fetch');
      return response(a);
    }));
    ({ authStore } = await import('./auth'));
  }, STORE_MS);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('an account in the answer: signed in', async () => {
    answers = [{ status: 200, json: { data: { id: ME, email: 'me@example.com' } } }];
    expect(await authStore.checkAuth()).toBe('signedIn');
    expect(authStore.isAuthenticated()).toBe(true);
  });

  it('a JSON 401 or 403, again after the retry: signed out (confirmed)', async () => {
    answers = [{ status: 401, json: { success: false, error: 'Unauthorized' } }];
    expect(await authStore.checkAuth()).toBe('signedOut');
    expect(meCalls).toBe(2);
    answers = [{ status: 403, json: { success: false, error: 'Forbidden' } }];
    expect(await authStore.checkAuth()).toBe('signedOut');
  });

  it('an answer naming no account it can key by: signed out', async () => {
    answers = [{ status: 200, json: { data: { id: 'not-a-uuid' } } }];
    expect(await authStore.checkAuth()).toBe('signedOut');
  });

  it('a 5xx, a 429, a 401/403 that is not our JSON (a WAF page), no connection: unreachable, never signed out', async () => {
    for (const a of [
      { status: 503 }, { status: 502 }, { status: 500 }, { status: 429 },
      { status: 403, contentType: 'text/html' }, { status: 401, contentType: 'text/html; charset=utf-8' },
    ]) {
      answers = [a];
      expect(await authStore.checkAuth(), JSON.stringify(a)).toBe('unreachable');
      expect(authStore.isAuthenticated()).toBe(false);
    }
    answers = ['throw'];
    expect(await authStore.checkAuth()).toBe('unreachable');
  });
});
