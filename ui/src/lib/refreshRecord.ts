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

/**
 * Refresh records as the web reads and writes them: the mobile SDK's formats 1 and 2
 * (`mobile-sdk/crates/mobile-sdk/src/refresh_record.rs`), rule for rule. Every change of a
 * circle's key carries one, signed by the device that made the change: which members it
 * gave the new key (by per-circle code and key commitment, never by account id or public
 * key), chained to the record before it. The SDK's vectors pin the bytes
 * (refreshRecord.test.ts), and a web-made vector file lets the SDK check the web the other
 * way round.
 *
 * Layout (all integers little-endian):
 *
 *   BODY (103 + 66 * count bytes)
 *   [0]        u8      format: 1 or 2
 *   [1]        u8      kind: 1 genesis | 2 transition | 3 rotation | 4 repair
 *   [2..18]    16      circle_id (RFC 4122 bytes)
 *   [18..22]   u32     version, 1..=1_000_000
 *   [22..26]   u32     prev_version: 0 for a genesis or a transition, else version - 1
 *   [26..58]   32      prev_chain: zero for a genesis or a transition
 *   [58..62]   u32     link_to: 0 for a genesis; version - 1 for a transition;
 *                      1..=prev_version for a rotation or a repair
 *   [62..94]   32      signer_code
 *   [94..102]  u64     issued_at (unix seconds, > 0)
 *   [102]      u8      count, 1..=200
 *   [103 + 66i ..]     entry i, strictly ascending by code:
 *              32 code | u8 state (1 included, 2 pending, 3 removed, 4 departed)
 *              | u8 role (1 owner, 2 admin, 3 member) | 32 key commitment
 *
 *   WIRE: BODY || key_tag, and for a transition BODY || key_tag || anchor_tag.
 *   The Ed25519 signature (64 bytes) travels beside it, over
 *   signed_digest = keyed_hash(derive_key(SIG_CONTEXT, RECORD_DOMAIN), BODY || tags).
 *
 *   Format 2: the BODY as above with [0] = 2, and a record
 *   links the record before it by its whole signed wire:
 *     wire_chain = keyed_hash(derive_key("pingolin.refresh_record.v2.chain", circle_id),
 *                             signed_digest || signature)
 *   A format-2 record's prev_chain is the wire_chain of the record before it,
 *   of either format; a format-1 record's is that record's chain value. Formats
 *   only go up within a circle. The chain value (over the body) still names a
 *   record, in both formats: the same body with another signature is a copy of
 *   it, which a format-2 successor links only if it is the copy it fixed.
 *
 *   Head (69 bytes): [0] format | [1..17] circle_id | [17..33] user_id
 *                    | [33..37] u32 version | [37..69] the chain value after that
 *                    version's record (format 1) or that record's wire_chain (format 2)
 *
 * Parsing is strict: anything else is malformed, never a best-effort read.
 * Pure: BLAKE3 only (@noble/hashes). Signatures are made and checked by
 * crypto.ts, over the digests here.
 */

import { blake3 } from '@noble/hashes/blake3';

export const RECORD_DOMAIN = 'pingolin.sig.v1.circle_refresh_record';
export const HEAD_DOMAIN = 'pingolin.sig.v1.circle_refresh_head';
const SIG_CONTEXT = 'pingolin.sig.v1.context_key';
const CTX_CIRCLE_SECRET = 'pingolin.refresh_record.v1.circle_secret';
const CTX_MEMBER = 'pingolin.refresh_record.v1.member';
const CTX_KEYS = 'pingolin.refresh_record.v1.keys';
const CTX_KEY_TAG = 'pingolin.refresh_record.v1.key_tag';
const CTX_ANCHOR_TAG = 'pingolin.refresh_record.v1.anchor_tag';
const CTX_CHAIN = 'pingolin.refresh_record.v1.chain';
const CTX_WIRE_CHAIN = 'pingolin.refresh_record.v2.chain';

const HEADER_LEN = 103;
const ENTRY_LEN = 66;
const TAG_LEN = 32;
/** At most this many entries: 100 included or pending plus 100 removed. */
export const MAX_ENTRIES = 200;
/** The largest version a record may name (the SDK's bound on a key version). */
export const MAX_VERSION = 1_000_000;
export const HEAD_LEN = 69;

/**
 * A record's (or a head's) format, its byte [0]: 1 links the record before
 * by its chain value over the body, 2 by that record's whole signed wire.
 * Formats only go up within a circle.
 */
