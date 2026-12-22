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
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import sodiumInit from 'libsodium-wrappers-sumo';
import {
  anchorTag,
  circleSecret,
  encodeBody,
  encodeHead,
  headDigest,
  keyCommitment,
  keyTag,
  memberCode,
  parseWire,
  recordChain,
  recordDigest,
  signedDigest,
  uuidToBytes,
  type ChainRole,
  type EntryState,
  type RecordBody,
  type RecordKind,
} from './refreshRecord';

/**
 * The web's vectors, for the check the other way round: files written by
 * this code from fixed inputs, in the SDK's own file format, that the SDK
 * copies into its tests/data and checks (each side pins the other's file in
 * its own tree). Different circle, keys, members and times from the SDK's
 * files, so the SDK recomputes every value the web made.
 *
 * Two chains every importer takes (every record valid under the chain rules,
 * as well as byte for byte), and two files kept as negative fixtures under
 * their own names, byte for byte as the SDK pinned them: their chains break
 * the rules (one carries a member no record named before, then changes a
 * role; the other links below its signer's floor), and every importer
 * refuses them where the rules say (refreshImport.test.ts).
 *
 * The files are committed and pinned by sha256 here; this test rebuilds them
 * from the inputs and requires the same bytes. GEN_WEB_VECTORS=1 writes them
 * instead (then pin the new sha256s).
 */

const VECTORS = resolve(__dirname, '__vectors__');
const GENESIS_FILE = 'refresh_record_v1_web.txt';
const TRANSITION_FILE = 'refresh_record_v1_web_transition.txt';
const NEGATIVE_GENESIS_FILE = 'refresh_record_v1_web_negative.txt';
const NEGATIVE_TRANSITION_FILE = 'refresh_record_v1_web_transition_negative.txt';
const PINNED: Record<string, string> = {
  [GENESIS_FILE]: '1b174af8667072947786d6ced4710ac40a9a1e11e4b659fbd74e2c3c7e9a4206',
  [TRANSITION_FILE]: 'bbf14ccd45a2b215b47d75c79de1a6c9a6c8f170ba88fefb94426f25759c8ed5',
  [NEGATIVE_GENESIS_FILE]: 'b7756aeb47f5279f52d7185c24b1609a17b49be8675590f6d3f4a54f17b32df3',
  [NEGATIVE_TRANSITION_FILE]: '29f448ffcd6d474860f2a4fd1a19b17c41f74eeddca46cac350ca2221a4a2b8e',
};

let sodium: typeof sodiumInit;
beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
});

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
/** 32 bytes counting up from `start`. */
const seq = (start: number) => Uint8Array.from({ length: 32 }, (_, i) => (start + i * 7) & 255);

interface Member {
  name: string;
  userId: string;
  seed: Uint8Array;
  signingPk: Uint8Array;
  signingSk: Uint8Array;
  sharingPk: Uint8Array;
  code: Uint8Array;
  commitment: Uint8Array;
}

function makeMembers(S: Uint8Array, specs: Array<[string, string, number]>): Member[] {
  return specs.map(([name, userId, s]) => {
    const seed = seq(s);
    const pair = sodium.crypto_sign_seed_keypair(seed);
    const sharingPk = sodium.crypto_scalarmult_base(seq(s + 101));
    const code = memberCode(S, uuidToBytes(userId));
    return { name, userId, seed, signingPk: pair.publicKey, signingSk: pair.privateKey, sharingPk, code, commitment: keyCommitment(S, code, sharingPk, pair.publicKey) };
  });
}

/** A record, its tags and its signature, as a device makes them. */
function makeRecord(args: {
  kind: RecordKind;
  circle: string;
  version: number;
  prev: Uint8Array | null;
  linkTo: number;
  signer: Member;
  issuedAt: bigint;
  entries: Array<[Member, EntryState, ChainRole]>;
  keyV: Uint8Array;
  keyA?: Uint8Array;
}) {
  const entries = args.entries
    .map(([m, state, role]) => ({ code: m.code, state, role, commitment: m.commitment }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.code), Buffer.from(b.code)));
  const body: RecordBody = {
    format: 1,
    kind: args.kind,
    circleId: uuidToBytes(args.circle),
    version: args.version,
    prevVersion: args.prev ? args.version - 1 : 0,
    prevChain: args.prev ?? new Uint8Array(32),
    linkTo: args.linkTo,
    signerCode: args.signer.code,
    issuedAt: args.issuedAt,
    entries,
  };
  const bodyBytes = encodeBody(body);
  const digest = recordDigest(bodyBytes);
  const kTag = keyTag(args.keyV, digest);
  const aTag = args.keyA ? anchorTag(args.keyA, digest) : undefined;
  const sig = signedDigest(bodyBytes, kTag, aTag);
  const signature = sodium.crypto_sign_detached(sig, args.signer.signingSk);
  const wire = new Uint8Array([...bodyBytes, ...kTag, ...(aTag ?? [])]);
  const chain = recordChain(parseWire(wire));
  return { bodyBytes, digest, kTag, aTag, sig, signature, wire, chain };
}

