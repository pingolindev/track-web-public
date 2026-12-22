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

import { describe, it, expect, beforeAll } from 'vitest';
import sodiumInit from 'libsodium-wrappers-sumo';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountPqKeysStatement, accountPqKeysVerify, deriveMlDsaSeed, hybridSign, hybridVerify, mlDsaPublicKey, mlDsaSign, mlDsaVerify,
} from './pqSign';
import { deriveXWingSeed, xwingPublicKey } from './pqSeal';

/**
 * ML-DSA-65 and the hybrid signature against pingolin-crypto's vectors (tests/data/mldsa-vectors.json,
 * copied here unchanged and pinned by sha256): Track web must derive the same keys as the SDK and the
 * servers (aws-lc-rs), and verify their signatures as they verify this stack's.
 */

const VECTORS = join(__dirname, 'pqSign.vectors.json');
const VECTORS_SHA256 = '91e290d3c8616d703c2cda7007865e92248bb1a6a1aae6836d99c9f5da153afc';

type Case = Record<string, string>;
let sodium: typeof sodiumInit;
let v: { account: Case[]; signatures: Case[]; pairs: Case[]; pq_keys_statements: Case[] };
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const spoil = (b: Uint8Array, i = 0) => { const c = b.slice(); c[i] ^= 1; return c; };

beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
  const bytes = readFileSync(VECTORS);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(VECTORS_SHA256);
  v = JSON.parse(bytes.toString('utf8'));
});

describe('ML-DSA-65 as pingolin-crypto makes it', () => {
  it('derives an account\'s key from its root', () => {
    expect(v.account).toHaveLength(3);
    for (const c of v.account) {
      const seed = deriveMlDsaSeed(hex(c.pq_root));
      expect(toHex(seed)).toBe(c.seed);
      expect(toHex(mlDsaPublicKey(seed))).toBe(c.pk);
    }
  });

  it('verifies this stack\'s signatures and aws-lc-rs\'s, and nothing else', () => {
    expect(v.signatures).toHaveLength(5);
    for (const c of v.signatures) {
      const pk = mlDsaPublicKey(hex(c.seed));
      expect(toHex(pk)).toBe(c.pk);
      const message = hex(c.message);
      for (const field of ['signature', 'signature_rust']) {
        const sig = hex(c[field]);
        expect(mlDsaVerify(pk, message, sig), field).toBe(true);
        expect(mlDsaVerify(pk, message, spoil(sig)), `${field} spoilt`).toBe(false);
        expect(mlDsaVerify(pk, Uint8Array.from([...message, 0]), sig), `${field} other message`).toBe(false);
      }
      expect(mlDsaVerify(pk, message, mlDsaSign(hex(c.seed), message))).toBe(true);
      expect(mlDsaVerify(pk.slice(1), message, hex(c.signature))).toBe(false);
    }
  });
});

describe('a hybrid signature', () => {
  it('verifies with both halves from either stack, and not with either half spoilt', () => {
    expect(v.pairs).toHaveLength(2);
    for (const c of v.pairs) {
      const edPk = hex(c.ed25519_pk), mlPk = hex(c.mldsa_pk), message = hex(c.message);
      for (const field of ['mldsa_signature', 'mldsa_signature_rust']) {
        const pair = { ed25519: hex(c.ed25519_signature), mldsa: hex(c[field]) };
        expect(hybridVerify(sodium, edPk, mlPk, message, pair), field).toBe(true);
        expect(hybridVerify(sodium, edPk, mlPk, message, { ...pair, ed25519: spoil(pair.ed25519, 5) })).toBe(false);
        expect(hybridVerify(sodium, edPk, mlPk, message, { ...pair, mldsa: spoil(pair.mldsa, 5) })).toBe(false);
        expect(hybridVerify(sodium, edPk, mlPk, message, { ...pair, mldsa: new Uint8Array(0) }), 'ML-DSA half stripped').toBe(false);
      }
      const ed = sodium.crypto_sign_seed_keypair(hex(c.ed25519_seed));
      const made = hybridSign(sodium, ed.privateKey, hex(c.mldsa_seed), message);
      expect(toHex(made.ed25519)).toBe(c.ed25519_signature);
      expect(hybridVerify(sodium, edPk, mlPk, message, made)).toBe(true);
    }
  });
});

describe('the account statement', () => {
  it('is the same bytes as pingolin-crypto\'s and verifies from either stack, for its own keys only', () => {
    expect(v.pq_keys_statements).toHaveLength(2);
    for (const c of v.pq_keys_statements) {
      const root = hex(c.pq_root);
      expect(toHex(xwingPublicKey(sodium, deriveXWingSeed(root)))).toBe(c.kem_pk);
      expect(toHex(mlDsaPublicKey(deriveMlDsaSeed(root)))).toBe(c.mldsa_pk);
      const [sharing, kem, mldsa, signer] = [hex(c.sharing_pk), hex(c.kem_pk), hex(c.mldsa_pk), hex(c.signing_pk)];
      const statement = accountPqKeysStatement(c.user_id, sharing, kem, mldsa);
      expect(createHash('sha256').update(statement).digest('hex')).toBe(c.statement_sha256);
      const otherUser = (c.user_id[0] === '0' ? '1' : '0') + c.user_id.slice(1);
      for (const field of ['mldsa_signature', 'mldsa_signature_rust']) {
        const pair = { ed25519: hex(c.signature), mldsa: hex(c[field]) };
        expect(accountPqKeysVerify(sodium, c.user_id, sharing, kem, mldsa, signer, pair), field).toBe(true);
        expect(accountPqKeysVerify(sodium, otherUser, sharing, kem, mldsa, signer, pair), 'another account').toBe(false);
        expect(accountPqKeysVerify(sodium, c.user_id, spoil(sharing), kem, mldsa, signer, pair), 'another identity').toBe(false);
        expect(accountPqKeysVerify(sodium, c.user_id, sharing, spoil(kem, 7), mldsa, signer, pair), 'another X-Wing key').toBe(false);
        expect(accountPqKeysVerify(sodium, c.user_id, sharing, kem, mldsa, signer, { ...pair, mldsa: spoil(pair.mldsa, 9) })).toBe(false);
        expect(accountPqKeysVerify(sodium, c.user_id, sharing, kem.slice(1), mldsa, signer, pair), 'a short key').toBe(false);
      }
      const ed = sodium.crypto_sign_seed_keypair(hex(c.signing_seed));
      expect(toHex(ed.publicKey)).toBe(c.signing_pk);
      const made = hybridSign(sodium, ed.privateKey, deriveMlDsaSeed(root), statement);
      expect(toHex(made.ed25519)).toBe(c.signature);
      expect(accountPqKeysVerify(sodium, c.user_id, sharing, kem, mldsa, signer, made)).toBe(true);
    }
  });
});
