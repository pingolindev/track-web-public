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
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import _sodium from 'libsodium-wrappers-sumo';
import { RECEIPT_CONTEXT, RECEIPT_KEYS, receiptKeysFor, receiptMldsaKeysFor, receiptShaped, verifyReceipt } from './erasureReceipt';

/**
 * Erasure receipt v1, as Track web's forget route verifies it: the shared
 * vectors file first, byte for byte, then every case's track-web result,
 * then what the file can't hold (a two-key list, exp before iat).
 */

const FILE = readFileSync(resolve(__dirname, '__vectors__/erasure_receipt_v1.json'));
const V = JSON.parse(FILE.toString('utf8')) as {
  public_keys_hex: string[];
  other_public_key_hex: string;
  test_seed_hex: string;
  verify_at: number;
  cases: Array<{ name: string; receipt: string; expect: Record<string, 'accept' | 'refuse'> }>;
};
/** The erased id the file's receipts name. */
const SUB = JSON.parse((V.cases.find((c) => c.name === 'valid') as unknown as { payload: string }).payload).sub as string;

let sodium: typeof _sodium;
beforeAll(async () => {
  await _sodium.ready;
  sodium = _sodium;
});

const b64url = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.URLSAFE_NO_PADDING);

/** A receipt for `claims`, signed with the file's test key. */
function signed(claims: Record<string, unknown>): string {
  const payload = new TextEncoder().encode(JSON.stringify(claims));
  const { privateKey } = sodium.crypto_sign_seed_keypair(sodium.from_hex(V.test_seed_hex));
  const sig = sodium.crypto_sign_detached(new Uint8Array([...new TextEncoder().encode(RECEIPT_CONTEXT), ...payload]), privateKey);
  return `${b64url(payload)}.${b64url(sig)}`;
}

describe('erasure receipt v1', () => {
  it('the vectors are the locked file, byte for byte (checked before any other test)', () => {
    expect(createHash('sha256').update(FILE).digest('hex')).toBe('8523be5b2e519a19298a07c472a8bc6c782f54adc64b91c61d157f8038f48df1');
    expect(V.cases).toHaveLength(20);
  });

  it('every case gets its track-web result at verify_at, under the file\'s key list', async () => {
    for (const c of V.cases) {
      const check = await verifyReceipt(c.receipt, V.public_keys_hex, V.verify_at);
      expect(check.ok ? 'accept' : 'refuse', `${c.name}: ${check.ok ? '' : check.rule}`).toBe(c.expect['track-web']);
      if (check.ok) expect(check.sub, c.name).toBe(SUB);
    }
  });

  it('a [current, previous] list: either key verifies; a key in no list, or no list, verifies nothing', async () => {
    const valid = V.cases.find((c) => c.name === 'valid')!.receipt;
    const [fileKey] = V.public_keys_hex;
    expect((await verifyReceipt(valid, [V.other_public_key_hex, fileKey], V.verify_at)).ok, 'previous').toBe(true);
    expect((await verifyReceipt(valid, [fileKey, V.other_public_key_hex], V.verify_at)).ok, 'current').toBe(true);
    expect(await verifyReceipt(valid, [V.other_public_key_hex], V.verify_at)).toEqual({ ok: false, rule: 'signature: no key in the list' });
    expect((await verifyReceipt(valid, [], V.verify_at)).ok).toBe(false);
    // A key that isn't 64 lower-case hex is never tried.
    expect((await verifyReceipt(valid, [fileKey.toUpperCase(), fileKey.slice(2)], V.verify_at)).ok).toBe(false);
  });

  it('exp before iat is refused, even when every other time rule holds', async () => {
    const now = V.verify_at;
    const base = { v: 1, purpose: 'pingolin.erasure_receipt', sub: SUB, aud: ['track-web', 'note-web'], jti: '0'.repeat(32) };
    expect((await verifyReceipt(signed({ ...base, iat: now - 10, exp: now + 590 }), V.public_keys_hex, now)).ok, 'the control').toBe(true);
    expect(await verifyReceipt(signed({ ...base, iat: now + 100, exp: now + 50 }), V.public_keys_hex, now)).toEqual({ ok: false, rule: 'times: iat <= exp' });
    expect((await verifyReceipt(signed({ ...base, iat: now, exp: now + 1, jti: 'A'.repeat(32) }), V.public_keys_hex, now)).ok, 'jti upper case').toBe(false);
    expect((await verifyReceipt(signed({ ...base, iat: now, exp: now + 1.5 }), V.public_keys_hex, now)).ok, 'a fraction').toBe(false);
  });

  it('a receipt\'s shape is two unpadded base64url parts; the keys are per exact host', () => {
    expect(receiptShaped('abc.def')).toBe(true);
    for (const bad of ['abc', 'a.b.c', 'abc=.def', 'ab+c.def', '.def', 'abc.']) expect(receiptShaped(bad), bad).toBe(false);
    expect(receiptKeysFor('track.pingolindev.com')).toEqual(['30d1d7e73d60a9891667d74cb76713d32b835735ff9e2af08054fdd2051f1979']);
    expect(receiptKeysFor('track.pingolin.com')).toEqual(['74c9720359279bf9b271d2b0ace9428afc6b60ed961ca275d2b3227dbe37acad']);
    expect(receiptKeysFor('TRACK.pingolindev.com')).toEqual([]);
    expect(receiptKeysFor('evil.example')).toEqual([]);
    expect(Object.keys(RECEIPT_KEYS).sort()).toEqual(['track.pingolin.com', 'track.pingolindev.com']);
  });
});

