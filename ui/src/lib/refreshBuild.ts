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
 * The web's refresh-record builder (the SDK's `prepare_recorded_rotation_at`,
 * one for one): the record for this browser's next rotation of a circle, from
 * the app's plan, checked exactly as every other device will check it. A plan
 * it refuses costs a rotation, never a wrong record.
 *
 * The app names this account (included), the members eligible here
 * (included), the others the chain still counts (pending: their commitment
 * comes from the chain), its own person's removals, and, on the chain owner's
 * device, its own person's role changes (lib/recordedRotation). The builder
 * fills in the rest from the codes and refuses a listed member the plan
 * leaves out.
 *
 * Nothing here changes what this browser holds: the new key stays under its
 * temp id in lib/crypto, which computes the record's key tag and signs it, and
 * the engine takes the record as its own only once the server took it
 * (`RefreshRecords.takeOwnRecord`; a new circle's genesis, `takeGenesis`).
 */

import {
  anchorTag,
  circleSecret,
  encodeBody,
  keyCommitment,
  memberCode,
  parseWire,
  recordDigest,
  signedDigest,
  uuidToBytes,
  ctEqual,
  type ChainRole,
  type EntryState,
  type RecordBody,
  type RecordEntry,
  type WireRecord,
} from './refreshRecord';
import {
  carriedRole,
  checkAgainstPrevious,
  checkAuthority,
  checkIncluded,
  codeOf,
  recordSignatureVerifies,
  hex,
  namedBefore,
  namedCommitment,
  previousOf,
  readMember,
  roleOf,
  unhex,
  type ListedMember,
  type Member,
  type Previous,
  type Tip,
  type View,
} from './refreshRules';
import type { CircleChain } from './refreshImport';
import { errorLine } from './errorLine';

/** At most this many members included, and this many pending, in one record. */
export const MAX_INCLUDED = 100;
export const MAX_PENDING = 100;

/** The builder refused the plan: the reason goes to the log only, never on screen. */
export class RecordRefused extends Error {}

const refuse = (why: string): never => {
  throw new RecordRefused(why);
};

/** The kind of record a rotation writes (a genesis comes with a new circle). */
export type BuiltKind = 'transition' | 'rotation' | 'repair';

/**
 * One member of a record this browser plans (the SDK's `PlannedEntry`).
 * `role`: only the chain's owner (or the listed owner's claim) sets one; for
 * anyone else it is carried over, and a newcomer comes in as a member. A
 * transition sets every role from the list.
 */
export interface PlannedEntry {
  userId: string;
  state: EntryState;
  role?: ChainRole;
}

/** What only this browser holds for the record it builds. */
export interface RecordMaterial {
  /** This account's published keys: its own entry's commitment and its own wrap. */
  ownSharing: Uint8Array;
  ownSigning: Uint8Array;
  /** The record's key tag, computed with the new key (only this browser holds it). */
  keyTag(digest: Uint8Array): Uint8Array;
  /** Ed25519 over the record's signed digest, with this account's real signing key. */
  sign(signedDigest: Uint8Array): Uint8Array;
  /** That signature's ML-DSA half over the same digest; undefined when this browser makes none. */
  signMldsa?(signedDigest: Uint8Array): Uint8Array | undefined;
  /** A new circle's secret S, from its new key (the genesis anchors on it). */
  newKeySecret?(): Uint8Array;
}

export interface BuildRequest {
  circleId: string;
  /** This account. */
  sender: string;
  kind: BuiltKind;
  planned: PlannedEntry[];
  /** Everyone on this browser's list, as the records are judged against it (lib/refreshMembers). */
  listed: ListedMember[];
  rosterComplete: boolean;
  material: RecordMaterial;
  /** Unix seconds: the record's issued_at, and the time eligibility is judged at. */
  now: number;
}

/** A record this browser built, ready to go with its rotation. */
export interface BuiltRecord {
  kind: BuiltKind | 'genesis';
  version: number;
  /** The version the rotation's key-chain link goes down to. */
  linkTo: number;
  wire: WireRecord;
  signature: Uint8Array;
  /** The signature's ML-DSA half, when this browser made one. */
  signatureMldsa?: Uint8Array;
  /** The members the record includes, with the keys its commitment names: wrap the new key to exactly these. */
  wrapTo: Array<{ userId: string; sharing: Uint8Array; signing: Uint8Array }>;
}

/**
 * Build the record (the SDK's builder, one for one). `chain`: this browser's
 * chain for the circle (a transition's decided legacy in this load); `tip`:
 * where the next record goes (the head, or the last record rejected here after
 * it in a row, with their overlays), none for a transition; `secret`: S, as
 * derived here, asked for only once everything before it holds (a
 * transition's comes from the key it links down to); `held`: every key held
 * for the circle at a version >= 1.
 */
export function buildRecord(
  req: BuildRequest,
  chain: CircleChain,
  tip: Tip | undefined,
  secret: () => Uint8Array | null,
  held: Array<[number, Uint8Array]>,
): BuiltRecord {
  const { kind, planned, material, now, rosterComplete } = req;
  const toBytes = (what: string, id: string) => {
    try {
      return uuidToBytes(id);
    } catch {
      return refuse(`${what} is not a UUID`);
    }
  };
  const circle = toBytes('the circle id', req.circleId);
  const sender = toBytes('this account\'s id', req.sender);
  // Everyone the app lists, a row that doesn't read included: the fill below
  // never writes a listed member as departed.
  const listedUids = req.listed.filter((m) => m.listed).flatMap((m) => {
    try {
      return [uuidToBytes(m.userId)];
    } catch {
      return [];
    }
  });
  if (req.listed.some((m) => m.confirmed && (!m.sharing || !m.signing))) {
    refuse('a member is confirmed with no keys: pass confirmed = false');
  }
  const members: Member[] = req.listed.flatMap((m) => {
    try {
      return [readMember(m)];
    } catch (e) {
      console.warn(`[refresh] a member row that does not read: ${errorLine(e)}`);
      return [];
    }
  });
  if (!Number.isInteger(now) || now <= 0) refuse('the clock is before 1970');
  if (chain.forked) refuse('this circle\'s chain forked: it waits');
  if (chain.unsaved) refuse('this circle\'s state can\'t be kept here: it waits');
  // A record above the head known here and not accepted: never a record on
  // the stale head, which would include whoever it removed.
  if (chain.waiting.size) refuse(`v${Math.min(...chain.waiting.keys())} above this browser's head waits here: no record until it is taken`);
  // A version passed over, whose record this load hasn't judged again: its
  // removals aren't counted here yet.
  const passedOver = chain.pendingPassOvers();
  if (passedOver.length) refuse(`v${Math.min(...passedOver)} passed over here waits for its own record: no record until it is judged again`);

  // Where the record goes: after the head, or after a record this browser
  // rejected there (a repair links it); a transition starts the chain.
  let version: number;
  let prevVersion: number;
  let prevChain: Uint8Array;
  let linkTo: number;
  if (kind === 'transition') {
    if (chain.isRecorded()) refuse('this circle has records: import them, then rotate');
    // A keyless listed owner: no transition. It needs exactly one owner entry,
    // as the list shows the roles, and the owner can't be named with no keys;
    // never name someone else owner instead. The circle stays legacy.
    if (members.some((m) => m.listed && m.keyless && m.listedRole === 'owner')) {
      refuse('the circle\'s owner has no published keys yet: no transition until they do');
    }
    // A transition records the roles on its writer's list at that moment, so
    // its plan is held to the list it's given: the complete roster; every
    // listed member with keys in it (one with no keys is the only omission);
    // and, as each entry is written below, a listed member with exactly their
    // listed role.
    if (!rosterComplete) refuse('a transition needs the complete roster');
    const plannedUids = new Set(planned.map((p) => hex(toBytes('a planned member', p.userId))));
    if (listedUids.some((uid) => !plannedUids.has(hex(uid)) && !members.some((m) => ctEqual(m.uid, uid) && m.keyless))) {
      refuse('a transition names every listed member with keys: a listed member is missing');
    }
    if (held.length === 0) refuse('no key held for this circle');
    const current = Math.max(...held.map(([v]) => v));
    [version, prevVersion, prevChain, linkTo] = [current + 1, 0, new Uint8Array(32), current];
  } else {
    if (!tip) return refuse('no record of this circle is accepted here yet');
    // The link goes down to the highest version this browser holds.
    const below = held.map(([v]) => v).filter((v) => v <= tip.version);
    if (below.length === 0) refuse('no key held at or below the chain\'s head');
    // A record in format 2 links the copy below it by its whole wire, which
    // a state kept before format 2 may not hold yet.
    const tipWire = tip.wire ?? refuse('import this circle\'s records first, then rotate');
    [version, prevVersion, prevChain, linkTo] = [tip.version + 1, tip.version, tipWire, Math.max(...below)];
  }
  const older = held.find(([v]) => v === linkTo)?.[1] ?? refuse('the key to link down to is not held');
  // The circle's secret: for a transition, from the key it links down to, the
  // circle's anchor; else the one this browser derived.
  const s = kind === 'transition' ? circleSecret(older) : secret() ?? refuse('import this circle\'s records first');
  const view: View = {
    circle,
    secret: s,
    v0: chain.anchor?.v0 ?? version,
    facts: chain.facts,
    overlay: tip?.overlay ?? new Map(),
    roleOverlay: tip?.roles ?? new Map(),
    members,
  };
  const previous: Previous | undefined = tip ? previousOf(tip) : undefined;

  // The entries.
  const entries: RecordEntry[] = [];
  const wrapTo: BuiltRecord['wrapTo'] = [];
  for (const plan of planned) {
    const uid = toBytes('a planned member', plan.userId);
    const code = codeOf(view, uid);
    const row = members.find((m) => ctEqual(m.uid, uid));
    let commitment: Uint8Array;
    if (plan.state === 'included') {
      let sharing: Uint8Array;
      let signing: Uint8Array;
      if (ctEqual(uid, sender)) {
        [sharing, signing] = [material.ownSharing, material.ownSigning];
      } else {
        const member = row?.confirmed ? row : refuse('an included member must be one this device confirms');
        [sharing, signing] = [member.sharing, member.signing];
      }
      wrapTo.push({ userId: plan.userId, sharing, signing });
      commitment = keyCommitment(s, code, sharing, signing);
    } else if (!previous) {
      // A transition: pending with the keys this browser has for them. A
      // member with no keys yet is left out of the plan; they come in
      // later, by an admission or an invitation.
      const member = row ?? refuse('a pending member must be on the list');
      if (member.keyless) refuse('a member with no published keys can\'t be named in a transition: leave them out');
      commitment = keyCommitment(s, code, member.sharing, member.signing);
    } else {
      commitment = namedCommitment(chain.facts, previous, hex(code)) ?? refuse('the chain never named this member');
    }
    const role = plan.role ?? carriedRole(view, hex(code));
    // In a transition, the role written here (after any default) is the one
    // the list shows.
    if (!previous) {
      const listed = row?.listed ? row : refuse('a transition names only members on the list');
      if (listed.listedRole !== role) refuse('a transition records each member\'s role as the list shows it');
    }
    entries.push({ code, state: plan.state, role, commitment });
  }
  // The members the record before included or carried pending whom the plan
  // doesn't name. The app holds no user id for a member who left unseen, so
  // the builder fills them in from the codes, and only with a complete roster
  // (else the record's rules refuse it): "departed" with their last
  // commitment, or "pending" for an owner or admin when this account is a
  // plain member here. A code that is this account's or a listed member's is
  // the plan's omission: refused, never written as a departure. Roles carry
  // over; a filled code is never "removed" (that stays the app's own eject,
  // by user id).
  if (previous && rosterComplete) {
    const namedHere = new Set(entries.map((e) => hex(e.code)));
    const listed = new Set([...listedUids, sender].map((uid) => hex(codeOf(view, uid))));
    const signerRole = roleOf(view, sender);
    const plainSigner = signerRole !== 'owner' && signerRole !== 'admin';
    for (const code of namedBefore(chain.facts, previous).filter((c) => !namedHere.has(c))) {
      if (listed.has(code)) refuse('a listed member is missing from the plan: name everyone on the list');
      const commitment = namedCommitment(chain.facts, previous, code) ?? refuse('the chain never named this member');
      const role = carriedRole(view, code);
      const state: EntryState = plainSigner && (role === 'owner' || role === 'admin') ? 'pending' : 'departed';
      entries.push({ code: unhex(code), state, role, commitment });
    }
  }
  entries.sort((a, b) => compare(a.code, b.code));
  if (entries.filter((e) => e.state === 'included').length > MAX_INCLUDED || entries.filter((e) => e.state === 'pending').length > MAX_PENDING) {
    refuse('at most 100 members included and 100 pending');
  }
  // Every record this browser writes is in format 2.
  const body: RecordBody = {
    format: 2,
    kind,
    circleId: circle,
    version,
    prevVersion,
    prevChain,
    linkTo,
    signerCode: codeOf(view, sender),
    issuedAt: BigInt(now),
    entries,
  };
  let bytes: Uint8Array;
  try {
    bytes = encodeBody(body);
  } catch (e) {
    return refuse(`the plan breaks the record's form: ${errorLine(e)}`);
  }
  // The record must pass every check another device will run.
  if (previous) {
    const anchor = chain.anchor?.anchor ?? 1;
    const broken = checkAgainstPrevious(body, chain.facts, view.overlay, previous, anchor);
    if (broken) refuse(`the plan breaks a record rule (${broken})`);
    const listedRole = members.find((m) => ctEqual(m.uid, sender))?.listedRole;
    const lacking = checkAuthority(view, body, listedRole);
    if (lacking) refuse(`the plan needs a right this device lacks (${lacking})`);
    const r2 = checkIncluded(view, body, now);
    if (r2.unmatched > 0 || r2.notAllowed.length > 0) refuse(`the plan includes members not eligible here: ${r2.notAllowed.join(', ')}`);
  }

  // The record: its key tag with the new key, a transition's anchor tag with
  // the anchor key, and the account's signature over both.
  const digest = recordDigest(bytes);
  const tag = material.keyTag(digest);
  const anchor = kind === 'transition' ? anchorTag(older, digest) : undefined;
  const signature = material.sign(signedDigest(bytes, tag, anchor));
  const signatureMldsa = material.signMldsa?.(signedDigest(bytes, tag, anchor));
  const wireBytes = new Uint8Array(bytes.length + tag.length + (anchor?.length ?? 0));
  wireBytes.set(bytes, 0);
  wireBytes.set(tag, bytes.length);
  if (anchor) wireBytes.set(anchor, bytes.length + tag.length);
  return {
    kind, version, linkTo, wire: selfChecked(wireBytes, signature, material), signature, wrapTo,
    ...(signatureMldsa ? { signatureMldsa } : {}),
  };
}

/**
 * Every record this browser builds is checked before it goes: its signature
 * under this account's own signing key, and its key tag under the new key. A
 * record whose signature fails freezes its version on every device, so one
 * that fails here is never sent.
 */
function selfChecked(wireBytes: Uint8Array, signature: Uint8Array, material: RecordMaterial): WireRecord {
  const wire = parseWire(wireBytes);
  if (!recordSignatureVerifies(wire, signature, material.ownSigning)) refuse('the record\'s signature doesn\'t verify under this account\'s own signing key');
  if (!ctEqual(material.keyTag(wire.digest), wire.keyTag)) refuse('the record\'s key tag doesn\'t verify under the new key');
  return wire;
}

/**
 * A new circle's genesis (the SDK's prepare_recorded_circle_creation_at):
 * version 1, no previous record and no link, one entry, this account,
 * included, as the owner and the signer, its commitment over its own keys
 * under S from the new key, and the key tag of that key. The id is the one
 * the server reserved: a fresh version-4 UUID, never the nil UUID (every
 * client's personal-slot sentinel), as the SDK requires; whether this
 * browser knows it is the caller's check.
 */
export function buildGenesis(req: { circleId: string; sender: string; material: RecordMaterial; now: number }): BuiltRecord {
  const { material, now } = req;
  let circle: Uint8Array;
  let sender: Uint8Array;
  try {
    circle = uuidToBytes(req.circleId);
    sender = uuidToBytes(req.sender);
  } catch {
    return refuse('a genesis needs the reserved circle id and this account\'s id');
  }
  // RFC 4122 version 4: the version nibble 4, the variant bits 10.
  if (circle[6] >> 4 !== 4 || (circle[8] & 0xc0) !== 0x80) refuse('the reserved circle id must be a fresh version-4 UUID');
  if (!Number.isInteger(now) || now <= 0) refuse('the clock is before 1970');
  if (!material.newKeySecret) return refuse('a genesis needs the new key\'s secret');
  const S = material.newKeySecret();
  const code = memberCode(S, sender);
  const body: RecordBody = {
    format: 2,
    kind: 'genesis',
    circleId: circle,
    version: 1,
    prevVersion: 0,
    prevChain: new Uint8Array(32),
    linkTo: 0,
    signerCode: code,
    issuedAt: BigInt(now),
    entries: [{ code, state: 'included', role: 'owner', commitment: keyCommitment(S, code, material.ownSharing, material.ownSigning) }],
  };
  const bytes = encodeBody(body);
  const digest = recordDigest(bytes);
  const tag = material.keyTag(digest);
  const signature = material.sign(signedDigest(bytes, tag));
  const signatureMldsa = material.signMldsa?.(signedDigest(bytes, tag));
  const wireBytes = new Uint8Array(bytes.length + tag.length);
  wireBytes.set(bytes, 0);
  wireBytes.set(tag, bytes.length);
  return {
    kind: 'genesis',
    version: 1,
    linkTo: 0,
    wire: selfChecked(wireBytes, signature, material),
    signature,
    ...(signatureMldsa ? { signatureMldsa } : {}),
    wrapTo: [{ userId: req.sender, sharing: material.ownSharing, signing: material.ownSigning }],
  };
}

function compare(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
