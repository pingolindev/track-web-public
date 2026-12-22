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
 * Who this browser confirms as a member of a circle, and what follows from
 * it.
 *
 * The server alone decides who is listed. A listed member is shown, pinned and
 * handed the key only when this browser confirms them, starting from anchors
 * it already trusts and following signed statements from there:
 *
 * Anchors
 *   - me;
 *   - members in this browser's approval set (lib/deliveryApprovals), whose
 *     keys still match what this browser pinned for them;
 *   - the signer of my own statement: it must name me and my keys (kind 1/3,
 *     or a previous identity whose private key this browser holds) or my email
 *     (kind 2), and verify under the signer's key;
 *   - members matching a carried-over identity pin that is backed by an
 *     approval in another circle.
 * Fixpoint: a statement confirms its subject when its signer is already
 * confirmed (and not receive-only) and its signature verifies under that
 * signer's key. Kinds 1/3 must bind exactly the keys the member lists and this
 * browser pinned (else a subject conflict: not confirmed, pin kept, the "Is
 * this really…?" question instead); kind 2 confirms receive-only.
 *
 * Invalid (hidden everywhere): malformed, another circle, about someone else,
 * a kind-2 invitation reused on another row, a statement id retired by a
 * removal, older than the member's removal, a bad signature under a confirmed
 * signer's key. Unconfirmable: nobody confirmed signed it. Statement-less: no
 * statement at all (joined before signed invitations).
 *
 * Everything here is pure: the store supplies pins, verification and the
 * approval set, and applies the result (pins, questions, deliveries).
 */

import { normalizeInvitationEmail, parseStatementHex, type MembershipStatement } from './membershipStatement';
import { forgetInvitee, noteConfirmingStatements, recordApproval, type CircleTrust } from './deliveryApprovals';

export interface MemberKeys {
  sharingKeyHex: string;
  signingKeyHex: string;
}

export interface StatementOnRow {
  statementHex: string;
  signatureHex: string;
  /** The signature's ML-DSA half (hex), as the roster serves it, when its signer made one. */
  signatureMldsaHex?: string;
}

/** A member's stored wrap, as the roster serves it (for the backfill's evidence). */
export interface StoredWrap {
  nonceHex: string;
  ciphertextHex: string;
  ephemeralPublicKeyHex: string;
  signatureHex?: string;
  signerUserId?: string;
  version: number;
}

export type Role = 'owner' | 'admin' | 'member';

export interface RosterEntry {
  userId: string;
  role: Role;
  /** The keys the server lists for them now (both, or none). */
  keys?: MemberKeys;
  /** Version of the wrap the server stores for them; undefined = they hold none. */
  wrapVersion?: number;
  wrap?: StoredWrap;
  accessRequested?: boolean;
  invitation?: StatementOnRow;
  vouches?: StatementOnRow[];
}

export interface ConfirmationInput {
  circleId: string;
  me: string;
  myKeys: MemberKeys | null;
  /** This account's email, as the account knows it (normalized here). */
  myEmail: string | null;
  /**
   * Sharing public keys of earlier identities whose private keys this browser
   * holds (restored with the recovery key): what a statement about me is
   * matched on.
   */
  myPreviousSharingKeys: string[];
  /**
   * Signing public keys of those identities, restored with them. A statement
   * I signed before a password reset verifies under one: it confirms, and
   * never makes anyone this browser's choice.
   */
  myPreviousSigningKeys?: string[];
  /** The complete roster. */
  roster: RosterEntry[];
  /** The approval set, with departed members already retired (`retireDeparted`). */
  trust: CircleTrust;
  /** What this browser pinned for a user: the circle pin, else the identity pin. */
  pinOf: (userId: string) => MemberKeys | null;
  /** An identity pin equal to `listed`, backed by an approval in another circle. */
  identityAnchor: (userId: string, listed: MemberKeys) => boolean;
  /** Ed25519 verification of a statement signature. */
  /** With the served ML-DSA half, checked under the signer's pinned ML-DSA key when one is known. */
  verify: (statementHex: string, signatureHex: string, signerSigningKeyHex: string, signatureMldsaHex?: string) => boolean;
}

export type Verdict =
  | { status: 'me' }
  | {
      status: 'confirmed';
      receiveOnly: boolean;
      via: 'approval' | 'anchor' | 'statement';
      /** The keys to wrap to (absent when the member published none). */
      keys?: MemberKeys;
      /** Some statement confirms them here too, which other browsers can follow. */
      statementBacked: boolean;
    }
  | { status: 'conflict'; why: 'pin' | 'subject' }
  | { status: 'unconfirmable'; why: 'signer-unconfirmed' | 'signer-left' | 'signer-receive-only'; kinds: number[] }
  | { status: 'invalid'; why: string }
  | { status: 'statement-less' };

export interface ConfirmationResult {
  verdicts: Map<string, Verdict>;
  /** Statements that verified for each member (their signer confirmed here). */
  verified: Map<string, MembershipStatement[]>;
  /** Somebody besides me can sign here. False: no anchor. */
  anchored: boolean;
  /** My own membership is receive-only (kind 2, or bound to a previous identity). */
  selfReceiveOnly: boolean;
  /** The statement ids each listed member carries (tombstone bookkeeping). */
  seen: Record<string, string[]>;
  /** Signing keys of every member who may sign here (me included). */
  signers: Map<string, MemberKeys>;
  /** My own statements that verified only under an identity from before a reset. */
  byPreviousOwnKey: Set<string>;
}

const lc = (s: string): string => s.trim().toLowerCase();

export function keysEqual(a: MemberKeys | null | undefined, b: MemberKeys | null | undefined): boolean {
  return !!a && !!b
    && lc(a.sharingKeyHex) === lc(b.sharingKeyHex)
    && lc(a.signingKeyHex) === lc(b.signingKeyHex);
}

interface Item {
  hex: string;
  sig: string;
  /** The served ML-DSA half of `sig`. */
  mldsa?: string;
  parsed: MembershipStatement | null;
  /** Why it can never confirm this row. */
  invalid?: string;
  /** Its signer was confirmed and it was evaluated. */
  checked?: boolean;
}

/** Bound keys of a kind-1/3 statement. */
const boundKeys = (s: MembershipStatement): MemberKeys | null =>
  s.subjectSharingKeyHex && s.subjectSigningKeyHex
    ? { sharingKeyHex: s.subjectSharingKeyHex, signingKeyHex: s.subjectSigningKeyHex }
    : null;

/**
 * Retire everyone missing from a complete roster: tombstone them with the
 * statement ids they carried and this browser's key version now, retire
 * those ids for good, and drop their approval (retire first, then
 * confirm). Returns who was retired.
 *
 * A pending invitee is never here: this browser's invitations live in
 * `invitees`, which no pass retires, and a user the pin seed found is
 * approved only once a complete roster lists them.
 */
export function retireDeparted(trust: CircleTrust, rosterUserIds: string[], version: number, me: string, now = Date.now()): string[] {
  const listed = new Set(rosterUserIds.map(lc));
  if (listed.size === 0) return [];
  const departed = new Set<string>();
  for (const uid of [...Object.keys(trust.approvals), ...Object.keys(trust.seenStatementIds)]) {
    if (!listed.has(uid) && uid !== lc(me)) departed.add(uid);
  }
  for (const uid of departed) {
    const ids = trust.seenStatementIds[uid] ?? [];
    const prev = trust.tombstones[uid];
    trust.tombstones[uid] = {
      statementIds: Array.from(new Set([...(prev?.statementIds ?? []), ...ids])),
      version: Math.max(prev?.version ?? 0, version),
      at: now,
    };
    for (const id of ids) if (!trust.deadStatementIds.includes(id)) trust.deadStatementIds.push(id);
    delete trust.approvals[uid];
    delete trust.seenStatementIds[uid];
  }
  return Array.from(departed);
}

export function confirmMembers(input: ConfirmationInput): ConfirmationResult {
  const me = lc(input.me);
  const circleId = lc(input.circleId);
  const rows = new Map(input.roster.map((r) => [lc(r.userId), r]));
  const verdicts = new Map<string, Verdict>();
  const verified = new Map<string, MembershipStatement[]>();
  const seen: Record<string, string[]> = {};
  const signers = new Map<string, MemberKeys>();
  const byPreviousOwnKey = new Set<string>();
  const dead = new Set(input.trust.deadStatementIds.map(lc));
  const tombstoneOf = (uid: string) => input.trust.tombstones[uid];
  const addVerified = (uid: string, s: MembershipStatement) => {
    const list = verified.get(uid) ?? [];
    if (!list.some((x) => x.statementId === s.statementId)) list.push(s);
    verified.set(uid, list);
  };

  // Parse every statement once, and settle what does not depend on a signer.
  const items = new Map<string, Item[]>();
  const kind2Rows = new Map<string, Set<string>>();
  for (const r of input.roster) {
    const uid = lc(r.userId);
    const list = [r.invitation, ...(r.vouches ?? [])].filter((s): s is StatementOnRow => !!s);
    // A statement whose signer is its subject (an owner's or admin's own
    // admission of its new keys) changes no verdict here at all: it never
    // confirms, conflicts or un-confirms. Only the records' eligibility rule
    // reads it (lib/refreshRules).
    const its: Item[] = list
      .map((s) => ({ hex: s.statementHex, sig: s.signatureHex, mldsa: s.signatureMldsaHex, parsed: parseStatementHex(s.statementHex) }))
      .filter((i) => !i.parsed || lc(i.parsed.signerUserId) !== uid);
    items.set(uid, its);
    seen[uid] = its.flatMap((i) => (i.parsed ? [lc(i.parsed.statementId)] : []));
    for (const i of its) {
      if (i.parsed?.kind !== 2) continue;
      const id = lc(i.parsed.statementId);
      const on = kind2Rows.get(id) ?? new Set<string>();
      on.add(uid);
      kind2Rows.set(id, on);
    }
  }
  for (const [uid, its] of items) {
    for (const i of its) {
      const s = i.parsed;
      if (!s) i.invalid = 'malformed';
      else if (lc(s.circleId) !== circleId) i.invalid = 'another circle';
      else if (s.kind !== 2 && lc(s.subjectUserId ?? '') !== uid) i.invalid = 'about someone else';
      else if (s.kind === 2 && (kind2Rows.get(lc(s.statementId))?.size ?? 0) > 1) i.invalid = 'invitation used twice';
      else if (dead.has(lc(s.statementId))) i.invalid = 'from before a removal';
    }
  }

  // --- me ------------------------------------------------------------------
  verdicts.set(me, { status: 'me' });
  if (input.myKeys) signers.set(me, input.myKeys);
  const myEmail = input.myEmail ? normalizeInvitationEmail(input.myEmail) : null;
  const myItems = items.get(me) ?? [];
  // One this account signed about itself (its own admission of its new keys)
  // never gets here (dropped with the items), so it never lifts receive-only:
  // the eligibility rule does, for a circle with records (stores/circles
  // confirmRoster).
  const bindsMyCurrentKeys = (s: MembershipStatement) =>
    s.kind !== 2 && lc(s.subjectUserId ?? '') === me && keysEqual(boundKeys(s), input.myKeys);
  const bindsMyPreviousKeys = (s: MembershipStatement) =>
    s.kind !== 2 && lc(s.subjectUserId ?? '') === me
    && input.myPreviousSharingKeys.some((k) => lc(k) === lc(s.subjectSharingKeyHex ?? ''));
  const namesMyEmail = (s: MembershipStatement) => s.kind === 2 && !!myEmail && s.subjectEmail === myEmail;
  const myOwn = myItems.filter((i) => !i.invalid && i.parsed).map((i) => i.parsed!);
  const selfReceiveOnly = myOwn.length > 0
    && !myOwn.some(bindsMyCurrentKeys)
    && myOwn.some((s) => bindsMyPreviousKeys(s) || namesMyEmail(s));

  // --- anchors: the approval set ---------------------------------------------
  for (const [uid, a] of Object.entries(input.trust.approvals)) {
    const r = rows.get(uid);
    if (!r || uid === me) continue;
    if (a.receiveOnly) {
      const recorded = a.sharingKeyHex && a.signingKeyHex
        ? { sharingKeyHex: a.sharingKeyHex, signingKeyHex: a.signingKeyHex }
        : null;
      if (r.keys && recorded && !keysEqual(r.keys, recorded)) {
        verdicts.set(uid, { status: 'conflict', why: 'pin' });
      } else {
        verdicts.set(uid, { status: 'confirmed', receiveOnly: true, via: 'approval', keys: recorded ?? r.keys, statementBacked: false });
      }
      continue;
    }
    const pin = input.pinOf(uid);
    if (pin && r.keys && !keysEqual(pin, r.keys)) {
      verdicts.set(uid, { status: 'conflict', why: 'pin' });
      continue;
    }
    const keys = r.keys ?? pin ?? undefined;
    verdicts.set(uid, { status: 'confirmed', receiveOnly: false, via: 'approval', keys, statementBacked: false });
    if (keys) signers.set(uid, keys);
  }

  // --- anchors: the signer of my own statement --------------------------------
  for (const i of myItems) {
    const s = i.parsed;
    if (i.invalid || !s) continue;
    if (!(bindsMyCurrentKeys(s) || bindsMyPreviousKeys(s) || namesMyEmail(s))) continue;
    const signer = lc(s.signerUserId);
    if (signer === me) continue;
    const sr = rows.get(signer);
    if (!sr || tombstoneOf(signer)) continue; // a departed signer anchors nobody
    const already = verdicts.get(signer);
    if (already) {
      if (already.status === 'confirmed' && !already.receiveOnly && signers.has(signer)
        && input.verify(i.hex, i.sig, signers.get(signer)!.signingKeyHex, i.mldsa)) addVerified(me, s);
      continue;
    }
    const pin = input.pinOf(signer);
    if (pin && sr.keys && !keysEqual(pin, sr.keys)) {
      verdicts.set(signer, { status: 'conflict', why: 'pin' });
      continue;
    }
    const keys = pin ?? sr.keys;
    if (!keys) continue;
    if (!input.verify(i.hex, i.sig, keys.signingKeyHex, i.mldsa)) {
      i.invalid = 'signature';
      continue;
    }
    verdicts.set(signer, { status: 'confirmed', receiveOnly: false, via: 'anchor', keys, statementBacked: false });
    signers.set(signer, keys);
    addVerified(me, s);
  }

  // --- anchors: carried-over identity pins ------------------------------------
  for (const r of input.roster) {
    const uid = lc(r.userId);
    if (verdicts.has(uid) || !r.keys || tombstoneOf(uid)) continue;
    if (!input.identityAnchor(uid, r.keys)) continue;
    verdicts.set(uid, { status: 'confirmed', receiveOnly: false, via: 'anchor', keys: r.keys, statementBacked: false });
    signers.set(uid, r.keys);
  }

  // --- the fixpoint -------------------------------------------------------------
  // What one statement says about its row once its signer is confirmed.
  type Outcome = 'full' | 'receive-only' | 'conflict-subject' | 'conflict-pin' | 'no-keys' | null;
  const evaluate = (uid: string, r: RosterEntry, i: Item): Outcome => {
    const s = i.parsed!;
    const signer = lc(s.signerUserId);
    const signerKeys = signers.get(signer);
    if (!signerKeys || signer === uid) return null;
    i.checked = true;
    let verifies = input.verify(i.hex, i.sig, signerKeys.signingKeyHex, i.mldsa);
    if (!verifies && signer === me) {
      // Mine, from before a password reset: under the signing key of the
      // identity I made it with, restored with that identity.
      verifies = (input.myPreviousSigningKeys ?? []).some((k) => input.verify(i.hex, i.sig, k));
      if (verifies) byPreviousOwnKey.add(lc(s.statementId));
    }
    if (!verifies) {
      i.invalid = 'signature';
      return null;
    }
    const tomb = tombstoneOf(uid);
    if (tomb && s.atVersion < tomb.version) {
      i.invalid = 'older than their removal';
      return null;
    }
    const pin = input.pinOf(uid);
    if (s.kind === 2) {
      if (!r.keys) return 'no-keys';
      return pin && !keysEqual(pin, r.keys) ? 'conflict-pin' : 'receive-only';
    }
    const bound = boundKeys(s);
    if ((pin && !keysEqual(pin, bound)) || !r.keys || !keysEqual(r.keys, bound)) return 'conflict-subject';
    return 'full';
  };

  const candidates = new Map<string, { receiveOnly?: boolean; conflict?: 'pin' | 'subject' }>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const r of input.roster) {
      const uid = lc(r.userId);
      if (verdicts.has(uid)) continue;
      const cand = candidates.get(uid) ?? {};
      for (const i of items.get(uid) ?? []) {
        if (i.invalid || i.checked || !i.parsed) continue;
        const outcome = evaluate(uid, r, i);
        if (outcome === null || outcome === 'no-keys') continue;
        addVerified(uid, i.parsed);
        if (outcome === 'full') {
          const keys = boundKeys(i.parsed)!;
          verdicts.set(uid, { status: 'confirmed', receiveOnly: false, via: 'statement', keys, statementBacked: true });
          signers.set(uid, keys);
          changed = true;
          break;
        }
        if (outcome === 'receive-only') cand.receiveOnly = true;
        else cand.conflict = outcome === 'conflict-pin' ? 'pin' : 'subject';
      }
      if (!verdicts.has(uid)) candidates.set(uid, cand);
    }
  }

  // --- what is left -------------------------------------------------------------
  for (const r of input.roster) {
    const uid = lc(r.userId);
    if (verdicts.has(uid)) continue;
    const cand = candidates.get(uid);
    if (cand?.receiveOnly) {
      verdicts.set(uid, { status: 'confirmed', receiveOnly: true, via: 'statement', keys: r.keys, statementBacked: true });
      continue;
    }
    if (cand?.conflict) {
      verdicts.set(uid, { status: 'conflict', why: cand.conflict });
      continue;
    }
    const its = items.get(uid) ?? [];
    if (its.length === 0) {
      verdicts.set(uid, { status: 'statement-less' });
      continue;
    }
    const open = its.filter((i) => !i.invalid && !i.checked && i.parsed);
    if (open.length === 0) {
      verdicts.set(uid, { status: 'invalid', why: its.find((i) => i.invalid)?.invalid ?? 'invalid' });
      continue;
    }
    const why = open.some((i) => {
      const v = verdicts.get(lc(i.parsed!.signerUserId));
      return v?.status === 'confirmed' && v.receiveOnly;
    })
      ? 'signer-receive-only'
      : open.every((i) => !rows.has(lc(i.parsed!.signerUserId))) ? 'signer-left' : 'signer-unconfirmed';
    verdicts.set(uid, { status: 'unconfirmable', why, kinds: Array.from(new Set(open.map((i) => i.parsed!.kind))) });
  }

  // --- statement backing of members confirmed another way -----------------------
  // Whether some statement also confirms them here: what other browsers, which
  // lack this approval set, can follow. The backfill re-vouches the rest. A member
  // confirmed only through my statements from before a reset is looked at too: a
  // statement under a key in use is what may be recorded.
  for (const [uid, v] of verdicts) {
    if (v.status !== 'confirmed') continue;
    const onlyMinePreReset = v.via === 'statement'
      && (verified.get(uid) ?? []).every((st) => byPreviousOwnKey.has(lc(st.statementId)));
    if (v.via === 'statement' && !onlyMinePreReset) continue;
    const r = rows.get(uid)!;
    for (const i of items.get(uid) ?? []) {
      if (i.invalid || !i.parsed) continue;
      const s = i.parsed;
      const signerKeys = signers.get(lc(s.signerUserId));
      if (!signerKeys || lc(s.signerUserId) === uid) continue;
      if (!input.verify(i.hex, i.sig, signerKeys.signingKeyHex, i.mldsa)) continue;
      const tomb = tombstoneOf(uid);
      if (tomb && s.atVersion < tomb.version) continue;
      if (s.kind !== 2 && !(r.keys && keysEqual(r.keys, boundKeys(s)))) continue;
      addVerified(uid, s);
      if (s.kind !== 2 || v.receiveOnly) v.statementBacked = true;
    }
  }

  const anchored = Array.from(signers.keys()).some((uid) => uid !== me);
  return { verdicts, verified, anchored, selfReceiveOnly, seen, signers, byPreviousOwnKey };
}

