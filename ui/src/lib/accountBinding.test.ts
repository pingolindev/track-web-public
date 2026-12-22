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
import { readCode } from './readCode.fixture';

/**
 * An open tab never acts as another account: every request of this page to
 * its own API with the cookie names the account the page holds; the server
 * refuses a request named for another account than its session's (409
 * account_mismatch); the page then latches, is wiped and loads again, and
 * nothing more leaves it. Until auth-api checks the header itself, an
 * auth-api call that carries the account's state goes out only after /auth/me
 * names it.
 */

const ORIGIN = 'https://track.example';
const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';

interface Seen { path: string; method: string; named: string | null; ranAs: string | null }

/**
 * The server: `session` is the cookie's account (null: none). track's routes
 * run the middleware; auth-api's don't yet (`authChecks` turns it on). A
 * request that isn't refused runs as the session's account.
 */
function server() {
  const s = {
    session: A as string | null,
    authChecks: false,
    meDown: false,
    seen: [] as Seen[],
    ranAsAnotherThanNamed: () => s.seen.filter((x) => x.ranAs !== null && x.named !== null && x.ranAs !== x.named),
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? new Request(input, init) : new Request(new URL(String(input), ORIGIN), init);
      const url = new URL(req.url);
      const named = req.headers.get('x-pingolin-account');
      const seen: Seen = { path: url.pathname, method: req.method, named, ranAs: null };
      s.seen.push(seen);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.origin !== ORIGIN) return new Response('tile', { status: 200 });
      const checked = !url.pathname.startsWith('/api/v1/auth/') || s.authChecks;
      const withCookie = req.credentials !== 'omit' ? s.session : null;
      if (checked && named !== null && withCookie !== null && named !== withCookie) {
        return json(409, { success: false, error: 'This page belongs to a different account. Reload it.', error_code: 'account_mismatch' });
      }
      if (url.pathname === '/api/v1/auth/me' && req.method === 'GET') {
        if (s.meDown) return new Response('<html>down</html>', { status: 503 });
        if (withCookie === null) return json(401, { success: false, error: 'Not authenticated' });
        return json(200, { success: true, data: { id: withCookie } });
      }
      seen.ranAs = withCookie;
      return json(200, { success: true, data: {} });
    }),
  };
  return s;
}

