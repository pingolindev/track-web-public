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
  __deletePersonalKeyForTests, __forgetPersonalSlotForTests,
  initCrypto, importPrivateKey, importSigningPrivateKey,
  getMyPublicKeyHex, getSigningPublicKeyHex, storeCircleKey, importKeyChain, hasCircleKeyInUse, hasCircleKey,
  deleteCircleKey, encryptData, decryptData, getActiveKeyVersion, newestHeldKeyVersion, pinMemberKeys,
  loadPinnedKeysFromStorage, signWrap, forgetCircle, clearAllKeys, configureRecordGate, refreshKeyViews,
  heldCircleKeyVersions, dropHeldCircleKey, addVerifiedCircleKey, CircleKeyRefusedError, SELF_CIRCLE_ID,
  DOMAIN_ROTATION_MEMBER_WRAP, prepareCircleCreation, finalizeCircleCreation, finalizeNewCircle, circleIdKnownHere, newCircleInstallable, encryptDataV2, type EncryptedData, type RecordGate,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import type { LinkRule } from './refreshImport';

/**
 * The records' gate in lib/crypto. Which version a circle seals under
 * (unknown: nothing; recorded: the accepted one; legacy: the active one),
 * what becomes of a stored copy, the link rules of importKeyChain, and the
 * engine's view of the keys (held / drop / add-verified). The gate here is a
 * stand-in with scripted answers; lib/refreshRecords wires the real engine.
 */

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';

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
let counter = 0;
const newCircleId = () => `bbbbbbbb-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

function wrapKey(key: Uint8Array, recipientHex: string): { encryptedKey: EncryptedData; eph: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(recipientHex));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return { encryptedKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, eph: sodium.to_hex(eph.publicKey) };
}

/** A wrap of `key` at `version`, signed by Bob (pinned in the circle), stored. */
function storeFromBob(circleId: string, key: Uint8Array, version: number) {
  const wrap = wrapKey(key, getMyPublicKeyHex());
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
  storeCircleKey(circleId, wrap.encryptedKey, wrap.eph, { senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: version });
}

function openWith(key: Uint8Array, data: EncryptedData): string {
  return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(data.ciphertext), null, sodium.from_hex(data.nonce), key));
}

function link(fromKey: Uint8Array, toKey: Uint8Array, from: number, to: number) {
  const nonce = sodium.randombytes_buf(24);
  return {
    from_version: from,
    to_version: to,
    nonce: sodium.to_hex(nonce),
    encrypted_key: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(toKey, null, null, nonce, fromKey)),
  };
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

// The stand-in gate, scripted per test.
type Decision = ReturnType<RecordGate['sealing']>;
let decide: (circleId: string) => Decision = () => ({ kind: 'legacy' });
let contradicts: (circleId: string, version: number, key: Uint8Array) => boolean = () => false;
let rule: (circleId: string, from: number, to: number) => LinkRule = () => ({ rule: 'legacy' });
const calls = { arrived: [] as Array<[string, number]>, forgot: [] as string[], cleared: 0 };
/** Whether the kept record state can be read. */
const keptReadable = { value: true };

/** What the records do when a key arrives (the engine may accept a reference version). */
let onArrived: (circleId: string, version: number) => void = () => {};

describe('the records\' gate in lib/crypto', () => {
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
    configureRecordGate({
      sealing: (id) => decide(id),
      contradicts: (id, v, k) => contradicts(id, v, k),
      keyArrived: (id, v) => { calls.arrived.push([id, v]); onArrived(id, v); },
      linkRule: (id, f, t) => rule(id, f, t),
      forget: (id) => { calls.forgot.push(id); },
      keptReadable: () => keptReadable.value,
      clear: () => { calls.cleared++; },
    });
  });

  beforeEach(() => {
    importSigningPrivateKey(mySeed);
    loadPinnedKeysFromStorage(ME);
    decide = () => ({ kind: 'legacy' });
    contradicts = () => false;
    rule = () => ({ rule: 'legacy' });
    calls.arrived = [];
    calls.forgot = [];
    onArrived = () => {};
  });

  afterAll(() => configureRecordGate(null));

  it('unknown (nothing kept, no import yet in this load): nothing is sealed, history still reads', () => {
    const { circleId, keys } = circleWith([1]);
    const sealed = encryptData(circleId, 'before');
    decide = () => ({ kind: 'unknown' });
    refreshKeyViews([circleId]);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    expect(getActiveKeyVersion(circleId)).toBeNull();
    expect(hasCircleKey(circleId), 'a key is held, to read with').toBe(true);
    expect(decryptData(circleId, sealed)).toBe('before');
    expect(() => encryptData(circleId, 'after')).toThrow();
    expect(newestHeldKeyVersion(circleId)).toBe(1);
    void keys;
  });

  it('recorded: only the ACCEPTED version seals, whatever newer keys are held; none accepted: nothing; legacy: today\'s rule', () => {
    const { circleId, keys } = circleWith([1, 2, 3]);
    decide = () => ({ kind: 'recorded', version: 2 });
    refreshKeyViews([circleId]);
    expect(getActiveKeyVersion(circleId)).toBe(2);
    const sealed = encryptData(circleId, 'under v2');
    expect(openWith(keys.get(2)!, sealed)).toBe('under v2');
    expect(() => openWith(keys.get(3)!, sealed)).toThrow();
    expect(newestHeldKeyVersion(circleId), 'held, for reading').toBe(3);
    decide = () => ({ kind: 'recorded', version: null });
    refreshKeyViews([circleId]);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    decide = () => ({ kind: 'recorded', version: 4 });
    refreshKeyViews([circleId]);
    expect(hasCircleKeyInUse(circleId), 'an accepted version whose key is not held seals nothing').toBe(false);
    decide = () => ({ kind: 'legacy' });
    refreshKeyViews([circleId]);
    expect(getActiveKeyVersion(circleId)).toBe(3);
  });

  it('the personal key is never gated', () => {
    decide = () => ({ kind: 'unknown' });
    __deletePersonalKeyForTests();
    __forgetPersonalSlotForTests();
    const wrap = wrapKey(sodium.randombytes_buf(32), getMyPublicKeyHex());
    storeCircleKey(SELF_CIRCLE_ID, wrap.encryptedKey, wrap.eph, { recipientUserId: ME, keyVersion: 1 });
    expect(hasCircleKeyInUse(SELF_CIRCLE_ID)).toBe(true);
  });

  it('a copy that fails its record\'s tag is refused; a stored one tells the records its key arrived', () => {
    const { circleId } = circleWith([1]);
    expect(calls.arrived).toContainEqual([circleId, 1]);
    contradicts = (id, v) => id === circleId && v === 2;
    expect(() => storeFromBob(circleId, sodium.randombytes_buf(32), 2)).toThrow(CircleKeyRefusedError);
    expect(() => storeFromBob(circleId, sodium.randombytes_buf(32), 2)).toThrow(/record's tag/);
    expect(newestHeldKeyVersion(circleId)).toBe(1);
    expect(calls.arrived.filter(([id, v]) => id === circleId && v === 2)).toEqual([]);
  });

  it('a key arriving for a version the records took as the reference: the views follow it at once', () => {
    const { circleId } = circleWith([1]);
    let accepted = 1;
    decide = (id) => (id === circleId ? { kind: 'recorded', version: accepted } : { kind: 'legacy' });
    refreshKeyViews([circleId]);
    expect(getActiveKeyVersion(circleId)).toBe(1);
    // The records accept v2 once its key is held (the engine's acceptReferenceWithKey).
    onArrived = (id, v) => { if (id === circleId && v === 2) accepted = 2; };
    const k2 = sodium.randombytes_buf(32);
    storeFromBob(circleId, k2, 2);
    expect(getActiveKeyVersion(circleId), 'no import, no refresh of the views needed').toBe(2);
    expect(openWith(k2, encryptData(circleId, 'under v2'))).toBe('under v2');
  });

  it('a link to a version remembered here with other bytes is taken only when its record vouches for it', () => {
    const { circleId, keys } = circleWith([1, 2]);
    const other = sodium.randombytes_buf(32);
    const heldBytes = (v: number) => heldCircleKeyVersions(circleId).find(([x]) => x === v)?.[1];
    // Not held any more (a sign-out, say), still remembered; then v2 comes back.
    const comeBack = () => {
      deleteCircleKey(circleId);
      storeFromBob(circleId, keys.get(2)!, 2);
      expect(heldCircleKeyVersions(circleId).map(([v]) => v)).toEqual([2]);
    };
    comeBack();
    importKeyChain(circleId, [link(keys.get(2)!, other, 2, 1)]);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v), 'other bytes than remembered, nothing vouching').toEqual([2]);
    importKeyChain(circleId, [link(keys.get(2)!, keys.get(1)!, 2, 1)]);
    expect(sodium.to_hex(heldBytes(1)!), 'the bytes remembered').toBe(sodium.to_hex(keys.get(1)!));
    // A record that vouches for other bytes: those are the version's key.
    comeBack();
    rule = () => ({ rule: 'checked', verifies: (k) => sodium.to_hex(k) === sodium.to_hex(other) });
    importKeyChain(circleId, [link(keys.get(2)!, other, 2, 1)]);
    expect(sodium.to_hex(heldBytes(1)!)).toBe(sodium.to_hex(other));
  });

  it('a temp id (a creation or rotation in flight) never reaches the records; a created circle says whether its id was new here', () => {
    decide = () => ({ kind: 'unknown' });
    const creation = prepareCircleCreation();
    expect(encryptDataV2(creation.tempCircleId, 'name', 'name').ciphertext.length).toBeGreaterThan(0);
    forgetCircle(creation.tempCircleId);
    expect(calls.forgot, 'a temp id is nobody\'s circle').toEqual([]);
    const fresh = newCircleId();
    expect(finalizeCircleCreation(creation.tempCircleId, fresh), 'nothing held or remembered for it').toBe(true);
    // An id this browser holds a key for, or remembers one: not new here.
    const { circleId: held } = circleWith([1]);
    expect(finalizeCircleCreation(prepareCircleCreation().tempCircleId, held)).toBe(false);
    const { circleId: remembered } = circleWith([1]);
    deleteCircleKey(remembered);
    expect(finalizeCircleCreation(prepareCircleCreation().tempCircleId, remembered)).toBe(false);
  });

  it('a NEW circle is never installed over an id this browser knows: a key held or remembered, or records (a latch included); its new key is dropped, and an id nobody knows is installed', () => {
    const creation = prepareCircleCreation();
    // A legacy circle it holds keys for: refused, its keys and active version unchanged.
    const { circleId: held, keys } = circleWith([1, 2]);
    expect(getActiveKeyVersion(held)).toBe(2);
    expect(circleIdKnownHere(held), 'the same answer a reserved id gets before its genesis').toBe(true);
    expect(finalizeNewCircle(creation.tempCircleId, held)).toBe(false);
    expect(getActiveKeyVersion(held)).toBe(2);
    expect(heldCircleKeyVersions(held).map(([v, k]) => [v, sodium.to_hex(k)])).toEqual([[1, sodium.to_hex(keys.get(1)!)], [2, sodium.to_hex(keys.get(2)!)]]);
    expect(hasCircleKey(creation.tempCircleId), 'the new key is dropped').toBe(false);
    // One whose key this browser only remembers: known too.
    const { circleId: remembered } = circleWith([1]);
    deleteCircleKey(remembered);
    expect(circleIdKnownHere(remembered)).toBe(true);
    // A circle with records, no key held here (a head latched it, or its latched leave mark): refused.
    const recorded = newCircleId();
    decide = (id) => (id === recorded ? { kind: 'recorded', version: null } : { kind: 'unknown' });
    const second = prepareCircleCreation();
    expect(circleIdKnownHere(recorded)).toBe(true);
    expect(finalizeNewCircle(second.tempCircleId, recorded)).toBe(false);
    expect(hasCircleKey(recorded), 'nothing installed').toBe(false);
    // While the kept records can't be read, what they say about the id can't be told: nothing
    // installed.
    keptReadable.value = false;
    const blind = newCircleId();
    try {
      expect(newCircleInstallable(), 'no new circle while they can\'t be read').toBe(false);
      expect(circleIdKnownHere(blind)).toBe(true);
      expect(finalizeNewCircle(prepareCircleCreation().tempCircleId, blind), 'the kept records can\'t be read').toBe(false);
      expect(hasCircleKey(blind), 'nothing installed').toBe(false);
    } finally {
      keptReadable.value = true;
    }
    // An id nobody knows: installed, at v1.
    const fresh = newCircleId();
    const third = prepareCircleCreation();
    expect(newCircleInstallable()).toBe(true);
    expect(circleIdKnownHere(fresh)).toBe(false);
    expect(finalizeNewCircle(third.tempCircleId, fresh)).toBe(true);
    expect(circleIdKnownHere(fresh), 'installed: known now').toBe(true);
    expect(heldCircleKeyVersions(fresh).map(([v]) => v)).toEqual([1]);
  });

  it('links: refused where the records say so; one step down on a legacy rule; a named step only when the key checks', () => {
    const { circleId, keys } = circleWith([3]);
    const k2 = sodium.randombytes_buf(32);
    const k1 = sodium.randombytes_buf(32);
    // Refused: nothing taken.
    rule = () => ({ rule: 'refuse', why: 'no record held here names this step' });
    importKeyChain(circleId, [link(keys.get(3)!, k2, 3, 2)]);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v)).toEqual([3]);
    // Legacy: one version down only.
    rule = () => ({ rule: 'legacy' });
    importKeyChain(circleId, [link(keys.get(3)!, k1, 3, 1)]);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v)).toEqual([3]);
    // Checked: a named step, taken only when the key verifies.
    rule = () => ({ rule: 'checked', verifies: () => false });
    importKeyChain(circleId, [link(keys.get(3)!, k1, 3, 1)]);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v)).toEqual([3]);
    rule = () => ({ rule: 'checked', verifies: (k) => sodium.to_hex(k) === sodium.to_hex(k1) });
    importKeyChain(circleId, [link(keys.get(3)!, k1, 3, 1)]);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v).sort()).toEqual([1, 3]);
    expect(getActiveKeyVersion(circleId), 'a link never moves the active key').toBe(3);
  });

  it('drop: the copy goes, and what was remembered of it, so the right copy can come; add: never over a held key', () => {
    const { circleId, keys } = circleWith([1, 2]);
    decide = () => ({ kind: 'recorded', version: 2 });
    refreshKeyViews([circleId]);
    expect(dropHeldCircleKey(circleId, 2)).toBe(true);
    expect(dropHeldCircleKey(circleId, 2)).toBe(false);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v)).toEqual([1]);
    expect(hasCircleKeyInUse(circleId), 'the accepted version\'s copy is gone: nothing sealed').toBe(false);
    // The right copy of v2 (other bytes than the dropped one) is taken.
    const right = sodium.randombytes_buf(32);
    storeFromBob(circleId, right, 2);
    expect(openWith(right, encryptData(circleId, 'x'))).toBe('x');
    expect(addVerifiedCircleKey(circleId, 1, sodium.randombytes_buf(32)), 'never over a held key').toBe(false);
    expect(sodium.to_hex(heldCircleKeyVersions(circleId).find(([v]) => v === 1)![1]), 'still the held one').toBe(sodium.to_hex(keys.get(1)!));
    // A version not held now, remembered from an earlier load with other bytes: the records' key is taken.
    deleteCircleKey(circleId);
    const vouched = sodium.randombytes_buf(32);
    expect(addVerifiedCircleKey(circleId, 1, vouched)).toBe(true);
    expect(sodium.to_hex(heldCircleKeyVersions(circleId).find(([v]) => v === 1)![1])).toBe(sodium.to_hex(vouched));
    expect(addVerifiedCircleKey(circleId, 0, vouched), 'versions from 1').toBe(false);
    expect(addVerifiedCircleKey(circleId, 5, new Uint8Array(31)), 'keys of 32 bytes').toBe(false);
  });

  it('forgetting a circle tells the records; clearing every key clears them; unwired, today\'s rules', () => {
    const { circleId } = circleWith([1]);
    forgetCircle(circleId);
    expect(calls.forgot).toEqual([circleId]);
    decide = () => ({ kind: 'unknown' });
    const other = circleWith([1]).circleId;
    expect(hasCircleKeyInUse(other)).toBe(false);
    configureRecordGate(null);
    expect(hasCircleKeyInUse(other), 'no gate: today\'s rules').toBe(true);
    keptReadable.value = false;
    expect(newCircleInstallable(), 'no gate: nothing kept to read').toBe(true);
    keptReadable.value = true;
    configureRecordGate({
      sealing: (id) => decide(id),
      contradicts: (id, v, k) => contradicts(id, v, k),
      keyArrived: (id, v) => { calls.arrived.push([id, v]); },
      linkRule: (id, f, t) => rule(id, f, t),
      forget: (id) => { calls.forgot.push(id); },
      keptReadable: () => keptReadable.value,
      clear: () => { calls.cleared++; },
    });
    expect(hasCircleKeyInUse(other)).toBe(false);
    const before = calls.cleared;
    clearAllKeys();
    expect(calls.cleared).toBe(before + 1);
  });
});
