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

// An own-copy seal goes only as a pair: this account's own copy of a circle key and its personal
// copy are sealed only when the seal's signature carries its ML-DSA half, because a reader takes
// an own-copy seal only with that half. Where the half cannot be made the copy goes unsealed, and
// never as a seal alone.
//
// Two ways the half can be missing in a browser: the ML-DSA code did not load (it is a chunk of
// its own, and a tab kept open over a deploy can fail to fetch it), or signing failed. This file
// never loads the code in its first part and makes signing fail in its second, so it must stay a
// file of its own: the code, once loaded, stays loaded for the whole file.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const signer = vi.hoisted(() => ({ fails: false }));
vi.mock('./pqSign', async (original) => {
  const real = await original<typeof import('./pqSign')>();
  return {
    ...real,
    mlDsaSign: (seed: Uint8Array, message: Uint8Array) => {
      if (signer.fails) throw new Error('signing failed (test)');
      return real.mlDsaSign(seed, message);
    },
  };
});

import {
  initCrypto, importPrivateKey, importSigningPrivateKey, prepareCircleCreation, sealCircleKeyForMember,
  installPqRoot, clearAllKeys, prepareSelfKey, commitSelfKey, discardSelfKey, sealHeldPersonalCopy,
  personalCopySealAlonePlan, ensureMlDsa, DOMAIN_ROTATION_MEMBER_WRAP,
} from './crypto';
import { accountKemKeyStatement, deriveXWingSeed, xwingPublicKey } from './pqSeal';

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

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

beforeEach(() => {
  installStorage();
  clearAllKeys();
  signer.fails = false;
  importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
  importSigningPrivateKey(b64(sodium.randombytes_buf(32)));
  const root = sodium.randombytes_buf(32);
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
});

/** This account's own copy of a new circle key, and Bob's copy of the same key. */
function seals() {
  const { tempCircleId } = prepareCircleCreation();
  const common = { heldUnder: tempCircleId, circleId: CIRCLE, senderUserId: ME, keyVersion: 2, domain: DOMAIN_ROTATION_MEMBER_WRAP };
  const sharing = sodium.crypto_box_keypair();
  const signing = sodium.crypto_sign_keypair();
  const kem = xwingPublicKey(sodium, deriveXWingSeed(sodium.randombytes_buf(32)));
  const statement = sodium.crypto_sign_detached(accountKemKeyStatement(BOB, sharing.publicKey, kem), signing.privateKey);
  return {
    own: sealCircleKeyForMember({ ...common, recipientUserId: ME, self: true }),
    member: sealCircleKeyForMember({
      ...common, recipientUserId: BOB, self: false,
      recipientSharingHex: sodium.to_hex(sharing.publicKey), recipientSigningHex: sodium.to_hex(signing.publicKey),
      recipientKemHex: sodium.to_hex(kem), kemStatementSignatureHex: sodium.to_hex(statement),
    }),
  };
}

/** A signed classical personal copy with no seal, as an app from before seals published it. */
function classicalPersonalCopy() {
  const wrap = prepareSelfKey(ME);
  expect(commitSelfKey()).toBe(true);
  return {
    encryptedKey: wrap.encryptedSelfKey, ephemeralPublicKey: wrap.ephemeralPublicKey, keyVersion: 1,
    wrapSignatureHex: wrap.wrapSignature,
  };
}

// Must run first: nothing before it may load the ML-DSA code.
describe('without the ML-DSA code', () => {
  it('this account\'s own copy of a circle key is not sealed; a member\'s is, with its Ed25519 half alone', () => {
    const { own, member } = seals();
    expect(own).toBeNull();
    expect(member).not.toBeNull();
    expect(member!.pqWrapSignatureMldsaHex).toBeUndefined();
  });

  it('a new personal key goes unsealed, and the held one is not sealed either', () => {
    const wrap = prepareSelfKey(ME, { pqSeal: true });
    expect(wrap.encryptedSelfKey.ciphertext.length).toBeGreaterThan(0);
    expect(wrap.pqWrap).toBeUndefined();
    expect(wrap.pqWrapSignature).toBeUndefined();
    expect(wrap.pqWrapSignatureMldsa).toBeUndefined();
    expect(commitSelfKey()).toBe(true);
    expect(sealHeldPersonalCopy(ME)).toBeNull();
  });

  it('a classical personal copy is left as it is: no seal to put in its place', () => {
    expect(personalCopySealAlonePlan(ME, classicalPersonalCopy())).toBeNull();
  });
});

describe('with the ML-DSA code', () => {
  beforeAll(async () => { await ensureMlDsa(); });

  it('both copies of a circle key are sealed, and each seal\'s signature is a pair', () => {
    const { own, member } = seals();
    expect(own?.pqWrapSignatureMldsaHex).toMatch(/^[0-9a-f]{6618}$/);
    expect(member?.pqWrapSignatureMldsaHex).toMatch(/^[0-9a-f]{6618}$/);
  });

  it('the personal copy is sealed as a pair, and a pair takes a classical copy\'s place', () => {
    const wrap = prepareSelfKey(ME, { pqSeal: true });
    expect(wrap.pqWrap).toBeTruthy();
    expect(wrap.pqWrapSignatureMldsa).toMatch(/^[0-9a-f]{6618}$/);
    discardSelfKey();
    const plan = personalCopySealAlonePlan(ME, classicalPersonalCopy());
    expect(plan?.kind).toBe('seal');
    expect(plan?.kind === 'seal' && plan.pqWrapSignatureMldsaHex).toMatch(/^[0-9a-f]{6618}$/);
    expect(sealHeldPersonalCopy(ME)?.pqWrapSignatureMldsaHex).toMatch(/^[0-9a-f]{6618}$/);
  });

  it('when signing fails, the own copies go unsealed and a member\'s seal keeps its Ed25519 half alone', () => {
    signer.fails = true;
    const { own, member } = seals();
    expect(own).toBeNull();
    expect(member).not.toBeNull();
    expect(member!.pqWrapSignatureMldsaHex).toBeUndefined();
    const wrap = prepareSelfKey(ME, { pqSeal: true });
    expect(wrap.pqWrap).toBeUndefined();
    expect(commitSelfKey()).toBe(true);
    expect(sealHeldPersonalCopy(ME)).toBeNull();
  });
});
