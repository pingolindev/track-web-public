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

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import sodiumInit from 'libsodium-wrappers-sumo';
import { blake3 } from '@noble/hashes/blake3';

/**
 * Our own copy of a circle key, made and signed before a password reset.
 *
 * The reset gives the account a new signing key, and our own copies are
 * checked under our signing key, so a copy signed before the reset looks
 * forged. The restore with the recovery key therefore brings back the old
 * identity's signing public key, sealed with its sharing key. With the
 * sharing key alone, a circle nobody else can hand over again would stay shut
 * for good.
 *
 * The rules: a copy for the identity in use needs its signature (unchanged);
 * one sealed to an identity this browser does not hold is not a refusal but
 * the state before a restore (the circle reads as locked since the reset); one
 * sealed to a restored identity counts only under that identity's restored
 * signing key; it is stored new, never over a key held; a personal key of that
 * identity is kept to read with and retired, never the key in use; and a
 * version first held that way is marked, so the circle is re-keyed.
 *
 * Every test is a fresh browser: the module is loaded again, with empty storage.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

let sodium: typeof import('libsodium-wrappers-sumo').default;
let c: typeof import('./crypto');

beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
});

function installStorage() {
  const backing = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  });
}

/** A fresh browser: the crypto module loaded again, nothing stored. */
async function freshBrowser() {
  vi.resetModules();
  vi.unstubAllGlobals();
  installStorage();
  c = await import('./crypto');
  await c.initCrypto();
}

/** The same browser after a reload: the module loaded again, its storage kept. */
async function reloadBrowser() {
  const storage = globalThis.localStorage;
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.stubGlobal('localStorage', storage);
  c = await import('./crypto');
  await c.initCrypto();
}

const b64 = (k: Uint8Array) => sodium.to_base64(k, sodium.base64_variants.ORIGINAL);

interface Identity {
  sharing: Uint8Array;
  seed: string;
  signingPublicKey?: Uint8Array;
}

function identity(): Identity {
  return { sharing: sodium.randombytes_buf(32), seed: b64(sodium.randombytes_buf(32)) };
}

/** Sign in as `id` in the current browser; returns its public keys (hex). */
function signIn(id: Identity) {
  c.importPrivateKey(b64(id.sharing));
  c.importSigningPrivateKey(id.seed);
  c.loadPinnedKeysFromStorage(ME);
  id.signingPublicKey = sodium.from_hex(c.getSigningPublicKeyHex());
  return { sharingHex: c.getMyPublicKeyHex(), signingHex: c.getSigningPublicKeyHex() };
}

/** The identity as v2 restores it: the sharing key and its signing public key. */
const restoredV2 = (id: Identity) => ({ privateKey: id.sharing.slice(), signingPublicKey: id.signingPublicKey!.slice() });
const restoredV1 = (id: Identity) => ({ privateKey: id.sharing.slice() });

/** A wrap of `key` to a public key, as anyone holding that public key can build one. */
function wrapTo(key: Uint8Array, recipientHex: string) {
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

/** Our own copy of `key`, sealed to `recipientHex` and signed by whoever is signed in now. */
function ownCopy(circleId: string, key: Uint8Array, recipientHex: string, keyVersion = 1) {
  const w = wrapTo(key, recipientHex);
  const signature = c.signWrap({
    domain: c.DOMAIN_CIRCLE_MEMBER_WRAP,
    senderUserId: ME,
    recipientUserId: ME,
    circleId,
    placeId: '',
    keyVersion,
    ephemeralPubkeyHex: w.ephemeralPublicKey,
    wrapNonceHex: w.encryptedCircleKey.nonce,
    wrapCiphertextHex: w.encryptedCircleKey.ciphertext,
  });
  return { ...w, signature, keyVersion };
}

type Copy = ReturnType<typeof ownCopy>;
const store = (circleId: string, copy: Copy, extra: Record<string, unknown> = {}) =>
  c.storeCircleKey(circleId, copy.encryptedCircleKey, copy.ephemeralPublicKey, {
    senderUserId: ME,
    recipientUserId: ME,
    wrapSignatureHex: copy.signature,
    keyVersion: copy.keyVersion,
    ...extra,
  });

/** Seal a string the way circle data is (v1: empty AAD) under a raw key. */
function sealUnder(key: Uint8Array, text: string) {
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_string(text), null, null, nonce, key);
  return { nonce: sodium.to_base64(nonce, sodium.base64_variants.ORIGINAL), ciphertext: sodium.to_base64(ct, sodium.base64_variants.ORIGINAL) };
}

