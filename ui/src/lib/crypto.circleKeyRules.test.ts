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
import { blake3 } from '@noble/hashes/blake3';
import {
  __deletePersonalKeyForTests, __forgetPersonalSlotForTests,
  deriveUserPseudonymFromKey,
  initCrypto, importPrivateKey, importSigningPrivateKey,
  installSigningKeyFromSharingKey, getMyPublicKeyHex, getSigningPublicKeyHex,
  storeCircleKey, importKeyChain, hasCircleKeyInUse, deleteCircleKey, encryptData,
  decryptData, getActiveKeyVersion, getKeyVersionFloor, hasAnyCircleKeyVersion,
  pinMemberKeys, checkMemberKeys, approveMemberKeyChange, getPinnedKeys,
  retainMemberPins, forgetCircle, loadPinnedKeysFromStorage, signWrap, signOwnWrap,
  wrapCircleKeyForMember, heldBeforeThisLoad, hasAuthoritativeSigningKey,
  CircleKeyRefusedError, SELF_CIRCLE_ID, DOMAIN_ROTATION_MEMBER_WRAP,
  DOMAIN_CIRCLE_MEMBER_WRAP, prepareCircleCreation, verifyWrap, noteCircleKeyVersion,
  circleKeyTakenOnTrust, activeKeyTakenOnTrust,
  type EncryptedData,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * The web mirror of mobile-sdk `store_circle_key` / `import_key_chain_link`,
 * driven with attacks: each one must fail.
 *
 * The web holds circle keys only in memory and re-imports them on every load, so
 * what it "already holds" is what it remembers across loads (a per-user
 * commitment per version, and a version floor, in localStorage). A new page load
 * is simulated by dropping the in-memory keys (`deleteCircleKey`) and, where the
 * baseline matters, re-reading storage by switching user namespaces.
 *
 * Real libsodium, no mocks: the property is that real signatures and real key
 * bytes are what decide.
 */

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const EVE = '33333333-3333-3333-3333-333333333333';
const OTHER_USER = '44444444-4444-4444-4444-444444444444';
const CAROL = '55555555-5555-5555-5555-555555555555';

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
  const session = new Map<string, string>();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = {
    get length() { return session.size; },
    clear: () => session.clear(),
    getItem: (k: string) => (session.has(k) ? session.get(k)! : null),
    key: (i: number) => Array.from(session.keys())[i] ?? null,
    removeItem: (k: string) => { session.delete(k); },
    setItem: (k: string, v: string) => { session.set(k, String(v)); },
  };
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
let mySeed: string;
let bobSeed: string;
let bobSigningHex: string;
let circleCounter = 0;

/** A fresh circle id per test, so memory from one test never leaks into another. */
function newCircleId(): string {
  circleCounter++;
  return `aaaaaaaa-0000-0000-0000-${String(circleCounter).padStart(12, '0')}`;
}

/** A wrap of `key` to `recipientHex`, as anyone holding the public key can build. */
function wrapKey(key: Uint8Array, recipientHex: string): { encryptedKey: EncryptedData; eph: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(recipientHex));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return { encryptedKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, eph: sodium.to_hex(eph.publicKey) };
}

/** Sign a wrap AS `signerSeed`'s owner, then put our own signing key back. */
function signAs(
  signerSeed: string,
  params: { sender: string; recipient: string; circleId: string; version: number; wrap: { encryptedKey: EncryptedData; eph: string }; domain?: string },
): string {
  importSigningPrivateKey(signerSeed);
  try {
    return signWrap({
      domain: params.domain ?? DOMAIN_ROTATION_MEMBER_WRAP,
      senderUserId: params.sender,
      recipientUserId: params.recipient,
      circleId: params.circleId,
      placeId: '',
      keyVersion: params.version,
      ephemeralPubkeyHex: params.wrap.eph,
      wrapNonceHex: params.wrap.encryptedKey.nonce,
      wrapCiphertextHex: params.wrap.encryptedKey.ciphertext,
    });
  } finally {
    importSigningPrivateKey(mySeed);
  }
}

