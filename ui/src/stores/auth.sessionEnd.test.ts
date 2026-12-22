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
 * A session that ends while Track is open (signed out from the portal, cookies
 * gone) must not leave the circle on screen with every request answered 401
 * and no word; nor may a Track tab open beside the portal still show the
 * circle after the account's deletion there. The real store and API client,
 * with fetch and the browser's storage and channel stubbed (as
 * auth.checkOutcome.test.ts).
 */

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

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

type Answer = { status: number; json?: unknown; contentType?: string };
const response = (a: Answer) => ({
  ok: a.status >= 200 && a.status < 300,
  status: a.status,
  headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? a.contentType ?? 'application/json' : null) },
  json: async () => a.json ?? {},
}) as unknown as Response;

/** A BroadcastChannel that delivers to every other open instance of its name. */
class FakeChannel {
  static open: FakeChannel[] = [];
  static posted: unknown[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(public name: string) { FakeChannel.open.push(this); }
  postMessage(data: unknown) {
    FakeChannel.posted.push(data);
    for (const c of FakeChannel.open) if (c !== this && c.name === this.name) c.onmessage?.({ data });
  }
  close() { FakeChannel.open = FakeChannel.open.filter((c) => c !== this); }
}

let me: Answer;
let refresh: Answer;
let calls: string[];
/** How often this browser's push subscription was ended (see `subscribedHere`). */
let pushEnded: number;
/** The erased account's waiting changes going (lib/forgetAccount, which takes the runner's lock). */
const forgetWaiting = vi.fn(async (_account: string) => {});

/**
 * The hook below loads the real auth store fresh (vi.resetModules, then import),
 * and its module graph is the app's largest: on a busy machine the import can
 * take longer than vitest's 10 s hook limit, so it gets the time it needs, as
 * auth.premiumTier.test.ts's cases do.
 */
const STORE_MS = 30000;

describe('a session that ends while the page is open', () => {
  let authStore: typeof import('./auth').authStore;
  let api: typeof import('../lib/apiClient');

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    vi.stubGlobal('window', { location: { href: 'https://track.pingolindev.com/', reload: () => {} } });
    FakeChannel.open = [];
    FakeChannel.posted = [];
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    me = { status: 200, json: { data: { id: ME, email: 'me@example.com' } } };
    refresh = { status: 200 };
    calls = [];
    pushEnded = 0;
    forgetWaiting.mockClear();
    vi.doMock('../lib/forgetAccount', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../lib/forgetAccount')>()),
      forgetWaitingChanges: forgetWaiting,
    }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith('/auth/me')) return response(me);
      if (u.endsWith('/auth/refresh')) return response(refresh);
      return response({ status: 401, json: { success: false, error: 'Unauthorized' } });
    }));
    ({ authStore } = await import('./auth'));
    api = await import('../lib/apiClient');
    // As main.tsx wires it.
    api.onRefreshRefused(() => void authStore.confirmSessionGone());
    expect(await authStore.checkAuth()).toBe('signedIn');
    sessionStorage.setItem('pingolin_session_key', 'k');
    // Tab state the sign-in's own clearing leaves (only forgetTabState takes it).
    sessionStorage.setItem('e2ee-reload-attempted', '1');
  }, STORE_MS);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const settle = () => new Promise((r) => setTimeout(r, 0));

  /** This browser holds a push subscription; set after the sign-in, whose own end of one isn't counted. */
  const subscribedHere = () => {
    (window as unknown as Record<string, unknown>).PushManager = function PushManager() {};
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: async () => ({
          pushManager: { getSubscription: async () => ({ unsubscribe: async () => { pushEnded++; return true; } }) },
        }),
      },
    });
  };

  it('a refused refresh, then /auth/me says nobody (JSON 401): the session ends here, the tab\'s state goes, and nothing more is sent', async () => {
    subscribedHere();
    refresh = { status: 401, json: { success: false } };
    me = { status: 401, json: { success: false, error: 'Unauthorized' } };
    expect(await api.refreshSession({ force: true })).toBe(false);
    await settle();
    expect(authStore.sessionEnd()).toBe('signedOut');
    expect(authStore.isAuthenticated()).toBe(false);
    expect(sessionStorage.getItem('pingolin_session_key')).toBeNull();
    expect(sessionStorage.getItem('e2ee-reload-attempted')).toBeNull();
    // Pushes stop reaching this browser; the waiting changes stay, for the same person signing back in.
    expect(pushEnded).toBe(1);
    expect(forgetWaiting).not.toHaveBeenCalled();
    const before = calls.length;
    // Answered as no connection, never as a refusal: a waiting change waits.
    const res = await api.apiGet('/api/v1/circles');
    expect(res).toMatchObject({ success: false });
    expect((res as { status?: number }).status).toBeUndefined();
    expect(api.isTransientFailure(res)).toBe(true);
    await expect(api.apiFetch('/api/v1/circles')).rejects.toThrow(TypeError);
    expect(await api.refreshSession({ force: true })).toBe(false);
    expect(calls.length).toBe(before);
  });

  it('a refused refresh while /auth/me still answers (another tab rotated the cookie): nothing ends', async () => {
    refresh = { status: 401, json: { success: false } };
    await api.refreshSession({ force: true });
    await settle();
    expect(authStore.sessionEnd()).toBeNull();
    expect(authStore.isAuthenticated()).toBe(true);
  });

  it('a WAF page, a 5xx or no answer from /auth/me never ends it', async () => {
    refresh = { status: 401, json: { success: false } };
    for (const a of [{ status: 401, contentType: 'text/html' }, { status: 503 }, { status: 403, contentType: 'text/html; charset=utf-8' }]) {
      me = a;
      await api.refreshSession({ force: true });
      await settle();
      expect(authStore.sessionEnd(), JSON.stringify(a)).toBeNull();
    }
  });

  it('a page that is not signed in (start-up decides there) ends nothing on a refused refresh', async () => {
    authStore.clearLocalState();
    expect(authStore.isAuthenticated()).toBe(false);
    refresh = { status: 401, json: { success: false } };
    me = { status: 401, json: { success: false, error: 'Unauthorized' } };
    await api.refreshSession({ force: true });
    await settle();
    expect(authStore.sessionEnd()).toBeNull();
  });

  it('another tab of this browser says this account was erased: it ends here at once, pushes stop reaching this browser, and its waiting changes go', async () => {
    subscribedHere();
    authStore.listenForSessionEnds();
    new FakeChannel('pingolin.session').postMessage({ type: 'erased', account: OTHER });
    expect(authStore.sessionEnd()).toBeNull();
    new FakeChannel('pingolin.session').postMessage({ type: 'nonsense', account: ME });
    expect(authStore.sessionEnd()).toBeNull();
    await settle();
    expect(pushEnded).toBe(0);
    expect(forgetWaiting).not.toHaveBeenCalled();
    new FakeChannel('pingolin.session').postMessage({ type: 'erased', account: ME.toUpperCase() });
    expect(authStore.sessionEnd()).toBe('erased');
    expect(authStore.isAuthenticated()).toBe(false);
    await settle();
    expect(pushEnded).toBe(1);
    // Nothing can ever send them now; named in the canonical spelling.
    expect(forgetWaiting).toHaveBeenCalledTimes(1);
    expect(forgetWaiting).toHaveBeenCalledWith(ME);
  });

  it('another tab of this browser says this account signed out: it ends here, pushes stop reaching this browser, and the waiting changes stay', async () => {
    subscribedHere();
    authStore.listenForSessionEnds();
    new FakeChannel('pingolin.session').postMessage({ type: 'signedOut', account: ME });
    expect(authStore.sessionEnd()).toBe('signedOut');
    await settle();
    expect(pushEnded).toBe(1);
    expect(forgetWaiting).not.toHaveBeenCalled();
  });

  it('a sign-out here tells this browser\'s other Track tabs', async () => {
    await authStore.logout();
    expect(FakeChannel.posted).toContainEqual({ type: 'signedOut', account: ME });
  });
});

describe('the pieces around it (source)', () => {
  const auth = readCode(join(__dirname, 'auth.ts'));
  const app = readCode(join(__dirname, '..', 'App.tsx'));
  const main = readCode(join(__dirname, '..', 'main.tsx'));

  it('the end never wipes every account\'s waiting changes (a signed-out end keeps them for the same person), as a signed-out start-up does', () => {
    const end = auth.slice(auth.indexOf('function endSessionHere(kind: SessionEnd): void {'), auth.indexOf('let checkingSession = false;'));
    expect(end).toContain('endRequests();');
    expect(end).toContain('forgetTabState();');
    expect(end).toContain('authStore.clearLocalState();');
    expect(end).not.toContain('wipePendingChanges');
  });

  it('the page shows why in place of the app; main.tsx hands refused refreshes to the store and listens to the other tabs', () => {
    expect(app).toContain('<Show when={!authStore.sessionEnd()} fallback={<SessionEndedNotice />}>');
    expect(main).toMatch(/^onRefreshRefused\(\(\) => void authStore\.confirmSessionGone\(\)\);$/m);
    expect(main).toMatch(/^authStore\.listenForSessionEnds\(\);$/m);
  });
});