/** Before the reset: OLD signs its own copy of a circle key; after it, a fresh browser signed in as NEW. */
async function resetAfterOwnCopy(circleId: string) {
  await freshBrowser();
  const OLD = identity();
  const NEW = identity();
  const old = signIn(OLD);
  const key = sodium.randombytes_buf(32);
  const copy = ownCopy(circleId, key, old.sharingHex);
  const sealed = sealUnder(key, 'written before the reset');
  await freshBrowser();
  signIn(NEW);
  return { OLD, NEW, key, copy, sealed };
}

describe('our own copy of a circle key, from before a password reset', () => {
  const CIRCLE = '33333333-3333-4333-8333-333333333333';

  beforeEach(async () => {
    await freshBrowser();
  });

  it('before a restore, it is not a refusal but a copy for an identity this browser does not hold: the reset state', async () => {
    const { copy } = await resetAfterOwnCopy(CIRCLE);
    let thrown: unknown = null;
    try {
      store(CIRCLE, copy);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(c.CircleKeyRefusedError);
    expect((thrown as Error).message).toBe('Failed to decrypt circle key');
    expect(c.hasCircleKeyInUse(CIRCLE)).toBe(false);
  });

  it('restored with its signing key (v2), it is stored, opens what was sealed under it, and marks the circle for a new key', async () => {
    const { OLD, copy, sealed } = await resetAfterOwnCopy(CIRCLE);
    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(store(CIRCLE, copy)).toBe('stored');
    expect(c.hasCircleKeyInUse(CIRCLE)).toBe(true);
    expect(c.decryptData(CIRCLE, sealed)).toBe('written before the reset');
    expect(c.activeKeyCameViaPreviousIdentity(CIRCLE)).toBe(true);
  });

  it('restored without it (v1), its signature cannot count: refused', async () => {
    const { OLD, copy } = await resetAfterOwnCopy(CIRCLE);
    c.setPreviousIdentities([restoredV1(OLD)]);
    expect(() => store(CIRCLE, copy)).toThrow(c.CircleKeyRefusedError);
    expect(c.hasCircleKeyInUse(CIRCLE)).toBe(false);
  });

  it("sealed to one restored identity and signed by another: refused (a signature counts only for its own identity's copy)", async () => {
    await freshBrowser();
    const P = identity();
    const Q = identity();
    const NEW = identity();
    signIn(P);
    const pSharingHex = c.getMyPublicKeyHex();
    signIn(Q); // Q signs a copy sealed to P
    const key = sodium.randombytes_buf(32);
    const copy = ownCopy(CIRCLE, key, pSharingHex);
    await freshBrowser();
    signIn(NEW);
    c.setPreviousIdentities([restoredV2(P), restoredV2(Q)]);
    expect(() => store(CIRCLE, copy)).toThrow(c.CircleKeyRefusedError);
    expect(c.hasCircleKeyInUse(CIRCLE)).toBe(false);
  });

  it('signed by a restored identity but sealed to the identity in use: refused (a copy for this identity needs its signature)', async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    signIn(NEW);
    const newSharingHex = c.getMyPublicKeyHex();
    signIn(OLD);
    const copy = ownCopy(CIRCLE, sodium.randombytes_buf(32), newSharingHex);
    await freshBrowser();
    signIn(NEW);
    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(() => store(CIRCLE, copy)).toThrow(c.CircleKeyRefusedError);
  });

  it('is stored new only: a different key held at that version is never replaced', async () => {
    const { OLD, NEW, copy } = await resetAfterOwnCopy(CIRCLE);
    // This browser already holds another key at v1 (our own, signed by the key in use).
    const held = sodium.randombytes_buf(32);
    store(CIRCLE, ownCopy(CIRCLE, held, c.getMyPublicKeyHex()));
    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(() => store(CIRCLE, copy)).toThrow(/already held with DIFFERENT key bytes/);
    const probe = sealUnder(held, 'the key held');
    expect(c.decryptData(CIRCLE, probe)).toBe('the key held');
    void NEW;
  });

  it('a signature by any other key does not count, restored or not', async () => {
    const { OLD, copy } = await resetAfterOwnCopy(CIRCLE);
    const stranger = sodium.crypto_sign_keypair();
    c.setPreviousIdentities([{ privateKey: OLD.sharing.slice(), signingPublicKey: stranger.publicKey }]);
    expect(() => store(CIRCLE, copy)).toThrow(c.CircleKeyRefusedError);
  });
});

