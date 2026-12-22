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
 * Signed membership statements (format 2): the web mirror of the mobile
 * SDK's encoder and parser.
 *
 * An owner or admin signs each invitation with the account's identity signing
 * key: kind 1 names an existing account and exactly the keys the inviter saw,
 * kind 2 an email with no account yet, and kind 3 is an owner/admin ADMISSION
 * (the answer to "Let them in", the backfill of members who joined before
 * signed invitations, promotion to admin). Every member's app verifies a
 * statement under the signer's pinned key before it shows the member or hands
 * them anything, so a member the server added on its own is simply not there.
 *
 * Layout (all integers little-endian; UUIDs are their 16 RFC 4122 bytes):
 *
 *   [0]        u8   format version = 2
 *   [1]        u8   kind: 1 | 2 | 3
 *   [2..18]    16   circle_id
 *   [18..34]   16   statement_id (random, single use)
 *   [34..50]   16   signer_user_id
 *   [50..58]   u64  issued_at (unix seconds, > 0)
 *   [58..66]   u64  expires_at (kinds 1/2: issued_at + 604800; kind 3: 0)
 *   [66..70]   u32  at_version, 1..=1_000_000
 *   kinds 1, 3: [70..86] subject_user_id, [86..118] sharing key, [118..150] signing key
 *   kind 2:     [70] L (1..=254), [71..71+L] the normalized email
 *
 * Parsing is strict: anything else is malformed, never a best-effort read.
 */

import {
  membershipStatementMldsaHalfStands, signMembershipStatement, signMembershipStatementMldsa, verifyMembershipStatementSignature,
  thisAccountHeldToPairs, PAIR_NOT_MADE,
} from './crypto';
import { namesPersonalSlot } from './canonicalId';

export type StatementKind = 1 | 2 | 3;

export const INVITATION_TO_ACCOUNT: StatementKind = 1;
export const INVITATION_TO_EMAIL: StatementKind = 2;
export const ADMISSION: StatementKind = 3;

/** An invitation is valid for 7 days, as the server's `Duration::days(7)`. */
export const INVITATION_LIFETIME_SECS = 7 * 24 * 60 * 60;

const FORMAT_VERSION = 2;
const HEADER_LEN = 70;
const ACCOUNT_STATEMENT_LEN = HEADER_LEN + 16 + 32 + 32;
const MAX_EMAIL_LEN = 254;
const MAX_AT_VERSION = 1_000_000;

export interface MembershipStatement {
  kind: StatementKind;
  /** Lower-case hyphenated UUIDs throughout. */
  circleId: string;
  statementId: string;
  signerUserId: string;
  issuedAt: number;
  expiresAt: number;
  /** The signer's active circle-key version when signing. */
  atVersion: number;
  /** Kinds 1 and 3. */
  subjectUserId?: string;
  subjectSharingKeyHex?: string;
  subjectSigningKeyHex?: string;
  /** Kind 2. */
  subjectEmail?: string;
}

export interface SignedStatement {
  /** The canonical bytes, hex: what travels and what every verifier checks. */
  statementHex: string;
  signatureHex: string;
  statement: MembershipStatement;
  /** The signature's ML-DSA half (hex), when this browser holds the root and the ML-DSA code. */
  signatureMldsaHex?: string;
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error('not hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function uuidBytes(field: string, uuid: string): Uint8Array {
  const compact = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(compact)) throw new Error(`${field} is not a UUID`);
  return fromHex(compact);
}

function uuidString(bytes: Uint8Array): string {
  const h = toHex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function keyBytes(field: string, hex: string): Uint8Array {
  const b = fromHex(hex);
  if (b.length !== 32) throw new Error(`${field} must be 32 bytes`);
  return b;
}

/**
 * The invitation email as every implementation signs it: ASCII only (checked
 * before trimming, so JS and Rust trim the same six characters), trimmed,
 * lower-case, 1..=254 bytes, containing '@'. `null` when unusable.
 */
export function normalizeInvitationEmail(raw: string): string | null {
  if (!/^[\x00-\x7f]*$/.test(raw)) return null;
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LEN || !email.includes('@')) return null;
  return email;
}

function checkExpiry(kind: StatementKind, issuedAt: number, expiresAt: number): void {
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) throw new Error('issued_at must be positive');
  const expected = kind === ADMISSION ? 0 : issuedAt + INVITATION_LIFETIME_SECS;
  if (expiresAt !== expected) throw new Error('expires_at does not follow the rule for this kind');
}

function checkAtVersion(v: number): void {
  if (!Number.isInteger(v) || v < 1 || v > MAX_AT_VERSION) throw new Error('at_version out of range');
}

