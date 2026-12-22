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
  __deletePersonalKeyForTests,
  initCrypto, importPrivateKey, importSigningPrivateKey, getMyPublicKeyHex,
  getSigningPublicKeyHex, storeCircleKey, hasCircleKeyInUse, getKeyVersionFloor, holdsOrRemembersCircleKey,
  pinMemberKeys, checkMemberKeys, approveMemberKeyChange, getPinnedKeys, getIdentityPin, getPinnedKeysOrIdentity,
  retainMemberPins, forgetCircle, loadPinnedKeysFromStorage, signWrap, DOMAIN_ROTATION_MEMBER_WRAP,
  selfKeyTakenOnTrust, SELF_CIRCLE_ID, DOMAIN_CIRCLE_MEMBER_WRAP, circleKeyTakenOnTrust,
  type EncryptedData, type PinRecord,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * The pins, the circle key memory and the personal-copy state are kept by
 * canonical ids (the account's, the circle's and the member's), whatever
 * spelling a caller or the server has. Every pin function takes its ids through
 * canonicalId itself; an id that isn't a UUID throws, and its callers fail
 * closed. Blobs kept under another spelling of the account are adopted the
 * restrictive way, nothing dropped.
 *
 * Real libsodium, real storage semantics (an in-memory Storage).
 */

const ME = 'abcdef12-3456-4789-abcd-ef0123456789';
const OTHER_ACCOUNT = '0f0f0f0f-1111-4222-8333-444455556666';
const BOB = 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddd';
const CAROL = 'ca501ca5-0000-4000-8000-00000000ca51';
const upper = (id: string) => id.toUpperCase();
const bare = (id: string) => id.replace(/-/g, '');

const SHARING = 'cc'.repeat(32);
const SIGNING = 'dd'.repeat(32);
const OTHER_SHARING = 'ee'.repeat(32);

const PINS = (account: string) => `pingolin.pinned_keys.${account}`;
const MEMORY = (account: string) => `pingolin.circle_key_memory.${account}`;
const COPY = (account: string) => `pingolin.personal_copy_state.${account}`;

let backing: Map<string, string>;
let dropWritesTo: string | null = null;

function installStorage() {
  backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { if (k !== dropWritesTo) backing.set(k, String(v)); },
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

/** A fresh circle id, with letters in it (so a case matters), per use. */
function newCircleId(): string {
  circleCounter++;
  return `c1c1e0ab-0000-4000-8000-${String(circleCounter).padStart(12, '0')}`;
}

function wrapKey(key: Uint8Array, recipientHex: string): { encryptedKey: EncryptedData; eph: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(recipientHex));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return { encryptedKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, eph: sodium.to_hex(eph.publicKey) };
}

/** A wrap of a fresh key to this account at `version`, signed by Bob. */
function wrapFromBob(circleId: string, version: number, sender = BOB) {
  const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
  importSigningPrivateKey(bobSeed);
  let sig: string;
  try {
    sig = signWrap({
      domain: DOMAIN_ROTATION_MEMBER_WRAP, senderUserId: BOB, recipientUserId: ME, circleId, placeId: '',
      keyVersion: version, ephemeralPubkeyHex: wrap.eph, wrapNonceHex: wrap.encryptedKey.nonce, wrapCiphertextHex: wrap.encryptedKey.ciphertext,
    });
  } finally {
    importSigningPrivateKey(mySeed);
  }
  return () => storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, { senderUserId: sender, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: version });
}

const pin = (sharing: string, first: number, extra: Partial<PinRecord> = {}): PinRecord => ({
  sharingPubkeyHex: sharing, signingPubkeyHex: SIGNING, firstPinnedAt: first, lastVerifiedAt: first, ...extra,
});
const stored = (key: string) => JSON.parse(backing.get(key) ?? 'null');