describe("a restored identity's personal key", () => {
  it('is kept to read what it sealed, retired: never the key in use, never over the one in use', async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    const old = signIn(OLD);
    const personal = sodium.randombytes_buf(32);
    const copy = ownCopy(c.SELF_CIRCLE_ID, personal, old.sharingHex);
    const sealed = sealUnder(personal, 'a check-in from before the reset');

    await freshBrowser();
    signIn(NEW);
    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(store(c.SELF_CIRCLE_ID, copy)).toBe('retired');
    expect(c.hasSelfKey()).toBe(false); // not the key in use
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('a check-in from before the reset');
    expect(() => c.encryptData(c.SELF_CIRCLE_ID, 'new')).toThrow(); // nothing is sealed under it

    // With a personal key in use, it stays the one in use.
    const current = sodium.randombytes_buf(32);
    store(c.SELF_CIRCLE_ID, ownCopy(c.SELF_CIRCLE_ID, current, c.getMyPublicKeyHex()));
    store(c.SELF_CIRCLE_ID, copy);
    expect(c.hasSelfKey()).toBe(true);
    const fresh = c.encryptData(c.SELF_CIRCLE_ID, 'after the reset');
    expect(sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, sodium.from_hex(fresh.ciphertext), null, sodium.from_hex(fresh.nonce), current,
    ))).toBe('after the reset'); // sealed under the key in use
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('a check-in from before the reset');
  });
});

describe('which gate a retired personal key counts for', () => {
  it('a READ gate sees it, a WRITE gate never does', async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    const old = signIn(OLD);
    const personal = sodium.randombytes_buf(32);
    const copy = ownCopy(c.SELF_CIRCLE_ID, personal, old.sharingHex);
    const sealed = sealUnder(personal, 'a place from before the reset');

    await freshBrowser();
    signIn(NEW);
    expect(c.hasCircleKeyInUse(c.SELF_CIRCLE_ID)).toBe(false);
    expect(c.hasCircleKey(c.SELF_CIRCLE_ID)).toBe(false); // nothing held at all

    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(store(c.SELF_CIRCLE_ID, copy)).toBe('retired');
    // Only a retired key: the old data opens, so every read gate must say yes…
    expect(c.hasCircleKey(c.SELF_CIRCLE_ID)).toBe(true);
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('a place from before the reset');
    // …and nothing is sealed under it, so every write gate must say no.
    expect(c.hasCircleKeyInUse(c.SELF_CIRCLE_ID)).toBe(false);
    expect(() => c.encryptData(c.SELF_CIRCLE_ID, 'new')).toThrow();

    // A new personal key (rule (a)): both gates open, and writes go under the new one.
    store(c.SELF_CIRCLE_ID, ownCopy(c.SELF_CIRCLE_ID, sodium.randombytes_buf(32), c.getMyPublicKeyHex()));
    expect(c.hasCircleKeyInUse(c.SELF_CIRCLE_ID)).toBe(true);
    expect(c.hasCircleKey(c.SELF_CIRCLE_ID)).toBe(true);
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('a place from before the reset');
  });

  it('a circle this browser is behind on: older history reads, nothing new is sealed', async () => {
    await freshBrowser();
    signIn(identity());
    const CIRCLE = '44444444-4444-4444-8444-444444444444';
    const key = sodium.randombytes_buf(32);
    store(CIRCLE, ownCopy(CIRCLE, key, c.getMyPublicKeyHex()));
    const sealed = sealUnder(key, 'written at v1');
    c.noteCircleKeyVersion(CIRCLE, 2); // the circle moved on; v2 has not reached us
    expect(c.hasCircleKeyInUse(CIRCLE)).toBe(false);
    expect(c.hasCircleKey(CIRCLE)).toBe(true);
    expect(c.decryptData(CIRCLE, sealed)).toBe('written at v1');
    expect(() => c.encryptData(CIRCLE, 'new')).toThrow();
  });
});

