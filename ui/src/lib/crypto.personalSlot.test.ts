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
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import {
  __deletePersonalKeyForTests, __forgetPersonalSlotForTests,
  initCrypto, importPrivateKey, importSigningPrivateKey, loadPinnedKeysFromStorage,
  getMyPublicKeyHex, storeSelfKey, storeCircleKey, encryptData, getActiveKeyVersion, hasSelfKey,
  wrapCircleKeyForMember, createKeyChainLink, createKeyChainLinkDown, prepareCircleCreation,
  finalizeCircleCreation, finalizeNewCircle, circleIdKnownHere, noteCircleKeyVersion, signOwnWrap,
  heldCircleKeyVersions, dropHeldCircleKey, addVerifiedCircleKey, deleteCircleKey, forgetCircle,
  getKeyVersionFloor, hasCircleKeyInUse, hasCircleKey, selfKeyTakenOnTrust, CircleKeyRefusedError,
  wrapAvatarKeyForCircle, unwrapAvatarKeyForCircle, wrapAvatarKeyForSelf, unwrapAvatarKeyForSelf,
  generateAvatarKey, aadV2Context,
  SELF_CIRCLE_ID, DOMAIN_CIRCLE_MEMBER_WRAP, DOMAIN_ROTATION_MEMBER_WRAP,
  type EncryptedData,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import { readCode } from './readCode.fixture';

/**
 * The personal key lives in the circle-key map under the nil id, so every
 * key-store function that hands a circle's key out, replaces it, drops it or
 * forgets it refuses the personal key's slot, in any spelling, whoever calls
 * it. Each rule is tested on its own, with real libsodium and a personal key
 * whose bytes the test knows: each test shows the refusal and that the key in
 * use is still those bytes.
 */

const NIL = SELF_CIRCLE_ID;
const NIL_BARE = NIL.replace(/-/g, '');
const PUPPET_SHARING_SECRET = new Uint8Array(32).fill(7);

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

let sodium: typeof import('libsodium-wrappers-sumo').default;
let mySecret: Uint8Array;
let puppetHex = '';
let personalKey: Uint8Array;
let me = '';
let userCounter = 0;
let circleCounter = 0;

/** A fresh account namespace per test: pins, key memory and the personal copy's state start empty. */
const newUserId = () => `11111111-2222-4333-8444-${String(++userCounter).padStart(12, '0')}`;
const newCircleId = () => `cccccccc-2222-4333-8444-${String(++circleCounter).padStart(12, '0')}`;

function wrapKey(key: Uint8Array, recipientHex: string): { encryptedKey: EncryptedData; eph: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(recipientHex));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return { encryptedKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, eph: sodium.to_hex(eph.publicKey) };
}

function openWrap(secret: Uint8Array, w: { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string }): Uint8Array | null {
  try {
    const shared = sodium.crypto_scalarmult(secret, sodium.from_hex(w.ephemeralPublicKey));
    const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(w.encryptedCircleKey.ciphertext), null, sodium.from_hex(w.encryptedCircleKey.nonce), wrapping);
  } catch {
    return null;
  }
}

function openSealed(key: Uint8Array, sealed: EncryptedData): string | null {
  try {
    return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(sealed.ciphertext), null, sodium.from_hex(sealed.nonce), key));
  } catch {
    return null;
  }
}

/** Whether a signing call gave a signature (null or a throw: none). */
function signs(sign: () => string | null): boolean {
  try {
    return sign() !== null;
  } catch {
    return false;
  }
}

/** The personal key in use is still the account's own: new personal data seals under it, at v1. */
function expectPersonalKeyUntouched() {
  expect(getActiveKeyVersion(NIL), 'the personal key in use is still v1').toBe(1);
  expect(openSealed(personalKey, encryptData(NIL, 'a personal fix')), 'new personal data seals under the account\'s own key').toBe('a personal fix');
}

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
  mySecret = sodium.randombytes_buf(32);
  importPrivateKey(sodium.to_base64(mySecret, sodium.base64_variants.ORIGINAL));
  importSigningPrivateKey(generateSigningKeypair().secretSeedBase64);
  puppetHex = sodium.to_hex(sodium.crypto_scalarmult_base(PUPPET_SHARING_SECRET));
  personalKey = sodium.randombytes_buf(32);
});

beforeEach(() => {
  me = newUserId();
  loadPinnedKeysFromStorage(me);
  __deletePersonalKeyForTests();
  __forgetPersonalSlotForTests();
  storeSelfKey(new Uint8Array(personalKey));
  expectPersonalKeyUntouched();
});

