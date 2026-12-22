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

// A seal signature's ML-DSA half is checked under the ML-DSA key pinned for its signer (ours for
// our own copy), over the digest its Ed25519 half signs. A half that does not verify there refuses
// a seal alone and sets aside a seal beside a wrap; with no half, or no ML-DSA key pinned for the
// signer, the seal stands on its Ed25519 half. The reader's code is loaded on demand: a half that
// reaches it unloaded is refused, never skipped.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, installPqRoot, clearAllKeys, storeCircleKey,
  sealCircleKeyForMember, pinMemberKeys, pinMemberMldsaKey, CircleKeyRefusedError, loadPinnedKeysFromStorage,
  ensureMlDsa, DOMAIN_CIRCLE_MEMBER_WRAP, configureRecordGate,
} from './crypto';
import {
  accountKemKeyStatement, circleKeyWrapAad, deriveXWingSeed, openFromXWing, sealToXWing, xwingPublicKey, xwingWrapSignatureDigest,
  CIRCLE_KEY_WRAP_XWING_CONTEXT, DOMAIN_ROTATION_MEMBER_WRAP_XWING, DOMAIN_CIRCLE_MEMBER_WRAP_XWING,
} from './pqSeal';
import { accountPqKeysStatement, deriveMlDsaSeed, hybridSign, mlDsaPublicKey, mlDsaSign, mlDsaVerify } from './pqSign';

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CIRCLE = 'aaaaaaaa-0000-4000-8000-000000000002';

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
const hex = (b: Uint8Array) => sodium.to_hex(b);
const uuidBytes = (id: string) => Uint8Array.from(Buffer.from(id.replace(/-/g, ''), 'hex'));
let root: Uint8Array;
const bob: { sharing: Uint8Array; signing: { publicKey: Uint8Array; privateKey: Uint8Array }; root: Uint8Array } = {
  sharing: new Uint8Array(),
  signing: { publicKey: new Uint8Array(), privateKey: new Uint8Array() },
  root: new Uint8Array(32).fill(5),
};

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

beforeEach(() => {
  installStorage();
  clearAllKeys();
  importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
  importSigningPrivateKey(b64(sodium.randombytes_buf(32)));
  loadPinnedKeysFromStorage(ME);
  root = sodium.randombytes_buf(32);
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
  bob.sharing = sodium.crypto_box_keypair().publicKey;
  bob.signing = sodium.crypto_sign_keypair();
});

/** Bob's classical keys pinned in the circle, and with `mldsa` his ML-DSA key from his own statement. */
async function pinBob(mldsa: boolean) {
  pinMemberKeys(CIRCLE, BOB, hex(bob.sharing), hex(bob.signing.publicKey));
  if (!mldsa) return;
  const kem = xwingPublicKey(sodium, deriveXWingSeed(bob.root));
  const seed = deriveMlDsaSeed(bob.root);
  const key = mlDsaPublicKey(seed);
  const pair = hybridSign(sodium, bob.signing.privateKey, seed, accountPqKeysStatement(BOB, bob.sharing, kem, key));
  expect(await pinMemberMldsaKey(CIRCLE, BOB, {
    sharingPubkeyHex: hex(bob.sharing), signingPubkeyHex: hex(bob.signing.publicKey), kemPubkeyHex: hex(kem),
    mldsaPubkeyHex: hex(key), pqKeysSignatureHex: hex(pair.ed25519), pqKeysMldsaSignatureHex: hex(pair.mldsa),
  })).toBe('NewPinning');
}

/** `key` sealed to this tab's X-Wing key by Bob: his Ed25519 signature and an ML-DSA half by `mldsaRoot`'s key. */
function sealed(key: Uint8Array, o: { mldsaRoot?: Uint8Array; spoilHalf?: boolean; noHalf?: boolean } = {}) {
  const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
  const seal = sealToXWing(sodium, kem, key, CIRCLE_KEY_WRAP_XWING_CONTEXT, circleKeyWrapAad(uuidBytes(CIRCLE), 1, uuidBytes(ME)));
  const digest = xwingWrapSignatureDigest(DOMAIN_ROTATION_MEMBER_WRAP_XWING, uuidBytes(BOB), uuidBytes(ME), uuidBytes(CIRCLE), null, 1, seal, kem);
  const half = mlDsaSign(deriveMlDsaSeed(o.mldsaRoot ?? bob.root), digest);
  if (o.spoilHalf) half[0] ^= 1;
  return {
    pqWrapHex: hex(seal),
    pqWrapSignatureHex: hex(sodium.crypto_sign_detached(digest, bob.signing.privateKey)),
    ...(o.noHalf ? {} : { pqWrapSignatureMldsaHex: hex(half) }),
  };
}