/**
 * This browser's invitations against a complete roster, after the pass has
 * confirmed who is in. An invitee is chosen (an `own` approval, which delivery
 * accepts) only when they appear with the very statement this browser signed,
 * verified here, before it expired (+5 min of clock skew); an address
 * invitation (kind 2) chooses whoever it confirmed, receive-only with the keys
 * it confirmed. Their record goes then: they are a member now.
 *
 * The record also goes, choosing nobody, when its account appears with any
 * other statement (their own statement decides), and at expiry. Listed with
 * our statement but not verified in this pass (this browser's own key not
 * loaded yet), it waits for the next pass. Returns who was chosen.
 */
export function settleInvitees(trust: CircleTrust, roster: RosterEntry[], result: ConfirmationResult, nowMs: number): string[] {
  const rowOf = new Map(roster.map((r) => [lc(r.userId), r]));
  const invitationOf = (r: RosterEntry | undefined): string | null => {
    const s = r?.invitation ? parseStatementHex(r.invitation.statementHex) : null;
    return s ? lc(s.statementId) : null;
  };
  // Only under the key in use: a statement of mine from before a reset confirms
  // its subject, and chooses nobody.
  const verifiedWith = (uid: string, id: string) =>
    !result.byPreviousOwnKey.has(id) && (result.verified.get(uid) ?? []).some((s) => lc(s.statementId) === id);
  const chosen: string[] = [];
  for (const [id, rec] of Object.entries(trust.invitees)) {
    const live = nowMs <= rec.expiresAt + INVITATION_EXPIRY_GRACE_SECS * 1000;
    const holder = rec.userId
      ? (rowOf.has(rec.userId) ? rec.userId : null)
      : Array.from(rowOf.keys()).find((uid) => invitationOf(rowOf.get(uid)) === id) ?? null;
    if (!holder) {
      if (!live) delete trust.invitees[id];
      continue;
    }
    const v = result.verdicts.get(holder);
    if (live && verifiedWith(holder, id) && v?.status === 'confirmed') {
      if (rec.userId) {
        recordApproval(trust, holder, { origin: 'own' }, nowMs);
      } else {
        recordApproval(trust, holder, {
          origin: 'own',
          receiveOnly: true,
          sharingKeyHex: v.keys?.sharingKeyHex,
          signingKeyHex: v.keys?.signingKeyHex,
        }, nowMs);
      }
      chosen.push(holder);
      delete trust.invitees[id];
      continue;
    }
    // Listed with our statement, not verified this time: the next pass decides.
    if (live && invitationOf(rowOf.get(holder)) === id) continue;
    delete trust.invitees[id];
  }
  return chosen;
}