export type RecordFormat = 1 | 2;
const FORMATS: readonly RecordFormat[] = [1, 2];
const formatOf = (code: number): RecordFormat | undefined => FORMATS.find((f) => f === code);

export type RecordKind = 'genesis' | 'transition' | 'rotation' | 'repair';
export type EntryState = 'included' | 'pending' | 'removed' | 'departed';
export type ChainRole = 'owner' | 'admin' | 'member';

const KINDS: RecordKind[] = ['genesis', 'transition', 'rotation', 'repair'];
const STATES: EntryState[] = ['included', 'pending', 'removed', 'departed'];
const ROLES: ChainRole[] = ['owner', 'admin', 'member'];

/** One member entry: an opaque code and commitment, with a state and a role. */
export interface RecordEntry {
  code: Uint8Array;
  state: EntryState;
  role: ChainRole;
  commitment: Uint8Array;
}

/** The fields of a record's BODY. */
export interface RecordBody {
  format: RecordFormat;
  kind: RecordKind;
  /** The circle's 16 RFC 4122 bytes. */
  circleId: Uint8Array;
  version: number;
  prevVersion: number;
  prevChain: Uint8Array;
  linkTo: number;
  signerCode: Uint8Array;
  /** Unix seconds. */
  issuedAt: bigint;
  /** Strictly ascending by code. */
  entries: RecordEntry[];
}

/** Why a record or a head was refused: a fixed reason, never the bytes. */
export class RecordError extends Error {}

const invalid = (why: string) => new RecordError(why);

const ZERO32 = new Uint8Array(32);

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** Equal bytes, in time that depends only on the length. */
export function ctEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const u32le = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
const u64le = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
const readU32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 4).getUint32(0, true);
const readU64 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 8).getBigUint64(0, true);

/** A UUID's 16 RFC 4122 bytes. */
export function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw invalid('not a UUID');
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

/** Lower-case hyphenated. */
export function bytesToUuid(b: Uint8Array): string {
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The entry for `code`, if the record names it. */
export function entryOf(body: RecordBody, code: Uint8Array): RecordEntry | undefined {
  let lo = 0;
  let hi = body.entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const c = compareBytes(body.entries[mid].code, code);
    if (c === 0) return body.entries[mid];
    if (c < 0) lo = mid + 1;
    else hi = mid;
  }
  return undefined;
}

/**
 * The structural rules every record meets, whatever its content means
 * (the ones that need neither S nor a key): the SDK's
 * `RecordBody::check`, one for one.
 */
export function checkBody(b: RecordBody): void {
  if (!Number.isInteger(b.version) || b.version < 1 || b.version > MAX_VERSION) throw invalid(`version must be 1..=${MAX_VERSION}`);
  if (b.issuedAt <= 0n || b.issuedAt > 0x7fffffffffffffffn) throw invalid('issued_at must be positive');
  if (b.entries.length === 0 || b.entries.length > MAX_ENTRIES) throw invalid(`a record names 1..=${MAX_ENTRIES} members`);
  for (let i = 1; i < b.entries.length; i++) {
    if (compareBytes(b.entries[i - 1].code, b.entries[i].code) >= 0) throw invalid('entries must be in strictly ascending code order');
  }
  if (b.entries.filter((e) => e.role === 'owner').length > 1) throw invalid('a record names at most one owner');
  const signer = entryOf(b, b.signerCode);
  if (!signer || signer.state !== 'included') throw invalid('the signer must be an included entry');
  const noPrevious = b.prevVersion === 0 && ctEqual(b.prevChain, ZERO32);
  switch (b.kind) {
    case 'genesis':
      if (b.version !== 1 || !noPrevious || b.linkTo !== 0) throw invalid('a genesis is version 1, with no previous record and no link');
      if (b.entries.length !== 1 || signer.role !== 'owner') throw invalid('a genesis names only its creator, as the owner');
      break;
    case 'transition':
      if (b.version < 2 || !noPrevious || b.linkTo !== b.version - 1) {
        throw invalid('a transition has no previous record, and its link steps one version down');
      }
      if (b.entries.some((e) => e.state !== 'included' && e.state !== 'pending')) {
        throw invalid('a transition names members only as included or pending');
      }
      if (!b.entries.some((e) => e.role === 'owner')) throw invalid('a transition names exactly one owner');
      if (signer.role === 'member') throw invalid('a transition is signed by an owner or admin');
      break;
    case 'rotation':
    case 'repair':
      if (b.version < 2 || b.prevVersion !== b.version - 1) throw invalid('a rotation moves from the version just below it');
      if (ctEqual(b.prevChain, ZERO32)) throw invalid('a rotation links the previous record');
      if (b.linkTo === 0 || b.linkTo > b.prevVersion) throw invalid('a rotation\'s link goes down to 1..=prev_version');
      break;
  }
}