function openWith(key: Uint8Array, data: EncryptedData): string {
  return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null, sodium.from_hex(data.ciphertext), null, sodium.from_hex(data.nonce), key,
  ));
}

/** Store a wrap of `key` at `version`, signed by Bob (pinned in the circle). */
function storeFromBob(circleId: string, key: Uint8Array, version: number) {
  const wrap = wrapKey(key, getMyPublicKeyHex());
  const sig = signAs(bobSeed, { sender: BOB, recipient: ME, circleId, version, wrap });
  storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
    senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: version,
  });
}

/** A circle where Bob is pinned and v1 (Bob's key) is held. */
function establishedWithBob(): { circleId: string; v1: Uint8Array } {
  const circleId = newCircleId();
  pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
  const v1 = sodium.randombytes_buf(32);
  storeFromBob(circleId, v1, 1);
  expect(getActiveKeyVersion(circleId)).toBe(1);
  return { circleId, v1 };
}

describe('storeCircleKey / importKeyChain: the SDK rules, mirrored on the web', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    mySeed = generateSigningKeypair().secretSeedBase64;
    const bob = generateSigningKeypair();
    bobSeed = bob.secretSeedBase64;
    importSigningPrivateKey(bobSeed);
    bobSigningHex = getSigningPublicKeyHex();
    importSigningPrivateKey(mySeed);
  });

  beforeEach(() => {
    importSigningPrivateKey(mySeed);
    loadPinnedKeysFromStorage(ME);
  });

  // --- An unsigned "own" wrap installs a server-chosen key -----------------

  it('a relay self key relabelled as ours is refused once a self key is held', () => {
    const genuine = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    __deletePersonalKeyForTests();
    storeCircleKey(SELF_CIRCLE_ID, genuine.encryptedKey, genuine.eph, { recipientUserId: ME, keyVersion: 1 });
    const sealed = encryptData(SELF_CIRCLE_ID, 'personal history');

    const relayKey = sodium.randombytes_buf(32);
    const forged = wrapKey(relayKey, getMyPublicKeyHex());
    expect(() => storeCircleKey(SELF_CIRCLE_ID, forged.encryptedKey, forged.eph, {
      senderUserId: ME, recipientUserId: ME, keyVersion: 1,
    })).toThrow(CircleKeyRefusedError);

    // Still the genuine key: new personal data is not sealed under the relay's.
    expect(decryptData(SELF_CIRCLE_ID, sealed)).toBe('personal history');
    expect(() => openWith(relayKey, encryptData(SELF_CIRCLE_ID, 'next fix'))).toThrow();
  });

  it('our OWN signed copy of the key the record names may replace the held one — a device of ours re-keyed it', () => {
    const genuine = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    __deletePersonalKeyForTests();
    __forgetPersonalSlotForTests();
    storeCircleKey(SELF_CIRCLE_ID, genuine.encryptedKey, genuine.eph, { recipientUserId: ME, keyVersion: 1 });

    const next = sodium.randombytes_buf(32);
    const wrap = wrapKey(next, getMyPublicKeyHex());
    const sig = signAs(mySeed, { sender: ME, recipient: ME, circleId: SELF_CIRCLE_ID, version: 1, wrap, domain: DOMAIN_CIRCLE_MEMBER_WRAP });
    // With nothing recorded, our own signature is not enough.
    expect(() => storeCircleKey(SELF_CIRCLE_ID, wrap.encryptedKey, wrap.eph, { recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 1 }))
      .toThrow(CircleKeyRefusedError);
    storeCircleKey(SELF_CIRCLE_ID, wrap.encryptedKey, wrap.eph, {
      recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 1, recordedPseudonym: deriveUserPseudonymFromKey(next, ME),
    });
    expect(openWith(next, encryptData(SELF_CIRCLE_ID, 'x'))).toBe('x');
  });

  it('a self wrap whose signature does not verify under our REAL key is refused', () => {
    const { circleId } = establishedWithBob();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    // Signed by Bob, claiming to be ours.
    const sig = signAs(bobSeed, { sender: ME, recipient: ME, circleId, version: 2, wrap });
    expect(() => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: ME, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 2,
    })).toThrow(/does not verify under our signing key/);
    expect(getActiveKeyVersion(circleId)).toBe(1);
  });

  it('with only the SHORTCUT key loaded, an own signature cannot be checked: unauthenticated, so no new version', () => {
    const { circleId } = establishedWithBob();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    const sig = signAs(mySeed, { sender: ME, recipient: ME, circleId, version: 2, wrap });
    installSigningKeyFromSharingKey();
    try {
      expect(hasAuthoritativeSigningKey()).toBe(false);
      expect(() => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
        senderUserId: ME, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 2,
      })).toThrow(/unauthenticated/);
      // …and the shortcut never signs a wrap another device would check.
      expect(wrapCircleKeyForMember(circleId, getMyPublicKeyHex(), {
        senderUserId: ME, recipientUserId: BOB, keyVersion: 2,
      }).wrapSignature).toBe('');
      expect(signOwnWrap(circleId, ME, 1, wrap.encryptedKey, wrap.eph)).toBeNull();
    } finally {
      importSigningPrivateKey(mySeed);
    }
  });

  it('a signed own rotation slot for a NEW version is accepted (the legitimate path)', () => {
    const { circleId } = establishedWithBob();
    const v2 = sodium.randombytes_buf(32);
    const wrap = wrapKey(v2, getMyPublicKeyHex());
    const sig = signAs(mySeed, { sender: ME, recipient: ME, circleId, version: 2, wrap });
    storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: ME, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 2,
    });
    expect(getActiveKeyVersion(circleId)).toBe(2);
    expect(openWith(v2, encryptData(circleId, 'v2'))).toBe('v2');
  });

  it('a rotation wrap made under the TEMP key id is signed over the REAL circle id', () => {
    // The rotation's new key lives under `temp_…` until the server accepts it.
    // Signing over that id cannot work (not a UUID), and an unsigned wrap would
    // be refused by every device already holding the circle.
    const { circleId } = establishedWithBob();
    const created = prepareCircleCreation();
    const wrap = wrapCircleKeyForMember(created.tempCircleId, getMyPublicKeyHex(), {
      senderUserId: ME,
      recipientUserId: ME,
      keyVersion: 2,
      domain: DOMAIN_ROTATION_MEMBER_WRAP,
      signCircleId: circleId,
    });
    expect(wrap.wrapSignature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyWrap(getSigningPublicKeyHex(), wrap.wrapSignature, {
      domain: DOMAIN_ROTATION_MEMBER_WRAP, senderUserId: ME, recipientUserId: ME, circleId, placeId: '',
      keyVersion: 2, ephemeralPubkeyHex: wrap.ephemeralPublicKey,
      wrapNonceHex: wrap.encryptedCircleKey.nonce, wrapCiphertextHex: wrap.encryptedCircleKey.ciphertext,
    })).toBe(true);
    // …so a device that holds the circle accepts it as a new version.
    storeCircleKey(circleId, wrap.encryptedCircleKey, wrap.ephemeralPublicKey, {
      senderUserId: ME, recipientUserId: ME, wrapSignatureHex: wrap.wrapSignature, keyVersion: 2,
    });
    expect(getActiveKeyVersion(circleId)).toBe(2);
    deleteCircleKey(created.tempCircleId);
  });

  // --- Roll-back and overwrite --------------------------------------------

  it('a relabelled chain link cannot overwrite or roll back the active key', () => {
    const { circleId, v1 } = establishedWithBob();
    const v2 = sodium.randombytes_buf(32);
    storeFromBob(circleId, v2, 2);
    expect(getActiveKeyVersion(circleId)).toBe(2);

    // The genuine 2 -> 1 link, relabelled 2 -> 2 and 3 -> 2 by the relay.
    const nonce = sodium.randombytes_buf(24);
    const sealedV1 = sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(v1, null, null, nonce, v2));
    importKeyChain(circleId, [
      { from_version: 2, to_version: 2, encrypted_key: sealedV1, nonce: sodium.to_hex(nonce) },
      { from_version: 3, to_version: 2, encrypted_key: sealedV1, nonce: sodium.to_hex(nonce) },
    ]);
    expect(getActiveKeyVersion(circleId)).toBe(2);
    expect(openWith(v2, encryptData(circleId, 'after'))).toBe('after');
  });

  it('a genuine link fills an OLDER version, and never replaces one held with other bytes', () => {
    const circleId = newCircleId();
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    const v1 = sodium.randombytes_buf(32);
    const v2 = sodium.randombytes_buf(32);
    storeFromBob(circleId, v2, 2); // first contact at v2
    const oldData = (() => {
      const n = sodium.randombytes_buf(24);
      return { nonce: sodium.to_hex(n), ciphertext: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_string('old'), null, null, n, v1)) };
    })();
    const nonce = sodium.randombytes_buf(24);
    importKeyChain(circleId, [{
      from_version: 2, to_version: 1, nonce: sodium.to_hex(nonce),
      encrypted_key: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(v1, null, null, nonce, v2)),
    }]);
    expect(decryptData(circleId, oldData)).toBe('old');
    expect(getActiveKeyVersion(circleId)).toBe(2);

    // A second "2 -> 1" link that opens to a DIFFERENT v1 is ignored.
    const bogus = sodium.randombytes_buf(32);
    const n2 = sodium.randombytes_buf(24);
    importKeyChain(circleId, [{
      from_version: 2, to_version: 1, nonce: sodium.to_hex(n2),
      encrypted_key: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(bogus, null, null, n2, v2)),
    }]);
    expect(decryptData(circleId, oldData)).toBe('old');
  });

  it('a removed member whose pin is retired cannot re-key the circle', () => {
    const circleId = newCircleId();
    const eve = generateSigningKeypair();
    importSigningPrivateKey(eve.secretSeedBase64);
    const eveHex = getSigningPublicKeyHex();
    importSigningPrivateKey(mySeed);
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    pinMemberKeys(circleId, EVE, 'dd'.repeat(32), eveHex);
    storeFromBob(circleId, sodium.randombytes_buf(32), 1);

    // Eve is removed: the roster no longer lists her, and her pin is retired.
    expect(retainMemberPins(circleId, [ME, BOB])).toBe(1);
    expect(getPinnedKeys(circleId, EVE)).toBeNull();

    // Her own, genuinely signed "rotation" is now a signer this circle does not trust.
    const eveKey = sodium.randombytes_buf(32);
    const wrap = wrapKey(eveKey, getMyPublicKeyHex());
    const sig = signAs(eve.secretSeedBase64, { sender: EVE, recipient: ME, circleId, version: 2, wrap });
    expect(() => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: EVE, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 2,
    })).toThrow(/unpinned signer/);
    expect(getActiveKeyVersion(circleId)).toBe(1);
  });

  it('a pinned signer may not overwrite a version already held with a different key', () => {
    const { circleId } = establishedWithBob();
    expect(() => storeFromBob(circleId, sodium.randombytes_buf(32), 1)).toThrow(/DIFFERENT key bytes/);
  });

  it('a replayed OLDER version never becomes the key new data is sealed under — across loads', () => {
    const circleId = newCircleId();
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    const v1 = sodium.randombytes_buf(32);
    const v2 = sodium.randombytes_buf(32);
    const v1Wrap = wrapKey(v1, getMyPublicKeyHex());
    const v1Sig = signAs(bobSeed, { sender: BOB, recipient: ME, circleId, version: 1, wrap: v1Wrap });
    storeCircleKey(circleId, v1Wrap.encryptedKey, v1Wrap.eph, { senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: v1Sig, keyVersion: 1 });
    storeFromBob(circleId, v2, 2);
    expect(getKeyVersionFloor(circleId)).toBe(2);

    // A new page load; the server serves only the old, genuinely signed v1 wrap.
    deleteCircleKey(circleId);
    storeCircleKey(circleId, v1Wrap.encryptedKey, v1Wrap.eph, { senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: v1Sig, keyVersion: 1 });
    expect(hasAnyCircleKeyVersion(circleId)).toBe(true); // history still reads
    expect(hasCircleKeyInUse(circleId)).toBe(false);          // …but nothing is sealed under it
    expect(getActiveKeyVersion(circleId)).toBeNull();
    expect(() => encryptData(circleId, 'would reach the removed member')).toThrow(/Circle key not found/);
  });

  it('a member left pending seals NOTHING new under the old key the removed member still holds', () => {
    // A rotation left us out (our key change was not approved yet). We still
    // hold v1; the circle is at v2. Anything we seal under v1 is readable by
    // whoever the rotation cut off.
    const { circleId } = establishedWithBob();
    const sealedBefore = encryptData(circleId, 'old news');
    noteCircleKeyVersion(circleId, 2);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    expect(() => encryptData(circleId, 'would reach the removed member')).toThrow(/Circle key not found/);
    expect(decryptData(circleId, sealedBefore)).toBe('old news'); // history still reads

    // Delivered at last: the new key is active again.
    storeFromBob(circleId, sodium.randombytes_buf(32), 2);
    expect(getActiveKeyVersion(circleId)).toBe(2);
  });

  it('an unsigned wrap for a NEW version of a held circle is refused, from anyone', () => {
    const { circleId } = establishedWithBob();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    expect(() => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: BOB, recipientUserId: ME, keyVersion: 2,
    })).toThrow(CircleKeyRefusedError);
  });

  it('ingest checks: implausible versions and wrong-length keys are refused', () => {
    const circleId = newCircleId();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    for (const v of [0, -1, 1_000_001, 1.5]) {
      expect(() => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, { recipientUserId: ME, keyVersion: v })).toThrow(/implausible key_version/);
    }
    const short = wrapKey(sodium.randombytes_buf(16), getMyPublicKeyHex());
    expect(() => storeCircleKey(circleId, short.encryptedKey, short.eph, { recipientUserId: ME, keyVersion: 1 })).toThrow(/32-byte key/);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
  });

  // --- Leaving: first contact again ---------------------------------------

  it('after leaving (forgetCircle) a re-join is a FIRST key again: never a "held, different bytes" freeze', () => {
    const { circleId } = establishedWithBob();
    deleteCircleKey(circleId);
    forgetCircle(circleId);
    expect(getPinnedKeys(circleId, BOB)).toBeNull();
    expect(getKeyVersionFloor(circleId)).toBe(0);

    // The re-invite's wrap, signed by the inviter, who is confirmed (pinned)
    // here again once the roster is read, which is what the retry waits for.
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    const sig = signAs(bobSeed, { sender: BOB, recipient: ME, circleId, version: 5, wrap, domain: DOMAIN_CIRCLE_MEMBER_WRAP });
    const store = () => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 5,
    });
    try {
      store();
      throw new Error('stored a first key from a signer this browser has not confirmed');
    } catch (e) {
      expect(e).toBeInstanceOf(CircleKeyRefusedError);
      expect((e as CircleKeyRefusedError).retryAfterRoster).toBe(true);
    }
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    store();
    expect(getActiveKeyVersion(circleId)).toBe(5);
  });

  // --- The first key for a circle ------------------------------------------

  it('a FIRST key is refused unless a confirmed member signed it — even a signed one from a stranger', () => {
    const circleId = newCircleId();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    // Signed by EVE, whom nobody here confirmed: the server's own key looks like this.
    const eve = generateSigningKeypair();
    const sig = signAs(eve.secretSeedBase64, { sender: EVE, recipient: ME, circleId, version: 3, wrap, domain: DOMAIN_CIRCLE_MEMBER_WRAP });
    expect(() => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: EVE, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 3,
    })).toThrow(/not signed by a member this browser confirmed/);
    // Unsigned, labelled as our own: refused too.
    const unsigned = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    expect(() => storeCircleKey(circleId, unsigned.encryptedKey, unsigned.eph, {
      senderUserId: ME, recipientUserId: ME, keyVersion: 3,
    })).toThrow(CircleKeyRefusedError);
    expect(hasAnyCircleKeyVersion(circleId)).toBe(false);
  });

  it('with nothing to confirm, the caller may take the first key on trust, once', () => {
    const circleId = newCircleId();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, {
      senderUserId: BOB, recipientUserId: ME, keyVersion: 2, allowFirstContact: true,
    });
    expect(getActiveKeyVersion(circleId)).toBe(2);
    // It is a first key only once: a NEW version still needs a trusted signer.
    const next = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    expect(() => storeCircleKey(circleId, next.encryptedKey, next.eph, {
      senderUserId: BOB, recipientUserId: ME, keyVersion: 3, allowFirstContact: true,
    })).toThrow(/already holds a key for/);
  });

  it('a first key must open the circle’s name sealed under its version (verify before adopt)', () => {
    const circleId = newCircleId();
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    const genuine = sodium.randombytes_buf(32);
    const sealWith = (key: Uint8Array): EncryptedData => {
      const nonce = sodium.randombytes_buf(24);
      const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_string('Family'), null, null, nonce, key);
      return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) };
    };
    const name = sealWith(genuine);
    // A wrong key, even signed by a confirmed member (a bug, or a hostile one), is never held.
    const wrong = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    const wrongSig = signAs(bobSeed, { sender: BOB, recipient: ME, circleId, version: 4, wrap: wrong, domain: DOMAIN_CIRCLE_MEMBER_WRAP });
    try {
      storeCircleKey(circleId, wrong.encryptedKey, wrong.eph, {
        senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: wrongSig, keyVersion: 4, sealedName: name,
      });
      throw new Error('stored a key that does not open the name');
    } catch (e) {
      expect((e as Error).message).toMatch(/does not open the circle's name/);
      expect((e as CircleKeyRefusedError).retryAfterRoster).toBe(false);
    }
    expect(hasAnyCircleKeyVersion(circleId)).toBe(false);
    // The genuine key opens it and is stored.
    const right = wrapKey(genuine, getMyPublicKeyHex());
    const rightSig = signAs(bobSeed, { sender: BOB, recipient: ME, circleId, version: 4, wrap: right, domain: DOMAIN_CIRCLE_MEMBER_WRAP });
    storeCircleKey(circleId, right.encryptedKey, right.eph, {
      senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: rightSig, keyVersion: 4, sealedName: name,
    });
    expect(getActiveKeyVersion(circleId)).toBe(4);
  });

  // --- Signing our own wraps (re-sign migration) ---------------------------

  it('signOwnWrap signs only a wrap that opens to the key held for that version', () => {
    const circleId = newCircleId();
    const key = sodium.randombytes_buf(32);
    const wrap = wrapKey(key, getMyPublicKeyHex());
    expect(signOwnWrap(circleId, ME, 1, wrap.encryptedKey, wrap.eph)).toBeNull(); // not held
    // Held through a copy this account signed (not taken on trust).
    const signedCopy = wrapKey(key, getMyPublicKeyHex());
    storeCircleKey(circleId, signedCopy.encryptedKey, signedCopy.eph, {
      senderUserId: ME, recipientUserId: ME, keyVersion: 1,
      wrapSignatureHex: signAs(mySeed, { sender: ME, recipient: ME, circleId, version: 1, wrap: signedCopy, domain: DOMAIN_CIRCLE_MEMBER_WRAP }),
    });

    const sig = signOwnWrap(circleId, ME, 1, wrap.encryptedKey, wrap.eph);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    // …and it is the signature our other devices verify as our own wrap.
    deleteCircleKey(circleId);
    storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: sig!, keyVersion: 1 });
    expect(hasCircleKeyInUse(circleId)).toBe(true);

    // A relay's different key, even wrapped to us, is never signed.
    const forged = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    expect(signOwnWrap(circleId, ME, 1, forged.encryptedKey, forged.eph)).toBeNull();
  });

  /**
   * A key taken on trust at first contact is never signed as ours or handed
   * to anyone from here; only this account's own signature on the same key
   * lifts that, never a member's.
   */
  it('a key taken on trust is not signed or handed on until our own signature on it arrives', () => {
    const circleId = newCircleId();
    const key = sodium.randombytes_buf(32);
    const unsigned = wrapKey(key, getMyPublicKeyHex());
    storeCircleKey(circleId, unsigned.encryptedKey, unsigned.eph, { senderUserId: ME, recipientUserId: ME, keyVersion: 1, allowFirstContact: true });
    expect(circleKeyTakenOnTrust(circleId, 1)).toBe(true);
    expect(activeKeyTakenOnTrust(circleId)).toBe(true);
    expect(signOwnWrap(circleId, ME, 1, unsigned.encryptedKey, unsigned.eph)).toBeNull();
    expect(() => wrapCircleKeyForMember(circleId, 'cc'.repeat(32), { senderUserId: ME, recipientUserId: BOB, keyVersion: 1 })).toThrow(/taken on trust/);

    // A pinned member's signed copy of the same key does not lift it. (A member
    // no other test has pinned, so this copy really is authenticated.)
    const member = 'eeeeeeee-0000-4000-8000-000000000001';
    const memberSeed = generateSigningKeypair().secretSeedBase64;
    importSigningPrivateKey(memberSeed);
    const memberSigningHex = getSigningPublicKeyHex();
    importSigningPrivateKey(mySeed);
    expect(pinMemberKeys(circleId, member, 'dd'.repeat(32), memberSigningHex)).toBeTruthy();
    const theirs = wrapKey(key, getMyPublicKeyHex());
    let lifted = false;
    const before = circleKeyTakenOnTrust(circleId, 1);
    storeCircleKey(circleId, theirs.encryptedKey, theirs.eph, {
      senderUserId: member, recipientUserId: ME, keyVersion: 1,
      wrapSignatureHex: signAs(memberSeed, { sender: member, recipient: ME, circleId, version: 1, wrap: theirs, domain: DOMAIN_CIRCLE_MEMBER_WRAP }),
    });
    lifted = before && !circleKeyTakenOnTrust(circleId, 1);
    expect(lifted).toBe(false);
    // …and that copy was authenticated: a forged signature from the pinned member is refused.
    const forged = wrapKey(key, getMyPublicKeyHex());
    expect(() => storeCircleKey(circleId, forged.encryptedKey, forged.eph, {
      senderUserId: member, recipientUserId: ME, keyVersion: 1, wrapSignatureHex: 'ab'.repeat(64),
    })).toThrow(CircleKeyRefusedError);

    // Our own signature on the same key does.
    const ours = wrapKey(key, getMyPublicKeyHex());
    storeCircleKey(circleId, ours.encryptedKey, ours.eph, {
      senderUserId: ME, recipientUserId: ME, keyVersion: 1,
      wrapSignatureHex: signAs(mySeed, { sender: ME, recipient: ME, circleId, version: 1, wrap: ours, domain: DOMAIN_CIRCLE_MEMBER_WRAP }),
    });
    expect(circleKeyTakenOnTrust(circleId, 1)).toBe(false);
    // An unsigned copy of the key now held that way marks nothing again.
    storeCircleKey(circleId, unsigned.encryptedKey, unsigned.eph, { senderUserId: ME, recipientUserId: ME, keyVersion: 1 });
    expect(circleKeyTakenOnTrust(circleId, 1)).toBe(false);
    expect(signOwnWrap(circleId, ME, 1, unsigned.encryptedKey, unsigned.eph)).toMatch(/^[0-9a-f]{128}$/);
    expect(() => wrapCircleKeyForMember(circleId, 'cc'.repeat(32), { senderUserId: ME, recipientUserId: BOB, keyVersion: 1 })).not.toThrow();
  });

  it('the mark outlives a reload; a key authenticated at first contact is never marked', () => {
    const marked = newCircleId();
    const unsigned = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    storeCircleKey(marked, unsigned.encryptedKey, unsigned.eph, { senderUserId: ME, recipientUserId: ME, keyVersion: 1, allowFirstContact: true });
    const clean = newCircleId();
    const signed = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    storeCircleKey(clean, signed.encryptedKey, signed.eph, {
      senderUserId: ME, recipientUserId: ME, keyVersion: 1,
      wrapSignatureHex: signAs(mySeed, { sender: ME, recipient: ME, circleId: clean, version: 1, wrap: signed, domain: DOMAIN_CIRCLE_MEMBER_WRAP }),
    });
    loadPinnedKeysFromStorage(OTHER_USER);
    loadPinnedKeysFromStorage(ME);
    expect(circleKeyTakenOnTrust(marked, 1)).toBe(true);
    expect(circleKeyTakenOnTrust(clean, 1)).toBe(false);
  });

  it('only a key held BEFORE this page load counts as held for signing', () => {
    const circleId = newCircleId();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, { senderUserId: ME, recipientUserId: ME, keyVersion: 1, allowFirstContact: true });
    expect(heldBeforeThisLoad(circleId, 1)).toBe(false); // first accepted in this load

    // A later load: the memory is read back from storage.
    deleteCircleKey(circleId);
    loadPinnedKeysFromStorage(OTHER_USER);
    loadPinnedKeysFromStorage(ME);
    storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, { senderUserId: ME, recipientUserId: ME, keyVersion: 1 });
    expect(heldBeforeThisLoad(circleId, 1)).toBe(true);
  });

  // --- Identity pins -------------------------------------------------------

  it('a peer pinned in one circle is not first contact in the next', () => {
    const a = newCircleId();
    const b = newCircleId();
    const sharing = 'ab'.repeat(32);
    const signing = 'cd'.repeat(32);
    // Never seen anywhere: EVE is known from an earlier case.
    expect(pinMemberKeys(a, CAROL, sharing, signing).state).toBe('NewPinning');

    expect(checkMemberKeys(b, CAROL, sharing, signing).state).toBe('Matched');
    // A substituted key in a brand-new circle is an alarm, and is NOT recorded.
    expect(pinMemberKeys(b, CAROL, 'ef'.repeat(32), signing).state).toBe('ChangedSharing');
    expect(getPinnedKeys(b, CAROL)).toBeNull();
    expect(pinMemberKeys(b, CAROL, sharing, signing).state).toBe('Matched');
    expect(getPinnedKeys(b, CAROL)?.sharingPubkeyHex).toBe(sharing);

    // Approving a change updates the identity pin too.
    approveMemberKeyChange(a, CAROL, 'ef'.repeat(32), signing);
    const c = newCircleId();
    expect(checkMemberKeys(c, CAROL, 'ef'.repeat(32), signing).state).toBe('Matched');
  });

  it('pins and key memory survive a same-account re-login (namespaced, kept on disk)', () => {
    const circleId = newCircleId();
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    loadPinnedKeysFromStorage(OTHER_USER); // another account: separate namespace
    expect(getPinnedKeys(circleId, BOB)).toBeNull();
    loadPinnedKeysFromStorage(ME);
    expect(getPinnedKeys(circleId, BOB)?.signingPubkeyHex).toBe(bobSigningHex);
  });
});