describe('an UNSIGNED pre-reset personal copy', () => {
  /** An unsigned own copy of `key` sealed to `recipientHex` (a legacy copy nobody signed). */
  const unsignedCopy = (key: Uint8Array, recipientHex: string) => ({ ...wrapTo(key, recipientHex), signature: '', keyVersion: 1 });

  const before = async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    const old = signIn(OLD);
    const personal = sodium.randombytes_buf(32);
    const copy = unsignedCopy(personal, old.sharingHex);
    const sealed = sealUnder(personal, 'a check-in from before the reset');
    await freshBrowser();
    signIn(NEW);
    return { OLD, NEW, personal, copy, sealed };
  };

  it('opens only through a restored identity (v1 is enough): kept retired, never in use, so a new key is minted over it', async () => {
    const { OLD, copy, sealed } = await before();
    c.setPreviousIdentities([restoredV1(OLD)]);
    expect(store(c.SELF_CIRCLE_ID, copy)).toBe('retired');
    expect(c.hasSelfKey()).toBe(false);
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('a check-in from before the reset');
    expect(store(c.SELF_CIRCLE_ID, copy)).toBe('retired'); // again: nothing new
  });

  it('while a personal key is in use here, it is refused and the key in use stays', async () => {
    const { OLD, copy } = await before();
    const current = sodium.randombytes_buf(32);
    store(c.SELF_CIRCLE_ID, ownCopy(c.SELF_CIRCLE_ID, current, c.getMyPublicKeyHex()));
    c.setPreviousIdentities([restoredV1(OLD)]);
    expect(() => store(c.SELF_CIRCLE_ID, copy)).toThrow(c.CircleKeyRefusedError);
    const fresh = c.encryptData(c.SELF_CIRCLE_ID, 'after');
    expect(sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, sodium.from_hex(fresh.ciphertext), null, sodium.from_hex(fresh.nonce), current,
    ))).toBe('after');
  });

  it('an unsigned copy for the identity IN USE keeps the first-contact rule: taken as the key in use', async () => {
    await freshBrowser();
    const NEW = identity();
    signIn(NEW);
    const key = sodium.randombytes_buf(32);
    expect(store(c.SELF_CIRCLE_ID, unsignedCopy(key, c.getMyPublicKeyHex()))).toBe('stored');
    expect(c.hasSelfKey()).toBe(true);
  });
});

describe('a new personal key over one in use: the old one retires before the new one is installed', () => {
  it('keeps the one it replaces readable here, and seals under the new one', async () => {
    await freshBrowser();
    const NEW = identity();
    signIn(NEW);
    const was = sodium.randombytes_buf(32);
    store(c.SELF_CIRCLE_ID, ownCopy(c.SELF_CIRCLE_ID, was, c.getMyPublicKeyHex()));
    const sealed = c.encryptData(c.SELF_CIRCLE_ID, 'under the key that was in use');

    const next = sodium.randombytes_buf(32);
    c.storeSelfKey(next.slice());
    const fresh = c.encryptData(c.SELF_CIRCLE_ID, 'under the new key');
    expect(sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, sodium.from_hex(fresh.ciphertext), null, sodium.from_hex(fresh.nonce), next,
    ))).toBe('under the new key');
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('under the key that was in use');

    // The same key again retires nothing.
    c.storeSelfKey(next.slice());
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('under the key that was in use');
  });
});