function checkShapes(b: RecordBody): void {
  if (!formatOf(b.format)) throw invalid('unknown refresh record format');
  if (b.circleId.length !== 16) throw invalid('a circle id is 16 bytes');
  for (const f of [b.prevChain, b.signerCode]) if (f.length !== 32) throw invalid('a chain value or code is 32 bytes');
  for (const e of b.entries) {
    if (e.code.length !== 32 || e.commitment.length !== 32) throw invalid('an entry\'s code and commitment are 32 bytes');
  }
  for (const n of [b.prevVersion, b.linkTo]) {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw invalid('a version field is a u32');
  }
}

/** Validate the body and produce its canonical bytes (read back to be sure). */
export function encodeBody(b: RecordBody): Uint8Array {
  checkShapes(b);
  checkBody(b);
  const out = new Uint8Array(HEADER_LEN + ENTRY_LEN * b.entries.length);
  out[0] = b.format;
  out[1] = KINDS.indexOf(b.kind) + 1;
  out.set(b.circleId, 2);
  out.set(u32le(b.version), 18);
  out.set(u32le(b.prevVersion), 22);
  out.set(b.prevChain, 26);
  out.set(u32le(b.linkTo), 58);
  out.set(b.signerCode, 62);
  out.set(u64le(b.issuedAt), 94);
  out[102] = b.entries.length;
  b.entries.forEach((e, i) => {
    const at = HEADER_LEN + ENTRY_LEN * i;
    out.set(e.code, at);
    out[at + 32] = STATES.indexOf(e.state) + 1;
    out[at + 33] = ROLES.indexOf(e.role) + 1;
    out.set(e.commitment, at + 34);
  });
  if (!sameBody(decodeBody(out), b)) throw invalid('record does not read back as written');
  return out;
}

function sameBody(a: RecordBody, b: RecordBody): boolean {
  return a.format === b.format && a.kind === b.kind && ctEqual(a.circleId, b.circleId) && a.version === b.version
    && a.prevVersion === b.prevVersion && ctEqual(a.prevChain, b.prevChain) && a.linkTo === b.linkTo
    && ctEqual(a.signerCode, b.signerCode) && a.issuedAt === b.issuedAt && a.entries.length === b.entries.length
    && a.entries.every((e, i) => ctEqual(e.code, b.entries[i].code) && e.state === b.entries[i].state
      && e.role === b.entries[i].role && ctEqual(e.commitment, b.entries[i].commitment));
}

/** Strictly read canonical BODY bytes back into their fields. */
export function decodeBody(bytes: Uint8Array): RecordBody {
  if (bytes.length < HEADER_LEN) throw invalid('refresh record too short');
  const format = formatOf(bytes[0]);
  if (!format) throw invalid('unknown refresh record format');
  const kind = KINDS[bytes[1] - 1];
  if (!kind) throw invalid('unknown refresh record kind');
  const count = bytes[HEADER_LEN - 1];
  if (bytes.length !== HEADER_LEN + ENTRY_LEN * count) throw invalid('refresh record length does not match its count');
  const entries: RecordEntry[] = [];
  for (let i = 0; i < count; i++) {
    const at = HEADER_LEN + ENTRY_LEN * i;
    const state = STATES[bytes[at + 32] - 1];
    if (!state) throw invalid('unknown entry state');
    const role = ROLES[bytes[at + 33] - 1];
    if (!role) throw invalid('unknown entry role');
    entries.push({ code: bytes.slice(at, at + 32), state, role, commitment: bytes.slice(at + 34, at + 66) });
  }
  const body: RecordBody = {
    format,
    kind,
    circleId: bytes.slice(2, 18),
    version: readU32(bytes, 18),
    prevVersion: readU32(bytes, 22),
    prevChain: bytes.slice(26, 58),
    linkTo: readU32(bytes, 58),
    signerCode: bytes.slice(62, 94),
    issuedAt: readU64(bytes, 94),
    entries,
  };
  checkBody(body);
  return body;
}

