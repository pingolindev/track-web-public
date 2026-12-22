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

// sealCircleKeyForMember seals the key held under a rotation's temp id to a member's X-Wing
// key, only once the member's account statement over that key verifies under the signing key
// this browser confirmed for them, and signs the seal under the classical domain with `.xwing`.
// Checked here with the recipient's own keys: the seal holds the very key the classical wrap
// holds.

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, prepareCircleCreation, wrapCircleKeyForMember,
  sealCircleKeyForMember, installPqRoot, clearAllKeys, getSigningPublicKeyHex, hasAuthoritativeSigningKey,
  prepareSelfKey, commitSelfKey, discardSelfKey, sealHeldPersonalCopy, storeCircleKey, CircleKeyRefusedError,
  DOMAIN_ROTATION_MEMBER_WRAP, SELF_CIRCLE_ID, ensureMlDsa,
} from './crypto';
import {
  accountKemKeyStatement, circleKeyWrapAad, deriveXWingSeed, openFromXWing, sealToXWing, xwingPublicKey,
  xwingWrapSignatureDigest, CIRCLE_KEY_WRAP_XWING_CONTEXT, DOMAIN_CIRCLE_MEMBER_WRAP_XWING,
  DOMAIN_ROTATION_MEMBER_WRAP_XWING, PERSONAL_KEY_COPY_XWING_CONTEXT,
} from './pqSeal';
import { deriveMlDsaSeed, mlDsaSign } from './pqSign';

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CIRCLE = 'aaaaaaaa-0000-4000-8000-000000000001';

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
const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
const uuidBytes = (id: string) => Uint8Array.from(Buffer.from(id.replace(/-/g, ''), 'hex'));