/**
 * This account is no owner or admin of the circle (any more): the server has
 * withdrawn every invitation it had pending. Taken as withdrawals here (each
 * id dead, its record gone), but only for this browser's own pending
 * records, and never for a statement a listed member holds: a server that
 * says so falsely can at most keep someone out. Returns the withdrawn
 * statement ids.
 */
export function withdrawOwnPending(trust: CircleTrust, roster: RosterEntry[]): string[] {
  const listed = new Set(roster.map((r) => lc(r.userId)));
  const held = new Set<string>();
  for (const r of roster) {
    for (const s of [r.invitation, ...(r.vouches ?? [])]) {
      const id = s ? parseStatementHex(s.statementHex)?.statementId : null;
      if (id) held.add(lc(id));
    }
  }
  const out: string[] = [];
  for (const [id, rec] of Object.entries(trust.invitees)) {
    if (held.has(id) || (rec.userId && listed.has(rec.userId))) continue;
    forgetInvitee(trust, id);
    out.push(id);
  }
  return out;
}

/**
 * Store what a confirmation pass learned in the approval set: the statement ids
 * each member carries, and members confirmed by a statement (kept, so they stay
 * confirmed if their signer later leaves). Receive-only members keep the keys
 * they were confirmed with, which is what this browser wraps to.
 */