describe('every request names the account this page holds', () => {
  let binding: typeof import('./accountBinding');
  let srv: ReturnType<typeof server>;
  let wiped: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    srv = server();
    vi.stubGlobal('fetch', srv.fetch);
    binding = await import('./accountBinding');
    wiped = vi.fn();
    binding.installAccountBinding({ origin: ORIGIN, onChange: wiped as unknown as () => void, fetch: srv.fetch as unknown as typeof fetch });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('with an account held: raw fetches, header objects, Request objects and absolute same-origin URLs all name it, once, canonical', async () => {
    binding.holdAccount(A.toUpperCase());
    expect(binding.heldAccount()).toBe(A);
    await fetch('/api/v1/circles');
    await fetch('/api/v1/circles', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pingolin-Account': B } });
    await fetch(new Request(`${ORIGIN}/api/v1/locations`, { headers: { 'X-Test': '1' } }));
    await fetch(new URL(`${ORIGIN}/api/config`));
    expect(srv.seen.map((x) => x.named)).toEqual([A, A, A, A]);
    // Set, never appended: one value, the held account's, whatever the caller put there.
    const [, init] = srv.fetch.mock.calls[1];
    expect(new Headers(init?.headers).get('X-Pingolin-Account')).toBe(A);
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
    // A Request's own headers are kept beside it.
    const [, init3] = srv.fetch.mock.calls[2];
    expect(new Headers(init3?.headers).get('X-Test')).toBe('1');
  });

  it('nothing is named with no account held (or one that isn\'t a UUID), for another origin, or without the cookie (a request that carries no identity)', async () => {
    await fetch('/api/v1/circles');
    binding.holdAccount('not-a-uuid');
    expect(binding.heldAccount()).toBeNull();
    await fetch('/api/v1/circles');
    binding.holdAccount(A);
    const tileInit = { credentials: 'include' as const };
    await fetch('https://tiles.example/1/2/3.pbf', tileInit);
    const elsewhere = { credentials: 'include' as const };
    await fetch('https://api.elsewhere.example/api/v1/circles', elsewhere);
    const cookieless = { method: 'POST', credentials: 'omit' as const, body: '{}' };
    await fetch('/api/v1/circles', cookieless);
    expect(srv.seen.map((x) => x.named)).toEqual([null, null, null, null, null]);
    // Handed on exactly as given.
    expect(srv.fetch.mock.calls[2][1]).toBe(tileInit);
    expect(srv.fetch.mock.calls[3][1]).toBe(elsewhere);
    expect(srv.fetch.mock.calls[4][1]).toBe(cookieless);
  });

  it('a hidden tab of A whose timer fires after B signed in sends nothing as B: refused by the server, latched, and every tick after it refused here', async () => {
    binding.holdAccount(A);
    const tick = () => fetch('/api/v1/circles/c1/membership', { credentials: 'include' });
    expect((await tick()).ok).toBe(true);
    // B signs in in another tab: the shared cookie is B's now.
    srv.session = B;
    await expect(tick()).rejects.toBeInstanceOf(binding.AccountChangedError);
    expect(wiped).toHaveBeenCalledTimes(1);
    expect(binding.accountChanged()).toBe(true);
    const reached = srv.seen.length;
    for (let i = 0; i < 5; i++) await expect(tick()).rejects.toBeInstanceOf(binding.AccountChangedError);
    // Even with no account held any more (the wipe clears it), nothing goes out bare.
    binding.holdAccount(null);
    await expect(fetch('/api/v1/circles')).rejects.toBeInstanceOf(binding.AccountChangedError);
    expect(srv.seen.length).toBe(reached);
    expect(wiped).toHaveBeenCalledTimes(1);
    expect(srv.seen.filter((x) => x.ranAs === B)).toEqual([]);
  });

  it('a waiting change of A\'s run after B signed in never runs as B: the request names A and is refused before any handler; its retry never leaves the page', async () => {
    binding.holdAccount(A);
    srv.session = B;
    const send = () => fetch('/api/v1/circles/c1/destinations', { method: 'POST', credentials: 'include', body: '{"x":1}' });
    await expect(send()).rejects.toBeInstanceOf(binding.AccountChangedError);
    await expect(send()).rejects.toBeInstanceOf(binding.AccountChangedError);
    expect(srv.seen).toEqual([{ path: '/api/v1/circles/c1/destinations', method: 'POST', named: A, ranAs: null }]);
  });

  it('latched before the wipe runs: a request the wipe sets off never leaves the page (ST-LATCH)', async () => {
    let fromTheWipe: Promise<Response> | null = null;
    wiped.mockImplementation(() => {
      fromTheWipe = fetch('/api/v1/circles/c1/keys', { method: 'POST', body: 'zeroed' });
    });
    binding.holdAccount(A);
    srv.session = B;
    await expect(fetch('/api/v1/circles')).rejects.toBeInstanceOf(binding.AccountChangedError);
    expect(fromTheWipe).not.toBeNull();
    await expect(fromTheWipe!).rejects.toBeInstanceOf(binding.AccountChangedError);
    expect(srv.seen.map((x) => x.path)).toEqual(['/api/v1/circles']);
  });

  it('a 409 of the route\'s own is handed back as it is, and latches nothing', async () => {
    binding.holdAccount(A);
    srv.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ success: false, error_code: 'key_self_key_in_use' }), { status: 409, headers: { 'content-type': 'application/json' } }));
    const res = await fetch('/api/v1/keys/self', { method: 'PUT' });
    expect(res.status).toBe(409);
    expect((await res.json()).error_code).toBe('key_self_key_in_use');
    expect(binding.accountChanged()).toBe(false);
    expect(wiped).not.toHaveBeenCalled();
  });

  it('GET /auth/me naming another account than the one held: latched and refused, its answer never handed on', async () => {
    binding.holdAccount(A);
    srv.session = B;
    await expect(fetch('/api/v1/auth/me', { credentials: 'include' })).rejects.toBeInstanceOf(binding.AccountChangedError);
    expect(wiped).toHaveBeenCalledTimes(1);
  });

  it('GET /auth/me naming the account held, however spelt, is handed on', async () => {
    binding.holdAccount(A);
    srv.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ data: { id: A.toUpperCase().replace(/-/g, '') } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const res = await fetch('/api/v1/auth/me');
    expect((await res.json()).data.id).toBe(A.toUpperCase().replace(/-/g, ''));
    expect(binding.accountChanged()).toBe(false);
  });

  describe('interim, until auth-api reads the header: an auth-api call carrying the account\'s state goes after /auth/me names it', () => {
    it('another account signed in: /auth/me read first, latched, and the call never sent', async () => {
      binding.holdAccount(A);
      srv.session = B;
      for (const [path, method] of [['/api/v1/auth/logout', 'POST'], ['/api/v1/auth/client-key?blob_id=blob-A', 'GET'], ['/api/v1/auth/me', 'PATCH'], ['/api/v1/auth/preferences', 'PUT']] as const) {
        await expect(fetch(path, { method, credentials: 'include' }), path).rejects.toBeInstanceOf(binding.AccountChangedError);
      }
      expect(srv.seen.map((x) => `${x.method} ${x.path}`)).toEqual(['GET /api/v1/auth/me']);
      expect(wiped).toHaveBeenCalledTimes(1);
    });

    it('the same account: sent, named', async () => {
      binding.holdAccount(A);
      expect((await fetch('/api/v1/auth/logout', { method: 'POST' })).ok).toBe(true);
      expect(srv.seen.map((x) => `${x.method} ${x.path} ${x.named}`)).toEqual([`GET /api/v1/auth/me ${A}`, `POST /api/v1/auth/logout ${A}`]);
    });

    it('nobody signed in (the API\'s 401): sent, so a page whose session ended can still sign out', async () => {
      binding.holdAccount(A);
      srv.session = null;
      expect((await fetch('/api/v1/auth/logout', { method: 'POST' })).ok).toBe(true);
      expect(srv.seen.map((x) => x.path)).toEqual(['/api/v1/auth/me', '/api/v1/auth/logout']);
      expect(binding.accountChanged()).toBe(false);
    });

    it('an answer that can\'t tell (a 5xx page, the network): not sent, and nothing latched', async () => {
      binding.holdAccount(A);
      srv.meDown = true;
      await expect(fetch('/api/v1/auth/logout', { method: 'POST' })).rejects.toThrow(TypeError);
      srv.fetch.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
      await expect(fetch('/api/v1/auth/preferences', { method: 'PUT' })).rejects.toThrow(TypeError);
      expect(srv.seen.map((x) => x.path)).toEqual(['/api/v1/auth/me']);
      expect(binding.accountChanged()).toBe(false);
      expect(wiped).not.toHaveBeenCalled();
    });

    it('who is signed in, the session\'s refresh and a verification mail carry nothing of the account\'s: no /auth/me read first', async () => {
      binding.holdAccount(A);
      await fetch('/api/v1/auth/me');
      await fetch('/api/v1/auth/refresh', { method: 'POST' });
      await fetch('/api/v1/auth/resend-verification', { method: 'POST' });
      expect(srv.seen.map((x) => `${x.method} ${x.path}`)).toEqual(['GET /api/v1/auth/me', 'POST /api/v1/auth/refresh', 'POST /api/v1/auth/resend-verification']);
    });

    it('once auth-api reads the header, its 409 latches the same way', async () => {
      binding.holdAccount(A);
      srv.session = B;
      srv.authChecks = true;
      await expect(fetch('/api/v1/auth/refresh', { method: 'POST' })).rejects.toBeInstanceOf(binding.AccountChangedError);
      expect(wiped).toHaveBeenCalledTimes(1);
    });
  });

  it('checkSignedInAccount: same, other (latched), nobody, unknown', async () => {
    expect(await binding.checkSignedInAccount()).toBe('unknown');
    binding.holdAccount(A);
    expect(await binding.checkSignedInAccount()).toBe('same');
    srv.session = null;
    expect(await binding.checkSignedInAccount()).toBe('nobody');
    srv.meDown = true;
    expect(await binding.checkSignedInAccount()).toBe('unknown');
    srv.meDown = false;
    srv.session = B;
    expect(wiped).not.toHaveBeenCalled();
    expect(await binding.checkSignedInAccount()).toBe('other');
    expect(wiped).toHaveBeenCalledTimes(1);
    expect(binding.accountChanged()).toBe(true);
  });
});

