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
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import sodiumInit from 'libsodium-wrappers-sumo';
import {
  anchorTag,
  anchorTagMatches,
  bytesToUuid,
  checkBody,
  circleSecret,
  decodeBody,
  decodeHead,
  encodeBody,
  encodeHead,
  entryOf,
  headDigest,
  keyCommitment,
  keyTag,
  keyTagMatches,
  memberCode,
  parseWire,
  recordChain,
  RecordError,
  signedDigest,
  uuidToBytes,
  wireBytes,
  type RecordBody,
} from './refreshRecord';

/**
 * The SDK's reference vectors (crates/mobile-sdk/tests/data/), copied byte
 * for byte and pinned by their sha256. The web must read, hash and sign every
 * record in them exactly as the SDK wrote it: the codes, the commitments,
 * both tags, the chain, the heads and the signatures (Ed25519 is
 * deterministic, so libsodium reproduces them from the seeds). The server
 * pins the same two files.
 */

const VECTORS = resolve(__dirname, '__vectors__');
const GENESIS_FILE = 'refresh_record_v1.txt';
const TRANSITION_FILE = 'refresh_record_v1_transition.txt';

type Fields = Record<string, string>;
const read = (file: string) => readFileSync(resolve(VECTORS, file), 'utf8');
const fields = (text: string): Fields =>
  Object.fromEntries(
    text
      .split('\n')
      .filter((l) => !l.startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]),
  );
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

let sodium: typeof sodiumInit;
beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
});

/** The members the file names (A, B, …), with their codes and commitments checked against S. */
function members(f: Fields, S: Uint8Array) {
  const names = Object.keys(f).filter((k) => /^[A-Z]_user_id$/.test(k)).map((k) => k[0]);
  return names.map((n) => {
    const userId = uuidToBytes(f[`${n}_user_id`]);
    const code = memberCode(S, userId);
    const commitment = keyCommitment(S, code, hex(f[`${n}_sharing_pk`]), hex(f[`${n}_signing_pk`]));
    return { name: n, userId, code, commitment, seed: hex(f[`${n}_signing_seed`]), signingPk: hex(f[`${n}_signing_pk`]) };
  });
}

/** Everything one record in the file says, reproduced. */
function checkRecord(f: Fields, v: number, ms: ReturnType<typeof members>, prev: Uint8Array) {
  const wire = hex(f[`r${v}_record_wire`]);
  const w = parseWire(wire);
  expect(toHex(w.bodyBytes), `r${v} body`).toBe(f[`r${v}_body`]);
  expect(toHex(w.digest), `r${v} digest`).toBe(f[`r${v}_record_digest`]);
  expect(toHex(keyTag(hex(f[`key_v${v}`]), w.digest)), `r${v} key tag`).toBe(f[`r${v}_key_tag`]);
  expect(keyTagMatches(w, hex(f[`key_v${v}`]))).toBe(true);
  expect(keyTagMatches(w, hex(f[`key_v${v === 1 ? 2 : v - 1}`])), `r${v}: another version's key`).toBe(false);
  const sig = signedDigest(w.bodyBytes, w.keyTag, w.anchorTag);
  expect(toHex(sig), `r${v} signed digest`).toBe(f[`r${v}_sig_digest`]);
  const signer = ms.find((m) => toHex(m.code) === toHex(w.body.signerCode));
  expect(signer, `r${v}: the signer is a member the file names`).toBeDefined();
  const pair = sodium.crypto_sign_seed_keypair(signer!.seed);
  expect(toHex(pair.publicKey)).toBe(toHex(signer!.signingPk));
  expect(toHex(sodium.crypto_sign_detached(sig, pair.privateKey)), `r${v} signature`).toBe(f[`r${v}_signature`]);
  expect(sodium.crypto_sign_verify_detached(hex(f[`r${v}_signature`]), sig, signer!.signingPk)).toBe(true);
  expect(toHex(w.body.prevChain), `r${v} links the one before`).toBe(toHex(prev));
  expect(toHex(recordChain(w)), `r${v} chain`).toBe(f[`r${v}_chain`]);
  // Every entry is a member the file names, with its commitment.
  for (const e of w.body.entries) {
    const m = ms.find((x) => toHex(x.code) === toHex(e.code));
    expect(m, `r${v}: an entry matches a member`).toBeDefined();
    expect(toHex(e.commitment)).toBe(toHex(m!.commitment));
  }
  // Encoding the fields again gives the same bytes; the wire reads back whole.
  expect(toHex(encodeBody(w.body))).toBe(f[`r${v}_body`]);
  expect(toHex(wireBytes(w))).toBe(f[`r${v}_record_wire`]);
  return w;
}

/** A key chain link, opened with the newer key, is the older key. */
function checkLink(f: Fields, from: number, to: number) {
  const opened = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    hex(f[`link_${from}_${to}_encrypted_key`]),
    null,
    hex(f[`link_${from}_${to}_nonce`]),
    hex(f[`key_v${from}`]),
  );
  expect(toHex(opened), `link ${from}->${to}`).toBe(f[`key_v${to}`]);
}