export function recordConfirmations(
  trust: CircleTrust,
  result: ConfirmationResult,
  me: string,
  /** This account's own signing key is loaded here (not the stand-in): what our statements verified under is ours. */
  ownKeyLoaded = false,
): void {
  for (const [uid, ids] of Object.entries(result.seen)) {
    if (uid !== lc(me)) trust.seenStatementIds[uid] = ids;
  }
  for (const [uid, v] of result.verdicts) {
    if (v.status !== 'confirmed' || v.via !== 'statement') continue;
    // Confirmed only through my own statements from before a password
    // reset: confirmed in each pass while that identity is restored here,
    // never recorded, because an approval would outlive it, and the
    // backfill would vouch for them under the key in use.
    const through = result.verified.get(uid) ?? [];
    if (through.length > 0 && through.every((st) => result.byPreviousOwnKey.has(lc(st.statementId)))) continue;
    if (v.receiveOnly) {
      recordApproval(trust, uid, {
        origin: 'statement',
        receiveOnly: true,
        sharingKeyHex: v.keys?.sharingKeyHex,
        signingKeyHex: v.keys?.signingKeyHex,
      });
    } else {
      recordApproval(trust, uid, { origin: 'statement' });
    }
  }
  // On every pass, which statements of ours confirm each member under the key
  // in use, onto their approval: after a reset on this kept profile, the record
  // of which statement of ours let them in. Never one that verified only under
  // a restored key, nor with only the stand-in key loaded (the key the list
  // shows for us is the server's word then).
  if (!ownKeyLoaded) return;
  for (const [uid, sts] of result.verified) {
    if (uid === lc(me)) continue;
    const ours = sts.filter((st) => lc(st.signerUserId) === lc(me) && !result.byPreviousOwnKey.has(lc(st.statementId)));
    if (ours.length > 0) noteConfirmingStatements(trust, uid, ours.map((st) => lc(st.statementId)));
  }
}

