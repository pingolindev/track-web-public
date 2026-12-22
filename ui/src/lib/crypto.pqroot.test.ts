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

// Track web takes the account's post-quantum root from the client-key blob,
// keeps it for a reload with the other keys, wipes it with them, and drops a
// root whose X-Wing key is not the one /auth/me says is published.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import { deriveXWingSeed, xwingPublicKey } from './pqSeal';

let sodium: typeof _sodium;
beforeAll(async () => {
  await _sodium.ready;
  sodium = _sodium;
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  } as Storage;
}

const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
const kemOf = (root: Uint8Array) => b64(xwingPublicKey(sodium, deriveXWingSeed(root)));

let crypto: typeof import('./crypto');
let session: Storage;

beforeEach(async () => {
  session = memoryStorage();
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('localStorage', memoryStorage());
  vi.resetModules();
  crypto = await import('./crypto');
  await crypto.initCrypto();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A root sealed under a fresh client key, as the account site writes it. */
function sealedRoot(root = sodium.randombytes_buf(32)) {
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  return {
    root,
    ck: b64(clientKey),
    enc: b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)),
    nonce: b64(nonce),
  };
}

describe('the post-quantum root in Track web', () => {
  it('is taken from the client-key blob, and refused when it does not open to 32 bytes', () => {
    const s = sealedRoot();
    expect(crypto.installPqRoot(s.ck, s.enc, s.nonce)).toBe(true);
    expect(crypto.hasPqRoot()).toBe(true);

    crypto.clearAllKeys();
    const wrongKey = sealedRoot();
    expect(crypto.installPqRoot(wrongKey.ck, s.enc, s.nonce)).toBe(false);
    const short = sealedRoot(sodium.randombytes_buf(31));
    expect(crypto.installPqRoot(short.ck, short.enc, short.nonce)).toBe(false);
    expect(crypto.installPqRoot(s.ck, null, s.nonce)).toBe(false);
    expect(crypto.hasPqRoot()).toBe(false);
  });

  it('is kept when its X-Wing key is the published one (or none is), dropped otherwise', () => {
    const s = sealedRoot();
    crypto.installPqRoot(s.ck, s.enc, s.nonce);
    expect(crypto.keepPqRootIfTheAccounts(null)).toBe(true);
    expect(crypto.keepPqRootIfTheAccounts(kemOf(s.root))).toBe(true);
    expect(crypto.hasPqRoot()).toBe(true);
    expect(crypto.keepPqRootIfTheAccounts(kemOf(sodium.randombytes_buf(32)))).toBe(false);
    expect(crypto.hasPqRoot()).toBe(false);
  });

  it('survives a reload with the keys and goes with them', async () => {
    const keypair = sodium.crypto_box_keypair();
    crypto.importPrivateKey(b64(keypair.privateKey));
    const s = sealedRoot();
    crypto.installPqRoot(s.ck, s.enc, s.nonce);
    crypto.persistToSessionStorage();
    expect(session.getItem('pingolin_session_pq_root')).toBe(b64(s.root));

    vi.resetModules();
    crypto = await import('./crypto');
    await crypto.initCrypto();
    expect(await crypto.restoreFromSessionStorage()).toBe(true);
    expect(crypto.hasPqRoot()).toBe(true);
    expect(crypto.keepPqRootIfTheAccounts(kemOf(s.root))).toBe(true);

    crypto.clearAllKeys();
    crypto.clearSessionStorage();
    expect(crypto.hasPqRoot()).toBe(false);
    expect(session.getItem('pingolin_session_pq_root')).toBeNull();
  });
});