const alone = (seal: ReturnType<typeof sealed>) =>
  storeCircleKey(CIRCLE, null, null, { senderUserId: BOB, recipientUserId: ME, keyVersion: 1, persist: false, ...seal });

/** The key held for CIRCLE, read back through this tab's own seal of it. */
function held(): string | null {
  const own = sealCircleKeyForMember({
    heldUnder: CIRCLE, circleId: CIRCLE, senderUserId: ME, recipientUserId: ME, keyVersion: 1,
    domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: true,
  });
  if (!own) return null;
  const opened = openFromXWing(sodium, deriveXWingSeed(root), sodium.from_hex(own.pqWrapHex), CIRCLE_KEY_WRAP_XWING_CONTEXT,
    circleKeyWrapAad(uuidBytes(CIRCLE), 1, uuidBytes(ME)));
  return opened ? hex(opened) : null;
}

describe("a seal signature's ML-DSA half", () => {
  it('refuses a half that reaches the reader before its code is loaded', async () => {
    await pinBob(true);
    // This file has not called ensureMlDsa yet: the first test runs with it unloaded.
    expect(() => alone(sealed(sodium.randombytes_buf(32)))).toThrow(CircleKeyRefusedError);
    expect(held()).toBeNull();
  });

  it('takes a seal alone whose halves both verify under the pinned keys', async () => {
    await ensureMlDsa();
    await pinBob(true);
    const key = sodium.randombytes_buf(32);
    expect(alone(sealed(key))).toBe('stored');
    expect(held()).toBe(hex(key));
  });

  it('refuses a seal alone with a spoilt half, or a half by another ML-DSA key', async () => {
    await ensureMlDsa();
    await pinBob(true);
    const key = sodium.randombytes_buf(32);
    expect(() => alone(sealed(key, { spoilHalf: true }))).toThrow(CircleKeyRefusedError);
    expect(() => alone(sealed(key, { mldsaRoot: new Uint8Array(32).fill(9) }))).toThrow(CircleKeyRefusedError);
    expect(held()).toBeNull();
  });

  it('lets the Ed25519 half decide with no half, or with no ML-DSA key pinned for the signer', async () => {
    await ensureMlDsa();
    await pinBob(true);
    const key = sodium.randombytes_buf(32);
    expect(alone(sealed(key, { noHalf: true }))).toBe('stored');
    expect(held()).toBe(hex(key));

    clearAllKeys();
    installStorage();
    importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
    importSigningPrivateKey(b64(sodium.randombytes_buf(32)));
    loadPinnedKeysFromStorage(ME);
    const clientKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
    await pinBob(false);
    expect(alone(sealed(key, { spoilHalf: true }))).toBe('stored');
    expect(held()).toBe(hex(key));
  });
});

describe("a seal written with its signature's ML-DSA half", () => {
  it('comes from sealCircleKeyForMember once the ML-DSA code is loaded, by this account\'s key, over the Ed25519 half\'s digest', async () => {
    await ensureMlDsa();
    const key = sodium.randombytes_buf(32);
    // A key held for CIRCLE (taken from Bob as a seal alone), sealed again for ourselves.
    await pinBob(true);
    expect(alone(sealed(key))).toBe('stored');
    const own = sealCircleKeyForMember({
      heldUnder: CIRCLE, circleId: CIRCLE, senderUserId: ME, recipientUserId: ME, keyVersion: 1,
      domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: true,
    });
    expect(own?.pqWrapSignatureMldsaHex).toBeTruthy();
    const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
    const digest = xwingWrapSignatureDigest(
      DOMAIN_CIRCLE_MEMBER_WRAP_XWING, uuidBytes(ME), uuidBytes(ME), uuidBytes(CIRCLE), null, 1, sodium.from_hex(own!.pqWrapHex), kem,
    );
    expect(mlDsaVerify(mlDsaPublicKey(deriveMlDsaSeed(root)), digest, sodium.from_hex(own!.pqWrapSignatureMldsaHex!))).toBe(true);
    // And our own copy with its half is taken back by this account's reader.
    expect(storeCircleKey(CIRCLE, null, null, {
      senderUserId: ME, recipientUserId: ME, keyVersion: 1, persist: false, allowFirstContact: true,
      pqWrapHex: own!.pqWrapHex, pqWrapSignatureHex: own!.pqWrapSignatureHex, pqWrapSignatureMldsaHex: own!.pqWrapSignatureMldsaHex,
    })).toBe('stored');
  });
});

