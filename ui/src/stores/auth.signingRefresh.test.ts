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
 * A record of ours refused under the account's current signing key: the
 * account's current key is read again from /auth/me, and this browser's
 * copy of the account page's keys is opened with the wrapping key this page
 * keeps. Its signing key is taken only when it is the current one. This
 * runs by itself; a sign-in is asked for only when the password is needed.
 */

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
const b64 = (sodium: Sodium, bytes: Uint8Array) => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
const hexOf = (bytes: Uint8Array) => Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * The hook below loads the real auth store fresh (vi.resetModules, then import),
 * and its module graph is the app's largest: on a busy machine the import can
 * take longer than vitest's 10 s hook limit, so it gets the time it needs, as
 * auth.premiumTier.test.ts's cases do.
 */
const STORE_MS = 30000;

describe('the signing key read again after a refused record', () => {
  let sodium: Sodium;
  let crypto: typeof import('../lib/crypto');
  let authStore: typeof import('./auth').authStore;
  let wrapping: Uint8Array;
  const seeds = { loaded: new Uint8Array(32).fill(0x0a), current: new Uint8Array(32).fill(0x0c), other: new Uint8Array(32).fill(0x0e) };
  const publicHex = (seed: Uint8Array) => hexOf(sodium.crypto_sign_seed_keypair(seed).publicKey);

  /** This browser's copy on the server, with `seed` sealed under the wrapping key this page keeps; /auth/me with `current`. */
  const serve = (seed: Uint8Array, current: string | null) => {
    const nonce = sodium.randombytes_buf(24);
    const copy = {
      encrypted_private_key: 'x',
      encrypted_private_key_nonce: 'y',
      encrypted_signing_private_key: b64(sodium, sodium.crypto_secretbox_easy(seed, nonce, wrapping)),
      encrypted_signing_private_key_nonce: b64(sodium, nonce),
    };
    const fetchSpy = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/auth/me')) return { ok: true, status: 200, json: async () => ({ data: { id: 'me', signing_public_key: current } }) };
      if (u.includes('/auth/client-key?blob_id=blob-1')) return { ok: true, status: 200, json: async () => ({ data: copy }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch);
    return fetchSpy;
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    await sodiumInit.ready;
    sodium = sodiumInit;
    crypto = await import('../lib/crypto');
    await crypto.initCrypto();
    ({ authStore } = await import('./auth'));
    wrapping = sodium.randombytes_buf(32);
    sessionStorage.setItem('pingolin_keys_client_key', b64(sodium, wrapping));
    sessionStorage.setItem('pingolin_ck_blob', 'blob-1');
    crypto.importSigningPrivateKey(b64(sodium, seeds.loaded));
  }, STORE_MS);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the account\'s current key is /auth/me\'s top-level signing_public_key, in hex; anything else reads as none', async () => {
    const key = sodium.crypto_sign_seed_keypair(seeds.current).publicKey;
    serve(seeds.current, b64(sodium, key));
    expect(await authStore.currentSigningPublicKeyHex()).toBe(hexOf(key));
    serve(seeds.current, 'not a key');
    expect(await authStore.currentSigningPublicKeyHex()).toBeNull();
    serve(seeds.current, null);
    expect(await authStore.currentSigningPublicKeyHex()).toBeNull();
  });

  it('this browser\'s copy, opened with the wrapping key this page keeps, is taken when its key is the current one: no prompt', async () => {
    serve(seeds.current, null);
    expect(await authStore.takeCurrentSigningKey(publicHex(seeds.current).toUpperCase())).toBe(true);
    expect(crypto.getSigningPublicKeyHex()).toBe(publicHex(seeds.current));
    expect(crypto.hasAuthoritativeSigningKey()).toBe(true);
  });

  it('a copy holding any other key is never taken: false (the password then), and the loaded key stays', async () => {
    serve(seeds.other, null);
    expect(await authStore.takeCurrentSigningKey(publicHex(seeds.current))).toBe(false);
    expect(crypto.getSigningPublicKeyHex()).toBe(publicHex(seeds.loaded));
    // A copy that doesn't open with the wrapping key kept: the same.
    wrapping = sodium.randombytes_buf(32);
    serve(seeds.current, null);
    expect(await authStore.takeCurrentSigningKey(publicHex(seeds.current))).toBe(false);
    expect(crypto.getSigningPublicKeyHex()).toBe(publicHex(seeds.loaded));
  });
});
