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
import {
  initCrypto, importPrivateKey, loadPinnedKeysFromStorage, pinMemberKeys, approveMemberKeyChange,
  pinMemberMldsaKey, getPinnedMldsaKey,
} from './crypto';
import { accountPqKeysStatement, deriveMlDsaSeed, hybridSign, mlDsaPublicKey } from './pqSign';
import { deriveXWingSeed, xwingPublicKey } from './pqSeal';

/**
 * A member's ML-DSA key is pinned only beside this circle's matching classical
 * pin, and only when their account statement verifies with the pinned signing
 * key; another key never replaces it; the person met in a new circle on the same
 * keys brings it along; an approved classical key change clears it; it survives a
 * reload. The SDK's pin_member_mldsa_key follows the same rule.
 *
 * Real libsodium, real noble ML-DSA, an in-memory Storage.
 */

const ME = 'abcdef12-3456-4789-abcd-ef0123456789';
const OTHER_ACCOUNT = '0f0f0f0f-1111-4222-8333-444455556666';
const BOB = 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddd';
const CIRCLE = 'c1c1e0ab-0000-4000-8000-000000000001';
const OTHER_CIRCLE = 'c1c1e0ab-0000-4000-8000-000000000002';

function installStorage() {
  const backing = new Map<string, string>();
  const store = (m: Map<string, string>): Storage => ({
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  });
  (globalThis as { localStorage?: Storage }).localStorage = store(backing);
  (globalThis as { sessionStorage?: Storage }).sessionStorage = store(new Map());
  return backing;
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
let backing: Map<string, string>;
const hex = (b: Uint8Array) => sodium.to_hex(b);

/** A member's identity: sharing key, signing key pair, post-quantum root. */
function identity(rootByte: number) {
  return { sharing: sodium.randombytes_buf(32), signing: sodium.crypto_sign_keypair(), root: new Uint8Array(32).fill(rootByte) };
}

/** The member's account statement as auth serves it, signed by `signer` (their own signing key by default). */
function served(who: ReturnType<typeof identity>, signer = who.signing.privateKey) {
  const kem = xwingPublicKey(sodium, deriveXWingSeed(who.root));
  const seed = deriveMlDsaSeed(who.root);
  const mldsa = mlDsaPublicKey(seed);
  const pair = hybridSign(sodium, signer, seed, accountPqKeysStatement(BOB, who.sharing, kem, mldsa));
  return {
    sharingPubkeyHex: hex(who.sharing), signingPubkeyHex: hex(who.signing.publicKey), kemPubkeyHex: hex(kem),
    mldsaPubkeyHex: hex(mldsa), pqKeysSignatureHex: hex(pair.ed25519), pqKeysMldsaSignatureHex: hex(pair.mldsa),
  };
}

describe("members' ML-DSA keys, pinned beside their classical keys", () => {
  beforeAll(async () => {
    backing = installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
  });

  beforeEach(() => {
    backing.clear();
    loadPinnedKeysFromStorage(OTHER_ACCOUNT);
    loadPinnedKeysFromStorage(ME);
  });

  it('pins only beside a matching classical pin, after the statement verifies with the pinned signing key, and never replaces it', async () => {
    const bob = identity(9);
    const s = served(bob);
    await expect(pinMemberMldsaKey(CIRCLE, BOB, s)).rejects.toThrow(/not pinned/);
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBeNull();

    expect(pinMemberKeys(CIRCLE, BOB, s.sharingPubkeyHex, s.signingPubkeyHex).state).toBe('NewPinning');
    await expect(pinMemberMldsaKey(CIRCLE, BOB, s)).resolves.toBe('NewPinning');
    await expect(pinMemberMldsaKey(CIRCLE, BOB, s)).resolves.toBe('Matched');
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBe(s.mldsaPubkeyHex);

    // Another ML-DSA key, even signed by Bob's own signing key: refused, the pin stays.
    const other = served({ ...bob, root: new Uint8Array(32).fill(10) });
    await expect(pinMemberMldsaKey(CIRCLE, BOB, other)).resolves.toBe('Changed');
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBe(s.mldsaPubkeyHex);
    // A statement not signed by the pinned signing key, keys that differ, a spoilt half: nothing.
    const forged = served({ ...bob, root: new Uint8Array(32).fill(11) }, sodium.crypto_sign_keypair().privateKey);
    await expect(pinMemberMldsaKey(CIRCLE, BOB, forged)).rejects.toThrow(/does not verify/);
    await expect(pinMemberMldsaKey(CIRCLE, BOB, { ...s, sharingPubkeyHex: 'ee'.repeat(32) })).rejects.toThrow(/not pinned/);
    const spoilt = s.pqKeysMldsaSignatureHex.slice(0, 20) + (s.pqKeysMldsaSignatureHex[20] === '0' ? '1' : '0') + s.pqKeysMldsaSignatureHex.slice(21);
    await expect(pinMemberMldsaKey(CIRCLE, BOB, { ...s, pqKeysMldsaSignatureHex: spoilt })).rejects.toThrow(/does not verify/);

    // It survives a reload of the store.
    loadPinnedKeysFromStorage(OTHER_ACCOUNT);
    loadPinnedKeysFromStorage(ME);
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBe(s.mldsaPubkeyHex);
  });

  it('comes along to a new circle on the same keys, and goes with an approved classical change', async () => {
    const bob = identity(12);
    const s = served(bob);
    pinMemberKeys(CIRCLE, BOB, s.sharingPubkeyHex, s.signingPubkeyHex);
    await pinMemberMldsaKey(CIRCLE, BOB, s);
    expect(pinMemberKeys(OTHER_CIRCLE, BOB, s.sharingPubkeyHex, s.signingPubkeyHex).state).toBe('Matched');
    expect(getPinnedMldsaKey(OTHER_CIRCLE, BOB)).toBe(s.mldsaPubkeyHex);
    await expect(pinMemberMldsaKey(OTHER_CIRCLE, BOB, served({ ...bob, root: new Uint8Array(32).fill(13) }))).resolves.toBe('Changed');

    // A new identity (an email reset), approved by the person: the old ML-DSA key goes.
    const reborn = identity(14);
    approveMemberKeyChange(CIRCLE, BOB, hex(reborn.sharing), hex(reborn.signing.publicKey));
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBeNull();
    const fresh = served(reborn);
    await expect(pinMemberMldsaKey(CIRCLE, BOB, fresh)).resolves.toBe('NewPinning');
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBe(fresh.mldsaPubkeyHex);
  });
});