describe('canonical ids at the pin and key-memory boundary', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    mySeed = generateSigningKeypair().secretSeedBase64;
    bobSeed = generateSigningKeypair().secretSeedBase64;
    importSigningPrivateKey(bobSeed);
    bobSigningHex = getSigningPublicKeyHex();
    importSigningPrivateKey(mySeed);
  });

  beforeEach(() => {
    dropWritesTo = null;
    backing.clear();
    // A fresh page for this account: switch away and back, reading storage again.
    loadPinnedKeysFromStorage(OTHER_ACCOUNT);
    loadPinnedKeysFromStorage(ME);
  });

  it('a pin kept for a member is found under any spelling of the member and the circle; other keys read as changed, never as first contact', () => {
    const circle = newCircleId();
    const elsewhere = newCircleId();
    expect(pinMemberKeys(circle, BOB, SHARING, SIGNING).state).toBe('NewPinning');
    for (const who of [BOB, upper(BOB), bare(BOB), bare(upper(BOB))]) {
      expect(getPinnedKeysOrIdentity(circle, who)?.sharingPubkeyHex, who).toBe(SHARING);
      expect(getPinnedKeysOrIdentity(elsewhere, who)?.sharingPubkeyHex, `identity pin for ${who}`).toBe(SHARING);
      expect(getIdentityPin(who)?.sharingPubkeyHex, who).toBe(SHARING);
      expect(getPinnedKeys(upper(circle), who)?.sharingPubkeyHex, who).toBe(SHARING);
      expect(checkMemberKeys(circle, who, OTHER_SHARING, SIGNING).state, who).toBe('ChangedSharing');
      expect(checkMemberKeys(elsewhere, who, OTHER_SHARING, SIGNING).state, `new circle, ${who}`).toBe('ChangedSharing');
    }
    // The same keys under another spelling are the same pin, stored once, canonical.
    expect(pinMemberKeys(upper(circle), upper(BOB), SHARING, SIGNING).state).toBe('Matched');
    expect(Object.keys(stored(PINS(ME))).sort()).toEqual([`${circle}:${BOB}`, `*:${BOB}`].sort());
    // An approved change under another spelling replaces the same pin.
    approveMemberKeyChange(circle, bare(upper(BOB)), OTHER_SHARING, SIGNING);
    expect(getPinnedKeys(circle, BOB)?.sharingPubkeyHex).toBe(OTHER_SHARING);
    expect(Object.keys(stored(PINS(ME))).sort()).toEqual([`${circle}:${BOB}`, `*:${BOB}`].sort());
  });

  it('retire, forget and "is it established" read every spelling of the circle; a listed id that isn\'t a UUID keeps no pin', () => {
    const circle = newCircleId();
    pinMemberKeys(circle, BOB, SHARING, SIGNING);
    pinMemberKeys(circle, CAROL, OTHER_SHARING, SIGNING);
    expect(retainMemberPins(upper(circle), [upper(BOB), 'not-a-uuid'])).toBe(1);
    expect(getPinnedKeys(circle, BOB)).not.toBeNull();
    expect(getPinnedKeys(circle, CAROL)).toBeNull();
    // An established circle under another spelling refuses an unpinned signer, as under its own.
    expect(wrapFromBob(upper(circle), 1, CAROL)).toThrow(/unpinned signer/);
    forgetCircle(upper(circle));
    expect(getPinnedKeys(circle, BOB)).toBeNull();
    expect(getIdentityPin(BOB), 'identity pins are kept').not.toBeNull();
  });

  it('a pin function called with an id that isn\'t a UUID throws, and its callers fail closed: no pin, no key taken', () => {
    const circle = newCircleId();
    for (const bad of ['bob', '', 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddz']) {
      expect(() => pinMemberKeys(circle, bad, SHARING, SIGNING), bad).toThrow();
      expect(() => checkMemberKeys(circle, bad, SHARING, SIGNING), bad).toThrow();
      expect(() => approveMemberKeyChange(circle, bad, SHARING, SIGNING), bad).toThrow();
      expect(() => getPinnedKeys(circle, bad), bad).toThrow();
      expect(() => getIdentityPin(bad), bad).toThrow();
      expect(() => getPinnedKeysOrIdentity(circle, bad), bad).toThrow();
    }
    for (const badCircle of ['circle-1', 'c1']) {
      expect(() => pinMemberKeys(badCircle, BOB, SHARING, SIGNING), badCircle).toThrow();
      expect(() => getPinnedKeysOrIdentity(badCircle, BOB), badCircle).toThrow();
      expect(() => forgetCircle(badCircle), badCircle).toThrow();
      expect(() => retainMemberPins(badCircle, [BOB]), badCircle).toThrow();
      expect(() => getKeyVersionFloor(badCircle), badCircle).toThrow();
    }
    expect(backing.get(PINS(ME)) ?? '{}', 'nothing was pinned').toBe('{}');
    // A wrap whose sender isn't a UUID: refused, and nothing is held for the circle.
    pinMemberKeys(circle, BOB, 'aa'.repeat(32), bobSigningHex);
    expect(wrapFromBob(circle, 1, 'bob')).toThrow();
    expect(hasCircleKeyInUse(circle)).toBe(false);
    expect(getKeyVersionFloor(circle)).toBe(0);
  });

  it('a wrap labelled as ours under another spelling of our id is our own: authenticated by our signature, not a first contact taken on trust', () => {
    for (const spelling of [upper(ME), bare(ME)]) {
      const circle = newCircleId();
      const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
      const sig = signWrap({
        domain: DOMAIN_CIRCLE_MEMBER_WRAP, senderUserId: ME, recipientUserId: ME, circleId: circle, placeId: '',
        keyVersion: 1, ephemeralPubkeyHex: wrap.eph, wrapNonceHex: wrap.encryptedKey.nonce, wrapCiphertextHex: wrap.encryptedKey.ciphertext,
      });
      storeCircleKey(circle, wrap.encryptedKey, wrap.eph, { senderUserId: spelling, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 1, allowFirstContact: true });
      expect(hasCircleKeyInUse(circle), spelling).toBe(true);
      expect(circleKeyTakenOnTrust(circle, 1), `${spelling}: ours, signed by us`).toBe(false);
    }
  });

  it('the key memory is one per circle, whatever the circle\'s spelling', () => {
    const circle = newCircleId();
    pinMemberKeys(circle, BOB, 'aa'.repeat(32), bobSigningHex);
    wrapFromBob(upper(circle), 1)();
    expect(getKeyVersionFloor(circle)).toBe(1);
    expect(getKeyVersionFloor(bare(upper(circle)))).toBe(1);
    expect(holdsOrRemembersCircleKey(circle)).toBe(true);
    expect(Object.keys(stored(MEMORY(ME)))).toEqual([circle]);
  });

  it('the same account under another spelling reads the same pins and key memory, and never writes under that spelling', () => {
    const circle = newCircleId();
    pinMemberKeys(circle, BOB, 'aa'.repeat(32), bobSigningHex);
    wrapFromBob(circle, 1)();
    for (const spelling of [upper(ME), bare(ME), bare(upper(ME))]) {
      loadPinnedKeysFromStorage(OTHER_ACCOUNT);
      expect(getPinnedKeys(circle, BOB), 'another account reads its own').toBeNull();
      loadPinnedKeysFromStorage(spelling);
      expect(getPinnedKeys(circle, BOB)?.signingPubkeyHex, spelling).toBe(bobSigningHex);
      expect(getKeyVersionFloor(circle), spelling).toBe(1);
      pinMemberKeys(circle, CAROL, OTHER_SHARING, SIGNING);
    }
    expect(Array.from(backing.keys()).filter((k) => k.includes(upper(ME)) || k.includes(bare(ME)))).toEqual([]);
    expect(stored(PINS(ME))[`${circle}:${CAROL}`]).toBeTruthy();
  });

  it('without an account nothing is read or written, the shared base key never', () => {
    backing.set('pingolin.pinned_keys', JSON.stringify({ [`${newCircleId()}:${BOB}`]: pin(SHARING, 1) }));
    expect(() => loadPinnedKeysFromStorage('not-a-uuid')).toThrow();
    expect(getIdentityPin(BOB), 'the shared base key is not read').toBeNull();
    const circle = newCircleId();
    pinMemberKeys(circle, CAROL, SHARING, SIGNING);
    expect(JSON.parse(backing.get('pingolin.pinned_keys')!)[`${circle}:${CAROL}`], 'nor written').toBeUndefined();
    expect(Array.from(backing.keys()).filter((k) => k.startsWith('pingolin.pinned_keys.'))).toEqual([]);
  });

  describe('blobs kept under another spelling of the account are adopted, nothing dropped', () => {
    const load = () => {
      loadPinnedKeysFromStorage(OTHER_ACCOUNT);
      loadPinnedKeysFromStorage(ME);
    };

    it('one other spelling alone: adopted, and removed once the canonical key reads back', () => {
      const circle = newCircleId();
      backing.set(PINS(upper(ME)), JSON.stringify({ [`${circle}:${BOB}`]: pin(SHARING, 10), [`*:${BOB}`]: pin(SHARING, 10) }));
      backing.set(MEMORY(upper(ME)), JSON.stringify({ [circle]: { floor: 2, commits: { 2: 'aa'.repeat(16) } } }));
      backing.set(COPY(upper(ME)), JSON.stringify({ retired: ['r1'], retiredPseudonyms: ['p1'], adoptedAt: 5 }));
      load();
      expect(getPinnedKeys(circle, BOB)?.sharingPubkeyHex).toBe(SHARING);
      expect(getKeyVersionFloor(circle)).toBe(2);
      expect(stored(COPY(ME))).toEqual({ retired: ['r1'], retiredPseudonyms: ['p1'], adoptedAt: 5 });
      for (const key of [PINS(upper(ME)), MEMORY(upper(ME)), COPY(upper(ME))]) expect(backing.has(key), key).toBe(false);
      expect(Array.from(backing.keys()).some((k) => k.endsWith('.premerge'))).toBe(false);
    });

    it('two spellings with nothing in conflict: the union of pins, key memory (floor, commitments, prev, trust) and the personal copy', () => {
      const c1 = newCircleId();
      const c2 = newCircleId();
      backing.set(PINS(ME), JSON.stringify({ [`${c1}:${BOB}`]: pin(SHARING, 10) }));
      backing.set(PINS(bare(ME)), JSON.stringify({ [`${c2}:${CAROL}`]: pin(OTHER_SHARING, 20), [`${c1}:${BOB}`]: pin(SHARING, 5, { lastVerifiedAt: 50 }) }));
      backing.set(MEMORY(ME), JSON.stringify({ [c1]: { floor: 1, commits: { 1: 'aa'.repeat(16) }, trust: [1] } }));
      backing.set(MEMORY(bare(ME)), JSON.stringify({ [c1]: { floor: 3, commits: { 3: 'cc'.repeat(16) }, prev: [3] } }));
      backing.set(COPY(ME), JSON.stringify({ onTrust: 'k1', retired: ['r1'], retiredPseudonyms: [], adoptedAt: 1 }));
      backing.set(COPY(bare(ME)), JSON.stringify({ retired: ['r2', 'r1'], retiredPseudonyms: ['p2'], adoptedAt: 9 }));
      load();
      expect(stored(PINS(ME))[`${c1}:${BOB}`]).toEqual(pin(SHARING, 5, { lastVerifiedAt: 50 }));
      expect(getPinnedKeys(c2, CAROL)?.sharingPubkeyHex).toBe(OTHER_SHARING);
      expect(stored(MEMORY(ME))[c1]).toEqual({ floor: 3, commits: { 1: 'aa'.repeat(16), 3: 'cc'.repeat(16) }, prev: [3], trust: [1] });
      expect(getKeyVersionFloor(c1)).toBe(3);
      expect(stored(COPY(ME))).toEqual({ onTrust: 'k1', retired: ['r1', 'r2'], retiredPseudonyms: ['p2'], adoptedAt: 9 });
      for (const key of [PINS(bare(ME)), MEMORY(bare(ME)), COPY(bare(ME))]) expect(backing.has(key), key).toBe(false);
    });

    it('a pin whose keys the spellings disagree on is marked conflict: changed for ANY keys (never a match, never first contact), vouching for nothing, until the person approves; every source copied to .premerge and kept', () => {
      const circle = newCircleId();
      const canonicalText = JSON.stringify({ [`${circle}:${BOB}`]: pin(SHARING, 200) });
      const otherText = JSON.stringify({ [`${upper(circle)}:${upper(BOB)}`]: pin(OTHER_SHARING, 100) });
      backing.set(PINS(ME), canonicalText);
      backing.set(PINS(upper(ME)), otherText);
      load();
      expect(stored(PINS(ME))[`${circle}:${BOB}`], 'the earlier record\'s keys and time, marked').toEqual({ ...pin(OTHER_SHARING, 100), lastVerifiedAt: 200, conflict: true });
      for (const keys of [SHARING, OTHER_SHARING, 'ab'.repeat(32)]) {
        expect(checkMemberKeys(circle, BOB, keys, SIGNING).state, keys).toBe('ChangedBoth');
        expect(pinMemberKeys(circle, BOB, keys, SIGNING).state, keys).toBe('ChangedBoth');
      }
      // Every caller that compares keys sees none: the send side asks, a wrap from them is refused.
      expect(getPinnedKeysOrIdentity(circle, BOB)).toMatchObject({ sharingPubkeyHex: '', signingPubkeyHex: '' });
      expect(getPinnedKeys(circle, BOB)).toMatchObject({ sharingPubkeyHex: '', signingPubkeyHex: '' });
      expect(wrapFromBob(circle, 1)).toThrow(/unpinned signer/);
      expect(backing.get(`${PINS(ME)}.premerge`)).toBe(canonicalText);
      expect(backing.get(`${PINS(upper(ME))}.premerge`)).toBe(otherText);
      expect(backing.get(PINS(upper(ME))), 'kept: it held a conflict').toBe(otherText);
      // The person's approval ends it: exactly those keys, a match from then on.
      approveMemberKeyChange(circle, BOB, SHARING, SIGNING);
      expect(checkMemberKeys(circle, BOB, SHARING, SIGNING).state).toBe('Matched');
      expect(stored(PINS(ME))[`${circle}:${BOB}`].conflict).toBeUndefined();

      // The other way round (the canonical key's is the earlier): marked the same.
      backing.clear();
      const later = JSON.stringify({ [`${circle}:${BOB}`]: pin(OTHER_SHARING, 300) });
      backing.set(PINS(ME), JSON.stringify({ [`${circle}:${BOB}`]: pin(SHARING, 100) }));
      backing.set(PINS(upper(ME)), later);
      load();
      expect(stored(PINS(ME))[`${circle}:${BOB}`]).toMatchObject({ sharingPubkeyHex: SHARING, firstPinnedAt: 100, conflict: true });
      expect(checkMemberKeys(circle, BOB, SHARING, SIGNING).state).toBe('ChangedBoth');
      expect(backing.get(PINS(upper(ME))), 'kept: it held a conflict').toBe(later);

      // A mark kept from before stays through another spelling with the same keys.
      backing.clear();
      backing.set(PINS(ME), JSON.stringify({ [`${circle}:${BOB}`]: pin(SHARING, 100, { conflict: true }) }));
      backing.set(PINS(upper(ME)), JSON.stringify({ [`${circle}:${BOB}`]: pin(SHARING, 50) }));
      load();
      expect(stored(PINS(ME))[`${circle}:${BOB}`]).toMatchObject({ sharingPubkeyHex: SHARING, firstPinnedAt: 50, conflict: true });
      expect(checkMemberKeys(circle, BOB, SHARING, SIGNING).state).toBe('ChangedBoth');
    });

    it('a version the spellings remember with other keys refuses every key; every source copied to .premerge and kept', () => {
      const circle = newCircleId();
      const memCanonical = JSON.stringify({ [circle]: { floor: 1, commits: { 1: 'aa'.repeat(16) } } });
      const memOther = JSON.stringify({ [upper(circle)]: { floor: 1, commits: { 1: 'bb'.repeat(16) } } });
      backing.set(MEMORY(ME), memCanonical);
      backing.set(MEMORY(upper(ME)), memOther);
      load();
      expect(stored(MEMORY(ME))[circle].commits[1]).not.toMatch(/^[0-9a-f]{32}$/);
      expect(backing.get(`${MEMORY(ME)}.premerge`)).toBe(memCanonical);
      expect(backing.get(`${MEMORY(upper(ME))}.premerge`)).toBe(memOther);
      expect(backing.get(MEMORY(upper(ME)))).toBe(memOther);
      // Bob, pinned: his v1 is refused whatever its key; his v2 is taken.
      pinMemberKeys(circle, BOB, 'aa'.repeat(32), bobSigningHex);
      expect(wrapFromBob(circle, 1)).toThrow(/DIFFERENT key bytes/);
      expect(hasCircleKeyInUse(circle)).toBe(false);
      wrapFromBob(circle, 2)();
      expect(getKeyVersionFloor(circle)).toBe(2);
    });

    it('self keys on trust under either spelling both stay on trust; nothing of the personal copy is discarded', () => {
      // A personal key taken on trust here (first contact, unsigned): its commitment is kept.
      __deletePersonalKeyForTests();
      const selfKey = sodium.randombytes_buf(32);
      const self = wrapKey(selfKey, getMyPublicKeyHex());
      storeCircleKey(SELF_CIRCLE_ID, self.encryptedKey, self.eph, { recipientUserId: ME, keyVersion: 1 });
      expect(selfKeyTakenOnTrust()).toBe(true);
      const commit = stored(COPY(ME)).onTrust as string;
      // The canonical spelling names another key on trust; the other spelling this one.
      backing.set(COPY(ME), JSON.stringify({ onTrust: 'k1', retired: [], retiredPseudonyms: [] }));
      backing.set(COPY(upper(ME)), JSON.stringify({ onTrust: commit, retired: ['r9'], retiredPseudonyms: [] }));
      load();
      expect(stored(COPY(ME))).toEqual({ onTrust: 'k1', onTrustAlso: [commit], retired: ['r9'], retiredPseudonyms: [] });
      expect(selfKeyTakenOnTrust(), 'still on trust').toBe(true);
      expect(backing.has(COPY(upper(ME))), 'nothing of it was discarded').toBe(false);
      expect(backing.has(`${COPY(upper(ME))}.premerge`)).toBe(false);
      // Our own signed copy of that key ends its mark, wherever the mark is kept; the other stays.
      const signed = wrapKey(selfKey, getMyPublicKeyHex());
      const sig = signWrap({
        domain: DOMAIN_CIRCLE_MEMBER_WRAP, senderUserId: ME, recipientUserId: ME, circleId: SELF_CIRCLE_ID, placeId: '',
        keyVersion: 1, ephemeralPubkeyHex: signed.eph, wrapNonceHex: signed.encryptedKey.nonce, wrapCiphertextHex: signed.encryptedKey.ciphertext,
      });
      storeCircleKey(SELF_CIRCLE_ID, signed.encryptedKey, signed.eph, { senderUserId: ME, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 1 });
      expect(selfKeyTakenOnTrust()).toBe(false);
      expect(stored(COPY(ME))).toEqual({ onTrust: 'k1', retired: ['r9'], retiredPseudonyms: [] });
    });

    it('an entry key spelled otherwise inside the canonical blob is made canonical', () => {
      const circle = newCircleId();
      backing.set(PINS(ME), JSON.stringify({ [`${upper(circle)}:${bare(BOB)}`]: pin(SHARING, 10), [`*:${upper(BOB)}`]: pin(SHARING, 10) }));
      backing.set(MEMORY(ME), JSON.stringify({ [bare(upper(circle))]: { floor: 4, commits: {} } }));
      load();
      expect(Object.keys(stored(PINS(ME))).sort()).toEqual([`${circle}:${BOB}`, `*:${BOB}`].sort());
      expect(getPinnedKeysOrIdentity(circle, BOB)?.sharingPubkeyHex).toBe(SHARING);
      expect(Object.keys(stored(MEMORY(ME)))).toEqual([circle]);
      expect(getKeyVersionFloor(circle)).toBe(4);
    });

    it('a merged write that doesn\'t read back removes nothing', () => {
      const circle = newCircleId();
      const text = JSON.stringify({ [`${circle}:${BOB}`]: pin(SHARING, 10) });
      backing.set(PINS(upper(ME)), text);
      dropWritesTo = PINS(ME);
      load();
      expect(getPinnedKeys(circle, BOB)?.sharingPubkeyHex, 'this load uses it').toBe(SHARING);
      expect(backing.get(PINS(upper(ME)))).toBe(text);
      expect(backing.has(PINS(ME))).toBe(false);
    });
  });
});
