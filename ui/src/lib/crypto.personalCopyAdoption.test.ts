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
  initCrypto, importPrivateKey, importSigningPrivateKey, clearAllKeys,
  getMyPublicKeyHex, storeCircleKey, loadPinnedKeysFromStorage, deleteCircleKey,
  signWrap, deriveUserPseudonymFromKey, heldSelfKeyPseudonym, SELF_CIRCLE_ID,
  DOMAIN_CIRCLE_MEMBER_WRAP, installSigningKeyFromSharingKey, selfKeyTakenOnTrust,
  personalCopyVerdict, checkPublishedPersonalCopy, decryptData, encryptData,
  type EncryptedData, type PublishedPersonalCopy,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * Personal history repairs itself, and a server-chosen key must never
 * get in on the way.
 *
 * A browser holding a personal key that is not the one the account's data is
 * written under adopts the copy the server serves, but only when all of these
 * hold:
 *   (a) the key held here is not the one the data is under (the account's
 *       recorded `user_pseudonym`);
 *   (b) the served copy is;
 *   (c) the served copy is signed by the account's own signing key, the real
 *       one: with only the stand-in loaded, nothing is adopted;
 * and adoption adds: the key moved off stays readable here, is never taken
 * back, and there is at most one adoption a day. Real libsodium, as in
 * crypto.selfWrap.test.ts: real signatures and real pseudonyms decide it.
 */

const ME = '11111111-1111-1111-1111-111111111111';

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
  (globalThis as { localStorage?: Storage }).localStorage = memoryStorage();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = memoryStorage();
}

let sodium: typeof import('libsodium-wrappers-sumo').default;

/** A copy of `key` for this account, wrapped as any device of ours wraps it. */
function wrapForMe(key: Uint8Array): { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return {
    encryptedCircleKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) },
    ephemeralPublicKey: sodium.to_hex(eph.publicKey),
  };
}

/** Our own signature over that copy, as the server serves it on the self-key read. */
function signedByMe(w: { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string }): string {
  return signWrap({
    domain: DOMAIN_CIRCLE_MEMBER_WRAP,
    senderUserId: ME,
    recipientUserId: ME,
    circleId: SELF_CIRCLE_ID,
    placeId: '',
    keyVersion: 1,
    ephemeralPubkeyHex: w.ephemeralPublicKey,
    wrapNonceHex: w.encryptedCircleKey.nonce,
    wrapCiphertextHex: w.encryptedCircleKey.ciphertext,
  });
}

function store(w: { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string }, sig: string, recorded?: string) {
  storeCircleKey(SELF_CIRCLE_ID, w.encryptedCircleKey, w.ephemeralPublicKey, {
    senderUserId: ME,
    recipientUserId: ME,
    wrapSignatureHex: sig,
    keyVersion: 1,
    recordedPseudonym: recorded,
  });
}

const copy = (w: { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string }, sig: string): PublishedPersonalCopy => ({
  encryptedKey: w.encryptedCircleKey,
  ephemeralPublicKey: w.ephemeralPublicKey,
  keyVersion: 1,
  wrapSignatureHex: sig,
});

const pseudonymOf = (key: Uint8Array) => deriveUserPseudonymFromKey(key, ME);

