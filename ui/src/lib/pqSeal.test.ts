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
  accountKemKeyStatement, derivePqRoot, deriveXWingSeed, openFromXWing, sealToXWing, xwingPublicKey,
} from './pqSeal';

/**
 * The X-Wing seal against pingolin-crypto's vectors (tests/data/xwing-vectors.json,
 * copied here unchanged and pinned by sha256): Track web must make and open
 * exactly the bytes the SDK and the servers do.
 */

const VECTORS = join(__dirname, 'pqSeal.vectors.json');
const VECTORS_SHA256 = '979ae405118456ba4a959d1535bbc5495ead98931b2d9a9e11a29dc60bde1692';

type Case = Record<string, string>;
let sodium: typeof sodiumInit;
let v: { kem: Case[]; seal: Case[]; account: Case[]; kem_key_statements: Case[] };
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

beforeAll(async () => {
  const bytes = readFileSync(VECTORS);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(VECTORS_SHA256);
  v = JSON.parse(bytes.toString('utf8'));
  await sodiumInit.ready;
  sodium = sodiumInit;
});

describe('X-Wing seal (post-quantum)', () => {
  it('expands each seed to the pinned public key', () => {
    for (const c of [...v.kem, ...v.seal]) expect(toHex(xwingPublicKey(sodium, hex(c.seed)))).toBe(c.pk);
  });

  it('makes and opens the pinned seals', () => {
    for (const c of v.seal) {
      const sealed = sealToXWing(sodium, hex(c.pk), hex(c.payload), c.context, hex(c.aad), {
        encapsulationRandomness: hex(c.eseed), nonce: hex(c.nonce),
      });
      expect(toHex(sealed)).toBe(c.sealed);
      expect(toHex(openFromXWing(sodium, hex(c.seed), hex(c.sealed), c.context, hex(c.aad))!)).toBe(c.payload);
      expect(openFromXWing(sodium, hex(c.seed), hex(c.sealed), 'pingolin.wrong.xwing.v1', hex(c.aad))).toBeNull();
    }
  });

  it('opens a fresh seal and refuses a changed byte', () => {
    const c = v.seal[0];
    const sealed = sealToXWing(sodium, hex(c.pk), hex(c.payload), c.context, hex(c.aad));
    expect(toHex(openFromXWing(sodium, hex(c.seed), sealed, c.context, hex(c.aad))!)).toBe(c.payload);
    for (const i of [0, 600, 1121, sealed.length - 1]) {
      const bad = sealed.slice();
      bad[i] ^= 1;
      expect(openFromXWing(sodium, hex(c.seed), bad, c.context, hex(c.aad))).toBeNull();
    }
  });

  it('derives the account root, seed and key from the master key', () => {
    for (const c of v.account) {
      const root = derivePqRoot(hex(c.master_key));
      expect(toHex(root)).toBe(c.pq_root);
      const seed = deriveXWingSeed(root);
      expect(toHex(seed)).toBe(c.seed);
      expect(toHex(xwingPublicKey(sodium, seed))).toBe(c.pk);
    }
  });

  it('builds the statement the account signs, and its signature verifies', () => {
    for (const c of v.kem_key_statements) {
      const id = c.user_id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
      const statement = accountKemKeyStatement(id, hex(c.sharing_pk), hex(c.kem_pk));
      expect(createHash('sha256').update(statement).digest('hex')).toBe(c.statement_sha256);
      expect(sodium.crypto_sign_verify_detached(hex(c.signature), statement, hex(c.signing_pk))).toBe(true);
    }
  });
});

/*
 * Track circle keys sealed to an X-Wing key, against pingolin-crypto's
 * tests/data/xwing-wrap-vectors.json (copied here unchanged as
 * pqWrap.vectors.json and pinned by sha256): the associated data, opening the
 * Rust seal, the signed digest and its Ed25519 signature.
 */
const WRAP_VECTORS = join(__dirname, 'pqWrap.vectors.json');
const WRAP_VECTORS_SHA256 = 'e709599b38ab5d263170d8388a798fbff28e9dd972a916eab2c218137719c9b5';

describe('X-Wing circle-key wraps (pingolin-crypto pq_wrap vectors)', () => {
  it('is the pinned vector file', () => {
    expect(createHash('sha256').update(readFileSync(WRAP_VECTORS)).digest('hex')).toBe(WRAP_VECTORS_SHA256);
  });

  it('reproduces the associated data, opens the seal, and verifies the signed digest', async () => {
    const { circleKeyWrapAad, xwingWrapSignatureDigest, openFromXWing } = await import('./pqSeal');
    const sodium = sodiumInit;
    const doc = JSON.parse(readFileSync(WRAP_VECTORS, 'utf8')) as { cases: Record<string, any>[] };
    expect(doc.cases.length).toBeGreaterThan(1);
    for (const c of doc.cases) {
      const aad = circleKeyWrapAad(hex(c.circle_id), c.key_version, hex(c.recipient));
      expect(Buffer.from(aad).toString('hex')).toBe(c.aad);
      const opened = openFromXWing(sodium, hex(c.seed), hex(c.seal), c.context, aad);
      expect(opened && Buffer.from(opened).toString('hex')).toBe(c.circle_key);
      const digest = xwingWrapSignatureDigest(
        c.domain, hex(c.sender), hex(c.recipient), c.circle_in_digest ? hex(c.circle_id) : null, null,
        c.key_version, hex(c.seal), hex(c.kem_pk),
      );
      expect(Buffer.from(digest).toString('hex')).toBe(c.digest);
      expect(sodium.crypto_sign_verify_detached(hex(c.signature), digest, hex(c.signing_pk))).toBe(true);
    }
  });
});