/** A record as it travels, read and hashed. */
export interface WireRecord {
  body: RecordBody;
  bodyBytes: Uint8Array;
  keyTag: Uint8Array;
  /** A transition's tag over the circle's anchor key. */
  anchorTag?: Uint8Array;
  /** The digest of the BODY: what the chain value, the tags and a record's name hang on. */
  digest: Uint8Array;
  /** What its signer signs: the body and its tags. */
  signedDigest: Uint8Array;
}

/**
 * Read `BODY || key_tag`, or `BODY || key_tag || anchor_tag` for a transition:
 * exactly those lengths.
 */
export function parseWire(bytes: Uint8Array): WireRecord {
  if (bytes.length < HEADER_LEN + TAG_LEN) throw invalid('refresh record too short');
  const bodyLen = HEADER_LEN + ENTRY_LEN * bytes[HEADER_LEN - 1];
  const transition = bytes[1] === 2;
  const trailer = transition ? 2 * TAG_LEN : TAG_LEN;
  if (bytes.length !== bodyLen + trailer) throw invalid('refresh record length does not match its count and kind');
  const bodyBytes = bytes.slice(0, bodyLen);
  const body = decodeBody(bodyBytes);
  const keyTag = bytes.slice(bodyLen, bodyLen + TAG_LEN);
  const anchorTag = transition ? bytes.slice(bodyLen + TAG_LEN, bodyLen + 2 * TAG_LEN) : undefined;
  return {
    body,
    bodyBytes,
    keyTag,
    anchorTag,
    digest: recordDigest(bodyBytes),
    signedDigest: signedDigest(bodyBytes, keyTag, anchorTag),
  };
}