// =============================================================================
// Display
// =============================================================================

/** Shown to everyone: me, confirmed members, and a member whose keys changed (with the question). */
export function isShown(v: Verdict | undefined): boolean {
  return !!v && (v.status === 'me' || v.status === 'confirmed' || v.status === 'conflict');
}

/**
 * What an owner/admin is asked about a member it cannot confirm:
 * `unconfirmed-inviter` for one whose invitation or admission (kind 1/3)
 * nobody here can confirm. Nobody is asked about anyone else: not a member
 * with no statement at all (an invitation from an app before signed
 * invitations), not a kind-2-only member, not an invalid one.
 */
export function legacyQuestionFor(v: Verdict | undefined): 'unconfirmed-inviter' | null {
  if (!v) return null;
  if (v.status === 'unconfirmable' && v.kinds.some((k) => k !== 2)) return 'unconfirmed-inviter';
  return null;
}

/**
 * Members kept out without a question: invalid, statement-less, or
 * unconfirmable with only an email invitation.
 */
export function keptOutCount(result: ConfirmationResult): number {
  let n = 0;
  for (const v of result.verdicts.values()) {
    if (v.status === 'invalid' || v.status === 'statement-less') n++;
    else if (v.status === 'unconfirmable' && legacyQuestionFor(v) === null) n++;
  }
  return n;
}

