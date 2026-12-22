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

import { describe, it, expect, beforeAll } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey,
  getMyPublicKeyHex, getSigningPublicKeyHex, prepareCircleCreation,
  finalizeCircleCreation, wrapCircleKeyForMember, storeCircleKey, pinMemberKeys,
  hasCircleKeyInUse, deleteCircleKey, DOMAIN_ROTATION_MEMBER_WRAP, encryptData,
  decryptData, getActiveKeyVersion, loadPinnedKeysFromStorage, type EncryptedData,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * storeCircleKey must accept a wrap this account signed itself.
 *
 * The roster pin loop skips this account, because its own identity is never
 * taken on trust, so `getPinnedKeys(circle, me)` is always null. A self-signed
 * wrap must therefore not fall through to the "unpinned signer for an
 * established circle" refusal: the self slot is exactly what a rotation produces
 * for the member doing the rotating, and refusing it would leave them unable to
 * open the circle in their next session. It takes one other member pinned to
 * trigger, so it would show on the second load.
 *
 * Both directions are covered, because accepting our own wrap must not
 * become accepting anyone who claims to be us:
 *
 *   - a genuinely self-signed wrap is stored, even on an established circle;
 *   - a wrap that claims sender == recipient == us but carries someone else's
 *     signature is refused: a relay can substitute the sender id at no
 *     cost.
 *
 * Uses the real libsodium module (like crypto.aad.test.ts) rather than mocks,
 * so that a real signature is verified against a real key.
 */

const ME = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

/** localStorage stands in under vitest's `node` environment; pins live there. */
function installStorage() {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
}

/** A fresh X25519 secret, base64, as importPrivateKey expects. */
function randomSharingSecretB64(sodium: typeof import('libsodium-wrappers-sumo').default): string {
  return sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL);
}

let sodium: typeof import('libsodium-wrappers-sumo').default;

/**
 * A wrap of an arbitrary key to `recipientHex`, built the way anyone holding
 * the recipient's public key can build one (the relay included): ephemeral
 * X25519 → BLAKE3 derive_key("pingolin.circle_key_wrap") → XChaCha20-Poly1305.
 */
function relayWrap(key: Uint8Array, recipientHex: string): { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(recipientHex));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return {
    encryptedCircleKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) },
    ephemeralPublicKey: sodium.to_hex(eph.publicKey),
  };
}

/** Open a circle-field ciphertext with a raw key (v1, empty AAD). */
function openWith(key: Uint8Array, data: EncryptedData): string {
  return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null, sodium.from_hex(data.ciphertext), null, sodium.from_hex(data.nonce), key,
  ));
}