describe("a new personal key over the one only a restored identity opens", () => {
  it('is minted and published over it, and what the old one sealed still reads here', async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    const old = signIn(OLD);
    const personal = sodium.randombytes_buf(32);
    const copy = ownCopy(c.SELF_CIRCLE_ID, personal, old.sharingHex);
    const sealed = sealUnder(personal, 'a check-in from before the reset');

    await freshBrowser();
    signIn(NEW);
    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(store(c.SELF_CIRCLE_ID, copy)).toBe('retired');

    const { publishNewSelfKey } = await import('./selfKeyPublish');
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(init.body as string));
      return { ok: true, status: 201, json: async () => ({ success: true }) } as unknown as Response;
    }));
    await expect(publishNewSelfKey(ME, { overPreResetCopy: true })).resolves.toEqual({ status: 'published' });
    expect(posted[0]).toHaveProperty('replace', true);
    expect(c.hasSelfKey()).toBe(true); // the new key is the one in use…
    const fresh = c.encryptData(c.SELF_CIRCLE_ID, 'after the reset');
    expect(c.decryptData(c.SELF_CIRCLE_ID, fresh)).toBe('after the reset');
    expect(() => sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, sodium.from_hex(fresh.ciphertext), null, sodium.from_hex(fresh.nonce), personal,
    )).toThrow(); // …not the old one,
    expect(c.decryptData(c.SELF_CIRCLE_ID, sealed)).toBe('a check-in from before the reset'); // which still reads
  });
});

describe('a version first held through a restored identity', () => {
  const CIRCLE = '44444444-4444-4444-8444-444444444444';

  it("a member's copy that opens only with a restored identity marks it too; a newer version through the identity in use ends it", async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    const old = signIn(OLD);
    const v1 = sodium.randombytes_buf(32);
    const theirs = wrapTo(v1, old.sharingHex); // another member's copy, from before the reset

    await freshBrowser();
    signIn(NEW);
    c.setPreviousIdentities([restoredV1(OLD)]);
    c.storeCircleKey(CIRCLE, theirs.encryptedCircleKey, theirs.ephemeralPublicKey, {
      senderUserId: OTHER, recipientUserId: ME, keyVersion: 1, allowFirstContact: true,
    });
    expect(c.hasCircleKeyInUse(CIRCLE)).toBe(true);
    expect(c.activeKeyCameViaPreviousIdentity(CIRCLE)).toBe(true);

    // The circle is re-keyed: v2, our own copy through the identity in use.
    const v2 = sodium.randombytes_buf(32);
    store(CIRCLE, ownCopy(CIRCLE, v2, c.getMyPublicKeyHex(), 2));
    expect(c.getActiveKeyVersion(CIRCLE)).toBe(2);
    expect(c.activeKeyCameViaPreviousIdentity(CIRCLE)).toBe(false);
  });

  it('on the browser used before the reset too, where the version is remembered from then: marked by how it opened', async () => {
    await freshBrowser();
    const OLD = identity();
    const NEW = identity();
    const old = signIn(OLD);
    const key = sodium.randombytes_buf(32);
    const copy = ownCopy(CIRCLE, key, old.sharingHex);
    expect(store(CIRCLE, copy)).toBe('stored'); // before the reset: held, and remembered
    expect(c.activeKeyCameViaPreviousIdentity(CIRCLE)).toBe(false);

    await reloadBrowser(); // the same browser, signed in again after the reset
    signIn(NEW);
    c.setPreviousIdentities([restoredV2(OLD)]);
    expect(store(CIRCLE, copy)).toBe('stored');
    expect(c.activeKeyCameViaPreviousIdentity(CIRCLE)).toBe(true);
  });

  it('a version this browser holds through the identity in use is not marked', async () => {
    await freshBrowser();
    const NEW = identity();
    signIn(NEW);
    store(CIRCLE, ownCopy(CIRCLE, sodium.randombytes_buf(32), c.getMyPublicKeyHex()));
    expect(c.activeKeyCameViaPreviousIdentity(CIRCLE)).toBe(false);
  });
});
