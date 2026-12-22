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

// An X-Wing seal of the circle key beside the classical wrap must hold the same
// key, under the signer the classical wrap verified under. The same key is
// stored; another key, validly signed, is a tampered row and refused; a seal
// whose signature fails, or a tab without the root, sets the seal aside and
// keeps the classical wrap.

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, getMyPublicKeyHex, storeCircleKey,
  hasCircleKeyInUse, pinMemberKeys, signWrap, installPqRoot, clearAllKeys, CircleKeyRefusedError,
  loadPinnedKeysFromStorage,
  DOMAIN_ROTATION_MEMBER_WRAP, type EncryptedData,
} from './crypto';
import {
  circleKeyWrapAad, deriveXWingSeed, sealToXWing, xwingPublicKey, xwingWrapSignatureDigest,
  CIRCLE_KEY_WRAP_XWING_CONTEXT, DOMAIN_ROTATION_MEMBER_WRAP_XWING,
} from './pqSeal';

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';

function installStorage() {
  const make = (): Storage => {
    const m = new Map<string, string>();
    return {
      get length() { return m.size; },
      clear: () => m.clear(),
      getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
      key: (i: number) => Array.from(m.keys())[i] ?? null,
      removeItem: (k: string) => { m.delete(k); },
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
    };
  };
  (globalThis as { localStorage?: Storage }).localStorage = make();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = make();
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
let mySeed: string;
let bob: { seed: string; publicHex: string; secret: Uint8Array };
let counter = 0;

const uuidBytes = (id: string) => Uint8Array.from(Buffer.from(id.replace(/-/g, ''), 'hex'));
const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

beforeEach(() => {
  installStorage();
  clearAllKeys();
  // Pins are kept per account: this tab's is ME's, as storeCircleKey reads them.
  loadPinnedKeysFromStorage(ME);
  importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
  mySeed = b64(sodium.randombytes_buf(32));
  importSigningPrivateKey(mySeed);
  const bobPair = sodium.crypto_sign_seed_keypair(sodium.randombytes_buf(32));
  bob = { seed: b64(bobPair.privateKey.subarray(0, 32)), publicHex: sodium.to_hex(bobPair.publicKey), secret: bobPair.privateKey };
});

/** Gives this tab a root, as the client-key blob would; returns it. */
function holdRoot(): Uint8Array {
  const root = sodium.randombytes_buf(32);
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
  return root;
}

/** A circle where Bob is pinned, and Bob's classical wrap of `key` (v1) to me, signed. */
function classicalFromBob(key: Uint8Array) {
  counter++;
  const circleId = `aaaaaaaa-0000-0000-0000-${String(counter).padStart(12, '0')}`;
  pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bob.publicHex);
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  const encryptedKey: EncryptedData = { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) };
  importSigningPrivateKey(bob.seed);
  let sig: string;
  try {
    sig = signWrap({
      domain: DOMAIN_ROTATION_MEMBER_WRAP, senderUserId: BOB, recipientUserId: ME, circleId, placeId: '',
      keyVersion: 1, ephemeralPubkeyHex: sodium.to_hex(eph.publicKey), wrapNonceHex: encryptedKey.nonce,
      wrapCiphertextHex: encryptedKey.ciphertext,
    });
  } finally {
    importSigningPrivateKey(mySeed);
  }
  return { circleId, encryptedKey, eph: sodium.to_hex(eph.publicKey), sig };
}

/** Bob's seal of `key` to the X-Wing key of `root`, signed (or with a spoiled signature). */
function sealFromBob(root: Uint8Array, circleId: string, key: Uint8Array, spoil = false) {
  const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
  const seal = sealToXWing(sodium, kem, key, CIRCLE_KEY_WRAP_XWING_CONTEXT, circleKeyWrapAad(uuidBytes(circleId), 1, uuidBytes(ME)));
  const digest = xwingWrapSignatureDigest(DOMAIN_ROTATION_MEMBER_WRAP_XWING, uuidBytes(BOB), uuidBytes(ME), uuidBytes(circleId), null, 1, seal, kem);
  const signature = sodium.crypto_sign_detached(digest, bob.secret);
  if (spoil) signature[0] ^= 1;
  return { pqWrapHex: sodium.to_hex(seal), pqWrapSignatureHex: sodium.to_hex(signature) };
}

function store(w: ReturnType<typeof classicalFromBob>, seal: ReturnType<typeof sealFromBob>) {
  return storeCircleKey(w.circleId, w.encryptedKey, w.eph, {
    senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: w.sig, keyVersion: 1, ...seal,
  });
}

describe('an X-Wing seal beside the classical wrap', () => {
  it('holding the same key under the same signer is stored', () => {
    const root = holdRoot();
    const key = sodium.randombytes_buf(32);
    const w = classicalFromBob(key);
    expect(store(w, sealFromBob(root, w.circleId, key))).toBe('stored');
    expect(hasCircleKeyInUse(w.circleId)).toBe(true);
  });

  it('holding another key, validly signed, is a tampered row and refused', () => {
    const root = holdRoot();
    const w = classicalFromBob(sodium.randombytes_buf(32));
    expect(() => store(w, sealFromBob(root, w.circleId, sodium.randombytes_buf(32)))).toThrow(CircleKeyRefusedError);
    expect(hasCircleKeyInUse(w.circleId)).toBe(false);
  });

  it('whose signature fails is set aside: the classical wrap stands', () => {
    const root = holdRoot();
    const key = sodium.randombytes_buf(32);
    const w = classicalFromBob(key);
    expect(store(w, sealFromBob(root, w.circleId, sodium.randombytes_buf(32), true))).toBe('stored');
    expect(hasCircleKeyInUse(w.circleId)).toBe(true);
  });

  it('without the root is set aside too', () => {
    const key = sodium.randombytes_buf(32);
    const w = classicalFromBob(key);
    expect(store(w, sealFromBob(sodium.randombytes_buf(32), w.circleId, sodium.randombytes_buf(32)))).toBe('stored');
    expect(hasCircleKeyInUse(w.circleId)).toBe(true);
  });
});