describe('storeCircleKey: a wrap we signed ourselves', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;

    importPrivateKey(randomSharingSecretB64(sodium));
    const signing = generateSigningKeypair();
    importSigningPrivateKey(signing.secretSeedBase64);
    // Pins and key memory live in the signed-in user's namespace from the start,
    // exactly as after a login.
    loadPinnedKeysFromStorage(ME);
  });

  /** Build a circle whose key is held locally, with one other member pinned so the
   * circle counts as "established", which the refusal needs. */
  const establishedCircle = (circleId: string) => {
    const created = prepareCircleCreation();
    finalizeCircleCreation(created.tempCircleId, circleId);
    expect(hasCircleKeyInUse(circleId)).toBe(true);
    // Someone else pinned => circleHasAnyPin(circleId) is true.
    pinMemberKeys(circleId, OTHER, 'cc'.repeat(32), 'dd'.repeat(32));
  };

  it('is stored, even once the circle is established', () => {
    const circleId = '33333333-3333-3333-3333-333333333333';
    establishedCircle(circleId);

    // Exactly what rotateCircleKeys builds for the self slot.
    const wrap = wrapCircleKeyForMember(circleId, getMyPublicKeyHex(), {
      senderUserId: ME,
      recipientUserId: ME,
      recipientSigningPubkeyHex: getSigningPublicKeyHex(),
      keyVersion: 2,
      domain: DOMAIN_ROTATION_MEMBER_WRAP,
    });

    // Drop the local copy so the store has to come from the wrap, as it would
    // on a fresh session.
    deleteCircleKey(circleId);
    expect(hasCircleKeyInUse(circleId)).toBe(false);

    expect(() => storeCircleKey(
      circleId,
      wrap.encryptedCircleKey,
      wrap.ephemeralPublicKey,
      { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: wrap.wrapSignature, keyVersion: 2 },
    )).not.toThrow();
    expect(hasCircleKeyInUse(circleId)).toBe(true);
  });

  it('is REFUSED when someone else signed it while claiming to be us', () => {
    const circleId = '44444444-4444-4444-4444-444444444444';
    establishedCircle(circleId);

    const wrap = wrapCircleKeyForMember(circleId, getMyPublicKeyHex(), {
      senderUserId: ME,
      recipientUserId: ME,
      keyVersion: 2,
      domain: DOMAIN_ROTATION_MEMBER_WRAP,
    });

    // Same wrap, a signature from a DIFFERENT key: the substitution a blind
    // relay would make. Verification runs against our public key and fails.
    const impostor = sodium.crypto_sign_keypair();
    const forged = sodium.to_hex(sodium.crypto_sign_detached(
      sodium.from_string('anything at all'),
      impostor.privateKey,
    ));

    deleteCircleKey(circleId);
    expect(() => storeCircleKey(
      circleId,
      wrap.encryptedCircleKey,
      wrap.ephemeralPublicKey,
      { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: forged, keyVersion: 2 },
    )).toThrow(/INVALID|refusing to store/i);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
  });

  it('an UNSIGNED wrap of the key already held is accepted — every legacy creation wrap', () => {
    // The shape the server serves for a circle made before creation wraps were
    // signed: /circles/keys returns the creation wrap with sender == us and no
    // wrap_signature. Re-importing it is the normal path on every page load,
    // so it must keep working as long as it opens to the key this browser
    // already accepted for that version (remembered across loads).
    const circleId = '55555555-5555-5555-5555-555555555555';
    establishedCircle(circleId);

    // The same v1 key, wrapped again with no signature.
    const wrap = wrapCircleKeyForMember(circleId, getMyPublicKeyHex());
    expect(wrap.wrapSignature).toBe('');

    deleteCircleKey(circleId); // a fresh page load holds nothing in memory
    expect(() => storeCircleKey(
      circleId,
      wrap.encryptedCircleKey,
      wrap.ephemeralPublicKey,
      { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: '', keyVersion: 1 },
    )).not.toThrow();
    expect(hasCircleKeyInUse(circleId)).toBe(true);
  });

  it('an UNSIGNED "own" wrap of a NEW key is refused once the circle is held', () => {
    // The attack on a wrap with no signature: the relay seals a key of its
    // choosing to our public key (anyone holding it can), labels the wrap
    // sender == recipient == us, one version up, and strips the signature.
    const circleId = '77777777-7777-7777-7777-777777777777';
    establishedCircle(circleId);
    const before = encryptData(circleId, 'sealed under v1');

    const relayKey = sodium.randombytes_buf(32);
    const forged = relayWrap(relayKey, getMyPublicKeyHex());
    expect(() => storeCircleKey(
      circleId,
      forged.encryptedCircleKey,
      forged.ephemeralPublicKey,
      { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: '', keyVersion: 2 },
    )).toThrow(/unauthenticated|refusing/i);

    // Nothing moved: the active key is still v1, and the relay's key never
    // became what new data is sealed under.
    expect(getActiveKeyVersion(circleId)).toBe(1);
    const after = encryptData(circleId, 'still v1');
    expect(decryptData(circleId, before)).toBe('sealed under v1');
    expect(() => openWith(relayKey, after)).toThrow();
  });

  it('a relay key relabelled as the version already held is refused (different bytes)', () => {
    const circleId = '88888888-8888-8888-8888-888888888888';
    establishedCircle(circleId);
    const forged = relayWrap(sodium.randombytes_buf(32), getMyPublicKeyHex());
    deleteCircleKey(circleId);
    expect(() => storeCircleKey(
      circleId,
      forged.encryptedCircleKey,
      forged.ephemeralPublicKey,
      { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: '', keyVersion: 1 },
    )).toThrow(/DIFFERENT key bytes/);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
  });

  it('at GENUINE first contact an unsigned own wrap is refused — unless nothing here can be confirmed', () => {
    // Nothing held or remembered for this circle: a brand-new browser, or the
    // first load after the circle was created elsewhere. A first key is taken
    // only from a member this browser confirmed, and on trust only when there
    // is nobody to confirm: a legacy circle on a new browser, where refusing
    // would lock people out.
    const circleId = '99999999-9999-9999-9999-999999999999';
    const forged = relayWrap(sodium.randombytes_buf(32), getMyPublicKeyHex());
    const store = (allowFirstContact: boolean) => storeCircleKey(
      circleId,
      forged.encryptedCircleKey,
      forged.ephemeralPublicKey,
      { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: '', keyVersion: 1, allowFirstContact },
    );
    expect(() => store(false)).toThrow(/first key/);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    expect(() => store(true)).not.toThrow();
    expect(hasCircleKeyInUse(circleId)).toBe(true);
  });

  it('a PINNED signer still may not drop its signature', () => {
    // Self is lenient about a missing signature; a pinned member is not. The
    // same unsigned wrap, with the sender set to the pinned member instead of
    // us.
    const circleId = '66666666-6666-6666-6666-666666666666';
    establishedCircle(circleId);

    const wrap = wrapCircleKeyForMember(circleId, getMyPublicKeyHex(), {
      senderUserId: OTHER,
      recipientUserId: ME,
      keyVersion: 2,
      domain: DOMAIN_ROTATION_MEMBER_WRAP,
    });

    deleteCircleKey(circleId);
    expect(() => storeCircleKey(
      circleId,
      wrap.encryptedCircleKey,
      wrap.ephemeralPublicKey,
      { senderUserId: OTHER, recipientUserId: ME, wrapSignatureHex: '', keyVersion: 2 },
    )).toThrow(/not verifiable/i);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
  });
});