// =============================================================================
// Delivery and refresh
// =============================================================================

export interface DeviceState {
  me: string;
  myRole: Role;
  /** The circle's current key version, as the server says. */
  circleVersion: number;
  /** The version of the key this browser can seal with; null when none. */
  activeVersion: number | null;
  nowSecs: number;
}

/** An expired invitation still opens the door for this long (clock skew). */
export const INVITATION_EXPIRY_GRACE_SECS = 5 * 60;

export const isOwnerOrAdmin = (role: Role | undefined): boolean => role === 'owner' || role === 'admin';

/**
 * May this browser deliver or refresh at all? Only while it holds the circle's
 * current key (a device that is behind neither signs nor delivers) and its own
 * membership is not receive-only.
 */
export function mayActForCircle(device: DeviceState, result: ConfirmationResult): boolean {
  return device.activeVersion !== null
    && device.activeVersion === device.circleVersion
    && !result.selfReceiveOnly;
}

export interface Delivery {
  userId: string;
  keys: MemberKeys;
  /** `chain`: a circle with refresh records counts them with these keys. */
  why: 'invitation' | 'admission' | 'own-choice' | 'creator' | 'chain';
}

/**
 * Who this browser hands the current key to, now:
 *  (a) a member with no key (or who asked for a fresh copy) confirmed by an
 *      invitation that has not expired;
 *  (b) a member with an admission made at this browser's version or later;
 *  (c) a member this user chose: "Let them in", "It's them", or their own
 *      invitation, if they appeared with it before it expired (`settleInvitees`);
 *  and the browser that created the circle (its own record, `createdHere`, while
 *  the server still lists it as owner) delivers to any confirmed member who is
 *  owed the key. The role the server reports never widens this by itself: anyone
 *  else owed it waits for a refresh, (b) or (c).
 */