function checkHead(f: Fields, who: string, v: number, chain: Uint8Array, ms: ReturnType<typeof members>) {
  const m = ms.find((x) => x.name === who)!;
  const bytes = encodeHead({ format: 1, circleId: uuidToBytes(f.circle_id), userId: m.userId, version: v, chain });
  expect(toHex(bytes), `head ${who} v${v}`).toBe(f[`head_${who}_v${v}`]);
  const back = decodeHead(bytes);
  expect([bytesToUuid(back.circleId), bytesToUuid(back.userId), back.version]).toEqual([f.circle_id, f[`${who}_user_id`], v]);
  const digest = headDigest(bytes);
  expect(toHex(digest)).toBe(f[`head_${who}_v${v}_digest`]);
  const pair = sodium.crypto_sign_seed_keypair(m.seed);
  expect(toHex(sodium.crypto_sign_detached(digest, pair.privateKey))).toBe(f[`head_${who}_v${v}_signature`]);
}

describe('refresh records: the SDK\'s vectors, reproduced by the web', () => {
  it('the vector files are the SDK\'s, byte for byte', () => {
    const sha = (file: string) => createHash('sha256').update(readFileSync(resolve(VECTORS, file))).digest('hex');
    expect(sha(GENESIS_FILE)).toBe('09f62ac3bff5371d1f5b3c57dc8ec29c3ad43c3947a7aa6d852966c1a420350b');
    expect(sha(TRANSITION_FILE)).toBe('a8caeb5ed9be6469f9025dac085dfa951662a4854bd411eedf0ba1a523fd8209');
  });

  it('a genesis chain (r1-r4): S from key_v1, every code and commitment, tags, signatures, the chain, links, a head', () => {
    const f = fields(read(GENESIS_FILE));
    const S = circleSecret(hex(f.key_v1));
    expect(toHex(S), 'S').toBe(f.S);
    const ms = members(f, S);
    for (const m of ms) {
      expect(toHex(m.code), `${m.name} code`).toBe(f[`${m.name}_code`]);
      expect(toHex(m.commitment), `${m.name} commitment`).toBe(f[`${m.name}_commitment`]);
    }
    let prev = new Uint8Array(32);
    for (let v = 1; v <= 4; v++) {
      const w = checkRecord(f, v, ms, prev);
      expect(w.body.kind).toBe(v === 1 ? 'genesis' : 'rotation');
      expect(bytesToUuid(w.body.circleId)).toBe(f.circle_id);
      expect(w.body.version).toBe(v);
      expect(w.anchorTag).toBeUndefined();
      prev = hex(f[`r${v}_chain`]);
    }
    checkLink(f, 2, 1);
    checkLink(f, 3, 2);
    checkLink(f, 4, 2);
    checkHead(f, 'A', 4, hex(f.r4_chain), ms);
  });

  it('a transition (r5 over anchor A = V0-1) and a rotation after it: S from key_A, the anchor tag, the link down to A', () => {
    const f = fields(read(TRANSITION_FILE));
    const A = Number(f.anchor);
    const S = circleSecret(hex(f[`key_v${A}`]));
    expect(toHex(S), 'S from the anchor key').toBe(f.S);
    const ms = members(f, S);
    for (const m of ms) {
      expect(toHex(m.code), `${m.name} code`).toBe(f[`${m.name}_code`]);
      expect(toHex(m.commitment), `${m.name} commitment`).toBe(f[`${m.name}_commitment`]);
    }
    const r5 = checkRecord(f, 5, ms, new Uint8Array(32));
    expect(r5.body.kind).toBe('transition');
    expect(r5.body.linkTo).toBe(A);
    expect(toHex(r5.anchorTag!)).toBe(f.r5_anchor_tag);
    expect(toHex(anchorTag(hex(f[`key_v${A}`]), r5.digest))).toBe(f.r5_anchor_tag);
    expect(anchorTagMatches(r5, hex(f[`key_v${A}`]))).toBe(true);
    expect(anchorTagMatches(r5, hex(f.key_v5)), 'the anchor tag is over key_A, not key_V0').toBe(false);
    const r6 = checkRecord(f, 6, ms, hex(f.r5_chain));
    expect(r6.body.kind).toBe('rotation');
    expect(r6.body.linkTo).toBe(4);
    expect(anchorTagMatches(r6, hex(f[`key_v${A}`])), 'only a transition has an anchor tag').toBe(false);
    for (const [from, to] of [[2, 1], [3, 2], [4, 3], [5, 4], [6, 4]]) checkLink(f, from, to);
    checkHead(f, 'C', 6, hex(f.r6_chain), ms);
  });
});

