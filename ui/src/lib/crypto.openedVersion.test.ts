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
  openLocationPayload, decryptDataV2Opened, isCurrentKeyVersion, importSessionKey, getActiveKeyVersion,
  configureRecordGate, refreshKeyViews, locationAadV3, deriveUserPseudonymFromKey, decryptData, encryptDataV2, storeSelfKey,
  SELF_CIRCLE_ID,
  DOMAIN_ROTATION_MEMBER_WRAP, type EncryptedData, type RecordGate,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * Every location reader says which circle-key version opened what it returns,
 * so a key a removed member still holds can't pass its rows off as current.
 * The one test for current is isCurrentKeyVersion: the version this browser
 * seals under, exactly. Real libsodium; the keys are Bob's signed wraps, so
 * the test knows each version's bytes.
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
const newCircleId = () => `eeeeeeee-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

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

/** The rows a member's device writes, each under `key` (a circle-key version). */
const rows = {
  direct: (key: Uint8Array) => seal(key, FIX),
  directV3: (key: Uint8Array) => seal(key, FIX, locationAadV3(deriveUserPseudonymFromKey(key, SENDER))),
  envelope: (key: Uint8Array, v3 = false) => {
    const msgKey = sodium.randombytes_buf(32);
    const wrapped = seal(key, msgKey);
    const body = seal(msgKey, FIX, v3 ? locationAadV3(deriveUserPseudonymFromKey(key, SENDER)) : null);
    return { ...body, wrapped_msg_key: wrapped.ciphertext, wrapped_msg_key_nonce: wrapped.nonce };
  },
};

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

describe('the version that opened a row', () => {
  it('every path reports the version whose key opened the row, v1 and v2 on a browser holding both', () => {
    const { circleId, keys } = circleWith([1, 2]);
    expect(getActiveKeyVersion(circleId)).toBe(2);
    for (const v of [1, 2]) {
      const key = keys.get(v)!;
      expect(openLocationPayload(circleId, rows.direct(key), null), `direct v${v}`).toEqual({ json: FIX, keyVersion: v, senderVerified: false });
      expect(openLocationPayload(circleId, rows.direct(key), SENDER), `direct, bound reader, legacy row v${v}`).toEqual({ json: FIX, keyVersion: v, senderVerified: false });
      expect(openLocationPayload(circleId, rows.directV3(key), SENDER), `direct v3 v${v}`).toEqual({ json: FIX, keyVersion: v, senderVerified: true });
      expect(openLocationPayload(circleId, rows.envelope(key), null), `envelope v${v}`).toEqual({ json: FIX, keyVersion: v, senderVerified: false });
      expect(openLocationPayload(circleId, rows.envelope(key, true), SENDER), `envelope v3 v${v}`).toEqual({ json: FIX, keyVersion: v, senderVerified: true });
      const id = `5e55e55e-0000-4000-8000-00000000000${v}`;
      const session = sessionKeyFor(circleId, key, v, id);
      expect(openLocationPayload(circleId, { ...seal(session, FIX), key_id: `s:${id}` }, null), `session v${v}`).toEqual({ json: FIX, keyVersion: v, senderVerified: false });
      expect(openLocationPayload(circleId, { ...seal(session, FIX, locationAadV3(deriveUserPseudonymFromKey(key, SENDER))), key_id: `s:${id}` }, SENDER), `session v3 v${v}`)
        .toEqual({ json: FIX, keyVersion: v, senderVerified: true });
      // The other reader reads the same row.
      expect(decryptData(circleId, rows.direct(key))).toBe(FIX);
    }
  });

  it('nothing held that opens it: null, and a "s:" row whose key this circle doesn\'t hold opens nothing', () => {
    const { circleId } = circleWith([1]);
    expect(openLocationPayload(circleId, rows.direct(sodium.randombytes_buf(32)), null)).toBeNull();
    expect(openLocationPayload(circleId, { ...seal(sodium.randombytes_buf(32), FIX), key_id: 's:5e55e55e-0000-4000-8000-0000000000ff' }, null)).toBeNull();
  });

  it('a sealed field reports its version too (the live timestamp, a sealed user id)', () => {
    const { circleId, keys } = circleWith([1, 2]);
    expect(decryptDataV2Opened(circleId, seal(keys.get(1)!, '1790000000000'), 'timestamp')).toEqual({ text: '1790000000000', keyVersion: 1 });
    expect(decryptDataV2Opened(circleId, seal(keys.get(2)!, '1790000000001'), 'timestamp')).toEqual({ text: '1790000000001', keyVersion: 2 });
    expect(() => decryptDataV2Opened(circleId, seal(sodium.randombytes_buf(32), 'x'), 'timestamp')).toThrow();
  });

  it('a retired personal key reports ≤ 0, and only the personal key in use is current', () => {
    const before = sodium.randombytes_buf(32);
    const now = sodium.randombytes_buf(32);
    // Copies: the key store erases the bytes it replaces.
    storeSelfKey(new Uint8Array(before));
    storeSelfKey(new Uint8Array(now));
    const old = openLocationPayload(SELF_CIRCLE_ID, rows.direct(before), null);
    const cur = openLocationPayload(SELF_CIRCLE_ID, rows.direct(now), null);
    expect(old?.keyVersion).toBeLessThanOrEqual(0);
    expect(isCurrentKeyVersion(SELF_CIRCLE_ID, old!.keyVersion)).toBe(false);
    expect(cur?.keyVersion).toBe(1);
    expect(isCurrentKeyVersion(SELF_CIRCLE_ID, 1)).toBe(true);
    expect(isCurrentKeyVersion(SELF_CIRCLE_ID.replace(/-/g, ''), 1), 'the personal slot in any spelling').toBe(true);
  });

  it('a field sealed under the personal key opens after that key is replaced, and says it is not the one in use', () => {
    storeSelfKey(new Uint8Array(sodium.randombytes_buf(32)));
    const before = encryptDataV2(SELF_CIRCLE_ID, 'a list', 'privacy_zones');
    storeSelfKey(new Uint8Array(sodium.randombytes_buf(32)));
    const after = encryptDataV2(SELF_CIRCLE_ID, 'a newer list', 'privacy_zones');
    const old = decryptDataV2Opened(SELF_CIRCLE_ID, before, 'privacy_zones');
    const now = decryptDataV2Opened(SELF_CIRCLE_ID, after, 'privacy_zones');
    expect(old.text).toBe('a list');
    expect(isCurrentKeyVersion(SELF_CIRCLE_ID, old.keyVersion)).toBe(false);
    expect(now.text).toBe('a newer list');
    expect(isCurrentKeyVersion(SELF_CIRCLE_ID, now.keyVersion)).toBe(true);
  });

  it('current is the version sealed under, exactly: never one below, never one held ABOVE it (a record that waits or was refused)', () => {
    const { circleId } = circleWith([1, 2, 3]);
    recorded.set(circleId, 2);
    refreshKeyViews([circleId]);
    expect(getActiveKeyVersion(circleId)).toBe(2);
    expect(isCurrentKeyVersion(circleId, 2)).toBe(true);
    expect(isCurrentKeyVersion(circleId, 1), 'retired').toBe(false);
    expect(isCurrentKeyVersion(circleId, 3), 'held above the one sealed under').toBe(false);
    expect(isCurrentKeyVersion(circleId.toUpperCase(), 2), 'any spelling of the circle').toBe(true);
    recorded.set(circleId, null);
    refreshKeyViews([circleId]);
    expect(isCurrentKeyVersion(circleId, 2), 'nothing sealed under: nothing is current').toBe(false);
    expect(isCurrentKeyVersion('not-a-circle', 1)).toBe(false);
  });
});