/** A key chain link: the older key sealed under the newer one, with a fixed nonce. */
function link(fromKey: Uint8Array, toKey: Uint8Array, nonceByte: number) {
  const nonce = fill(24, nonceByte);
  return { nonce, sealed: sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(toKey, null, null, nonce, fromKey) };
}

function head(circle: string, m: Member, version: number, chain: Uint8Array) {
  const bytes = encodeHead({ format: 1, circleId: uuidToBytes(circle), userId: uuidToBytes(m.userId), version, chain });
  const digest = headDigest(bytes);
  return { bytes, digest, signature: sodium.crypto_sign_detached(digest, m.signingSk) };
}

function memberLines(ms: Member[]): string[] {
  return ms.flatMap((m) => [
    `${m.name}_user_id=${m.userId}`,
    `${m.name}_signing_seed=${toHex(m.seed)}`,
    `${m.name}_signing_pk=${toHex(m.signingPk)}`,
    `${m.name}_sharing_pk=${toHex(m.sharingPk)}`,
    `${m.name}_code=${toHex(m.code)}`,
    `${m.name}_commitment=${toHex(m.commitment)}`,
  ]);
}

function recordLines(v: number, r: ReturnType<typeof makeRecord>): string[] {
  return [
    `r${v}_body=${toHex(r.bodyBytes)}`,
    `r${v}_record_digest=${toHex(r.digest)}`,
    `r${v}_key_tag=${toHex(r.kTag)}`,
    ...(r.aTag ? [`r${v}_anchor_tag=${toHex(r.aTag)}`] : []),
    `r${v}_sig_digest=${toHex(r.sig)}`,
    `r${v}_signature=${toHex(r.signature)}`,
    `r${v}_chain=${toHex(r.chain)}`,
    `r${v}_record_wire=${toHex(r.wire)}`,
  ];
}

/**
 * A genesis chain (r1-r3) by the web, in the SDK file's shape. `valid`: C is
 * included at r2, so r3 (by admin B) may remove C. Otherwise the first file:
 * C pending at r2, whom no record named before.
 */
function genesisFile(valid: boolean): string {
  const circle = 'a7e0b000-1111-4222-8333-444455556666';
  const keys = [0, seq(0x31), seq(0x52), seq(0x73)];
  const S = circleSecret(keys[1] as Uint8Array);
  const [A, B, C] = makeMembers(S, [
    ['A', '0a0a0a0a-0000-4000-8000-00000000000a', 0x10],
    ['B', '0b0b0b0b-0000-4000-8000-00000000000b', 0x40],
    ['C', '0c0c0c0c-0000-4000-8000-00000000000c', 0x70],
  ]);
  const r1 = makeRecord({ kind: 'genesis', circle, version: 1, prev: null, linkTo: 0, signer: A, issuedAt: 1_795_000_000n,
    entries: [[A, 'included', 'owner']], keyV: keys[1] as Uint8Array });
  const r2 = makeRecord({ kind: 'rotation', circle, version: 2, prev: r1.chain, linkTo: 1, signer: A, issuedAt: 1_795_000_600n,
    entries: [[A, 'included', 'owner'], [B, 'included', 'admin'], [C, valid ? 'included' : 'pending', 'member']], keyV: keys[2] as Uint8Array });
  const r3 = makeRecord({ kind: 'rotation', circle, version: 3, prev: r2.chain, linkTo: 2, signer: B, issuedAt: 1_795_001_200n,
    entries: [[A, 'included', 'owner'], [B, 'included', 'admin'], [C, 'removed', 'member']], keyV: keys[3] as Uint8Array });
  const l21 = link(keys[2] as Uint8Array, keys[1] as Uint8Array, 0x21);
  const l32 = link(keys[3] as Uint8Array, keys[2] as Uint8Array, 0x32);
  const h = head(circle, B, 3, r3.chain);
  const about = valid
    ? [
        '# Refresh records, format 1: WEB vectors',
        '# A genesis chain made by the web, valid under the structural rules: r1 genesis by A; r2 rotation by owner A',
        '# (B included as admin, C included as member); r3 rotation by admin B (C removed). Every importer',
        '# takes all three. S = derive_key(circle_secret, key_v1). Links are XChaCha20-Poly1305 of the older',
        '# key under the newer one, nonce given. head_B_v3 is signed by B.',
      ]
    : [
        '# Refresh records, format 1: WEB vectors',
        '# A genesis chain made by the web: r1 genesis by A; r2 rotation by A (B included as admin, C pending);',
        '# r3 rotation by B (C removed). S = derive_key(circle_secret, key_v1). Links are XChaCha20-Poly1305',
        '# of the older key under the newer one, nonce given. head_B_v3 is signed by B.',
      ];
  return [
    ...about,
    `circle_id=${circle}`,
    ...[1, 2, 3].map((v) => `key_v${v}=${toHex(keys[v] as Uint8Array)}`),
    `S=${toHex(S)}`,
    ...memberLines([A, B, C]),
    ...recordLines(1, r1),
    ...recordLines(2, r2),
    ...recordLines(3, r3),
    `link_2_1_nonce=${toHex(l21.nonce)}`,
    `link_2_1_encrypted_key=${toHex(l21.sealed)}`,
    `link_3_2_nonce=${toHex(l32.nonce)}`,
    `link_3_2_encrypted_key=${toHex(l32.sealed)}`,
    `head_B_v3=${toHex(h.bytes)}`,
    `head_B_v3_digest=${toHex(h.digest)}`,
    `head_B_v3_signature=${toHex(h.signature)}`,
    '',
  ].join('\n');
}