function u64le(n: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

/** Canonical bytes of `s`. Throws on anything the parser would refuse. */
export function encodeStatement(s: MembershipStatement): Uint8Array {
  checkExpiry(s.kind, s.issuedAt, s.expiresAt);
  checkAtVersion(s.atVersion);
  const parts: Uint8Array[] = [
    Uint8Array.of(FORMAT_VERSION, s.kind),
    uuidBytes('circle_id', s.circleId),
    uuidBytes('statement_id', s.statementId),
    uuidBytes('signer_user_id', s.signerUserId),
    u64le(s.issuedAt),
    u64le(s.expiresAt),
    u32le(s.atVersion),
  ];
  if (s.kind === INVITATION_TO_EMAIL) {
    if (s.subjectUserId || s.subjectSharingKeyHex || s.subjectSigningKeyHex) {
      throw new Error('an email invitation carries no subject account or keys');
    }
    const email = normalizeInvitationEmail(s.subjectEmail ?? '');
    if (!email) throw new Error('not a usable email address');
    parts.push(Uint8Array.of(email.length), new TextEncoder().encode(email));
  } else if (s.kind === INVITATION_TO_ACCOUNT || s.kind === ADMISSION) {
    if (s.subjectEmail) throw new Error('this kind carries no email');
    if (!s.subjectUserId || !s.subjectSharingKeyHex || !s.subjectSigningKeyHex) {
      throw new Error('this kind needs the subject account and both keys');
    }
    parts.push(
      uuidBytes('subject_user_id', s.subjectUserId),
      keyBytes('subject sharing key', s.subjectSharingKeyHex),
      keyBytes('subject signing key', s.subjectSigningKeyHex),
    );
  } else {
    throw new Error('unknown kind');
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Strictly read canonical statement bytes. Throws when malformed. */
export function parseStatement(bytes: Uint8Array): MembershipStatement {
  if (bytes.length < HEADER_LEN + 1) throw new Error('membership statement too short');
  if (bytes[0] !== FORMAT_VERSION) throw new Error('unknown membership statement format');
  const kind = bytes[1] as StatementKind;
  if (kind !== 1 && kind !== 2 && kind !== 3) throw new Error('unknown membership statement kind');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const readU64 = (at: number) => {
    const v = view.getBigUint64(at, true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('timestamp out of range');
    return Number(v);
  };
  const issuedAt = readU64(50);
  const expiresAt = readU64(58);
  checkExpiry(kind, issuedAt, expiresAt);
  const atVersion = view.getUint32(66, true);
  checkAtVersion(atVersion);
  const statement: MembershipStatement = {
    kind,
    circleId: uuidString(bytes.subarray(2, 18)),
    statementId: uuidString(bytes.subarray(18, 34)),
    signerUserId: uuidString(bytes.subarray(34, 50)),
    issuedAt,
    expiresAt,
    atVersion,
  };
  if (kind === INVITATION_TO_EMAIL) {
    const len = bytes[HEADER_LEN];
    if (len === 0 || len > MAX_EMAIL_LEN || bytes.length !== HEADER_LEN + 1 + len) {
      throw new Error('email length does not match the statement');
    }
    const raw = bytes.subarray(HEADER_LEN + 1);
    if (raw.some((b) => b > 0x7f)) throw new Error('email is not ASCII');
    const email = new TextDecoder().decode(raw);
    if (normalizeInvitationEmail(email) !== email) throw new Error('email is not in canonical form');
    statement.subjectEmail = email;
  } else {
    if (bytes.length !== ACCOUNT_STATEMENT_LEN) throw new Error('statement length does not match its kind');
    statement.subjectUserId = uuidString(bytes.subarray(70, 86));
    statement.subjectSharingKeyHex = toHex(bytes.subarray(86, 118));
    statement.subjectSigningKeyHex = toHex(bytes.subarray(118, 150));
  }
  return statement;
}

/** Parse from hex; `null` when malformed (never throws). */
export function parseStatementHex(hex: string): MembershipStatement | null {
  try {
    return parseStatement(fromHex(hex));
  } catch {
    return null;
  }
}

/**
 * Verify hex statement bytes and signature under `signerPubkeyHex`, the
 * signer's pinned key. Malformed → false.
 */
export function verifyStatementHex(
  statementHex: string, signatureHex: string, signerPubkeyHex: string, signatureMldsaHex?: string | null,
): boolean {
  try {
    const bytes = fromHex(statementHex);
    const parsed = parseStatement(bytes);
    if (!verifyMembershipStatementSignature(bytes, signatureHex, signerPubkeyHex)) return false;
    // A served ML-DSA half, under the signer's pinned ML-DSA key (or ours for our own). From a
    // signer held to pairs only a pair verifies, so the check is asked with no half too. Any
    // failure in it refuses the statement (the outer catch).
    return membershipStatementMldsaHalfStands(bytes, parsed.circleId, parsed.signerUserId, signerPubkeyHex, signatureMldsaHex);
  } catch {
    return false;
  }
}

/**
 * Sign an explicit statement with this account's signing key. Never one that
 * names the personal key's slot as its circle: this account's signature
 * naming someone into a nil "circle" would confirm them there for every
 * device.
 */
export function signStatement(s: MembershipStatement): SignedStatement {
  if (namesPersonalSlot(s.circleId)) throw new Error('a statement names a circle, never the personal key\'s slot');
  const bytes = encodeStatement(s);
  // The signature's ML-DSA half when this browser can make one; without it, none.
  let signatureMldsaHex: string | undefined;
  try {
    signatureMldsaHex = signMembershipStatementMldsa(bytes);
  } catch {
    signatureMldsaHex = undefined;
  }
  // An account held to pairs signs no statement with one half; readers that have kept its word
  // would refuse it.
  if (!signatureMldsaHex && thisAccountHeldToPairs()) throw new Error(PAIR_NOT_MADE);
  return {
    statementHex: toHex(bytes), signatureHex: signMembershipStatement(bytes), statement: parseStatement(bytes),
    ...(signatureMldsaHex ? { signatureMldsaHex } : {}),
  };
}

function randomUuid(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return uuidString(b);
}

const now = () => Math.floor(Date.now() / 1000);

/** Kind 1: invite the existing account, bound to the keys this browser looked up. */
export function signInvitationToAccount(p: {
  circleId: string;
  signerUserId: string;
  atVersion: number;
  subjectUserId: string;
  subjectSharingKeyHex: string;
  subjectSigningKeyHex: string;
}): SignedStatement {
  const issuedAt = now();
  return signStatement({
    kind: INVITATION_TO_ACCOUNT,
    circleId: p.circleId,
    statementId: randomUuid(),
    signerUserId: p.signerUserId,
    issuedAt,
    expiresAt: issuedAt + INVITATION_LIFETIME_SECS,
    atVersion: p.atVersion,
    subjectUserId: p.subjectUserId,
    subjectSharingKeyHex: p.subjectSharingKeyHex.toLowerCase(),
    subjectSigningKeyHex: p.subjectSigningKeyHex.toLowerCase(),
  });
}

/**
 * The same invitation for its invitee's new keys (the SDK's
 * `renewInvitation`), after "Is this really {email}?" was answered "It's
 * them". Only the subject's keys, `atVersion` and the signer change; the id,
 * issue time, expiry, kind and account are the original's, never anything a
 * server lists, so a renewal can never extend an invitation, revive a
 * withdrawn one under a new id, or name someone else. Kind 1 only (an address
 * invitation is never renewed), and the keys must actually change. The caller
 * verifies the original first. Server-side, track checks the same.
 */
export function signRenewal(
  original: MembershipStatement,
  newKeys: { sharingKeyHex: string; signingKeyHex: string },
  atVersion: number,
  signerUserId: string,
): SignedStatement {
  if (original.kind !== INVITATION_TO_ACCOUNT || !original.subjectUserId) throw new Error('only an invitation to an account is renewed');
  const sharing = newKeys.sharingKeyHex.toLowerCase();
  const signing = newKeys.signingKeyHex.toLowerCase();
  if (sharing === original.subjectSharingKeyHex && signing === original.subjectSigningKeyHex) {
    throw new Error('a renewal is for new keys; the same keys need none');
  }
  if (atVersion < original.atVersion) throw new Error('a renewal never moves an invitation to an older version');
  return signStatement({
    ...original,
    atVersion,
    signerUserId: signerUserId.toLowerCase(),
    subjectSharingKeyHex: sharing,
    subjectSigningKeyHex: signing,
  });
}

/** Kind 2: invite an email address with no account (or no keys) yet. */
export function signInvitationToEmail(p: {
  circleId: string;
  signerUserId: string;
  atVersion: number;
  email: string;
}): SignedStatement {
  const issuedAt = now();
  return signStatement({
    kind: INVITATION_TO_EMAIL,
    circleId: p.circleId,
    statementId: randomUuid(),
    signerUserId: p.signerUserId,
    issuedAt,
    expiresAt: issuedAt + INVITATION_LIFETIME_SECS,
    atVersion: p.atVersion,
    subjectEmail: p.email,
  });
}

/** Kind 3: an owner/admin admits this account, with exactly these keys. */
export function signAdmission(p: {
  circleId: string;
  signerUserId: string;
  atVersion: number;
  subjectUserId: string;
  subjectSharingKeyHex: string;
  subjectSigningKeyHex: string;
}): SignedStatement {
  return signStatement({
    kind: ADMISSION,
    circleId: p.circleId,
    statementId: randomUuid(),
    signerUserId: p.signerUserId,
    issuedAt: now(),
    expiresAt: 0,
    atVersion: p.atVersion,
    subjectUserId: p.subjectUserId,
    subjectSharingKeyHex: p.subjectSharingKeyHex.toLowerCase(),
    subjectSigningKeyHex: p.subjectSigningKeyHex.toLowerCase(),
  });
}
