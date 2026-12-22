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

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import {
  initCrypto, importPrivateKey, prepareCircleCreation, finalizeCircleCreation,
  encryptData, importSessionKey, hasSessionKey, decryptWithSessionKey,
  clearAllKeys, type SessionKeyAnswer,
} from './crypto';

/**
 * The peer session key cache must resolve the prefixed wire id and the bare API
 * id to the same entry.
 *
 * A location row names the key that sealed it in wire format, "s:{uuid}". The
 * session-key API takes and returns the bare uuid (the
 * `session_keys.session_key_id` Postgres column has no prefix). Both fetch
 * paths (MapView.fetchAndCacheSessionKey, locations.fetchSessionKey) therefore
 * strip the prefix to build the URL, hand the row's `key_id` and the answer
 * (whose `session_key_id` is bare) to importSessionKey, and then look the key
 * up again under the row's prefixed `key_id`.
 *
 * With the cache keyed verbatim, that lookup would always miss: the key would
 * be fetched, decrypted and cached and then never found, so every row it sealed
 * would be dropped with no error, and the member would be missing from the map
 * as if they were not sharing.
 *
 * The cache is the one place that reconciles the two forms, so a caller can
 * hold either one. These tests pin all four import/lookup combinations, those
 * no live caller uses included.
 */

const CIRCLE_ID = '33333333-3333-3333-3333-333333333333';
const BARE_ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const WIRE_ID = `s:${BARE_ID}`;

/** Web Storage stands in under vitest's `node` environment; clearAllKeys uses both. */
function memoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
}

function installStorage() {
  const g = globalThis as { localStorage?: Storage; sessionStorage?: Storage };
  g.localStorage = memoryStorage();
  g.sessionStorage = memoryStorage();
}

let sodium: typeof import('libsodium-wrappers-sumo').default;

/**
 * The 32 raw bytes the server would have sealed under the circle key. Exactly
 * 32 bytes so it is a usable XChaCha20-Poly1305 key after import.
 */
const SESSION_KEY_TEXT = 'pingolin-session-key-32-bytes!!!';

/**
 * Seal SESSION_KEY_TEXT under the circle key, in the framing importSessionKey
 * expects (hex nonce + hex ciphertext, no AAD), as the session-key API serves
 * it in `encrypted_session_key` / `key_nonce`.
 */
function sealedSessionKey(): SessionKeyAnswer {
  const e = encryptData(CIRCLE_ID, SESSION_KEY_TEXT);
  return { session_key_id: BARE_ID, encrypted_session_key: e.ciphertext, key_nonce: e.nonce, key_version: 1 };
}

/** Seal a location plaintext under the session key, as a peer's device would. */
function sealUnderSessionKey(plaintext: string): { nonce: string; ciphertext: string } {
  const key = sodium.from_string(SESSION_KEY_TEXT);
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    sodium.from_string(plaintext), null, null, nonce, key,
  );
  return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) };
}

describe('peer session key cache: prefixed wire id vs bare API id', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
  });

  beforeEach(() => {
    // A fresh identity and circle key per test, so no cache entry survives.
    clearAllKeys();
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    const created = prepareCircleCreation();
    finalizeCircleCreation(created.tempCircleId, CIRCLE_ID);
  });

  it('THE LIVE BUG: cached under the bare API id, found under the prefixed wire id', () => {
    const sk = sealedSessionKey();
    // Cached under the bare id asked for, as the API's `session_key_id` names it.
    importSessionKey(CIRCLE_ID, BARE_ID, sk);

    // Exactly what both decrypt paths do: look up under the row's `key_id`.
    expect(hasSessionKey(CIRCLE_ID, WIRE_ID)).toBe(true);
  });

  it('cached under the prefixed wire id, found under the bare API id', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, WIRE_ID, sk);

    expect(hasSessionKey(CIRCLE_ID, BARE_ID)).toBe(true);
  });

  it('cached and looked up under the bare id', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, BARE_ID, sk);

    expect(hasSessionKey(CIRCLE_ID, BARE_ID)).toBe(true);
  });

  it('cached and looked up under the prefixed id', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, WIRE_ID, sk);

    expect(hasSessionKey(CIRCLE_ID, WIRE_ID)).toBe(true);
  });

  it('the two forms are ONE entry, not two: importing under either serves both', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, BARE_ID, sk);

    expect(hasSessionKey(CIRCLE_ID, BARE_ID)).toBe(true);
    expect(hasSessionKey(CIRCLE_ID, WIRE_ID)).toBe(true);
  });

  it('decrypts a row sealed by that key when the row names it in wire format', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, BARE_ID, sk);

    const row = sealUnderSessionKey('{"lat":51.5,"lng":-0.12}');
    expect(decryptWithSessionKey(CIRCLE_ID, WIRE_ID, row)).toBe('{"lat":51.5,"lng":-0.12}');
  });

  it('decrypts the same row when it names the key in bare form', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, WIRE_ID, sk);

    const row = sealUnderSessionKey('{"lat":51.5,"lng":-0.12}');
    expect(decryptWithSessionKey(CIRCLE_ID, BARE_ID, row)).toBe('{"lat":51.5,"lng":-0.12}');
  });

  it('normalising does NOT turn an unknown key into a hit', () => {
    const sk = sealedSessionKey();
    importSessionKey(CIRCLE_ID, BARE_ID, sk);

    const other = '99999999-9999-9999-9999-999999999999';
    expect(hasSessionKey(CIRCLE_ID, other)).toBe(false);
    expect(hasSessionKey(CIRCLE_ID, `s:${other}`)).toBe(false);
    // Only a leading "s:" is stripped: an id that merely contains it is distinct.
    expect(hasSessionKey(CIRCLE_ID, `x:s:${BARE_ID}`)).toBe(false);
  });

  it('an empty cache misses under both forms', () => {
    expect(hasSessionKey(CIRCLE_ID, BARE_ID)).toBe(false);
    expect(hasSessionKey(CIRCLE_ID, WIRE_ID)).toBe(false);
    expect(() => decryptWithSessionKey(CIRCLE_ID, WIRE_ID, sealUnderSessionKey('x')))
      .toThrow(/Session key not found/);
  });
});
