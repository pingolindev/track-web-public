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

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import sodiumInit from 'libsodium-wrappers-sumo';

/**
 * The end of a session that keeps the page (sign-out, a lost session, an
 * account switch) forgets the identities this page recovered from before a
 * reset. Kept, the previous account's recovered keys would stay in memory,
 * and the next account in the same page would be handed the previous
 * account's cached answer instead of loading its own.
 */

let sodium: typeof import('libsodium-wrappers-sumo').default;

beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
});

const b64 = (k: Uint8Array) => sodium.to_base64(k, sodium.base64_variants.ORIGINAL);

/** Seal a recovered key the way the account portal's sealForApps does. */
function sealForApps(recoveredPriv: Uint8Array, currentPriv: Uint8Array) {
  const wrap = sodium.crypto_generichash(32, currentPriv, sodium.from_string('pingolin.previous-identity'));
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  return { nonce: b64(nonce), ciphertext: b64(sodium.crypto_secretbox_easy(recoveredPriv, nonce, wrap)) };
}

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

describe('the end of a session forgets what this page recovered', () => {
  let crypto: typeof import('../lib/crypto');
  let identities: typeof import('../lib/previousIdentities');
  let authStore: typeof import('./auth').authStore;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    crypto = await import('../lib/crypto');
    identities = await import('../lib/previousIdentities');
    ({ authStore } = await import('./auth'));
    await crypto.initCrypto();
  }, STORE_MS);

  afterEach(() => vi.unstubAllGlobals());

  /** An account signs in; the server answers with one identity it restored. */
  const signIn = () => {
    const current = sodium.crypto_box_keypair();
    const restored = sodium.crypto_box_keypair();
    crypto.importPrivateKey(b64(current.privateKey));
    const rows = [{ key_version: 3, app_sealed_private_key: sealForApps(restored.privateKey, current.privateKey) }];
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ data: { identities: rows } }) }) as unknown as Response);
    vi.stubGlobal('fetch', fetch);
    return { restored, fetch };
  };

  it('signing out wipes the recovered keys', async () => {
    const { restored } = signIn();
    await identities.ensurePreviousIdentities('');
    const held = crypto.getPreviousPrivateKeys()[0];
    expect(held).toEqual(restored.privateKey);

    authStore.clearLocalState();
    expect(crypto.getPreviousPrivateKeys()).toEqual([]);
    expect(held.every((b) => b === 0)).toBe(true);
  });

  it('the next account in the same page loads its own, not the previous answer', async () => {
    signIn();
    await identities.ensurePreviousIdentities('');
    authStore.clearLocalState();

    const next = signIn();
    await identities.ensurePreviousIdentities('');
    expect(next.fetch).toHaveBeenCalledTimes(1);
    expect(crypto.getPreviousPrivateKeys()).toEqual([next.restored.privateKey]);
  });
});
