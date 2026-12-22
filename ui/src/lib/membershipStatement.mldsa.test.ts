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

// A membership statement's signature as a pair. This tab signs the ML-DSA half of every statement
// it signs once it holds the root and the ML-DSA code; a reader checks a served half under the
// ML-DSA key it pinned for the statement's signer in the statement's circle (or its own for its
// own statement). No half, or no ML-DSA key pinned, leaves the Ed25519 signature deciding.

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, installPqRoot, clearAllKeys, pinMemberKeys, pinMemberMldsaKey,
  loadPinnedKeysFromStorage, ensureMlDsa, membershipStatementDigest,
} from './crypto';
import { encodeStatement, signInvitationToEmail, verifyStatementHex } from './membershipStatement';
import { deriveXWingSeed, xwingPublicKey } from './pqSeal';
import { accountPqKeysStatement, deriveMlDsaSeed, hybridSign, mlDsaPublicKey, mlDsaSign, mlDsaVerify } from './pqSign';

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CIRCLE = 'aaaaaaaa-0000-4000-8000-000000000003';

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
let root: Uint8Array;
const bob: { sharing: Uint8Array; signing: { publicKey: Uint8Array; privateKey: Uint8Array }; root: Uint8Array } = {
  sharing: new Uint8Array(),
  signing: { publicKey: new Uint8Array(), privateKey: new Uint8Array() },
  root: new Uint8Array(32).fill(7),
};

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

beforeEach(async () => {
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
  await ensureMlDsa();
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

/** Bob's invitation of an address, signed by his signing key, with an ML-DSA half by `mldsaRoot`'s key. */
function bobsStatement(mldsaRoot = bob.root, spoil = false) {
  const now = Math.floor(Date.now() / 1000);
  const bytes = encodeStatement({
    kind: 2, circleId: CIRCLE, statementId: '33333333-3333-4333-8333-333333333333', signerUserId: BOB,
    issuedAt: now, expiresAt: now + 7 * 86400, atVersion: 1, subjectEmail: 'zoe@example.test',
  } as Parameters<typeof encodeStatement>[0]);
  const digest = membershipStatementDigest(bytes);
  const half = mlDsaSign(deriveMlDsaSeed(mldsaRoot), digest);
  if (spoil) half[0] ^= 1;
  return { statementHex: hex(bytes), signatureHex: hex(sodium.crypto_sign_detached(digest, bob.signing.privateKey)), half: hex(half) };
}

describe("a membership statement's ML-DSA half", () => {
  it('is written by this tab with every statement it signs, by its own ML-DSA key', () => {
    const signed = signInvitationToEmail({ circleId: CIRCLE, signerUserId: ME, atVersion: 1, email: 'zoe@example.test' });
    expect(signed.signatureMldsaHex).toBeTruthy();
    const digest = membershipStatementDigest(sodium.from_hex(signed.statementHex));
    expect(mlDsaVerify(mlDsaPublicKey(deriveMlDsaSeed(root)), digest, sodium.from_hex(signed.signatureMldsaHex!))).toBe(true);
  });

  it('is checked under the ML-DSA key pinned for the signer: a spoilt half or one by another key fails', async () => {
    await pinBob(true);
    const good = bobsStatement();
    const signer = hex(bob.signing.publicKey);
    expect(verifyStatementHex(good.statementHex, good.signatureHex, signer, good.half)).toBe(true);
    const spoilt = bobsStatement(bob.root, true);
    expect(verifyStatementHex(spoilt.statementHex, spoilt.signatureHex, signer, spoilt.half)).toBe(false);
    const other = bobsStatement(new Uint8Array(32).fill(9));
    expect(verifyStatementHex(other.statementHex, other.signatureHex, signer, other.half)).toBe(false);
    expect(verifyStatementHex(good.statementHex, good.signatureHex, signer)).toBe(true);
  });

  it("is checked only under the ML-DSA key of the identity whose signing key it verified under", async () => {
    await pinBob(true);
    // Bob's statement from before a reset: an earlier signing key and an earlier ML-DSA key. The
    // ML-DSA key pinned now is the new identity's, so it says nothing about this signature.
    const earlier = { signing: sodium.crypto_sign_keypair(), root: new Uint8Array(32).fill(5) };
    const now = Math.floor(Date.now() / 1000);
    const bytes = encodeStatement({
      kind: 2, circleId: CIRCLE, statementId: '44444444-4444-4444-8444-444444444444', signerUserId: BOB,
      issuedAt: now, expiresAt: now + 7 * 86400, atVersion: 1, subjectEmail: 'zoe@example.test',
    } as Parameters<typeof encodeStatement>[0]);
    const digest = membershipStatementDigest(bytes);
    const signature = hex(sodium.crypto_sign_detached(digest, earlier.signing.privateKey));
    const half = hex(mlDsaSign(deriveMlDsaSeed(earlier.root), digest));
    expect(verifyStatementHex(hex(bytes), signature, hex(earlier.signing.publicKey), half)).toBe(true);
    // Under the pinned signing key, the pinned ML-DSA key decides: the earlier half fails there.
    const now2 = bobsStatement(earlier.root);
    expect(verifyStatementHex(now2.statementHex, now2.signatureHex, hex(bob.signing.publicKey), now2.half)).toBe(false);
  });

  it('is not checked when no ML-DSA key is pinned for the signer', async () => {
    await pinBob(false);
    const spoilt = bobsStatement(bob.root, true);
    expect(verifyStatementHex(spoilt.statementHex, spoilt.signatureHex, hex(bob.signing.publicKey), spoilt.half)).toBe(true);
  });
});