export function planDeliveries(
  device: DeviceState,
  roster: RosterEntry[],
  result: ConfirmationResult,
  trust: CircleTrust,
): Delivery[] {
  if (!mayActForCircle(device, result)) return [];
  const me = lc(device.me);
  const out: Delivery[] = [];
  for (const r of roster) {
    const uid = lc(r.userId);
    if (uid === me) continue;
    const v = result.verdicts.get(uid);
    if (v?.status !== 'confirmed' || !v.keys) continue;
    const keyless = typeof r.wrapVersion !== 'number' || !!r.accessRequested;
    const owed = keyless || (r.wrapVersion as number) < device.circleVersion;
    if (!owed) continue;
    const statements = result.verified.get(uid) ?? [];
    let why: Delivery['why'] | null = null;
    if (keyless && statements.some((s) => s.kind !== 3 && device.nowSecs <= s.expiresAt + INVITATION_EXPIRY_GRACE_SECS)) {
      why = 'invitation';
    } else if (statements.some((s) => s.kind === 3 && s.atVersion >= (device.activeVersion as number))) {
      why = 'admission';
    } else if (trust.approvals[uid]?.origin === 'own') {
      why = 'own-choice';
    } else if (trust.createdHere && device.myRole === 'owner') {
      // Only an owner this browser knows of: it created the circle here. The
      // role alone is the server's word, and a server that calls a plain
      // member "admin" must not widen delivery to every confirmed member who
      // is owed. Anyone else owed comes back through the next refresh, an
      // admission (b) or a choice made here (c).
      why = 'creator';
    }
    if (why) out.push({ userId: r.userId, keys: v.keys, why });
  }
  return out;
}

/**
 * Who this browser hands the current key to on a circle with refresh records
 * (in place of `planDeliveries`' three cases and `createdHere`): a member this
 * browser confirms, who is owed the key (none held, a fresh copy asked for, or
 * an older version), and who is eligible for delivery, by the answer
 * `eligibility` gives for them (lib/refreshImport's refreshEligibility, with
 * `deliver`). Nobody else, whatever the server lists.
 */
export function planRecordedDeliveries(
  device: DeviceState,
  roster: RosterEntry[],
  result: ConfirmationResult,
  eligibility: Array<{ userId: string; eligible: boolean; basis?: 'countedByChain' | 'admission' | 'invitation' | 'personConfirmed' }>,
): Delivery[] {
  if (!mayActForCircle(device, result)) return [];
  const allowed = new Map(eligibility.filter((e) => e.eligible).map((e) => [lc(e.userId), e.basis]));
  const out: Delivery[] = [];
  for (const r of roster) {
    const uid = lc(r.userId);
    // Only a member confirmed here, with keys (this account's own verdict is `me`).
    const v = result.verdicts.get(uid);
    if (v?.status !== 'confirmed' || !v.keys) continue;
    const owed = typeof r.wrapVersion !== 'number' || !!r.accessRequested || r.wrapVersion < device.circleVersion;
    if (!owed || !allowed.has(uid)) continue;
    const basis = allowed.get(uid);
    const why: Delivery['why'] =
      basis === 'countedByChain' ? 'chain' : basis === 'admission' ? 'admission' : basis === 'invitation' ? 'invitation' : 'own-choice';
    out.push({ userId: r.userId, keys: v.keys, why });
  }
  return out;
}