/** A valid rotation to break one rule at a time. */
function rotation(): RecordBody {
  const code = (b: number) => new Uint8Array(32).fill(b);
  return {
    format: 1,
    kind: 'rotation',
    circleId: uuidToBytes('c1c1c1c1-2222-4333-8444-555555555555'),
    version: 5,
    prevVersion: 4,
    prevChain: new Uint8Array(32).fill(9),
    linkTo: 4,
    signerCode: code(1),
    issuedAt: 1_790_000_000n,
    entries: [
      { code: code(1), state: 'included', role: 'owner', commitment: code(0xc1) },
      { code: code(2), state: 'pending', role: 'member', commitment: code(0xc2) },
    ],
  };
}

describe('refresh records: strict, as the SDK and the server read them', () => {
  const refused = (b: RecordBody, why: string) => {
    expect(() => checkBody(b)).toThrow(RecordError);
    expect(() => checkBody(b)).toThrow(why);
  };

  it('a well-formed rotation passes and reads back', () => {
    const b = rotation();
    const bytes = encodeBody(b);
    expect(bytes.length).toBe(103 + 66 * 2);
    const back = decodeBody(bytes);
    expect(entryOf(back, b.signerCode)?.state).toBe('included');
  });

  it('each structural rule is enforced', () => {
    refused({ ...rotation(), version: 0 }, 'version must be');
    refused({ ...rotation(), version: 1_000_001, prevVersion: 1_000_000 }, 'version must be');
    refused({ ...rotation(), issuedAt: 0n }, 'issued_at must be positive');
    refused({ ...rotation(), entries: [] }, 'a record names 1..=200 members');
    const r = rotation();
    refused({ ...r, entries: [r.entries[1], r.entries[0]] }, 'strictly ascending');
    refused({ ...r, entries: [r.entries[0], { ...r.entries[1], role: 'owner' }] }, 'at most one owner');
    refused({ ...r, entries: [{ ...r.entries[0], state: 'pending' }, r.entries[1]] }, 'the signer must be an included entry');
    refused({ ...r, prevVersion: 3 }, 'moves from the version just below it');
    refused({ ...r, prevChain: new Uint8Array(32) }, 'links the previous record');
    refused({ ...r, linkTo: 0 }, 'link goes down to 1..=prev_version');
    refused({ ...r, linkTo: 5 }, 'link goes down to 1..=prev_version');
    refused({ ...r, kind: 'genesis' }, 'a genesis is version 1');
    refused({ ...r, kind: 'transition', prevVersion: 0, prevChain: new Uint8Array(32), linkTo: 3 }, 'its link steps one version down');
    refused(
      { ...r, kind: 'transition', prevVersion: 0, prevChain: new Uint8Array(32), entries: [r.entries[0], { ...r.entries[1], state: 'removed' }] },
      'only as included or pending',
    );
    refused(
      { ...r, kind: 'transition', prevVersion: 0, prevChain: new Uint8Array(32), entries: [{ ...r.entries[0], role: 'admin' }, r.entries[1]] },
      'exactly one owner',
    );
    refused(
      { ...r, kind: 'transition', prevVersion: 0, prevChain: new Uint8Array(32), entries: [{ ...r.entries[0], role: 'member' }, { ...r.entries[1], role: 'owner' }] },
      'signed by an owner or admin',
    );
  });

  it('the wire is exactly BODY and its tags', () => {
    const body = encodeBody(rotation());
    const tag = new Uint8Array(32).fill(7);
    const wire = new Uint8Array([...body, ...tag]);
    expect(parseWire(wire).anchorTag).toBeUndefined();
    expect(() => parseWire(wire.slice(0, wire.length - 1))).toThrow('length does not match');
    expect(() => parseWire(new Uint8Array([...wire, 0]))).toThrow('length does not match');
    // Formats 1 and 2 read; any other is unknown.
    const two = wire.slice();
    two[0] = 2;
    expect(parseWire(two).body.format).toBe(2);
    for (const code of [0, 3, 255]) {
      const unknown = wire.slice();
      unknown[0] = code;
      expect(() => parseWire(unknown), `format ${code}`).toThrow('unknown refresh record format');
    }
  });

  it('a head is exactly 69 bytes of format 1 or 2 with a version in bounds', () => {
    const h = { format: 1 as const, circleId: new Uint8Array(16).fill(1), userId: new Uint8Array(16).fill(2), version: 7, chain: new Uint8Array(32).fill(3) };
    const bytes = encodeHead(h);
    expect(bytes.length).toBe(69);
    expect(() => decodeHead(bytes.slice(0, 68))).toThrow('a head is 69 bytes');
    expect(decodeHead(encodeHead({ ...h, format: 2 })).format).toBe(2);
    for (const code of [0, 3, 255]) {
      const wrongFormat = bytes.slice();
      wrongFormat[0] = code;
      expect(() => decodeHead(wrongFormat), `format ${code}`).toThrow('unknown head format');
    }
    expect(() => encodeHead({ ...h, version: 0 })).toThrow('version must be');
    // Read strictly too: a version out of bounds in the bytes is refused.
    for (const v of [0, 1_000_001]) {
      const out = bytes.slice();
      new DataView(out.buffer).setUint32(33, v, true);
      expect(() => decodeHead(out)).toThrow('version must be');
    }
  });
});