/** The receipt signature's ML-DSA half, auth's vectors (made with aws-lc-rs, verified here with noble). */
const MLDSA_FILE = readFileSync(resolve(__dirname, '__vectors__/erasure_receipt_mldsa_v1.json'));
const M = JSON.parse(MLDSA_FILE.toString('utf8')) as {
  public_key_hex: string; other_public_key_hex: string; receipt: string; verify_at: number; half: string;
};

describe("erasure receipt v1's ML-DSA half", () => {
  const ed25519 = JSON.parse(FILE.toString('utf8')).public_keys_hex as string[];
  const spoilt = (half: string) => (half[10] === 'A' ? 'B' : 'A') + half.slice(1, 10) + half.slice(10);
  const check = (half: string | null, mldsaKeys: readonly string[]) => verifyReceipt(M.receipt, ed25519, M.verify_at, 'track-web', half, mldsaKeys);

  it('the vectors are the pinned file, and their receipt is v1\'s valid one', () => {
    expect(createHash('sha256').update(MLDSA_FILE).digest('hex')).toBe('165e4d089ff906f16c2f87ab80b43b4bc50235b827b85c198ae6a90b3985091f');
    expect(JSON.parse(FILE.toString('utf8')).cases.find((c: { name: string }) => c.name === 'valid').receipt).toBe(M.receipt);
  });

  it("with ML-DSA keys for the host, the receipt needs its half, verifying under one of them", async () => {
    expect((await check(M.half, [M.public_key_hex])).ok).toBe(true);
    expect((await check(M.half, [M.other_public_key_hex, M.public_key_hex])).ok, '[current, previous]').toBe(true);
    expect(await check(null, [M.public_key_hex])).toEqual({ ok: false, rule: 'mldsa: no half' });
    expect(await check(spoilt(M.half), [M.public_key_hex])).toEqual({ ok: false, rule: 'mldsa: no key in the list' });
    expect(await check(M.half, [M.other_public_key_hex])).toEqual({ ok: false, rule: 'mldsa: no key in the list' });
    expect(await check(M.half.slice(1), [M.public_key_hex])).toEqual({ ok: false, rule: 'mldsa: format' });
    expect(await check(`${M.half.slice(1)}=`, [M.public_key_hex])).toEqual({ ok: false, rule: 'mldsa: format' });
  });

  it('with none for the host, the half is not asked for, and a bad Ed25519 signature still refuses', async () => {
    expect((await check(null, [])).ok).toBe(true);
    expect((await check(spoilt(M.half), [])).ok).toBe(true);
    const flipped = JSON.parse(FILE.toString('utf8')).cases.find((c: { name: string }) => c.name === 'flipped_signature_byte').receipt;
    expect((await verifyReceipt(flipped, ed25519, M.verify_at, 'track-web', M.half, [M.public_key_hex])).ok).toBe(false);
  });

  it("dev's and prod's keys are the seed script's (1952 bytes each)", () => {
    expect(receiptMldsaKeysFor('track.pingolindev.com').map((k) => k.length)).toEqual([3904]);
    expect(createHash('sha256').update(Buffer.from(receiptMldsaKeysFor('track.pingolindev.com')[0], 'hex')).digest('hex'))
      .toBe('c676d7e234a5591a5de94c958d371bd5ae5fc388ab132cbdc2925ffc399c5842');
    expect(receiptMldsaKeysFor('track.pingolin.com').map((k) => k.length)).toEqual([3904]);
    expect(createHash('sha256').update(Buffer.from(receiptMldsaKeysFor('track.pingolin.com')[0], 'hex')).digest('hex'))
      .toBe('596848debff88275e2d60c223656e7b8a67fc9a68655f66e841fc74162d4c381');
  });
});