export interface RefreshPlan {
  /** Members to wrap the new key for (me included), with the keys to wrap to. */
  wrap: { userId: string; keys: MemberKeys | null }[];
  /** Listed members left without the new key. */
  pending: string[];
  /** False: leave this refresh to an owner or admin. */
  mayRefresh: boolean;
}

/**
 * A refresh (rotation) wraps for me and every member this browser confirms;
 * everyone else (a key change not yet answered, anyone unconfirmed, anyone the
 * server lists for wrapping but not on the roster) is left pending. A plain
 * member refreshes only when nobody would be left pending; an owner/admin
 * always may. `explicit`: an owner/admin removing someone on purpose, which
 * goes ahead even from a receive-only device.
 */
export function planRefresh(
  device: DeviceState,
  roster: RosterEntry[],
  result: ConfirmationResult,
  wrapSet: string[],
  opts: { explicit?: boolean; exclude?: string } = {},
): RefreshPlan {
  const me = lc(device.me);
  const onRoster = new Set(roster.map((r) => lc(r.userId)));
  const plan: RefreshPlan = { wrap: [], pending: [], mayRefresh: false };
  for (const id of wrapSet) {
    const uid = lc(id);
    if (opts.exclude && uid === lc(opts.exclude)) continue;
    if (uid === me) {
      plan.wrap.push({ userId: id, keys: null });
      continue;
    }
    const v = result.verdicts.get(uid);
    if (onRoster.has(uid) && v?.status === 'confirmed' && v.keys) plan.wrap.push({ userId: id, keys: v.keys });
    else plan.pending.push(id);
  }
  const holdsCurrent = device.activeVersion !== null && device.activeVersion === device.circleVersion;
  const canAct = holdsCurrent && (!result.selfReceiveOnly || (!!opts.explicit && isOwnerOrAdmin(device.myRole)));
  plan.mayRefresh = canAct && (isOwnerOrAdmin(device.myRole) || plan.pending.length === 0);
  return plan;
}

// =============================================================================
// Backfill
// =============================================================================

/**
 * Members an owner/admin browser re-vouches with an admission, once each:
 * confirmed here only through the approval set, with nothing another browser
 * could follow. Never from a device that is behind or receive-only.
 *
 *  - A seed from before signed statements (an older build's approvals, or the
 *    one-time seed from the pins this browser held) is signed for on the seed's
 *    own evidence: the wraps from then are often unsigned, so the wrap check
 *    below could never pass for them.
 *  - A member confirmed once by a statement whose signer has since left or
 *    changed keys needs more: their current stored wrap must verify under the
 *    signing key of a member confirmed here, someone other than the member
 *    themselves (or this user).
 */
export function planBackfill(
  device: DeviceState,
  roster: RosterEntry[],
  result: ConfirmationResult,
  trust: CircleTrust,
  verifyWrap: (signerSigningKeyHex: string, wrap: StoredWrap, recipientUserId: string) => boolean,
): { userId: string; keys: MemberKeys }[] {
  if (!isOwnerOrAdmin(device.myRole) || !mayActForCircle(device, result)) return [];
  const me = lc(device.me);
  const done = new Set(trust.backfilled.map(lc));
  const out: { userId: string; keys: MemberKeys }[] = [];
  for (const r of roster) {
    const uid = lc(r.userId);
    if (uid === me || done.has(uid)) continue;
    const v = result.verdicts.get(uid);
    if (v?.status !== 'confirmed' || v.via !== 'approval' || v.receiveOnly || v.statementBacked || !v.keys) continue;
    const origin = trust.approvals[uid]?.origin;
    if (origin === 'pre-round-2') {
      out.push({ userId: r.userId, keys: v.keys });
      continue;
    }
    if (origin !== 'statement') continue;
    const wrap = r.wrap;
    if (!wrap || !wrap.signatureHex || !wrap.signerUserId) continue;
    // Evidence that someone confirmed here handed them the key. A wrap they
    // signed for themselves (their own re-signed slot) proves nothing about
    // that, so it does not count (the same rule as track-android).
    if (lc(wrap.signerUserId) === uid) continue;
    const signerKeys = result.signers.get(lc(wrap.signerUserId));
    if (!signerKeys) continue;
    if (!verifyWrap(signerKeys.signingKeyHex, wrap, r.userId)) continue;
    out.push({ userId: r.userId, keys: v.keys });
  }
  return out;
}