describe('when the personal copy is adopted, and that adoption only adds', () => {
  let dataKey: Uint8Array; // the key the account's personal data is under
  let strayKey: Uint8Array; // a key some other client minted over it
  let realSeed: string;
  let identity: string;

  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    identity = sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL);
    importPrivateKey(identity);
    realSeed = generateSigningKeypair().secretSeedBase64;
    importSigningPrivateKey(realSeed);
    loadPinnedKeysFromStorage(ME);
    dataKey = sodium.randombytes_buf(32);
    strayKey = sodium.randombytes_buf(32);
  });

  beforeEach(() => {
    // Every case starts with no adoption, no retired key, nothing on trust.
    localStorage.clear();
    importSigningPrivateKey(realSeed);
  });

  /** This browser holds `key` as its personal key (its first, our own signed copy) and has not adopted today. */
  const hold = (key: Uint8Array) => {
    clearAllKeys();
    localStorage.clear();
    sessionStorage.clear();
    importPrivateKey(identity);
    importSigningPrivateKey(realSeed);
    loadPinnedKeysFromStorage(ME);
    const w = wrapForMe(key);
    store(w, signedByMe(w));
    localStorage.clear();
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(key));
  };

  it("adopts the account's own signed copy of the data key over a stray one, and keeps the stray one readable", () => {
    hold(strayKey);
    // Something this browser sealed under the stray key before (a check-in, a place).
    const sealedEarlier = encryptData(SELF_CIRCLE_ID, 'written under the stray key');
    const served = wrapForMe(dataKey);
    expect(personalCopyVerdict(ME, copy(served, signedByMe(served)), pseudonymOf(dataKey))).toBe('adopt');
    expect(() => store(served, signedByMe(served), pseudonymOf(dataKey))).not.toThrow();
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(dataKey));
    // Adoption adds: what was sealed under the stray key still opens here.
    expect(decryptData(SELF_CIRCLE_ID, sealedEarlier)).toBe('written under the stray key');
  });

  it('never moves OFF the data key, even to our own signed copy of another', () => {
    hold(dataKey);
    const served = wrapForMe(strayKey);
    expect(personalCopyVerdict(ME, copy(served, signedByMe(served)), pseudonymOf(dataKey))).toBe('own-copy-matches');
    expect(() => store(served, signedByMe(served), pseudonymOf(dataKey))).toThrow(/DIFFERENT key bytes/);
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(dataKey));
  });

  it('refuses a served copy that is not the data key either — "another device sent last", no report', () => {
    hold(strayKey);
    const served = wrapForMe(sodium.randombytes_buf(32));
    expect(personalCopyVerdict(ME, copy(served, signedByMe(served)), pseudonymOf(dataKey))).toBe('pseudonym-mismatch');
    expect(() => store(served, signedByMe(served), pseudonymOf(dataKey))).toThrow(/DIFFERENT key bytes/);
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(strayKey));
  });

  it('refuses the data key unsigned, or signed by anyone but us — a server-chosen key never gets in', () => {
    hold(strayKey);
    const unsigned = wrapForMe(dataKey);
    expect(personalCopyVerdict(ME, copy(unsigned, ''), pseudonymOf(dataKey))).toBe('unsigned');
    expect(() => store(unsigned, '', pseudonymOf(dataKey))).toThrow();
    const forged = wrapForMe(dataKey);
    const stranger = sodium.crypto_sign_keypair();
    const bogus = sodium.to_hex(sodium.crypto_sign_detached(sodium.randombytes_buf(32), stranger.privateKey));
    expect(personalCopyVerdict(ME, copy(forged, bogus), pseudonymOf(dataKey))).toBe('signature-invalid');
    expect(() => store(forged, bogus, pseudonymOf(dataKey))).toThrow();
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(strayKey));
  });

  it('with only the stand-in signing key, nothing is adopted (it cannot check our signature)', () => {
    hold(strayKey);
    installSigningKeyFromSharingKey();
    const served = wrapForMe(dataKey);
    const sig = (() => {
      importSigningPrivateKey(realSeed);
      const s = signedByMe(served);
      installSigningKeyFromSharingKey();
      return s;
    })();
    expect(personalCopyVerdict(ME, copy(served, sig), pseudonymOf(dataKey))).toBe('no-signing-key');
    expect(() => store(served, sig, pseudonymOf(dataKey))).toThrow();
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(strayKey));
  });

  it('with nothing recorded, nothing replaces the key held here (sdk NothingRecorded)', () => {
    hold(strayKey);
    const served = wrapForMe(dataKey);
    expect(personalCopyVerdict(ME, copy(served, signedByMe(served)), undefined)).toBe('nothing-recorded');
    expect(() => store(served, signedByMe(served), undefined)).toThrow(/DIFFERENT key bytes/);
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(strayKey));
  });

  it('adopts at most once a day, and never takes a retired key back', () => {
    hold(strayKey);
    const served = wrapForMe(dataKey);
    store(served, signedByMe(served), pseudonymOf(dataKey));
    // The record flips back to the stray key (two genuine keys, the server
    // replaying an old copy): not taken back, and it would be too soon anyway.
    const back = wrapForMe(strayKey);
    expect(personalCopyVerdict(ME, copy(back, signedByMe(back)), pseudonymOf(strayKey))).toBe('retired-key');
    expect(() => store(back, signedByMe(back), pseudonymOf(strayKey))).toThrow(/DIFFERENT key bytes/);
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(dataKey));
    // A third genuine key the same day: too soon.
    const third = sodium.randombytes_buf(32);
    const next = wrapForMe(third);
    expect(personalCopyVerdict(ME, copy(next, signedByMe(next)), pseudonymOf(third))).toBe('too-soon');
    expect(() => store(next, signedByMe(next), pseudonymOf(third))).toThrow(/DIFFERENT key bytes/);
  });

  it('a copy that does not open here raises the flag (cannot-open)', () => {
    hold(strayKey);
    const eph = sodium.crypto_box_keypair();
    const garbage: PublishedPersonalCopy = {
      encryptedKey: { nonce: sodium.to_hex(sodium.randombytes_buf(24)), ciphertext: sodium.to_hex(sodium.randombytes_buf(48)) },
      ephemeralPublicKey: sodium.to_hex(eph.publicKey),
      keyVersion: 1,
    };
    const signed = { ...garbage, wrapSignatureHex: signedByMe({ encryptedCircleKey: garbage.encryptedKey, ephemeralPublicKey: garbage.ephemeralPublicKey }) };
    expect(personalCopyVerdict(ME, signed, pseudonymOf(dataKey))).toBe('cannot-open');
  });

  it("the holder's check: opens / unsigned / cannot-open / opens to a different key", () => {
    hold(dataKey);
    const same = wrapForMe(dataKey);
    expect(checkPublishedPersonalCopy(ME, copy(same, signedByMe(same)))).toBe('opens');
    expect(checkPublishedPersonalCopy(ME, copy(same, ''))).toBe('unsigned');
    const other = wrapForMe(strayKey);
    expect(checkPublishedPersonalCopy(ME, copy(other, signedByMe(other)))).toBe('opens-to-different-key');
    const eph = sodium.crypto_box_keypair();
    expect(checkPublishedPersonalCopy(ME, {
      encryptedKey: { nonce: sodium.to_hex(sodium.randombytes_buf(24)), ciphertext: sodium.to_hex(sodium.randombytes_buf(48)) },
      ephemeralPublicKey: sodium.to_hex(eph.publicKey),
      keyVersion: 1,
    })).toBe('cannot-open');
  });

  it('a first key taken without our signature is marked on trust, and cleared by our own signed copy of it', () => {
    // A browser that never held a personal key: nothing held, nothing remembered.
    clearAllKeys();
    localStorage.clear();
    importPrivateKey(identity);
    importSigningPrivateKey(realSeed);
    loadPinnedKeysFromStorage(ME);
    // A browser that held no personal key at all takes the first one on trust.
    const first = wrapForMe(dataKey);
    storeCircleKey(SELF_CIRCLE_ID, first.encryptedCircleKey, first.ephemeralPublicKey, {
      senderUserId: ME,
      recipientUserId: ME,
      wrapSignatureHex: '',
      keyVersion: 1,
      allowFirstContact: true,
    });
    expect(heldSelfKeyPseudonym(ME)).toBe(pseudonymOf(dataKey));
    expect(selfKeyTakenOnTrust()).toBe(true);
    // Our own valid signature on a copy that opens to the same key clears it.
    const signed = wrapForMe(dataKey);
    store(signed, signedByMe(signed));
    expect(selfKeyTakenOnTrust()).toBe(false);
  });
});