/**
 * Pingolin-Language: the language the page shows, on every call this page
 * makes as its account to its own API (auth's through the proxy too), so auth
 * knows the language the account's apps last used and an invitation to someone
 * with no account goes in the inviter's. Never on a call with no account held,
 * without the cookie, to another origin, or carrying an upload;
 * Accept-Language is left to the browser.
 */
describe('every call as the account names the language the page shows', () => {
  let binding: typeof import('./accountBinding');
  let srv: ReturnType<typeof server>;
  let shown: string | null;
  const languageOf = (i: number) => new Headers(srv.fetch.mock.calls[i][1]?.headers).get('Pingolin-Language');

  beforeEach(async () => {
    vi.resetModules();
    srv = server();
    vi.stubGlobal('fetch', srv.fetch);
    binding = await import('./accountBinding');
    shown = 'fr';
    binding.installAccountBinding({
      origin: ORIGIN,
      onChange: () => {},
      fetch: srv.fetch as unknown as typeof fetch,
      language: () => shown,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('on Track and auth alike, set once, following the page', async () => {
    binding.holdAccount(A);
    await fetch('/api/v1/circles');
    // An auth call that carries the account's state asks /auth/me first: that read names it too.
    await fetch('/api/v1/auth/preferences', { method: 'PUT', body: '{"theme":"dark"}', headers: { 'Pingolin-Language': 'xx' } });
    shown = 'pt';
    await fetch(new Request(`${ORIGIN}/api/v1/locations`));
    const sent = srv.fetch.mock.calls.map(([input, init]) => {
      const path = new URL(input instanceof Request ? input.url : String(input), ORIGIN).pathname;
      return `${path} ${new Headers(init?.headers).get('Pingolin-Language')}`;
    });
    expect(sent).toEqual([
      '/api/v1/circles fr',
      '/api/v1/auth/me fr',
      '/api/v1/auth/preferences fr',
      '/api/v1/locations pt',
    ]);
    expect(new Headers(srv.fetch.mock.calls[0][1]?.headers).get('Accept-Language')).toBeNull();
  });

  it('never with no account held, without the cookie, to another origin, or with an upload', async () => {
    await fetch('/api/v1/auth/srp/step1', { method: 'POST', body: '{}' });
    binding.holdAccount(A);
    await fetch('/api/v1/circles', { credentials: 'omit' });
    await fetch('https://tiles.example/1/2/3.pbf', { credentials: 'include' });
    await fetch('/api/v1/upload', { method: 'PUT', body: new Blob(['bytes']) });
    await fetch('/api/v1/upload', { method: 'PUT', body: new Uint8Array([1, 2, 3]), headers: { 'Pingolin-Language': 'fr' } });
    for (let i = 0; i < 5; i++) expect(languageOf(i), `call ${i}`).toBeNull();
  });

  it('only a language auth takes', async () => {
    binding.holdAccount(A);
    shown = 'it';
    await fetch('/api/v1/circles');
    shown = null;
    await fetch('/api/v1/circles');
    expect([languageOf(0), languageOf(1)]).toEqual([null, null]);
  });

  it('the page passes the language it shows (main.tsx)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const main = readCode(join(__dirname, '..', 'main.tsx'));
    expect(main).toContain('language: () => preferencesStore.locale(),');
  });
});
