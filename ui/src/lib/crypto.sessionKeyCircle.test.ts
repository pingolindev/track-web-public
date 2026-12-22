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

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, getMyPublicKeyHex,
  getSigningPublicKeyHex, storeCircleKey, pinMemberKeys, loadPinnedKeysFromStorage, signWrap,
  openLocationPayload, importSessionKey, hasSessionKey, decryptWithSessionKey,
  configureRecordGate, storeSelfKey, SELF_CIRCLE_ID,
  DOMAIN_ROTATION_MEMBER_WRAP, type EncryptedData, type RecordGate,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * A peer session key is bound to the circle whose key opened it, held under
 * the id the row named, opened only at the version the server names, and only
 * upgraded. So a co-member's session key never opens a personal row ("Your
 * Location"), one circle's import never evicts another's, and a key squatted
 * under an old version never keeps the current one out. Real libsodium.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SENDER = '33333333-3333-4333-8333-333333333333';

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

let sodium: typeof import('libsodium-wrappers-sumo').default;
let mySeed: string;
let bobSeed: string;
let bobSigningHex: string;
let counter = 0;
const newCircleId = () => `ffffffff-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

/** The records' answer per circle; legacy unless a test says otherwise. */
const recorded = new Map<string, number | null>();
const gate: RecordGate = {
  sealing: (id) => (recorded.has(id) ? { kind: 'recorded', version: recorded.get(id)! } : { kind: 'legacy' }),
  contradicts: () => false,
  keyArrived: () => {},
  linkRule: () => ({ rule: 'legacy' }),
  forget: () => {},
  keptReadable: () => true,
  clear: () => {},
};

const hex = (b: Uint8Array) => sodium.to_hex(b);

function seal(key: Uint8Array, plaintext: Uint8Array | string, aad: Uint8Array | null = null): EncryptedData {
  const nonce = sodium.randombytes_buf(24);
  const bytes = typeof plaintext === 'string' ? sodium.from_string(plaintext) : plaintext;
  return { nonce: hex(nonce), ciphertext: hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes, aad, null, nonce, key)) };
}

/** A wrap of `key` at `version` to me, signed by Bob (pinned in the circle), stored. */
function storeFromBob(circleId: string, key: Uint8Array, version: number) {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const wrap = seal(wrapping, key);
  importSigningPrivateKey(bobSeed);
  let sig: string;
  try {
    sig = signWrap({
      domain: DOMAIN_ROTATION_MEMBER_WRAP, senderUserId: BOB, recipientUserId: ME, circleId, placeId: '',
      keyVersion: version, ephemeralPubkeyHex: hex(eph.publicKey), wrapNonceHex: wrap.nonce, wrapCiphertextHex: wrap.ciphertext,
    });
  } finally {
    importSigningPrivateKey(mySeed);
  }
  storeCircleKey(circleId, wrap, hex(eph.publicKey), { senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: version });
}

/** A circle where Bob is pinned and `versions` are held (their keys returned). */
function circleWith(versions: number[]): { circleId: string; keys: Map<number, Uint8Array> } {
  const circleId = newCircleId();
  pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
  const keys = new Map<number, Uint8Array>();
  for (const v of versions) {
    const k = sodium.randombytes_buf(32);
    keys.set(v, k);
    storeFromBob(circleId, k, v);
  }
  return { circleId, keys };
}

const FIX = '{"lat":51.5,"lng":-0.12,"timestamp":1790000000000}';

/** A session key opened under `key` at `version`, imported for `circleId` under `id`; the key's bytes. */
function sessionKeyFor(circleId: string, key: Uint8Array, version: number, id: string): Uint8Array {
  const session = sodium.randombytes_buf(32);
  const sealed = seal(key, session);
  importSessionKey(circleId, `s:${id}`, { session_key_id: id, encrypted_session_key: sealed.ciphertext, key_nonce: sealed.nonce, key_version: version });
  return session;
}

beforeAll(async () => {
  const g = globalThis as { localStorage?: Storage; sessionStorage?: Storage };
  g.localStorage = memoryStorage();
  g.sessionStorage = memoryStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
  importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
  mySeed = generateSigningKeypair().secretSeedBase64;
  bobSeed = generateSigningKeypair().secretSeedBase64;
  importSigningPrivateKey(bobSeed);
  bobSigningHex = getSigningPublicKeyHex();
  importSigningPrivateKey(mySeed);
  loadPinnedKeysFromStorage(ME);
  configureRecordGate(gate);
});

beforeEach(() => recorded.clear());

afterAll(() => configureRecordGate(null));

/** An answer to GET /session-keys/{id}: `session` sealed under `key`, naming `version` and `answeredId`. */
function answerOf(session: Uint8Array, key: Uint8Array, version: number, answeredId: string) {
  const sealed = seal(key, session);
  return { session_key_id: answeredId, encrypted_session_key: sealed.ciphertext, key_nonce: sealed.nonce, key_version: version };
}

const sid = (n: number) => `5e55e55e-1111-4000-8000-${String(n).padStart(12, '0')}`;
const rowUnder = (session: Uint8Array, id: string) => ({ ...seal(session, FIX), key_id: `s:${id}` });

describe('a session key is bound to its circle', () => {
  it('a key imported for circle B under X opens B\'s "s:X" rows only: never circle A\'s, never the personal slot\'s', () => {
    const a = circleWith([1]);
    const b = circleWith([1]);
    const X = sid(1);
    const session = sessionKeyFor(b.circleId, b.keys.get(1)!, 1, X);
    expect(hasSessionKey(b.circleId, `s:${X}`)).toBe(true);
    expect(hasSessionKey(b.circleId, X), 'the bare id is the same entry').toBe(true);
    expect(hasSessionKey(b.circleId.toUpperCase(), X), 'the circle in any spelling').toBe(true);
    expect(hasSessionKey(a.circleId, X)).toBe(false);
    expect(hasSessionKey(SELF_CIRCLE_ID, X)).toBe(false);
    expect(openLocationPayload(b.circleId, rowUnder(session, X), null)?.json).toBe(FIX);
    expect(openLocationPayload(a.circleId, rowUnder(session, X), null)).toBeNull();
    expect(openLocationPayload(SELF_CIRCLE_ID, rowUnder(session, X), null), 'a copied co-member row is never "Your Location"').toBeNull();
    expect(() => decryptWithSessionKey(SELF_CIRCLE_ID, `s:${X}`, seal(session, FIX))).toThrow(/Session key not found/);
  });

  it('the same id in two circles is two keys, and neither evicts the other', () => {
    const a = circleWith([1]);
    const b = circleWith([1]);
    const X = sid(2);
    const inA = sessionKeyFor(a.circleId, a.keys.get(1)!, 1, X);
    const inB = sessionKeyFor(b.circleId, b.keys.get(1)!, 1, X);
    expect(openLocationPayload(a.circleId, rowUnder(inA, X), null)?.json).toBe(FIX);
    expect(openLocationPayload(b.circleId, rowUnder(inB, X), null)?.json).toBe(FIX);
    expect(openLocationPayload(a.circleId, rowUnder(inB, X), null)).toBeNull();
  });

  it('an answer for another session key than the row named is refused', () => {
    const b = circleWith([1]);
    const X = sid(3);
    const Y = sid(4);
    const session = sodium.randombytes_buf(32);
    expect(() => importSessionKey(b.circleId, `s:${X}`, answerOf(session, b.keys.get(1)!, 1, Y))).toThrow(/another session key/);
    expect(hasSessionKey(b.circleId, X)).toBe(false);
    expect(hasSessionKey(b.circleId, Y)).toBe(false);
    // The answer may name it bare or in wire form: the same key.
    importSessionKey(b.circleId, `s:${X}`, answerOf(session, b.keys.get(1)!, 1, `s:${X}`));
    expect(hasSessionKey(b.circleId, X)).toBe(true);
  });

  it('it opens only with the key held at the version the answer names: no other version is tried', () => {
    const b = circleWith([1, 2]);
    const X = sid(5);
    const session = sodium.randombytes_buf(32);
    expect(() => importSessionKey(b.circleId, X, answerOf(session, b.keys.get(1)!, 2, X)), 'sealed under v1, named v2').toThrow(/Failed to decrypt/);
    expect(() => importSessionKey(b.circleId, X, answerOf(session, b.keys.get(1)!, 3, X)), 'a version not held').toThrow(/no key held/);
    expect(hasSessionKey(b.circleId, X)).toBe(false);
    importSessionKey(b.circleId, X, answerOf(session, b.keys.get(1)!, 1, X));
    expect(openLocationPayload(b.circleId, rowUnder(session, X), null)?.keyVersion, 'counted at the version it opened under').toBe(1);
  });

  it('upgrade-only: a key squatted at v1 gives way to the real one at v2; different bytes at v1 or v2 after that are refused; the same bytes change nothing', () => {
    const b = circleWith([1, 2]);
    const X = sid(6);
    const forged = sodium.randombytes_buf(32);
    const real = sodium.randombytes_buf(32);
    importSessionKey(b.circleId, X, answerOf(forged, b.keys.get(1)!, 1, X));
    importSessionKey(b.circleId, X, answerOf(real, b.keys.get(2)!, 2, X));
    expect(openLocationPayload(b.circleId, rowUnder(real, X), null)).toEqual({ json: FIX, keyVersion: 2, senderVerified: false });
    expect(openLocationPayload(b.circleId, rowUnder(forged, X), null), 'the squatted key is gone').toBeNull();
    expect(() => importSessionKey(b.circleId, X, answerOf(sodium.randombytes_buf(32), b.keys.get(1)!, 1, X)), 'other bytes, a lower version').toThrow(/another key is held/);
    expect(() => importSessionKey(b.circleId, X, answerOf(sodium.randombytes_buf(32), b.keys.get(2)!, 2, X)), 'other bytes, the same version').toThrow(/another key is held/);
    importSessionKey(b.circleId, X, answerOf(real, b.keys.get(2)!, 2, X));
    expect(openLocationPayload(b.circleId, rowUnder(real, X), null)?.keyVersion).toBe(2);
  });

  it('the personal slot is ONE namespace in every spelling, and a personal key never opens a circle\'s row', () => {
    const personal = sodium.randombytes_buf(32);
    storeSelfKey(new Uint8Array(personal));
    const X = sid(7);
    const session = sessionKeyFor(SELF_CIRCLE_ID, personal, 1, X);
    for (const spelling of [SELF_CIRCLE_ID, SELF_CIRCLE_ID.replace(/-/g, ''), `{${SELF_CIRCLE_ID}}`, `urn:uuid:${SELF_CIRCLE_ID}`]) {
      expect(hasSessionKey(spelling, X), spelling).toBe(true);
    }
    expect(openLocationPayload(SELF_CIRCLE_ID, rowUnder(session, X), null)?.json).toBe(FIX);
    const c = circleWith([1]);
    expect(hasSessionKey(c.circleId, X)).toBe(false);
    expect(openLocationPayload(c.circleId, rowUnder(session, X), null)).toBeNull();
  });

  it('a circle id that is no UUID names no namespace', () => {
    const b = circleWith([1]);
    const X = sid(8);
    expect(() => importSessionKey('circle-1', X, answerOf(sodium.randombytes_buf(32), b.keys.get(1)!, 1, X))).toThrow(/names no circle/);
    expect(hasSessionKey('circle-1', X)).toBe(false);
  });
});
