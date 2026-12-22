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
import sodiumInit from 'libsodium-wrappers-sumo';

/**
 * This tab's state is its account's: the keys, the key copy's id, the
 * person's own location and the federation guards a tab keeps are used only
 * for the account they were kept for, and only while their public keys are
 * that account's. Another account signing in on this tab (through the portal
 * in another tab, over the shared cookie) gets none of them: all of it goes
 * before anything is read or sent, and the sign-in runs as in a fresh tab.
 * What the browser keeps with no account in it goes at an account change;
 * every request names the account held.
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';
const PAGE = 'https://track.pingolindev.com/';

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

type Sodium = typeof sodiumInit;
interface Keys { sharing: Uint8Array; sharingPublic: Uint8Array; signing: { publicKey: Uint8Array; privateKey: Uint8Array } }

/**
 * The hook below loads the real auth store fresh (vi.resetModules, then import),
 * and its module graph is the app's largest: on a busy machine the import can
 * take longer than vitest's 10 s hook limit, so it gets the time it needs, as
 * auth.premiumTier.test.ts's cases do.
 */
const STORE_MS = 30000;

describe('the tab\'s state is its account\'s', () => {
  let sodium: Sodium;
  let crypto: typeof import('../lib/crypto');
  let authStore: typeof import('./auth').authStore;
  let binding: typeof import('../lib/accountBinding');
  let me: Record<string, unknown> | null;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let page: { href: string; hash: string; pathname: string; search: string; hostname: string; origin: string; reload: ReturnType<typeof vi.fn> };
  const keys: Record<'a' | 'b' | 'other', Keys> = {} as never;

  const b64 = (bytes: Uint8Array) => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
  const hex = (bytes: Uint8Array) => sodium.to_hex(bytes);
  const keysOf = (fill: number): Keys => {
    const sharing = new Uint8Array(32).fill(fill);
    return { sharing, sharingPublic: sodium.crypto_scalarmult_base(sharing), signing: sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(fill + 1)) };
  };
  /** /auth/me for `id`, serving `k`'s public keys. */
  const serveMe = (id: string, k: Keys | null, signing: Uint8Array | null = k?.signing.publicKey ?? null) => {
    me = { id, email: 'x@example.com', ...(k ? { sharing_public_key: b64(k.sharingPublic) } : {}), ...(signing ? { signing_public_key: b64(signing) } : {}) };
  };

  /** What a tab of `account` keeps: its keys (the signing key `source`), the key copy's id, its location, its guards. */
  const keepTabOf = (account: string | null, k: Keys, opts: { source?: 'real' | 'shortcut'; sealedOnly?: boolean; forkGuard?: boolean } = {}) => {
    if (account) sessionStorage.setItem('pingolin_tab_account', account);
    if (!opts.sealedOnly) {
      sessionStorage.setItem('pingolin_session_key', b64(k.sharing));
      const signing = opts.source === 'shortcut' ? sodium.crypto_sign_seed_keypair(k.sharing) : k.signing;
      sessionStorage.setItem('pingolin_session_signing_secret', b64(signing.privateKey));
      sessionStorage.setItem('pingolin_session_signing_public', b64(signing.publicKey));
      sessionStorage.setItem('pingolin_session_signing_source', opts.source ?? 'real');
    }
    const wrap = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    sessionStorage.setItem('pingolin_encrypted_keys', b64(sodium.crypto_secretbox_easy(k.sharing, nonce, wrap)));
    sessionStorage.setItem('pingolin_keys_nonce', b64(nonce));
    sessionStorage.setItem('pingolin_keys_client_key', b64(wrap));
    sessionStorage.setItem('pingolin_ck_blob', 'blob-kept');
    sessionStorage.setItem('pingolin_personal_location', JSON.stringify({ account, lat: 52.37, lng: 4.89, timestamp: '2026-09-29T05:00:00.000Z' }));
    sessionStorage.setItem('e2ee-key-invalidated', '1');
    if (opts.forkGuard) sessionStorage.setItem('e2ee-fork-attempted', '1');
  };

  const TAB_KEYS = [
    'pingolin_session_key', 'pingolin_session_signing_secret', 'pingolin_session_signing_public', 'pingolin_session_signing_source',
    'pingolin_encrypted_keys', 'pingolin_keys_nonce', 'pingolin_keys_client_key', 'pingolin_ck_blob',
  ];
  const forked = () => page.href.includes('/login?redirect=');
  const askedForTheKeptCopy = () => fetchSpy.mock.calls.some(([u]) => String(u).includes('blob-kept'));

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'] });
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    page = { href: PAGE, hash: '', pathname: '/', search: '', hostname: 'track.pingolindev.com', origin: 'https://track.pingolindev.com', reload: vi.fn() };
    vi.stubGlobal('window', { location: page, addEventListener: () => {}, removeEventListener: () => {} });
    fetchSpy = vi.fn(async (url: string) => (String(url).endsWith('/auth/me')
      ? { ok: true, status: 200, json: async () => ({ data: me }) }
      : { ok: false, status: 404, json: async () => ({}) }) as unknown as Response);
    vi.stubGlobal('fetch', fetchSpy);
    await sodiumInit.ready;
    sodium = sodiumInit;
    keys.a = keysOf(0x10);
    keys.b = keysOf(0x20);
    keys.other = keysOf(0x30);
    crypto = await import('../lib/crypto');
    await crypto.initCrypto();
    ({ authStore } = await import('./auth'));
    binding = await import('../lib/accountBinding');
  }, STORE_MS);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('A\'s tab with /auth/me naming B: none of A\'s keys, key copy, location or guards is used or kept, and B federates as in a fresh tab', async () => {
    keepTabOf(A, keys.a, { forkGuard: true });
    serveMe(B, keys.b);
    await authStore.checkAuth();
    expect(authStore.user()?.id).toBe(B);
    expect(crypto.hasUserKeys()).toBe(false);
    for (const k of TAB_KEYS) expect(sessionStorage.getItem(k), k).toBeNull();
    expect(sessionStorage.getItem('pingolin_personal_location')).toBeNull();
    expect(sessionStorage.getItem('e2ee-key-invalidated')).toBeNull();
    expect(askedForTheKeptCopy()).toBe(false);
    // A's fork guard went with the rest: B's federation isn't stopped by it.
    expect(forked()).toBe(true);
    expect(sessionStorage.getItem('pingolin_tab_account')).toBe(B);
    expect(binding.heldAccount()).toBe(B);
  });

  it('the same account: its keys are restored, the real signing key with them, and the rest stays', async () => {
    keepTabOf(A, keys.a, { forkGuard: true });
    serveMe(A.toUpperCase(), keys.a);
    await authStore.checkAuth();
    expect(crypto.getMyPublicKeyHex()).toBe(hex(keys.a.sharingPublic));
    expect(crypto.getSigningPublicKeyHex()).toBe(hex(keys.a.signing.publicKey));
    expect(crypto.hasAuthoritativeSigningKey()).toBe(true);
    expect(forked()).toBe(false);
    expect(sessionStorage.getItem('pingolin_personal_location')).not.toBeNull();
    expect(sessionStorage.getItem('pingolin_ck_blob')).toBe('blob-kept');
    expect(sessionStorage.getItem('pingolin_tab_account')).toBe(A);
    expect(binding.heldAccount()).toBe(A);
  });

  it('state kept with no account (an older build) all goes, even when the keys would be the account\'s', async () => {
    keepTabOf(null, keys.a, { forkGuard: true });
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    for (const k of TAB_KEYS) expect(sessionStorage.getItem(k), k).toBeNull();
    expect(forked()).toBe(true);
    expect(sessionStorage.getItem('pingolin_tab_account')).toBe(A);
  });

  it('any one piece of state kept with no account goes: the decrypted key alone is enough to wipe the tab', async () => {
    sessionStorage.setItem('pingolin_session_key', b64(keys.a.sharing));
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    expect(sessionStorage.getItem('pingolin_session_key')).toBeNull();
    expect(forked()).toBe(true);
  });

  it('a tab account that isn\'t a UUID holds nothing: its state goes', async () => {
    keepTabOf('A', keys.a);
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    expect(sessionStorage.getItem('pingolin_session_key')).toBeNull();
    expect(sessionStorage.getItem('pingolin_tab_account')).toBe(A);
  });

  it('a restored sharing key that isn\'t the account\'s: dropped, and the account\'s fetched; the fork guard is this account\'s and stays', async () => {
    keepTabOf(A, keys.other);
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    for (const k of TAB_KEYS) expect(sessionStorage.getItem(k), k).toBeNull();
    expect(forked()).toBe(true);
    expect(sessionStorage.getItem('pingolin_personal_location')).not.toBeNull();
    // Once this tab has forked, a key that still isn't the account's ends
    // there: the guard stays, no loop.
    page.href = PAGE;
    keepTabOf(A, keys.other, { forkGuard: true });
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    expect(forked()).toBe(false);
    expect(authStore.keysUnavailable()).toBe(true);
  });

  it('a restored real signing key that isn\'t the account\'s: dropped likewise', async () => {
    keepTabOf(A, keys.a);
    serveMe(A, keys.a, keys.other.signing.publicKey);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    expect(crypto.hasSigningKey()).toBe(false);
    expect(forked()).toBe(true);
  });

  it('a shortcut signing key is derived from the sharing key and isn\'t compared; with no signing key served, a real one isn\'t either', async () => {
    keepTabOf(A, keys.a, { source: 'shortcut' });
    serveMe(A, keys.a, keys.other.signing.publicKey);
    await authStore.checkAuth();
    expect(crypto.getMyPublicKeyHex()).toBe(hex(keys.a.sharingPublic));
    expect(crypto.hasAuthoritativeSigningKey()).toBe(false);
    expect(forked()).toBe(false);

    vi.resetModules();
    sessionStorage.clear();
    crypto = await import('../lib/crypto');
    await crypto.initCrypto();
    ({ authStore } = await import('./auth'));
    keepTabOf(A, keys.a);
    serveMe(A, keys.a, null);
    await authStore.checkAuth();
    expect(crypto.getSigningPublicKeyHex()).toBe(hex(keys.a.signing.publicKey));
    expect(forked()).toBe(false);
  }, STORE_MS);

  it('the sealed copy (rung 3) is opened only into the account\'s key', async () => {
    keepTabOf(A, keys.other, { sealedOnly: true });
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
    expect(sessionStorage.getItem('pingolin_encrypted_keys')).toBeNull();
    expect(forked()).toBe(true);

    page.href = PAGE;
    sessionStorage.clear();
    keepTabOf(A, keys.a, { sealedOnly: true });
    await authStore.checkAuth();
    expect(crypto.getMyPublicKeyHex()).toBe(hex(keys.a.sharingPublic));
    expect(forked()).toBe(false);
  });

  it('keys already held in the page when another account signs in: dropped before the ladder', async () => {
    keepTabOf(A, keys.a);
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(true);
    // No keys served to compare with: not the account's either.
    serveMe(A, null);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(false);
  });

  it('what the browser keeps with no account in it goes at an account change, or with none recorded, and stays for the same account', async () => {
    const keep = () => {
      localStorage.setItem('pingolin_hidden_destinations', JSON.stringify(['d1']));
      localStorage.setItem('track_map_position', '{"lat":1}');
      localStorage.setItem('pingolin_pending_display_name', 'Ann');
      localStorage.setItem('location-polling-enabled', 'false');
      localStorage.setItem('location-polling-interval', '60');
    };
    const left = () => [
      JSON.parse(localStorage.getItem('pingolin_hidden_destinations') ?? '[]').length,
      localStorage.getItem('track_map_position'),
      localStorage.getItem('pingolin_pending_display_name'),
      localStorage.getItem('location-polling-enabled'),
      localStorage.getItem('location-polling-interval'),
    ];
    // None recorded (the first sign-in on this build): whose they are can't be told.
    keep();
    serveMe(A, null);
    await authStore.checkAuth();
    expect(left()).toEqual([0, null, null, null, null]);
    expect(localStorage.getItem('pingolin.last_account')).toBe(A);
    // The same account again: kept.
    keep();
    await authStore.checkAuth();
    expect(left()).toEqual([1, '{"lat":1}', 'Ann', 'false', '60']);
    // Another account: gone, and it is the last one now.
    serveMe(B, null);
    await authStore.checkAuth();
    expect(left()).toEqual([0, null, null, null, null]);
    expect(localStorage.getItem('pingolin.last_account')).toBe(B);
  });

  it('clearLocalState takes the key copy\'s id and the tab\'s account with the keys, and nothing is named any more', async () => {
    keepTabOf(A, keys.a);
    serveMe(A, keys.a);
    await authStore.checkAuth();
    authStore.clearLocalState();
    expect(sessionStorage.getItem('pingolin_ck_blob')).toBeNull();
    expect(sessionStorage.getItem('pingolin_tab_account')).toBeNull();
    for (const k of TAB_KEYS) expect(sessionStorage.getItem(k), k).toBeNull();
    expect(binding.heldAccount()).toBeNull();
  });

  it('another account found signed in on the running page: the tab\'s state and every key go, and the page loads again', async () => {
    keepTabOf(A, keys.a, { forkGuard: true });
    serveMe(A, keys.a);
    await authStore.checkAuth();
    expect(crypto.hasUserKeys()).toBe(true);
    authStore.reloadAsSignedInAccount();
    expect(crypto.hasUserKeys()).toBe(false);
    expect(crypto.hasSigningKey()).toBe(false);
    for (const k of [...TAB_KEYS, 'pingolin_personal_location', 'e2ee-fork-attempted', 'e2ee-key-invalidated', 'pingolin_tab_account']) {
      expect(sessionStorage.getItem(k), k).toBeNull();
    }
    expect(authStore.user()).toBeNull();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('the portal is asked for this account\'s key, and to drop this account\'s key, by name: its canonical /auth/me id', async () => {
    const posted: Array<[{ type: string; account?: string }, string]> = [];
    const onMessage: Array<(e: MessageEvent) => void> = [];
    type FakeFrame = { loads: Array<() => void>; parentNode: unknown; style: object; src: string; setAttribute(): void; addEventListener(t: string, fn: () => void): void; contentWindow: { postMessage(m: { type: string }, o: string): void } };
    const body = {
      appendChild: (el: FakeFrame) => { el.parentNode = body; for (const fn of el.loads) fn(); },
      removeChild: (el: FakeFrame) => { el.parentNode = null; },
    };
    vi.stubGlobal('document', {
      body,
      createElement: (): FakeFrame => {
        const frame: FakeFrame = {
          loads: [], parentNode: null, style: {}, src: '',
          setAttribute: () => {},
          addEventListener: (t, fn) => { if (t === 'load') frame.loads.push(fn); },
          contentWindow: { postMessage: (m, o) => { posted.push([m, o]); } },
        };
        return frame;
      },
    });
    vi.stubGlobal('window', {
      location: page,
      addEventListener: (t: string, fn: (e: MessageEvent) => void) => { if (t === 'message') onMessage.push(fn); },
      removeEventListener: (t: string, fn: (e: MessageEvent) => void) => { const i = onMessage.indexOf(fn); if (i >= 0) onMessage.splice(i, 1); },
    });
    const answer = async (type: string) => {
      for (let i = 0; i < 200 && !posted.some(([m]) => m.type === type); i++) await new Promise((r) => setImmediate(r));
      const [, origin] = posted.find(([m]) => m.type === type)!;
      const reply = type === 'pingolin-ck-request' ? { type: 'pingolin-ck', ck: null } : { type: 'pingolin-ck-invalidated' };
      for (const fn of [...onMessage]) fn({ origin, data: reply } as MessageEvent);
    };
    serveMe(A.toUpperCase(), keys.a);
    const signingIn = authStore.checkAuth();
    await answer('pingolin-ck-request');
    await signingIn;
    expect(posted.find(([m]) => m.type === 'pingolin-ck-request')?.[0]).toEqual({ type: 'pingolin-ck-request', account: A });
    const unlocking = authStore.unlockSigningAtAccountPage();
    await answer('pingolin-ck-invalidate');
    await unlocking;
    expect(posted.find(([m]) => m.type === 'pingolin-ck-invalidate')?.[0]).toEqual({ type: 'pingolin-ck-invalidate', account: A });
  });

  it('a sign-out from a page of A while B is signed in signs nobody out and marks nothing', async () => {
    keepTabOf(A, keys.a);
    serveMe(A, keys.a);
    await authStore.checkAuth();
    serveMe(B, keys.b);
    fetchSpy.mockClear();
    await authStore.logout();
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(['/api/v1/auth/me']);
    expect(localStorage.getItem(`pingolin.signed_out_here.${A}`)).toBeNull();
    expect(page.href).toBe(PAGE);
    expect(binding.accountChanged()).toBe(true);
  });
});
