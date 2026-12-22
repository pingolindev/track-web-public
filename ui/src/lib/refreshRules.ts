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
 * The recipient's rules for refresh records, as pure functions: eligibility; the
 * check that everyone a record includes is allowed; the chain rules that read
 * the record before; the roles and removals; the facts a record leaves; the
 * key-chain walk to the circle's anchor; and the judgement of a chain prefix.
 * The web port of the mobile SDK's `refresh.rs`, function for function: the same
 * rules must give the same answer on every device, or two of them disagree about
 * who is in a circle.
 *
 * Nothing here holds state or talks to the server. Confirmation stays the
 * web's: a `Member` says whom this browser confirms, with which keys, and what
 * statements it holds about them; the rules trust `confirmed` and those keys,
 * and nothing else about who someone is.
 */

import { membershipStatementDigest, mlDsaHalfVerifies, openKeyChainLink, verifyEd25519Digest } from './crypto';
import { parseStatement, type MembershipStatement } from './membershipStatement';
import {
  anchorTag,
  ctEqual,
  entryOf,
  keyCommitment,
  keyTag,
  keyTagMatches,
  memberCode,
  recordChain,
  recordWireChain,
  uuidToBytes,
  type ChainRole,
  type EntryState,
  type Head,
  type RecordBody,
  type RecordEntry,
  type RecordFormat,
  type WireRecord,
} from './refreshRecord';

/** The grace an invitation keeps after it expires, in seconds. */
export const INVITATION_EXPIRY_GRACE_SECS = 300;
/** How far in the future a record's `issued_at` may be and still date a hand-over. */
export const ISSUED_AT_SKEW_SECS = 300;

/** Where a record stands on this browser. */
export type RecordVersionState = 'accepted' | 'reference' | 'waiting' | 'rejected';

/** Why a record is not accepted (the SDK's `RecordProblem`). */
export type RecordProblem =
  | 'none'
  | 'structure'
  | 'notLinked'
  | 'fork'
  | 'signerUnknown'
  | 'signature'
  | 'keyTag'
  | 'chainWalk'
  | 'anchorMismatch'
  | 'floor'
  | 'linkMissing'
  | 'r2NotAllowed'
  | 'r2UnmatchedEntry'
  | 'role'
  | 'removal'
  | 'recordMissing'
  /**
   * Signed with the key of another member this browser confirms than the one
   * its signer entry names, in a record the record after it fixes (format 2):
   * rejected and passed over, its removals counting by its signer code's role
   * and nothing else moving. A repair is due, as for a record rejected for
   * whom it includes: only an accepted record after it brings writes back.
   */
  | 'misattributed';

/** What this browser knows about one member code: last(x), as of the head. */
export interface MemberFact {
  version: number;
  state: EntryState;
  role: ChainRole;
  commitment: Uint8Array;
  /** The last version whose record included this code (0: never): the floor for a link this member signs. */
  lastIncluded: number;
  /** For a "departed" entry: false when a plain member wrote it about an owner or admin, so it reads as pending. */
  departureMayCount: boolean;
  /**
   * The commitment (hex) of the last record taken here that included this
   * code, while that inclusion stands: a later pending or departed entry with
   * another commitment, or a removal, ends it. Null: none stands, so the
   * member isn't eligible by the chain's own count.
   */
  inclusion: string | null;
  /**
   * The last version whose record named this code included, removed or
   * departed: a pending carry isn't one (it spends no invitation: its
   * writer had no key to give).
   */
  lastNamedNotPending: number;
  /**
   * The public keys of the confirmed row a record accepted here matched when
   * it included this code, with `commitment`. They go on through entries
   * with the same commitment and end at another; never set from a carry or a
   * record rejected here. They find a signer the app no longer lists
   * (`matchSigner`), and serve nothing else. Null: none.
   */
  vouchedKeys: { sharing: Uint8Array; signing: Uint8Array } | null;
}

/** Facts by code (hex). */
export type Facts = Map<string, MemberFact>;
/** Removals that count in records rejected here since the head, at their versions. */
export type Overlay = Map<string, number>;
/**
 * Roles a record rejected here only for whom it includes gave its members:
 * the record after it is judged against them. A record rejected for anything
 * else moves no role.
 */
export type RoleOverlay = Map<string, ChainRole>;