beforeAll(async () => {
  installStorage();
  await initCrypto();
  // An own-copy seal is made only as a pair, so the ML-DSA code is loaded as every writer loads
  // it; crypto.ownSealPair.test.ts covers its absence.
  await ensureMlDsa();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

let ownSigningKey: { publicKey: Uint8Array; privateKey: Uint8Array };

beforeEach(() => {
  installStorage();
  clearAllKeys();
  importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
  const seed = sodium.randombytes_buf(32);
  ownSigningKey = sodium.crypto_sign_seed_keypair(seed);
  importSigningPrivateKey(b64(seed));
});

/** Bob: his sharing and signing keys, his root's X-Wing key and his statement over it. */
function bob(signStatementWith?: { privateKey: Uint8Array }) {
  const sharing = sodium.crypto_box_keypair();
  const signing = sodium.crypto_sign_keypair();
  const root = sodium.randombytes_buf(32);
  const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
  const statement = sodium.crypto_sign_detached(
    accountKemKeyStatement(BOB, sharing.publicKey, kem), (signStatementWith ?? signing).privateKey,
  );
  return { sharing, signing, root, kem, statement };
}

function openClassical(wrap: ReturnType<typeof wrapCircleKeyForMember>, privateKey: Uint8Array): Uint8Array {
  const shared = sodium.crypto_scalarmult(privateKey, sodium.from_hex(wrap.ephemeralPublicKey));
  const key = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null, sodium.from_hex(wrap.encryptedCircleKey.ciphertext), null, sodium.from_hex(wrap.encryptedCircleKey.nonce), key,
  );
}

function sealFor(tempId: string, b: ReturnType<typeof bob>, over: Partial<Parameters<typeof sealCircleKeyForMember>[0]> = {}) {
  return sealCircleKeyForMember({
    heldUnder: tempId, circleId: CIRCLE, senderUserId: ME, recipientUserId: BOB, keyVersion: 2,
    domain: DOMAIN_ROTATION_MEMBER_WRAP, self: false,
    recipientSharingHex: sodium.to_hex(b.sharing.publicKey), recipientSigningHex: sodium.to_hex(b.signing.publicKey),
    recipientKemHex: sodium.to_hex(b.kem), kemStatementSignatureHex: sodium.to_hex(b.statement),
    ...over,
  });
}

describe('sealing a circle key to a member', () => {
  it('holds the key the classical wrap holds, signed under the rotation domain with .xwing', () => {
    expect(hasAuthoritativeSigningKey()).toBe(true);
    const b = bob();
    const { tempCircleId } = prepareCircleCreation();
    const classical = wrapCircleKeyForMember(tempCircleId, sodium.to_hex(b.sharing.publicKey), {
      senderUserId: ME, recipientUserId: BOB, keyVersion: 2, domain: DOMAIN_ROTATION_MEMBER_WRAP, signCircleId: CIRCLE,
    });
    const sealed = sealFor(tempCircleId, b);
    expect(sealed).not.toBeNull();
    const seal = sodium.from_hex(sealed!.pqWrapHex);
    expect(seal.length).toBe(1193);
    const opened = openFromXWing(sodium, deriveXWingSeed(b.root), seal, CIRCLE_KEY_WRAP_XWING_CONTEXT,
      circleKeyWrapAad(uuidBytes(CIRCLE), 2, uuidBytes(BOB)));
    expect(opened).not.toBeNull();
    expect(sodium.to_hex(opened!)).toBe(sodium.to_hex(openClassical(classical, b.sharing.privateKey)));
    const digest = xwingWrapSignatureDigest(DOMAIN_ROTATION_MEMBER_WRAP_XWING, uuidBytes(ME), uuidBytes(BOB),
      uuidBytes(CIRCLE), null, 2, seal, b.kem);
    expect(sodium.crypto_sign_verify_detached(sodium.from_hex(sealed!.pqWrapSignatureHex), digest,
      sodium.from_hex(getSigningPublicKeyHex()))).toBe(true);
  });

  it('is refused for a key the confirmed signing key did not sign, or with another sharing key', () => {
    const { tempCircleId } = prepareCircleCreation();
    const forged = bob(sodium.crypto_sign_keypair());
    expect(sealFor(tempCircleId, forged)).toBeNull();
    const b = bob();
    expect(sealFor(tempCircleId, b, { recipientSharingHex: sodium.to_hex(sodium.crypto_box_keypair().publicKey) })).toBeNull();
    expect(sealFor(tempCircleId, b, { recipientKemHex: null })).toBeNull();
    expect(sealFor(tempCircleId, b, { domain: 'pingolin.sig.v1.something_else' })).toBeNull();
    expect(sealFor('no-such-key', b)).toBeNull();
  });

  it('seals this account\'s own copy to its root\'s key, and not without a root', () => {
    const { tempCircleId } = prepareCircleCreation();
    const self = { self: true, recipientUserId: ME, recipientKemHex: null, kemStatementSignatureHex: null };
    expect(sealFor(tempCircleId, bob(), self)).toBeNull();
    const root = sodium.randombytes_buf(32);
    const clientKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
    const sealed = sealFor(tempCircleId, bob(), self);
    expect(sealed).not.toBeNull();
    const opened = openFromXWing(sodium, deriveXWingSeed(root), sodium.from_hex(sealed!.pqWrapHex),
      CIRCLE_KEY_WRAP_XWING_CONTEXT, circleKeyWrapAad(uuidBytes(CIRCLE), 2, uuidBytes(ME)));
    expect(opened?.length).toBe(32);
  });
});

describe('the personal copy sealed to the account itself', () => {
  function installRoot(): Uint8Array {
    const root = sodium.randombytes_buf(32);
    const clientKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
    return root;
  }
  const self = uuidBytes(SELF_CIRCLE_ID);
  const me = uuidBytes(ME);

  it('a new personal key goes with a seal of itself to this account\'s own X-Wing key, signed under the member domain', () => {
    const mine = sodium.crypto_box_keypair();
    importPrivateKey(b64(mine.privateKey));
    expect(prepareSelfKey(ME, { pqSeal: true }).pqWrap).toBeUndefined();
    discardSelfKey();
    const root = installRoot();
    expect(prepareSelfKey(ME).pqWrap).toBeUndefined();
    discardSelfKey();

    const wrap = prepareSelfKey(ME, { pqSeal: true });
    const seal = sodium.from_hex(wrap.pqWrap!);
    expect(seal.length).toBe(1193);
    const opened = openFromXWing(sodium, deriveXWingSeed(root), seal, PERSONAL_KEY_COPY_XWING_CONTEXT, circleKeyWrapAad(self, 1, me));
    const classical = openClassical({ encryptedCircleKey: wrap.encryptedSelfKey, ephemeralPublicKey: wrap.ephemeralPublicKey, wrapSignature: '' }, mine.privateKey);
    expect(sodium.to_hex(opened!)).toBe(sodium.to_hex(classical));
    const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
    const digest = xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, me, me, self, null, 1, seal, kem);
    expect(sodium.crypto_sign_verify_detached(sodium.from_hex(wrap.pqWrapSignature!), digest, sodium.from_hex(getSigningPublicKeyHex()!))).toBe(true);

    expect(commitSelfKey()).toBe(true);
    const again = sealHeldPersonalCopy(ME)!;
    const reopened = openFromXWing(sodium, deriveXWingSeed(root), sodium.from_hex(again.pqWrapHex), PERSONAL_KEY_COPY_XWING_CONTEXT, circleKeyWrapAad(self, 1, me));
    expect(sodium.to_hex(reopened!)).toBe(sodium.to_hex(classical));
  });

  it('a served copy is taken with its seal when it holds the same key, and refused when it holds another', () => {
    const mine = sodium.crypto_box_keypair();
    importPrivateKey(b64(mine.privateKey));
    const root = installRoot();
    const wrap = prepareSelfKey(ME, { pqSeal: true });
    discardSelfKey();
    const served = (pq: { seal: string; signature: string; half?: string }) => storeCircleKey(SELF_CIRCLE_ID, wrap.encryptedSelfKey, wrap.ephemeralPublicKey, {
      senderUserId: ME, recipientUserId: ME, wrapSignatureHex: wrap.wrapSignature, keyVersion: 1, persist: false,
      allowFirstContact: true, pqWrapHex: pq.seal, pqWrapSignatureHex: pq.signature,
      ...(pq.half ? { pqWrapSignatureMldsaHex: pq.half } : {}),
    });

    const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
    const other = sealToXWing(sodium, kem, sodium.randombytes_buf(32), PERSONAL_KEY_COPY_XWING_CONTEXT, circleKeyWrapAad(self, 1, me));
    const signedByMe = (seal: Uint8Array) => sodium.to_hex(sodium.crypto_sign_detached(
      xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, me, me, self, null, 1, seal, kem),
      ownSigningKey.privateKey,
    ));
    // A seal of another key, signed as our own by both halves: a tampered row.
    const halfByMe = (seal: Uint8Array) => sodium.to_hex(mlDsaSign(
      deriveMlDsaSeed(root), xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, me, me, self, null, 1, seal, kem),
    ));
    expect(() => served({ seal: sodium.to_hex(other), signature: signedByMe(other), half: halfByMe(other) })).toThrow(CircleKeyRefusedError);
    expect(served({ seal: wrap.pqWrap!, signature: wrap.pqWrapSignature!, half: wrap.pqWrapSignatureMldsa })).toBe('stored');
    // With its Ed25519 half alone a seal is not our own. Beside the wrap it is set aside, as
    // one whose signature fails, and the wrap stands by itself.
    expect(served({ seal: sodium.to_hex(other), signature: signedByMe(other) })).toBe('stored');
  });
});