/**
 * A transition (r3 over anchor A = 2) and a rotation after it linking down to A,
 * by the web. `valid`: r4 is signed by C, pending at r3, whose floor is the
 * anchor. Otherwise the first file: r4 signed by A, included at r3, whose floor
 * is 3.
 */
function transitionFile(valid: boolean): string {
  const circle = 'a7e0b000-7777-4888-9999-aaaabbbbcccc';
  const keys = [0, seq(0x11), seq(0x22), seq(0x33), seq(0x44)];
  const anchor = 2;
  const S = circleSecret(keys[anchor] as Uint8Array);
  const [A, B, C] = makeMembers(S, [
    ['A', '1a1a1a1a-0000-4000-8000-00000000001a', 0x15],
    ['B', '1b1b1b1b-0000-4000-8000-00000000001b', 0x45],
    ['C', '1c1c1c1c-0000-4000-8000-00000000001c', 0x75],
  ]);
  const r3 = makeRecord({ kind: 'transition', circle, version: 3, prev: null, linkTo: anchor, signer: B, issuedAt: 1_795_100_000n,
    entries: [[A, 'included', 'owner'], [B, 'included', 'admin'], [C, 'pending', 'member']], keyV: keys[3] as Uint8Array, keyA: keys[anchor] as Uint8Array });
  const r4 = makeRecord({ kind: 'rotation', circle, version: 4, prev: r3.chain, linkTo: anchor, signer: valid ? C : A, issuedAt: 1_795_100_900n,
    entries: [[A, 'included', 'owner'], [B, 'included', 'admin'], [C, 'included', 'member']], keyV: keys[4] as Uint8Array });
  const l21 = link(keys[2] as Uint8Array, keys[1] as Uint8Array, 0x12);
  const l32 = link(keys[3] as Uint8Array, keys[2] as Uint8Array, 0x23);
  const l42 = link(keys[4] as Uint8Array, keys[2] as Uint8Array, 0x42);
  const h = head(circle, C, 4, r4.chain);
  const about = valid
    ? [
        '# Refresh records, format 1: WEB TRANSITION vectors',
        '# A legacy circle at version 2 (the anchor A), valid under the structural rules: r3 a transition',
        '# by admin B (A owner, C pending) with its anchor tag over key_v2; r4 a rotation by C, pending at r3,',
        '# linking down to A (link_4_2; its floor is the anchor). Every importer takes both.',
        '# S = derive_key(circle_secret, key_v2). head_C_v4 is signed by C.',
      ]
    : [
        '# Refresh records, format 1: WEB TRANSITION vectors',
        '# A legacy circle at version 2 (the anchor A): r3 a transition by admin B (A owner,',
        '# C pending) with its anchor tag over key_v2; r4 a rotation by A linking down to A (link_4_2).',
        '# S = derive_key(circle_secret, key_v2). head_C_v4 is signed by C.',
      ];
  return [
    ...about,
    `circle_id=${circle}`,
    ...[1, 2, 3, 4].map((v) => `key_v${v}=${toHex(keys[v] as Uint8Array)}`),
    `anchor=${anchor}`,
    `S=${toHex(S)}`,
    ...memberLines([A, B, C]),
    ...recordLines(3, r3),
    ...recordLines(4, r4),
    `link_2_1_nonce=${toHex(l21.nonce)}`,
    `link_2_1_encrypted_key=${toHex(l21.sealed)}`,
    `link_3_2_nonce=${toHex(l32.nonce)}`,
    `link_3_2_encrypted_key=${toHex(l32.sealed)}`,
    `link_4_2_nonce=${toHex(l42.nonce)}`,
    `link_4_2_encrypted_key=${toHex(l42.sealed)}`,
    `head_C_v4=${toHex(h.bytes)}`,
    `head_C_v4_digest=${toHex(h.digest)}`,
    `head_C_v4_signature=${toHex(h.signature)}`,
    '',
  ].join('\n');
}

describe('the web\'s refresh-record vectors, for the SDK to check', () => {
  it.each([
    [GENESIS_FILE, () => genesisFile(true)],
    [TRANSITION_FILE, () => transitionFile(true)],
    [NEGATIVE_GENESIS_FILE, () => genesisFile(false)],
    [NEGATIVE_TRANSITION_FILE, () => transitionFile(false)],
  ])('%s is what this code makes, byte for byte, and pinned', (file, make) => {
    const text = make();
    const path = resolve(VECTORS, file);
    if (process.env.GEN_WEB_VECTORS === '1') writeFileSync(path, text);
    const committed = readFileSync(path, 'utf8');
    expect(committed).toBe(text);
    expect(createHash('sha256').update(committed).digest('hex')).toBe(PINNED[file]);
  });
});
