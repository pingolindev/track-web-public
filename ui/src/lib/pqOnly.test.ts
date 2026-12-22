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
  ACCOUNT_PQ_ONLY_DOMAINS, accountPqKeysStatement, accountPqOnlyStatement, accountPqOnlyVerify, deriveMlDsaSeed,
  hybridSign, mlDsaPublicKey, type PqOnlyProduct,
} from './pqSign';
import { deriveXWingSeed, xwingPublicKey } from './pqSeal';

/**
 * The account's post-quantum-only statement against pingolin-crypto's vectors
 * (tests/data/pq-only-vectors.json, copied here unchanged and pinned by sha256): Track web must
 * build the same bytes as the SDK and auth (aws-lc-rs) from the same account, and verify a
 * statement they signed as they verify one signed here.
 */

const VECTORS = join(__dirname, 'pqOnly.vectors.json');
const VECTORS_SHA256 = 'dc983bbec170e88b342d05b9a33b8871c3fb794a9295afe75ed0cfd62246f7eb';

type Case = Record<string, string>;
let sodium: typeof sodiumInit;
let cases: Case[];
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const spoil = (b: Uint8Array, i = 0) => { const c = b.slice(); c[i] ^= 1; return c; };

beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
  const bytes = readFileSync(VECTORS);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(VECTORS_SHA256);
  cases = JSON.parse(bytes.toString('utf8')).pq_only_statements;
});

describe('the post-quantum-only statement as pingolin-crypto makes it', () => {
  it('covers both products for two accounts', () => {
    expect(cases.map((c) => c.product)).toEqual(['track', 'note', 'track', 'note']);
    expect(cases[0].user_id).toBe(cases[1].user_id);
    expect(cases[0].user_id).not.toBe(cases[2].user_id);
    expect(cases[0].statement_sha256).not.toBe(cases[1].statement_sha256);
  });

  it('is the same bytes and verifies from either stack, for that product, account and identity only', () => {
    for (const c of cases) {
      const product = c.product as PqOnlyProduct;
      const other: PqOnlyProduct = product === 'track' ? 'note' : 'track';
      const root = hex(c.pq_root);
      expect(toHex(xwingPublicKey(sodium, deriveXWingSeed(root)))).toBe(c.kem_pk);
      expect(toHex(mlDsaPublicKey(deriveMlDsaSeed(root)))).toBe(c.mldsa_pk);
      const [sharing, kem, mldsa, signer] = [hex(c.sharing_pk), hex(c.kem_pk), hex(c.mldsa_pk), hex(c.signing_pk)];

      const statement = accountPqOnlyStatement(product, c.user_id, sharing, kem, mldsa);
      expect(createHash('sha256').update(statement).digest('hex')).toBe(c.statement_sha256);
      const domain = new TextEncoder().encode(ACCOUNT_PQ_ONLY_DOMAINS[product]);
      expect(toHex(statement.slice(0, domain.length))).toBe(toHex(domain));
      expect(statement.length).toBe(domain.length + 16 + 32 + 1216 + 1952);

      const otherUser = (c.user_id[0] === '0' ? '1' : '0') + c.user_id.slice(1);
      for (const field of ['mldsa_signature', 'mldsa_signature_rust']) {
        const pair = { ed25519: hex(c.signature), mldsa: hex(c[field]) };
        const verify = (o: { product?: PqOnlyProduct; user?: string; sharing?: Uint8Array; kem?: Uint8Array; mldsa?: Uint8Array;
          signer?: Uint8Array; pair?: typeof pair } = {}) => accountPqOnlyVerify(
          sodium, o.product ?? product, o.user ?? c.user_id, o.sharing ?? sharing, o.kem ?? kem, o.mldsa ?? mldsa,
          o.signer ?? signer, o.pair ?? pair,
        );
        expect(verify(), field).toBe(true);
        expect(verify({ product: other }), `${field}: the other product`).toBe(false);
        expect(verify({ user: otherUser }), `${field}: another account`).toBe(false);
        expect(verify({ sharing: spoil(sharing) }), `${field}: another identity`).toBe(false);
        expect(verify({ kem: spoil(kem, 7) }), `${field}: another X-Wing key`).toBe(false);
        expect(verify({ mldsa: spoil(mldsa, 7) }), `${field}: another ML-DSA key`).toBe(false);
        expect(verify({ signer: spoil(signer) }), `${field}: another signer`).toBe(false);
        expect(verify({ pair: { ...pair, mldsa: spoil(pair.mldsa, 9) } }), `${field}: ML-DSA half spoilt`).toBe(false);
        expect(verify({ pair: { ...pair, ed25519: spoil(pair.ed25519, 9) } }), `${field}: Ed25519 half spoilt`).toBe(false);
        expect(verify({ pair: { ...pair, mldsa: new Uint8Array(0) } }), `${field}: the Ed25519 half alone`).toBe(false);
        expect(verify({ kem: kem.slice(1) }), `${field}: a short key`).toBe(false);
        expect(verify({ product: 'auth' as PqOnlyProduct }), `${field}: not a product`).toBe(false);
        expect(verify({ product: 'toString' as PqOnlyProduct }), `${field}: an inherited name is not a product`).toBe(false);
      }

      // Made here: the Ed25519 half is the file's byte for byte, and the pair verifies.
      const ed = sodium.crypto_sign_seed_keypair(hex(c.signing_seed));
      expect(toHex(ed.publicKey)).toBe(c.signing_pk);
      const made = hybridSign(sodium, ed.privateKey, deriveMlDsaSeed(root), statement);
      expect(toHex(made.ed25519)).toBe(c.signature);
      expect(accountPqOnlyVerify(sodium, product, c.user_id, sharing, kem, mldsa, signer, made)).toBe(true);
      // The account's key statement, signed by the same two keys, is not this statement.
      const keys = hybridSign(sodium, ed.privateKey, deriveMlDsaSeed(root), accountPqKeysStatement(c.user_id, sharing, kem, mldsa));
      expect(accountPqOnlyVerify(sodium, product, c.user_id, sharing, kem, mldsa, signer, keys)).toBe(false);
    }
  });

  it('refuses to build a statement for anything but the two products', () => {
    const c = cases[0];
    const build = (product: string) => () => accountPqOnlyStatement(product as PqOnlyProduct, c.user_id, hex(c.sharing_pk), hex(c.kem_pk), hex(c.mldsa_pk));
    for (const product of ['', 'Track', 'auth', 'track ', 'constructor', '__proto__']) expect(build(product), product).toThrow('not a product');
    expect(build('track')).not.toThrow();
    expect(build('note')).not.toThrow();
  });
});