describe('the key store refuses the personal key\'s slot as a circle', () => {
  it('wrapCircleKeyForMember: the personal key is never wrapped to anyone else, nor signed over as a circle', () => {
    expect(() => wrapCircleKeyForMember(NIL, puppetHex, { senderUserId: me, recipientUserId: newUserId(), keyVersion: 1, domain: DOMAIN_CIRCLE_MEMBER_WRAP }))
      .toThrow(/personal key/);
    expect(() => wrapCircleKeyForMember(NIL, puppetHex)).toThrow(/personal key/);
    // A rotation's new key held under its temp id, signed over the nil id (wrapFor for a nil "circle").
    const temp = prepareCircleCreation().tempCircleId;
    for (const signCircleId of [NIL, NIL_BARE, `{${NIL}}`]) {
      expect(() => wrapCircleKeyForMember(temp, puppetHex, { senderUserId: me, recipientUserId: newUserId(), keyVersion: 2, domain: DOMAIN_ROTATION_MEMBER_WRAP, signCircleId }), signCircleId)
        .toThrow(/personal key/);
    }
    // Our own copy for our own key, labelled someone else, or signed over as a circle: refused too.
    expect(() => wrapCircleKeyForMember(NIL, getMyPublicKeyHex(), { senderUserId: me, recipientUserId: newUserId(), keyVersion: 1 })).toThrow(/personal key/);
    expect(() => wrapCircleKeyForMember(NIL, getMyPublicKeyHex(), { senderUserId: me, recipientUserId: me, keyVersion: 1, signCircleId: NIL })).toThrow(/personal key/);
    deleteCircleKey(temp);
    expectPersonalKeyUntouched();
  });

  it('wrapCircleKeyForMember: our own copy for our own key still goes (republishPersonalCopy), and opens to the personal key', () => {
    const own = wrapCircleKeyForMember(NIL, getMyPublicKeyHex(), { senderUserId: me, recipientUserId: me, keyVersion: 1, domain: DOMAIN_CIRCLE_MEMBER_WRAP });
    const opened = openWrap(mySecret, own);
    expect(opened && sodium.memcmp(opened, personalKey)).toBe(true);
  });

  it('createKeyChainLink: never the personal key sealed under a new key, nor a key sealed under it', () => {
    const temp = prepareCircleCreation().tempCircleId;
    expect(createKeyChainLink(NIL, temp, 1)).toBeNull();
    const circle = newCircleId();
    finalizeCircleCreation(prepareCircleCreation().tempCircleId, circle, 1);
    expect(createKeyChainLink(circle, NIL, 1)).toBeNull();
    expect(createKeyChainLink(circle, temp, 1), 'a circle\'s own link still goes').not.toBeNull();
    deleteCircleKey(temp);
    expectPersonalKeyUntouched();
  });

  it('createKeyChainLinkDown: never the personal key under a rotation\'s new key', () => {
    const temp = prepareCircleCreation().tempCircleId;
    expect(createKeyChainLinkDown(NIL, temp, 2, 1)).toBeNull();
    deleteCircleKey(temp);
    expectPersonalKeyUntouched();
  });

  it('finalizeCircleCreation: a key minted here never goes into the personal key\'s slot; the new key is dropped', () => {
    for (const spelling of [NIL, NIL_BARE]) {
      const temp = prepareCircleCreation().tempCircleId;
      expect(() => finalizeCircleCreation(temp, spelling, 2), spelling).toThrow(/personal key/);
      expect(hasCircleKeyInUse(temp), 'the new key is dropped').toBe(false);
      expect(hasCircleKey(spelling === NIL ? NIL_BARE : spelling)).toBe(false);
    }
    expectPersonalKeyUntouched();
  });

  it('circleIdKnownHere: the personal key\'s slot counts as known, even where nothing is held or remembered for it', () => {
    __deletePersonalKeyForTests();
    __forgetPersonalSlotForTests();
    for (const spelling of [NIL, NIL_BARE, NIL.toUpperCase()]) expect(circleIdKnownHere(spelling), spelling).toBe(true);
    const temp = prepareCircleCreation().tempCircleId;
    expect(finalizeNewCircle(temp, NIL_BARE), 'nothing installed').toBe(false);
    expect(hasCircleKeyInUse(temp)).toBe(false);
    expect(hasSelfKey()).toBe(false);
    expect(circleIdKnownHere(newCircleId()), 'a new circle\'s id is not known').toBe(false);
  });

  it('noteCircleKeyVersion: a listed nil "circle" at v2 never switches the personal key off', () => {
    noteCircleKeyVersion(NIL, 2);
    expectPersonalKeyUntouched();
  });

  it('storeCircleKey: the nil id in another spelling is refused, even carrying the personal key\'s own bytes', () => {
    for (const spelling of [NIL_BARE, `{${NIL}}`]) {
      const w = wrapKey(personalKey, getMyPublicKeyHex());
      expect(() => storeCircleKey(spelling, w.encryptedKey, w.eph, { senderUserId: me, recipientUserId: me, keyVersion: 1 }), spelling)
        .toThrow(CircleKeyRefusedError);
      expect(() => storeCircleKey(spelling, w.encryptedKey, w.eph, { senderUserId: me, recipientUserId: me, keyVersion: 1 }), spelling)
        .toThrow(/personal key's slot/);
      expect(hasCircleKey(spelling), 'nothing held under that spelling').toBe(false);
      // Nothing held, nothing signed: a self key taken on trust is not one to sign with.
      expect(signs(() => signOwnWrap(spelling, me, 1, w.encryptedKey, w.eph)), spelling).toBe(false);
    }
    expectPersonalKeyUntouched();
  });

  it('signOwnWrap: a personal key taken on trust is never signed, whoever asks', () => {
    __deletePersonalKeyForTests();
    __forgetPersonalSlotForTests();
    const w = wrapKey(personalKey, getMyPublicKeyHex());
    storeCircleKey(NIL, w.encryptedKey, w.eph, { recipientUserId: me, keyVersion: 1 });
    expect(selfKeyTakenOnTrust(), 'first contact, unsigned: on trust').toBe(true);
    expect(signOwnWrap(NIL, me, 1, w.encryptedKey, w.eph)).toBeNull();
  });

  it('signOwnWrap: our own personal key, held and not on trust, is still signed', () => {
    const w = wrapKey(personalKey, getMyPublicKeyHex());
    expect(signOwnWrap(NIL, me, 1, w.encryptedKey, w.eph)).toMatch(/^[0-9a-f]{128}$/);
  });

  it('the records\' key store never sees, drops or adds to the personal key', () => {
    expect(heldCircleKeyVersions(NIL)).toEqual([]);
    expect(heldCircleKeyVersions(NIL_BARE)).toEqual([]);
    expect(dropHeldCircleKey(NIL, 1)).toBe(false);
    expect(addVerifiedCircleKey(NIL, 2, sodium.randombytes_buf(32))).toBe(false);
    expectPersonalKeyUntouched();
  });

  it('deleteCircleKey and forgetCircle: leaving a nil "circle" never erases the personal key or its memory', () => {
    for (const spelling of [NIL, NIL_BARE]) {
      expect(deleteCircleKey(spelling), spelling).toBe(false);
      forgetCircle(spelling);
      expect(getKeyVersionFloor(NIL), `${spelling}: the personal key's memory is kept`).toBe(1);
    }
    expect(hasSelfKey()).toBe(true);
    expectPersonalKeyUntouched();
  });

  it('wrapAvatarKeyForCircle and unwrapAvatarKeyForCircle: the personal key never wraps or opens a picture\'s key as a circle\'s', () => {
    const avatar = 'dddddddd-2222-4333-8444-000000000001';
    const avatarKey = generateAvatarKey();
    for (const spelling of [NIL, NIL_BARE, NIL.toUpperCase(), `{${NIL}}`, `urn:uuid:${NIL}`]) {
      expect(() => wrapAvatarKeyForCircle(spelling, avatarKey, me, avatar), spelling).toThrow(/personal key/);
      // A wrap that would open, were the slot a circle.
      const nonce = sodium.randombytes_buf(24);
      const aad = aadV2Context('pingolin.aad.v2.avatar_wrap_circle', NIL, 1, me, avatar);
      const wrapped = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_hex(avatarKey), aad, null, nonce, personalKey);
      expect(sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrapped, aad, nonce, personalKey))).toBe(avatarKey);
      expect(() => unwrapAvatarKeyForCircle(spelling, 1, me, avatar, nonce, wrapped), spelling).toThrow(/personal key/);
    }
    // The owner's own wrap is the personal key's only use here.
    const own = wrapAvatarKeyForSelf(avatarKey, me, avatar);
    expect(unwrapAvatarKeyForSelf(me, avatar, own.nonce, own.wrapped)).toBe(avatarKey);
    expectPersonalKeyUntouched();
  });
});

describe('the two test-only resets stay test-only', () => {
  /** Every production module under src/: no test file, and not crypto.ts, which defines them. */
  function productionSources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return productionSources(path);
      return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && path !== join(__dirname, 'crypto.ts') ? [path] : [];
    });
  }

  it('no production module reaches __deletePersonalKeyForTests or __forgetPersonalSlotForTests', () => {
    const sources = productionSources(join(__dirname, '..'));
    expect(sources.length).toBeGreaterThan(50);
    const users = sources.filter((path) => /__deletePersonalKeyForTests|__forgetPersonalSlotForTests/.test(readCode(path)));
    expect(users).toEqual([]);
  });
});