describe("a seal to a member goes only to the X-Wing key their pair-signed statement named", () => {
  const forgedKem = () => xwingPublicKey(sodium, deriveXWingSeed(new Uint8Array(32).fill(0x66)));
  const sealTo = (kem: Uint8Array) => sealCircleKeyForMember({
    heldUnder: CIRCLE, circleId: CIRCLE, senderUserId: ME, recipientUserId: BOB, keyVersion: 1,
    domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: false,
    recipientSharingHex: hex(bob.sharing), recipientSigningHex: hex(bob.signing.publicKey), recipientKemHex: hex(kem),
    // A KEM statement under Bob's Ed25519 key: what a forger of Ed25519 could make for any key.
    kemStatementSignatureHex: hex(sodium.crypto_sign_detached(accountKemKeyStatement(BOB, bob.sharing, kem), bob.signing.privateKey)),
  });

  it('once pinned, another X-Wing key gets no seal, even with a KEM statement under their Ed25519 key', async () => {
    await ensureMlDsa();
    await pinBob(true);
    expect(alone(sealed(sodium.randombytes_buf(32)))).toBe('stored');
    expect(sealTo(xwingPublicKey(sodium, deriveXWingSeed(bob.root)))).not.toBeNull();
    expect(sealTo(forgedKem())).toBeNull();
  });

  it('with none pinned the KEM statement decides; another X-Wing key beside the same ML-DSA key is refused', async () => {
    await ensureMlDsa();
    await pinBob(false);
    expect(alone(sealed(sodium.randombytes_buf(32)))).toBe('stored');
    expect(sealTo(forgedKem()), 'no pair-signed statement pinned: sealed as before').not.toBeNull();
    const seed = deriveMlDsaSeed(bob.root);
    const key = mlDsaPublicKey(seed);
    const pinWith = (kem: Uint8Array) => {
      const pair = hybridSign(sodium, bob.signing.privateKey, seed, accountPqKeysStatement(BOB, bob.sharing, kem, key));
      return pinMemberMldsaKey(CIRCLE, BOB, {
        sharingPubkeyHex: hex(bob.sharing), signingPubkeyHex: hex(bob.signing.publicKey), kemPubkeyHex: hex(kem),
        mldsaPubkeyHex: hex(key), pqKeysSignatureHex: hex(pair.ed25519), pqKeysMldsaSignatureHex: hex(pair.mldsa),
      });
    };
    expect(await pinWith(xwingPublicKey(sodium, deriveXWingSeed(bob.root)))).toBe('NewPinning');
    expect(await pinWith(forgedKem()), 'both halves made with his keys, yet another X-Wing key').toBe('Changed');
    expect(sealTo(forgedKem())).toBeNull();
  });
});

describe("from the first paired record on, a seal needs its half", () => {
  afterEach(() => configureRecordGate(null));
  // A gate as a legacy circle's (the active version, no records),
  // except for the version pairs are required from.
  const gateFrom = (from: number) => configureRecordGate({
    sealing: () => ({ kind: 'legacy' }),
    contradicts: () => false,
    keyArrived: () => {},
    linkRule: () => ({ rule: 'legacy' }),
    forget: () => {},
    keptReadable: () => true,
    clear: () => {},
    pairsFrom: (c) => (c === CIRCLE ? from : null),
  });

  it('a seal alone without its half at or above P is refused; with its half it stands; below P the Ed25519 half decides', async () => {
    await ensureMlDsa();
    await pinBob(true);
    gateFrom(1);
    const key = sodium.randombytes_buf(32);
    expect(() => alone(sealed(key, { noHalf: true }))).toThrow(CircleKeyRefusedError);
    expect(held()).toBeNull();
    expect(alone(sealed(key))).toBe('stored');
    expect(held()).toBe(hex(key));
  });

  it('below P, and with no records showing pairs, a seal without its half stands as before', async () => {
    await ensureMlDsa();
    await pinBob(true);
    gateFrom(2);
    const key = sodium.randombytes_buf(32);
    expect(alone(sealed(key, { noHalf: true }))).toBe('stored');
    expect(held()).toBe(hex(key));
  });
});