export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Hex to bytes (no Buffer: this runs in the browser). */
export function unhex(h: string): Uint8Array {
  return Uint8Array.from({ length: h.length >> 1 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
}

/** What checks the key the circle's secret comes from. */
export interface AnchorCheck {
  /** The version of the circle's first record. */
  v0: number;
  /** The anchor A: V0 for a genesis, V0 - 1 for a transition. */
  anchor: number;
  /** The first record's digest, and the tag the anchor key must verify over it. */
  digest: Uint8Array;
  tag: Uint8Array;
}

/** Whether `key` is the circle's anchor key, in constant time. */
export function anchorKeyOk(check: AnchorCheck, key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  const tag = check.anchor < check.v0 ? anchorTag(key, check.digest) : keyTag(key, check.digest);
  return ctEqual(tag, check.tag);
}

/** The anchor of a chain whose first record is `first` (a genesis on itself, a transition on V0 - 1). */
export function anchorCheckOf(first: WireRecord): AnchorCheck {
  if (first.body.kind === 'transition' && first.anchorTag) {
    return { v0: first.body.version, anchor: first.body.version - 1, digest: first.digest, tag: first.anchorTag };
  }
  return { v0: first.body.version, anchor: first.body.version, digest: first.digest, tag: first.keyTag };
}

export function sameAnchor(a: AnchorCheck | null, b: AnchorCheck | null): boolean {
  if (!a || !b) return a === b;
  return a.v0 === b.v0 && a.anchor === b.anchor && ctEqual(a.digest, b.digest) && ctEqual(a.tag, b.tag);
}

/** A record this browser holds in this page load. */
export interface SeenRecord {
  wire: WireRecord;
  chain: Uint8Array;
  state: RecordVersionState;
  /** For a record rejected here: its removals that count, as the importer judged them. */
  countingRemovals: Set<string>;
  /**
   * Its signature verified here, under the key of a signer this browser
   * confirms. Only the signature covers the key tag (the chain value covers
   * the body alone), so only such a record, once taken, decides about a held
   * copy of its key.
   */
  signed: boolean;
  /**
   * Its signature as served (this page load only): checked again on a later
   * import, against the members confirmed then, while it isn't `signed`.
   */
  signature?: Uint8Array;
  /** Rejected here only for whom it includes (everything else in it held): its roles move the chain's, as its counting removals count. */
  movesRoles?: boolean;
  /** Rejected here as MISATTRIBUTED: no inclusion in it moves, so none of them sets a repair's floor. */
  misattributed?: boolean;
}

export type Seen = Map<number, SeenRecord>;

/**
 * Whether a record's tag decides about a held copy of its key: one this
 * browser took (accepted, or its reference) whose signature verified here. A
 * record refused or waiting here never does, even when signed: someone the
 * chain no longer counts can still sign one.
 */
export function vouchesForItsTag(s: SeenRecord): boolean {
  return s.signed && (s.state === 'accepted' || s.state === 'reference');
}

/** A statement the web holds for a member, read. */
export interface HeldStatement {
  fields: MembershipStatement;
  bytes: Uint8Array;
  signature: Uint8Array;
  /** The signature's ML-DSA half as served (one that isn't hex reads empty: it verifies under no key). */
  signatureMldsa?: Uint8Array;
  signer: string;
  subject?: string;
}

/** A member on this browser's list, as the web judges them (the SDK's `RecordMember`, read). */
export interface Member {
  userId: string;
  uid: Uint8Array;
  /** The keys this browser confirms for them (unconfirmed: the server's, only for heads). */
  sharing: Uint8Array;
  signing: Uint8Array;
  confirmed: boolean;
  /** On this browser's complete member list now: the roster a pass judged, never a later fetch. */
  listed: boolean;
  /** The role on this browser's list (the server's word): only for a transition's roles and a claim of the ownership. */
  listedRole?: ChainRole;
  statements: HeldStatement[];
  /** For a delivery only: this browser's own person confirmed these keys. */
  personConfirmedKeys: boolean;
  /** For a delivery only: the server says they hold no key for the circle. */
  serverSaysKeyless: boolean;
  /** No published keys (set by `readMember`): listed, and nothing more. */
  keyless?: boolean;
  /**
   * The ML-DSA key for the halves beside their signatures (lib/refreshImport attaches it);
   * none leaves their Ed25519 signatures deciding.
   */
  mldsa?: Uint8Array | null;
  /**
   * Served records (signatures, hex) whose Ed25519 signature verifies under their key but whose
   * ML-DSA half does not verify under `mldsa` (`refuseFailingHalf`): not signed by them.
   */
  refusedRecords?: Set<string>;
  /** Served records (signatures, hex) whose ML-DSA half verified under `mldsa`: this signer writes pairs. */
  pairedRecords?: Set<string>;
  /**
   * Held to pairs: a post-quantum-only statement of this member is kept in this browser (in
   * its own row: its own), and `mldsa` is then the key kept with it. Their statements and
   * heads count only as pairs (`halfCounts`), and a record of theirs that is no pair only
   * where their own paired head vouches for it (`refuseUnvouchedRecords`).
   */
  held?: boolean;
}

/**
 * Whether a signature's ML-DSA half stands beside an Ed25519 half that verified over `digest`:
 * no half, or no ML-DSA key known for the signer, leaves the Ed25519 half deciding; a half
 * under a known key must verify (and is refused while the ML-DSA code isn't loaded).
 */
export function halfStands(digest: Uint8Array, half: Uint8Array | undefined, key: Uint8Array | null | undefined): boolean {
  return !half || !key || mlDsaHalfVerifies(key, digest, half);
}

/**
 * `halfStands`, and for a signer held to pairs (`Member.held`) more: their signature counts
 * only with a half that verifies under the ML-DSA key kept for them. No half, or no key to
 * check it under, is then no signature.
 */
export function halfCounts(
  digest: Uint8Array, half: Uint8Array | undefined, key: Uint8Array | null | undefined, held: boolean | undefined,
): boolean {
  if (!held) return halfStands(digest, half, key);
  return !!half && half.length > 0 && !!key && mlDsaHalfVerifies(key, digest, half);
}

/**
 * Whether `head` vouches for the served record at `version` (for a member held to pairs): the
 * head is at or above it on the chain as served, its chain value is that of the record served
 * at its version, and each record from there down to `version` links the one before it. A
 * format-2 link names the whole record before (its signature and key tag with it); a format-1
 * link names its body alone, so what is vouched for below one is what the record says, not its
 * key tag. A record that is not served, or a link that does not hold, vouches for nothing: the
 * record waits.
 */
export function headVouches(served: ReadonlyMap<number, readonly [WireRecord, Uint8Array]>, head: Head, version: number): boolean {
  if (head.version < version) return false;
  const top = served.get(head.version);
  if (!top) return false;
  const topValue = head.format === 2 ? recordWireChain(top[0], top[1]) : recordChain(top[0]);
  if (!ctEqual(topValue, head.chain)) return false;
  let current = top[0];
  while (current.body.version > version) {
    // Versions only go down along the links: a record that names one at or above its own is no link.
    if (current.body.prevVersion >= current.body.version) return false;
    const before = served.get(current.body.prevVersion);
    if (!before) return false;
    const named = current.body.format === 2 ? recordWireChain(before[0], before[1]) : recordChain(before[0]);
    if (!ctEqual(named, current.body.prevChain)) return false;
    current = before[0];
  }
  return current.body.version === version;
}

/**
 * The records of a member held to pairs. One counts when its ML-DSA half verified under the key
 * kept for them (`refuseFailingHalf`). One that is no pair (no half, or none this browser can
 * check) counts only where one of their own paired heads vouches for it (`headVouches`): it was
 * signed before their statement, and their head is their word for everything under it. Any
 * other is not signed by them, as a record whose half fails: the chain waits at it, never an
 * alarm and never a removal, until their head is served.
 *
 * `passed`: this browser's own head; nothing at or below it is judged again. `heads`: each held
 * member's heads for this circle (by user id, lower case), read as pairs.
 */
export function refuseUnvouchedRecords(
  members: Member[],
  served: ReadonlyMap<number, readonly [WireRecord, Uint8Array]>,
  alternatives: ReadonlyMap<number, ReadonlyArray<readonly [WireRecord, Uint8Array]>>,
  heads: ReadonlyMap<string, readonly Head[]>,
  passed: number | null,
): void {
  for (const m of members) {
    if (!m.held) continue;
    const own = heads.get(m.userId.toLowerCase()) ?? [];
    const unpaired = (wire: WireRecord, signature: Uint8Array): boolean => {
      const sig = hex(signature);
      return !m.pairedRecords?.has(sig) && !m.refusedRecords?.has(sig) && verifyEd25519Digest(signature, wire.signedDigest, m.signing);
    };
    const refused: string[] = [];
    for (const [version, [wire, signature]] of served) {
      if (passed !== null && version <= passed) continue;
      if (unpaired(wire, signature) && !own.some((head) => headVouches(served, head, version))) refused.push(hex(signature));
    }
    // A second record served for a version is a fork, and the walk above follows the first one
    // only: nothing vouches for another.
    for (const others of alternatives.values()) {
      for (const [wire, signature] of others) if (unpaired(wire, signature)) refused.push(hex(signature));
    }
    for (const sig of refused) (m.refusedRecords ??= new Set()).add(sig);
  }
}

/** A half as served, hex: undefined when absent or empty; one that isn't hex reads as empty. */
export function servedHalf(halfHex: string | null | undefined): Uint8Array | undefined {
  if (!halfHex) return undefined;
  return /^(?:[0-9a-f]{2})+$/i.test(halfHex) ? unhex(halfHex) : new Uint8Array(0);
}

/**
 * A served record's ML-DSA half, held against the members. A member whose signing key the
 * record's Ed25519 signature verifies under, and whose ML-DSA key is known here, refuses the
 * record unless the half verifies under that key. No half: nothing is refused.
 */
export function refuseFailingHalf(members: Member[], wire: WireRecord, signature: Uint8Array, half: Uint8Array | undefined): void {
  if (!half) return;
  for (const m of members) {
    if (!m.mldsa || !verifyEd25519Digest(signature, wire.signedDigest, m.signing)) continue;
    if (mlDsaHalfVerifies(m.mldsa, wire.signedDigest, half)) (m.pairedRecords ??= new Set()).add(hex(signature));
    else (m.refusedRecords ??= new Set()).add(hex(signature));
  }
}

/** A member as the app lists them: no keys when they have published none. */
export type ListedMember = Omit<Member, 'sharing' | 'signing' | 'keyless'> & {
  sharing?: Uint8Array;
  signing?: Uint8Array;
};

/**
 * Read a member the app lists (the SDK's `Member::read`). One with no published
 * keys (none given, or either key all zero, which is never a real key) counts
 * as listed and nothing more: never confirmed, matched, vouched for by a head
 * or named in a record. The app never calls such a member confirmed: that is
 * refused, as a bug.
 */
export function readMember(m: ListedMember): Member {
  for (const key of [m.sharing, m.signing]) {
    if (key && key.length !== 32) throw new RangeError('a member key is 32 bytes');
  }
  if (m.confirmed && (!m.sharing || !m.signing)) throw new RangeError('a member with no published keys is never confirmed');
  const none = (key: Uint8Array | undefined) => !key || key.every((b) => b === 0);
  const keyless = none(m.sharing) || none(m.signing);
  return {
    ...m,
    sharing: keyless ? new Uint8Array(32) : m.sharing!,
    signing: keyless ? new Uint8Array(32) : m.signing!,
    keyless,
    confirmed: m.confirmed && !keyless,
  };
}

/** Read a statement the web holds; one that doesn't parse is simply not evidence. */
export function readStatement(statementHex: string, signatureHex: string, signatureMldsaHex?: string | null): HeldStatement | null {
  try {
    if (!/^[0-9a-f]*$/i.test(statementHex) || !/^[0-9a-f]{128}$/i.test(signatureHex)) return null;
    const bytes = unhex(statementHex);
    const fields = parseStatement(bytes);
    const signatureMldsa = servedHalf(signatureMldsaHex);
    return {
      fields,
      bytes,
      signature: unhex(signatureHex),
      ...(signatureMldsa ? { signatureMldsa } : {}),
      signer: fields.signerUserId.toLowerCase(),
      subject: fields.subjectUserId?.toLowerCase(),
    };
  } catch {
    return null;
  }
}

/** The chain as a reference: the facts as of a record, and what reads them. */
export interface View {
  circle: Uint8Array;
  secret: Uint8Array;
  /** The version of the circle's first record. */
  v0: number;
  facts: Facts;
  overlay: Overlay;
  /** Roles moved by the records rejected here only for whom they include since the head: the chain's roles, over the last accepted record's. */
  roleOverlay: RoleOverlay;
  members: Member[];
  /** This account's restored key pairs, for its own entry in a record and a removed member included again (`ownByPair`). */
  ownPrevious?: OwnPrevious;
}

export const codeOf = (view: View, uid: Uint8Array) => memberCode(view.secret, uid);
export const commitmentOf = (view: View, code: Uint8Array, m: Member) => keyCommitment(view.secret, code, m.sharing, m.signing);

/**
 * This account's key pairs from before a password reset, restored (sharing and
 * signing public keys). They stand for this account's own code only, and only
 * where an entry commits to exactly one of them: the signer test
 * (`matchSigner`), this account's own entry in a record (`checkIncluded`,
 * eligibility judged on that pair) and a removed member included again. Never
 * a head, never another member, never a vouch, a delivery or a statement's
 * signature.
 */
export interface OwnPrevious {
  /** This account's row: on the list and confirmed (the engine passes none otherwise). */
  row: Member;
  pairs: Array<{ sharing: Uint8Array; signing: Uint8Array }>;
}

/** The own row with a restored pair's keys, when `code` is this account's and `commitment` is that pair's. */
export function ownByPair(secret: Uint8Array, own: OwnPrevious | undefined, code: Uint8Array, commitment: Uint8Array): Member | undefined {
  if (!own || !ctEqual(memberCode(secret, own.row.uid), code)) return undefined;
  const pair = own.pairs.find((p) => ctEqual(keyCommitment(secret, code, p.sharing, p.signing), commitment));
  return pair ? { ...own.row, sharing: pair.sharing, signing: pair.signing } : undefined;
}

/** Whether the chain counts this code here. */
export function counts(view: View, code: string, listed: boolean): boolean {
  if (view.overlay.has(code)) return false;
  const fact = view.facts.get(code);
  if (!fact) return false;
  switch (fact.state) {
    case 'removed':
      return false;
    case 'departed':
      return listed || !fact.departureMayCount;
    default:
      return true;
  }
}

/** Whether the chain counts this code, with the listed flag of the member this browser knows by it. */
export function countsCode(view: View, code: string): boolean {
  const listed = view.members.some((m) => m.listed && hex(codeOf(view, m.uid)) === code);
  return counts(view, code, listed);
}

/**
 * The chain role of the member coded `code`, counted or not: the one a record
 * rejected here only for whom it includes gave them since the head, else
 * their last accepted record's. Undefined: the chain never named them.
 */
export function roleHere(view: View, code: string): ChainRole | undefined {
  return view.roleOverlay.get(code) ?? view.facts.get(code)?.role;
}

/** The role an entry for `code` carries over when a record names none: the chain's role here, or "member". */
export function carriedRole(view: View, code: string): ChainRole {
  return roleHere(view, code) ?? 'member';
}

/** The chain role of the member with user id `uid`, if the chain counts them. */
export function roleOf(view: View, uid: Uint8Array): ChainRole | undefined {
  const code = hex(codeOf(view, uid));
  const listed = view.members.some((m) => ctEqual(m.uid, uid) && m.listed);
  return counts(view, code, listed) ? roleHere(view, code) : undefined;
}

/** The chain role of the member coded `code`, if the chain counts them. */
export function roleOfCode(view: View, code: string): ChainRole | undefined {
  return countsCode(view, code) ? roleHere(view, code) : undefined;
}

const isOwnerOrAdmin = (view: View, uid: Uint8Array) => {
  const role = roleOf(view, uid);
  return role === 'owner' || role === 'admin';
};

/**
 * Whether `st` verifies under the signing key this browser confirms for its
 * signer. One that verifies only under an older key never satisfies (b) or (c).
 */
function verifies(view: View, st: HeldStatement): boolean {
  const signer = view.members.find((m) => m.userId.toLowerCase() === st.signer && m.confirmed);
  if (!signer) return false;
  const digest = membershipStatementDigest(st.bytes);
  return verifyEd25519Digest(st.signature, digest, signer.signing) && halfCounts(digest, st.signatureMldsa, signer.mldsa, signer.held);
}

const inCircle = (view: View, st: HeldStatement) => {
  try {
    return ctEqual(uuidToBytes(st.fields.circleId), view.circle);
  } catch {
    return false;
  }
};

/** Whether `st` is about `m`, with exactly their keys, in this circle. */
function binds(view: View, st: HeldStatement, m: Member): boolean {
  return (
    inCircle(view, st) &&
    st.subject === m.userId.toLowerCase() &&
    (st.fields.subjectSharingKeyHex ?? '').toLowerCase() === hex(m.sharing) &&
    (st.fields.subjectSigningKeyHex ?? '').toLowerCase() === hex(m.signing)
  );
}

export type EligibilityBasis = 'countedByChain' | 'admission' | 'invitation' | 'personConfirmed';

export interface MemberEligibility {
  userId: string;
  eligible: boolean;
  basis?: EligibilityBasis;
  invitationExpired: boolean;
  invitationSignerNotChainAdmin: boolean;
  removedByOwnerOrAdmin: boolean;
  removedAtVersion?: number;
  emailInvitationWithoutSignedId: boolean;
}

/**
 * Eligibility for `m`. `when`: the moment the key is handed over (for a record
 * that includes them, the record's issued_at; undefined when too far in the
 * future to date anything). `deliver`: whether they may be handed the key,
 * instead of included in a record.
 */
export function eligibility(view: View, m: Member, when: number | undefined, deliver: boolean): MemberEligibility {
  const code = hex(codeOf(view, m.uid));
  const commitment = commitmentOf(view, codeOf(view, m.uid), m);
  const fact = view.facts.get(code);
  const counted = counts(view, code, m.listed);
  const overlayRemoval = view.overlay.get(code);
  const lastNamed = Math.max(fact?.version ?? 0, overlayRemoval ?? 0);
  // (c)'s: a pending carry spends no invitation.
  const lastNamedForInvitation = Math.max(fact?.lastNamedNotPending ?? 0, overlayRemoval ?? 0);
  const removedVersions = [fact?.state === 'removed' ? fact.version : undefined, overlayRemoval].filter((v): v is number => v !== undefined);
  const out: MemberEligibility = {
    userId: m.userId,
    eligible: false,
    invitationExpired: false,
    invitationSignerNotChainAdmin: false,
    removedByOwnerOrAdmin: fact?.state === 'removed' || overlayRemoval !== undefined,
    removedAtVersion: removedVersions.length ? Math.max(...removedVersions) : undefined,
    emailInvitationWithoutSignedId: false,
  };
  if (!m.confirmed) return out;
  // (a) the chain counts them here, with exactly these keys, through
  // an inclusion accepted here (the SDK's last_included > 0). A member
  // only ever carried pending or departed (a repair carries a rejected
  // tip's member, whose commitment came from the rejected record) is
  // eligible only by (b) or (c); naming and roles still see them.
  if (counted && fact && fact.inclusion !== null && fact.inclusion === hex(commitment) && ctEqual(fact.commitment, commitment)) {
    return { ...out, eligible: true, basis: 'countedByChain' };
  }
  // (b) an admission for these keys, by an owner or admin in the chain, made at
  // or after the last record that named them, and at or after the first record.
  for (const st of m.statements) {
    if (
      st.fields.kind === 3 &&
      binds(view, st, m) &&
      verifies(view, st) &&
      isOwnerOrAdmin(view, uuidToBytes(st.signer)) &&
      st.fields.atVersion >= 0 &&
      st.fields.atVersion >= lastNamed &&
      st.fields.atVersion >= view.v0
    ) {
      return { ...out, eligible: true, basis: 'admission' };
    }
  }
  // (c) an invitation for these keys, by an owner or admin in the chain, that no
  // record since its at_version names included, removed or departed (a pending
  // carry doesn't spend it), unexpired (with the grace) when the key is
  // handed over, and for a delivery the server says they hold none.
  // An address (kind-2) invitation counts only beside a kind-1 or kind-3 one
  // that an owner or admin in the chain signed, binding their id and keys.
  const signedId = m.statements.some(
    (st) => (st.fields.kind === 1 || st.fields.kind === 3) && binds(view, st, m) && verifies(view, st) && isOwnerOrAdmin(view, uuidToBytes(st.signer)),
  );
  for (const st of m.statements) {
    const aboutThem = st.fields.kind === 1 ? binds(view, st, m) : st.fields.kind === 2 ? inCircle(view, st) : false;
    if (!aboutThem || !verifies(view, st) || lastNamedForInvitation > Math.max(st.fields.atVersion, 0)) continue;
    if (st.fields.kind === 2 && !signedId) {
      out.emailInvitationWithoutSignedId = true;
      continue;
    }
    const unexpired = when !== undefined && when <= st.fields.expiresAt + INVITATION_EXPIRY_GRACE_SECS;
    if (!unexpired) {
      out.invitationExpired = true;
      continue;
    }
    if (!isOwnerOrAdmin(view, uuidToBytes(st.signer))) {
      out.invitationSignerNotChainAdmin = true;
      continue;
    }
    if (deliver && !m.serverSaysKeyless) continue;
    return { ...out, eligible: true, basis: 'invitation' };
  }
  // (d) for a delivery only: the chain still counts them, with other keys, and this
  // browser's own person confirmed their current keys.
  if (deliver && counted && m.personConfirmedKeys) return { ...out, eligible: true, basis: 'personConfirmed' };
  return out;
}

/** The record before this one, for the rules that read it. */
export interface Previous {
  version: number;
  /** Its format: formats only go up within a circle. */
  format: RecordFormat;
  /** The record itself when this browser holds it (always, for a rejected one). */
  body?: RecordBody;
  /** It was rejected here (a repair links to it). */
  rejected: boolean;
  /** Rejected here as MISATTRIBUTED: no inclusion in it moves. */
  misattributed: boolean;
}

/** The commitment the chain before a record holds for `code`: the rejected record it repairs, else the facts. */
export function namedCommitment(facts: Facts, previous: Previous, code: string): Uint8Array | undefined {
  if (previous.rejected && previous.body) {
    const e = entryOf(previous.body, unhex(code));
    if (e) return e.commitment;
  }
  return facts.get(code)?.commitment;
}

/**
 * Everyone the record before included or carried pending (from the record
 * when this browser holds it, else from the facts it left): the next record
 * must name each of them.
 */
export function namedBefore(facts: Facts, previous: Previous): string[] {
  return previous.body
    ? previous.body.entries.filter((e) => e.state === 'included' || e.state === 'pending').map((e) => hex(e.code))
    : [...facts].filter(([, f]) => f.version === previous.version && (f.state === 'included' || f.state === 'pending')).map(([c]) => c);
}

/**
 * The rules that need the chain before `body`: who must be named, with which
 * commitment, a departure, the signer's floor (and the anchor's); and the
 * formats, which only go up within a circle.
 */
export function checkAgainstPrevious(body: RecordBody, facts: Facts, overlay: Overlay, previous: Previous, anchor: number): RecordProblem | null {
  if (body.format < previous.format) {
    console.warn(`[refresh] record v${body.version} is in format 1 after a format-2 record: refused`);
    return 'structure';
  }
  // Everyone included or pending in the record before appears.
  if (namedBefore(facts, previous).some((code) => !entryOf(body, unhex(code)))) return 'structure';
  // Anyone carried over, removed or seen gone must be someone the chain has
  // named, with its last commitment, and a pending entry never carries someone a
  // counting removal took out.
  for (const entry of body.entries) {
    if (entry.state === 'included') continue;
    const code = hex(entry.code);
    const named = namedCommitment(facts, previous, code);
    if (!named || !ctEqual(named, entry.commitment)) return 'structure';
    const removed = facts.get(code)?.state === 'removed' || overlay.has(code);
    if (entry.state === 'pending' && removed) return 'structure';
  }
  // link_to is at least the last version whose record included the signer,
  // and never below the anchor. A record rejected as MISATTRIBUTED moves no
  // inclusion: its key may reach nobody, and a repair then goes from below.
  let floor = facts.get(hex(body.signerCode))?.lastIncluded ?? 0;
  if (previous.rejected && !previous.misattributed && previous.body && entryOf(previous.body, body.signerCode)?.state === 'included') floor = previous.version;
  if (body.linkTo < Math.max(floor, anchor)) return 'floor';
  return null;
}

/** Roles and removals: a hard refusal when they fail. */
export function checkAuthority(view: View, body: RecordBody, signerListedRole: ChainRole | undefined): RecordProblem | null {
  const signerCode = hex(body.signerCode);
  const signerRole = roleOfCode(view, signerCode);
  const signerIsOwner = signerRole === 'owner';
  const signerMayRemove = signerRole === 'owner' || signerRole === 'admin';
  // The chain's owner before this record: the owner entry the chain still
  // counts here, if any (an owner that is gone leaves none). One named only by
  // a record rejected here for whom it includes is the owner too, and not
  // gone: the chain here never named them, so only a counting removal (the
  // removed overlay) could have taken them out.
  const oldOwner = [...new Set([...view.facts.keys(), ...view.roleOverlay.keys()])]
    .filter((c) => roleHere(view, c) === 'owner')
    .find((c) => countsCode(view, c) || (!view.facts.has(c) && !view.overlay.has(c)));
  const removesOldOwner = oldOwner !== undefined && entryOf(body, unhex(oldOwner))?.state === 'removed';
  const oldOwnerGone = oldOwner === undefined;
  const r2Claim =
    signerRole === 'admin' &&
    signerListedRole === 'owner' &&
    (removesOldOwner || oldOwnerGone) &&
    entryOf(body, body.signerCode)?.role === 'owner';
  if (!signerIsOwner && !r2Claim) {
    for (const entry of body.entries) {
      const expected = carriedRole(view, hex(entry.code));
      if (entry.role !== expected) return 'role';
    }
  }
  for (const entry of body.entries.filter((e) => e.state === 'removed')) {
    const targetIsOwner = roleHere(view, hex(entry.code)) === 'owner';
    if (!signerMayRemove || (targetIsOwner && !r2Claim)) return 'removal';
  }
  return null;
}

/**
 * The removals that count in a record refused for its roles or removals: when
 * only this browser's list kept its claim of the ownership from holding (the
 * list doesn't show its signer as owner: the server's word), those its signer
 * may make as an admin, of anyone but the chain's owner, counting at its
 * version; else none. The claim and its role changes move nothing (the SDK's
 * `removals_of_a_refused_claim`).
 */
export function removalsOfARefusedClaim(view: View, body: RecordBody): Set<string> {
  const signerRole = roleOfCode(view, hex(body.signerCode));
  if (checkAuthority(view, body, 'owner') !== null || (signerRole !== 'owner' && signerRole !== 'admin')) return new Set();
  return new Set(body.entries.filter((e) => e.state === 'removed' && roleHere(view, hex(e.code)) !== 'owner').map((e) => hex(e.code)));
}

/**
 * The member this browser confirms, other than the signer it found (whose
 * signing key is `found`), whose key verifies `signature` over `wire`: a
 * misattribution.
 */
export function misattributedTo(members: Member[], wire: WireRecord, signature: Uint8Array, found: Uint8Array): Member | undefined {
  return members.filter((m) => m.confirmed && !ctEqual(m.signing, found)).find((m) => recordSignatureVerifies(wire, signature, m.signing, members));
}

/**
 * The removals that count in a misattributed record: those the role rules give
 * its signer code by that code's role in the chain (with no listed role: the
 * list is the server's word), counting at its version; beyond that right, only
 * an admin's, as in a refused claim of the ownership. Nothing else in it moves
 * (the SDK's `removals_by_its_signer_code`).
 */
export function removalsByItsSignerCode(view: View, body: RecordBody): Set<string> {
  if (checkAuthority(view, body, undefined) !== null) return removalsOfARefusedClaim(view, body);
  const role = roleOfCode(view, hex(body.signerCode));
  if (role !== 'owner' && role !== 'admin') return new Set();
  return new Set(body.entries.filter((e) => e.state === 'removed').map((e) => hex(e.code)));
}

/** The moment a record hands its key over: its issued_at, unless more than the skew ahead of `now`. */
export function recordWhen(body: RecordBody, now: number): number | undefined {
  const t = Number(body.issuedAt);
  return t <= now + ISSUED_AT_SKEW_SECS ? t : undefined;
}

/** Everyone the record includes matches a member this browser confirms, who is eligible here. */
export function checkIncluded(view: View, body: RecordBody, now: number): { notAllowed: string[]; unmatched: number } {
  const out = { notAllowed: [] as string[], unmatched: 0 };
  const when = recordWhen(body, now);
  const first = body.kind === 'genesis' || body.kind === 'transition';
  for (const entry of body.entries.filter((e) => e.state === 'included')) {
    // This account's own entry may commit to a restored pair: it is judged as
    // the own row with that pair's keys, eligibility included.
    const matched = view.members.filter((m) => m.confirmed).find((m) => {
      const code = codeOf(view, m.uid);
      return ctEqual(code, entry.code) && ctEqual(commitmentOf(view, code, m), entry.commitment);
    }) ?? ownByPair(view.secret, view.ownPrevious, entry.code, entry.commitment);
    if (!matched) {
      // An entry that continues this browser's own count passes with no
      // row: a code the chain counts here, through an inclusion accepted
      // here with these keys. It names nobody new; a member who has left
      // since is on no list.
      if (!continuesCount(view, entry)) out.unmatched += 1;
    } else if (!first && !eligibility(view, matched, when, false).eligible) {
      out.notAllowed.push(matched.userId);
    }
  }
  return out;
}

/** The chain counts this entry's code here, off any list, by an inclusion accepted here with its commitment. */
function continuesCount(view: View, entry: RecordEntry): boolean {
  const code = hex(entry.code);
  const fact = view.facts.get(code);
  return !!fact && counts(view, code, false) && fact.inclusion === hex(entry.commitment) && ctEqual(fact.commitment, entry.commitment);
}

/**
 * Apply an accepted (or reference) record to the facts. A "removed" fact counts,
 * and only an `included` entry replaces it: a later departed or pending entry
 * for that code changes nothing.
 */
export function apply(facts: Facts, body: RecordBody, signerRoleBefore: ChainRole | undefined, rolesBefore: RoleOverlay = new Map()): void {
  const signerMayRemove = signerRoleBefore === 'owner' || signerRoleBefore === 'admin' || body.kind === 'genesis' || body.kind === 'transition';
  for (const entry of body.entries) {
    const code = hex(entry.code);
    const previous = facts.get(code);
    if (previous?.state === 'removed' && (entry.state === 'departed' || entry.state === 'pending')) continue;
    const roleBefore = rolesBefore.get(code) ?? previous?.role ?? entry.role;
    const departureMayCount = entry.state !== 'departed' || signerMayRemove || roleBefore === 'member';
    const committed = hex(entry.commitment);
    const carried = entry.state === 'pending' || entry.state === 'departed';
    facts.set(code, {
      version: body.version,
      state: entry.state,
      role: entry.role,
      commitment: entry.commitment,
      lastIncluded: entry.state === 'included' ? body.version : previous?.lastIncluded ?? 0,
      departureMayCount,
      // An inclusion stands through a carry with the same commitment only.
      inclusion: entry.state === 'included' ? committed : carried && previous?.inclusion === committed ? committed : null,
      lastNamedNotPending: entry.state === 'pending' ? previous?.lastNamedNotPending ?? 0 : body.version,
      // The kept keys go on with the same commitment only (set again by `vouchIncludedKeys`).
      vouchedKeys: previous && ctEqual(previous.commitment, entry.commitment) ? previous.vouchedKeys : null,
    });
  }
}

/**
 * Apply a record accepted after `after`, and with it the removals that count in
 * the records rejected in between, as "removed" at their own version, unless
 * this record includes the member.
 */
export function applyAccepted(facts: Facts, seen: Seen, after: number, body: RecordBody, signerRoleBefore: ChainRole | undefined): void {
  // The roles it was judged against: those moved by the records rejected in
  // between only for whom they include, so a plain member's departure of
  // someone they made an admin never counts.
  const rolesBefore: RoleOverlay = new Map();
  for (const [, r] of [...seen].filter(([v, r]) => v > after && v < body.version && r.state === 'rejected' && r.movesRoles).sort(([a], [b]) => a - b)) {
    for (const e of r.wire.body.entries) rolesBefore.set(hex(e.code), e.role);
  }
  apply(facts, body, signerRoleBefore, rolesBefore);
  const rejected = [...seen]
    .filter(([v, r]) => v > after && v < body.version && r.state === 'rejected')
    .sort(([a], [b]) => a - b)
    .map(([, r]) => r);
  for (const r of rejected) {
    for (const code of r.countingRemovals) {
      const codeBytes = unhex(code);
      if (entryOf(body, codeBytes)?.state === 'included') continue;
      const entry = entryOf(r.wire.body, codeBytes);
      if (!entry) continue;
      const before = facts.get(code);
      facts.set(code, {
        version: r.wire.body.version,
        state: 'removed',
        role: entry.role,
        commitment: entry.commitment,
        lastIncluded: before?.lastIncluded ?? 0,
        departureMayCount: true,
        inclusion: null,
        lastNamedNotPending: r.wire.body.version,
        vouchedKeys: before && ctEqual(before.commitment, entry.commitment) ? before.vouchedKeys : null,
      });
    }
  }
}

/**
 * Keep, for each code a record accepted here includes, the keys of the
 * confirmed row that entry matched, by code and commitment (the SDK's
 * `vouch_included_keys`). Called only when a record is accepted (every
 * check held): never for a carry or a record rejected here.
 */
export function vouchIncludedKeys(facts: Facts, body: RecordBody, secret: Uint8Array, members: Member[]): void {
  for (const entry of body.entries.filter((e) => e.state === 'included')) {
    const fact = facts.get(hex(entry.code));
    if (!fact || fact.version !== body.version || !ctEqual(fact.commitment, entry.commitment)) continue;
    const row = members.filter((m) => m.confirmed && !m.keyless).find((m) => {
      const code = memberCode(secret, m.uid);
      return ctEqual(code, entry.code) && ctEqual(keyCommitment(secret, code, m.sharing, m.signing), entry.commitment);
    });
    if (row) fact.vouchedKeys = { sharing: row.sharing, signing: row.signing };
  }
}

/**
 * Every entry `body` includes whose code the chain has as a counting
 * "removed" is a member this browser lists and confirms who is eligible by
 * an admission or an invitation.
 */
export function reinclusionsEligible(view: View, body: RecordBody, when: number | undefined): boolean {
  return body.entries
    .filter((e) => e.state === 'included')
    .every((entry) => {
      const code = hex(entry.code);
      const removed = view.facts.get(code)?.state === 'removed' || view.overlay.has(code);
      if (!removed) return true;
      const m = view.members
        .filter((x) => x.listed && x.confirmed)
        .find((x) => ctEqual(codeOf(view, x.uid), entry.code) && ctEqual(commitmentOf(view, entry.code, x), entry.commitment))
        ?? ownByPair(view.secret, view.ownPrevious, entry.code, entry.commitment);
      return !!m && eligibility(view, m, when, false).eligible;
    });
}

/**
 * A record's signature under a signer's signing key; with `members`, not one whose ML-DSA half a
 * member with that key refused (`refuseFailingHalf`).
 */
export function recordSignatureVerifies(wire: WireRecord, signature: Uint8Array, signingKey: Uint8Array, members?: readonly Member[]): boolean {
  if (!verifyEd25519Digest(signature, wire.signedDigest, signingKey)) return false;
  if (!members?.some((m) => m.refusedRecords?.size)) return true;
  const sig = hex(signature);
  return !members.some((m) => ctEqual(m.signing, signingKey) && m.refusedRecords?.has(sig));
}

/**
 * Whether a record's signature verifies under the key of the signer this
 * browser confirms, found by matching. Only the signature covers a record's
 * tags: its chain value covers the body alone.
 */
export function signatureVerifiedHere(secret: Uint8Array, wire: WireRecord, signature: Uint8Array, members: Member[], facts?: Facts, own?: OwnPrevious): boolean {
  const signer = matchSigner(secret, wire.body, members, facts, undefined, own);
  return !!signer && recordSignatureVerifies(wire, signature, signer.signing, members);
}

/** A record's signer as this browser found it: the key to check, and the role its list gives them (none when found by the chain alone). */
export interface FoundSigner {
  signing: Uint8Array;
  listedRole?: ChainRole;
  /** Found among the confirmed rows (not by a restored pair, not by the record before's vouch): only such a signer's record waits for its own admission. */
  byRow?: boolean;
}

/**
 * The record's signer:
 * - the confirmed member whose code and commitment match the
 *   signer's entry. A row off the list (a signer who has left
 *   since) is found only with keys a record accepted here vouched
 *   for: the inclusion `facts` hold for the code, while it stands.
 *   A carry vouches for nothing: its keys may be a rejected tip's;
 * - else, with no row, one the record before (`previous`, accepted
 *   here) includes with that commitment, by the keys this browser
 *   kept when it accepted that inclusion, checked against the
 *   commitment again. With no facts, only a listed row.
 * - this account's own code, also by a restored key pair whose
 *   commitment the signer's entry names (`own`): its signature is
 *   checked under that pair's signing key. Never for another code.
 */
export function matchSigner(
  circleSecret: Uint8Array,
  body: RecordBody,
  members: Member[],
  facts?: Facts,
  previous?: { version: number; rejected: boolean },
  own?: OwnPrevious,
): FoundSigner | undefined {
  const entry = entryOf(body, body.signerCode);
  if (!entry) return undefined;
  const row = members.filter((m) => m.confirmed).find((m) => {
    const code = memberCode(circleSecret, m.uid);
    if (!ctEqual(code, body.signerCode)) return false;
    const commitment = keyCommitment(circleSecret, code, m.sharing, m.signing);
    if (!ctEqual(commitment, entry.commitment)) return false;
    if (m.listed) return true;
    const vouched = facts?.get(hex(code))?.inclusion;
    return !!vouched && vouched === hex(commitment);
  });
  if (row) return { signing: row.signing, listedRole: row.listedRole, byRow: true };
  const restored = ownByPair(circleSecret, own, body.signerCode, entry.commitment);
  if (restored) return { signing: restored.signing, listedRole: restored.listedRole };
  if (!facts || !previous || previous.rejected) return undefined;
  const fact = facts.get(hex(body.signerCode));
  if (!fact || fact.version !== previous.version || fact.state !== 'included' || !ctEqual(fact.commitment, entry.commitment) || !fact.vouchedKeys) return undefined;
  const { sharing, signing } = fact.vouchedKeys;
  return ctEqual(keyCommitment(circleSecret, body.signerCode, sharing, signing), entry.commitment) ? { signing } : undefined;
}

// ============================================================================
// The key-chain walk to the anchor
// ============================================================================

export interface ChainLink {
  from_version: number;
  to_version: number;
  encrypted_key: string;
  nonce: string;
}

/** A link from `from` down to `to` may be taken: one version down, or the step a held record names, never below A. */
export function stepAllowed(seen: Seen, anchor: number, from: number, to: number): boolean {
  if (to === 0 || to >= from) return false;
  if (from - 1 === to) return true;
  return to >= anchor && seen.get(from)?.wire.body.linkTo === to;
}

/** A key the walk reached; `checked`: its record's tag (or the anchor check) verified it. */
export interface WalkedKey {
  version: number;
  key: Uint8Array;
  checked: boolean;
}

/**
 * Walk the chain down from the held keys to the anchor. Every step whose
 * version has a record held here must verify that record's tag; the
 * anchor's key must verify the anchor check.
 */
export function walkToAnchor(
  anchor: AnchorCheck,
  held: Array<[number, Uint8Array]>,
  links: ChainLink[],
  seen: Seen,
): { anchorKey: Uint8Array; walked: WalkedKey[] } | null {
  const recordOk = (version: number, key: Uint8Array) => {
    const r = seen.get(version);
    return !r || keyTagMatches(r.wire, key);
  };
  const starts = held.filter(([v]) => v >= anchor.anchor).sort((a, b) => b[0] - a[0]);
  for (const [startVersion, startKey] of starts) {
    if (!recordOk(startVersion, startKey)) continue;
    let version = startVersion;
    let key = startKey;
    const walked: WalkedKey[] = [];
    for (;;) {
      if (version === anchor.anchor) {
        if (anchorKeyOk(anchor, key)) {
          // A transition's anchor has no record: its anchor tag vouches for the key.
          const last = walked[walked.length - 1];
          if (last && last.version === anchor.anchor) last.checked = true;
          return { anchorKey: key, walked };
        }
        break;
      }
      let next: [number, Uint8Array] | null = null;
      for (const link of links.filter((l) => l.from_version >= 1 && l.from_version === version)) {
        const to = link.to_version;
        if (!Number.isInteger(to) || to < anchor.anchor || !stepAllowed(seen, anchor.anchor, version, to)) continue;
        const opened = openKeyChainLink(key, link);
        if (opened && recordOk(to, opened)) {
          next = [to, opened];
          break;
        }
      }
      if (!next) break;
      walked.push({ version: next[0], key: next[1], checked: seen.has(next[0]) });
      [version, key] = next;
    }
  }
  return null;
}

// ============================================================================
// A chain prefix, judged without the check of whom each record includes
// ============================================================================

export interface ChainHead {
  version: number;
  chain: Uint8Array;
  digest: Uint8Array;
}

export interface VersionStatus {
  version: number;
  state: RecordVersionState;
  problem: RecordProblem;
  notAllowed: string[];
  unmatched: number;
}

export const statusOf = (version: number, state: RecordVersionState, problem: RecordProblem): VersionStatus => ({
  version,
  state,
  problem,
  notAllowed: [],
  unmatched: 0,
});

/** The record before the next one, as the next one is judged against. */
export interface Tip {
  version: number;
  chain: Uint8Array;
  /**
   * The wire_chain of the copy this browser holds there: what a format-2
   * record after it links. Undefined: not known here.
   */
  wire?: Uint8Array;
  format: RecordFormat;
  body?: RecordBody;
  rejected: boolean;
  /** Rejected here as MISATTRIBUTED: its inclusions set no floor. */
  misattributed: boolean;
  overlay: Overlay;
  /** Roles the records rejected only for whom they include since the head moved. */
  roles: RoleOverlay;
}

/**
 * The tip after a record rejected here, after `tip` (none: from nothing): the
 * removals that count in it, and its roles when it was rejected only for whom
 * it includes, on those of the rejected records before it in a row. `wire`:
 * the wire_chain of the copy judged there.
 */
export function thenRejected(
  tip: Tip | undefined,
  version: number,
  chain: Uint8Array,
  wire: Uint8Array | undefined,
  body: RecordBody,
  countingRemovals: Set<string>,
  movesRoles: boolean,
  misattributed: boolean,
): Tip {
  const overlay: Overlay = new Map(tip?.rejected ? tip.overlay : []);
  const roles: RoleOverlay = new Map(tip?.rejected ? tip.roles : []);
  for (const code of countingRemovals) overlay.set(code, version);
  if (movesRoles) for (const e of body.entries) roles.set(hex(e.code), e.role);
  return { version, chain, wire, format: body.format, body, rejected: true, misattributed, overlay, roles };
}

/** The tip after a record accepted here, as served (`wire` with `signature`). */
export function tipAccepted(version: number, chain: Uint8Array, wire: WireRecord, signature: Uint8Array): Tip {
  return {
    version,
    chain,
    wire: recordWireChain(wire, signature),
    format: wire.body.format,
    body: wire.body,
    rejected: false,
    misattributed: false,
    overlay: new Map(),
    roles: new Map(),
  };
}

/** What the rules read of the record before: the tip, as `Previous`. */
export function previousOf(tip: Tip): Previous {
  return { version: tip.version, format: tip.format, body: tip.body, rejected: tip.rejected, misattributed: tip.misattributed };
}

/**
 * Whether `body` links `tip`: a format-2 record the copy this browser holds
 * there, by its wire_chain; a format-1 record its chain value (after a
 * format-2 tip, the format rule then refuses it). Undefined: not known here
 * (a format-2 record after a tip whose wire this browser doesn't know).
 */
export function linksTo(body: RecordBody, tip: Tip): boolean | undefined {
  if (body.prevVersion !== tip.version) return false;
  if (body.format === 2) return tip.wire ? ctEqual(tip.wire, body.prevChain) : undefined;
  return ctEqual(body.prevChain, tip.chain);
}

/** A served record: its version, its WIRE read, its signature, its chain value. */
export type Served = [number, WireRecord, Uint8Array, Uint8Array];

export interface PrefixOutcome {
  facts: Facts;
  seen: Seen;
  head: ChainHead | null;
  rows: VersionStatus[];
  /** Taken on the account's own head's word (only a record verified here opens a version). */
  byAccount: boolean;
}

/**
 * Judge a prefix of the chain as a device that holds no record judges it: the
 * signature for a signer it can match (unless the account's own head vouches:
 * `byAccount`), the chain-only rules (naming, the floors, the signer's
 * authority), and the rule for a removed member included again. A record that
 * fails them is refused as every judging device refuses it: not applied, its
 * removals not counting unless an owner's or admin's, and the chain goes on
 * through it.
 */
export function judgePrefix(
  circle: Uint8Array,
  secret: Uint8Array,
  anchor: AnchorCheck,
  prefix: Served[],
  members: Member[],
  byAccount: boolean,
  now: number,
  waiting: Map<number, Uint8Array> = new Map(),
  own?: OwnPrevious,
): PrefixOutcome {
  const out: PrefixOutcome = { facts: new Map(), seen: new Map(), head: null, rows: [], byAccount };
  let acceptedTo: number | undefined;
  let previous: Tip | undefined;
  for (const [at, [version, wire, signature, chainValue]] of prefix.entries()) {
    // Another record where one waits here is a second candidate for that
    // version: it waits as a fork.
    const waitedOn = waiting.get(version);
    if (waitedOn && !ctEqual(chainValue, waitedOn)) {
      out.rows.push(statusOf(version, 'waiting', 'fork'));
      break;
    }
    const signer = matchSigner(secret, wire.body, members, out.facts, previous, own);
    // Computed for every record, on the account's word too (where it refuses nothing).
    const signed = !!signer && recordSignatureVerifies(wire, signature, signer.signing, members);
    // Signed with another confirmed member's key, while a record after it
    // fixes these very bytes (format 2): rejected and passed over, as on a
    // judging device. Never a first record.
    const successorFixes = wire.body.format === 2 || prefix[at + 1]?.[1].body.format === 2;
    const misattributed = !byAccount && !signed && previous !== undefined && successorFixes
      && !!signer && misattributedTo(members, wire, signature, signer.signing) !== undefined;
    if (!byAccount && signer && !signed && !misattributed) {
      // Never passed over: the chain waits here, on a first device too.
      out.rows.push(statusOf(version, 'waiting', 'signature'));
      break;
    }
    out.seen.set(version, { wire, chain: chainValue, state: 'reference', countingRemovals: new Set(), signed, signature });
    let refused: [RecordProblem, Set<string>] | undefined;
    if (previous) {
      const overlay = previous.overlay;
      const view: View = { circle, secret, v0: anchor.v0, facts: out.facts, overlay, roleOverlay: previous.roles, members, ownPrevious: own };
      // The SDK's order: the chain before it, a misattribution, the authority
      // (with a refused claim's removals), then the re-inclusions.
      const structural = checkAgainstPrevious(wire.body, out.facts, overlay, previousOf(previous), anchor.anchor);
      const authority = structural || misattributed ? null : checkAuthority(view, wire.body, signer?.listedRole);
      if (structural) {
        refused = [structural, new Set()];
      } else if (misattributed) {
        console.warn(`[refresh] v${version} is signed with another member's key than its signer entry names: rejected, passed over`);
        refused = ['misattributed', removalsByItsSignerCode(view, wire.body)];
      } else if (authority) {
        // As on a judging device: a claim of the ownership refused only on
        // the listed role keeps its signer's admin removals.
        refused = [authority, removalsOfARefusedClaim(view, wire.body)];
      } else if (!reinclusionsEligible(view, wire.body, recordWhen(wire.body, now))) {
        const role = roleOfCode(view, hex(wire.body.signerCode));
        const counting = role === 'owner' || role === 'admin'
          ? new Set(wire.body.entries.filter((e) => e.state === 'removed').map((e) => hex(e.code)))
          : new Set<string>();
        refused = ['r2NotAllowed', counting];
      }
    }
    if (refused) {
      out.rows.push(statusOf(version, 'rejected', refused[0]));
      // Refused only for whom it includes: its roles move the chain's.
      const movesRoles = refused[0] === 'r2NotAllowed';
      const isMisattributed = refused[0] === 'misattributed';
      const s = out.seen.get(version)!;
      s.state = 'rejected';
      s.countingRemovals = refused[1];
      s.movesRoles = movesRoles;
      s.misattributed = isMisattributed;
      previous = thenRejected(previous, version, chainValue, recordWireChain(wire, signature), wire.body, refused[1], movesRoles, isMisattributed);
    } else {
      const signerCode = hex(wire.body.signerCode);
      const signerRole = previous?.roles.get(signerCode) ?? out.facts.get(signerCode)?.role;
      applyAccepted(out.facts, out.seen, acceptedTo ?? 0, wire.body, signerRole);
      vouchIncludedKeys(out.facts, wire.body, secret, members);
      acceptedTo = version;
      out.head = { version, chain: chainValue, digest: wire.digest };
      previous = tipAccepted(version, chainValue, wire, signature);
    }
  }
  return out;
}

/** A step of this browser's chain, as a run links from it: its chain value, the wire it took there (if known), its format. */
export interface HeldStep {
  chain: Uint8Array;
  wire?: Uint8Array;
  format: RecordFormat;
}

/**
 * The served records that chain, contiguously, from the first record (or from
 * a step of this browser's chain, `held`) up to `end`, each with its chain
 * value; null when they don't reach it. Each links the one before by its
 * format: a format-2 record by that copy's wire_chain, a format-1 record by
 * its chain value, and never after a format-2 record.
 */
export function contiguousRun(served: Map<number, [WireRecord, Uint8Array]>, held: Map<number, HeldStep>, end: number): Served[] | null {
  const links = (wire: WireRecord, before: HeldStep) =>
    wire.body.format >= before.format
    && (wire.body.format === 2 ? !!before.wire && ctEqual(before.wire, wire.body.prevChain) : ctEqual(before.chain, wire.body.prevChain));
  let run: Served[] = [];
  // The one before: its version, and as a held step (the wire as served).
  let previous: [number, HeldStep] | undefined;
  for (const version of [...served.keys()].filter((v) => v <= end).sort((a, b) => a - b)) {
    const [wire, signature] = served.get(version)!;
    let linked: boolean;
    if (previous) {
      linked = previous[0] + 1 === version && wire.body.prevVersion === previous[0] && links(wire, previous[1]);
    } else {
      const isFirst = (wire.body.kind === 'genesis' || wire.body.kind === 'transition') && wire.body.prevChain.every((b) => b === 0);
      const h = held.get(version - 1);
      linked = isFirst || (!!h && links(wire, h));
    }
    if (!linked) {
      run = [];
      previous = undefined;
      continue;
    }
    const value = recordChain(wire);
    run.push([version, wire, signature, value]);
    previous = [version, { chain: value, wire: recordWireChain(wire, signature), format: wire.body.format }];
  }
  return previous?.[0] === end ? run : null;
}