/** The bytes as they travel. */
export function wireBytes(w: WireRecord): Uint8Array {
  return w.anchorTag ? concat(w.bodyBytes, w.keyTag, w.anchorTag) : concat(w.bodyBytes, w.keyTag);
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const deriveKey = (context: string, material: Uint8Array) => blake3(material, { context, dkLen: 32 });
const keyedHash = (key: Uint8Array, msg: Uint8Array) => blake3(msg, { key, dkLen: 32 });
const domainKey = (domain: string) => deriveKey(SIG_CONTEXT, utf8(domain));

function need32(b: Uint8Array, what: string): void {
  if (b.length !== 32) throw invalid(`${what} is 32 bytes`);
}

/** The digest of a record's BODY. */
export function recordDigest(body: Uint8Array): Uint8Array {
  return keyedHash(domainKey(RECORD_DOMAIN), body);
}

/** The 32 bytes a record's signer signs: the body plus its tags. */
export function signedDigest(bodyBytes: Uint8Array, keyTag: Uint8Array, anchorTag?: Uint8Array): Uint8Array {
  return keyedHash(domainKey(RECORD_DOMAIN), anchorTag ? concat(bodyBytes, keyTag, anchorTag) : concat(bodyBytes, keyTag));
}

/** The chain value after a record. */
export function chainValue(circleId: Uint8Array, prevChain: Uint8Array, digest: Uint8Array): Uint8Array {
  if (circleId.length !== 16) throw invalid('a circle id is 16 bytes');
  return keyedHash(deriveKey(CTX_CHAIN, circleId), concat(prevChain, digest));
}

/**
 * The chain value after `w`, over its body (chain_V): what names it, in both
 * formats, and what a format-1 record after it links.
 */
export function recordChain(w: WireRecord): Uint8Array {
  return chainValue(w.body.circleId, w.body.prevChain, w.digest);
}

/** The wire_chain of a record whose signer signed `signedDigest` with `signature` (format 2). */
export function wireChain(circleId: Uint8Array, signedDigestBytes: Uint8Array, signature: Uint8Array): Uint8Array {
  if (circleId.length !== 16) throw invalid('a circle id is 16 bytes');
  need32(signedDigestBytes, 'a signed digest');
  if (signature.length !== 64) throw invalid('a signature is 64 bytes');
  return keyedHash(deriveKey(CTX_WIRE_CHAIN, circleId), concat(signedDigestBytes, signature));
}

/** What a format-2 record after `w` links: this copy's whole signed wire, `signature` included. */
export function recordWireChain(w: WireRecord, signature: Uint8Array): Uint8Array {
  return wireChain(w.body.circleId, w.signedDigest, signature);
}

/** The tag only a holder of the key for V can compute for the record `digest`. */
export function keyTag(keyV: Uint8Array, digest: Uint8Array): Uint8Array {
  need32(keyV, 'a circle key');
  return keyedHash(deriveKey(CTX_KEY_TAG, keyV), digest);
}

/** The tag only a holder of the circle's anchor key can compute for a transition. */
export function anchorTag(keyA: Uint8Array, digest: Uint8Array): Uint8Array {
  need32(keyA, 'a circle key');
  return keyedHash(deriveKey(CTX_ANCHOR_TAG, keyA), digest);
}

/** Whether `keyV` is the key `w` was made for, in constant time. */
export function keyTagMatches(w: WireRecord, keyV: Uint8Array): boolean {
  return keyTagVerifies(keyV, w.digest, w.keyTag);
}

/** Whether `keyV` is the key a record with this digest and tag was made for (a kept tag), in constant time. */
export function keyTagVerifies(keyV: Uint8Array, digest: Uint8Array, tag: Uint8Array): boolean {
  return keyV.length === 32 && digest.length === 32 && ctEqual(keyTag(keyV, digest), tag);
}

/** Whether `keyA` is the anchor key a transition was made over, in constant time; false for other kinds. */
export function anchorTagMatches(w: WireRecord, keyA: Uint8Array): boolean {
  return !!w.anchorTag && keyA.length === 32 && ctEqual(anchorTag(keyA, w.digest), w.anchorTag);
}

/** The circle's secret S, from the key of its anchor version. */
export function circleSecret(anchorKey: Uint8Array): Uint8Array {
  need32(anchorKey, 'a circle key');
  return deriveKey(CTX_CIRCLE_SECRET, anchorKey);
}

/** A member's code in the circle whose secret is `secret`. */
export function memberCode(secret: Uint8Array, userId: Uint8Array): Uint8Array {
  need32(secret, 'a circle secret');
  if (userId.length !== 16) throw invalid('a user id is 16 bytes');
  return keyedHash(deriveKey(CTX_MEMBER, secret), userId);
}

/** The commitment to a member's keys: `code || sharing || signing`. */
export function keyCommitment(secret: Uint8Array, code: Uint8Array, sharingKey: Uint8Array, signingKey: Uint8Array): Uint8Array {
  need32(secret, 'a circle secret');
  need32(code, 'a code');
  need32(sharingKey, 'a sharing key');
  need32(signingKey, 'a signing key');
  return keyedHash(deriveKey(CTX_KEYS, secret), concat(code, sharingKey, signingKey));
}

/**
 * An account head: what an account accepted at a version of a circle, in
 * the head's format (format 1: the chain value; format 2: the record's
 * wire_chain).
 */
export interface Head {
  format: RecordFormat;
  circleId: Uint8Array;
  userId: Uint8Array;
  version: number;
  chain: Uint8Array;
}

export function encodeHead(h: Head): Uint8Array {
  if (!formatOf(h.format)) throw invalid('unknown head format');
  if (h.circleId.length !== 16 || h.userId.length !== 16) throw invalid('a head names 16-byte ids');
  need32(h.chain, 'a chain value');
  if (!Number.isInteger(h.version) || h.version < 1 || h.version > MAX_VERSION) throw invalid(`version must be 1..=${MAX_VERSION}`);
  return concat(Uint8Array.of(h.format), h.circleId, h.userId, u32le(h.version), h.chain);
}

export function decodeHead(bytes: Uint8Array): Head {
  if (bytes.length !== HEAD_LEN) throw invalid('a head is 69 bytes');
  const format = formatOf(bytes[0]);
  if (!format) throw invalid('unknown head format');
  const head: Head = {
    format,
    circleId: bytes.slice(1, 17),
    userId: bytes.slice(17, 33),
    version: readU32(bytes, 33),
    chain: bytes.slice(37, 69),
  };
  if (head.version < 1 || head.version > MAX_VERSION) throw invalid(`version must be 1..=${MAX_VERSION}`);
  return head;
}

/** The 32 bytes an account signs for a head. */
export function headDigest(headBytes: Uint8Array): Uint8Array {
  if (headBytes.length !== HEAD_LEN) throw invalid('a head is 69 bytes');
  return keyedHash(domainKey(HEAD_DOMAIN), headBytes);
}
