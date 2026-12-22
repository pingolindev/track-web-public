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
 * A member the circle's chain doesn't count, whose only basis here is a
 * statement this account signed before its password reset, is left out of
 * every key change this account's device builds: the eligibility rule
 * (`eligibility`, lib/refreshRules) never counts a statement no key in use
 * verifies. These decide when this browser's person is asked "Let {name}
 * into {circle}?" about them, and when their "It's them" also admits a
 * key-changed member the chain doesn't count. Pure: the store supplies the
 * pass, the eligibility answer, the chain's roles and this browser's own
 * records, and never decides on its own: the person's yes is the only way
 * in.
 *
 * Each answers 'due' (ask, or admit), 'eligible' (they count already: an
 * admission from any device closed it), 'unknown' (eligibility can't be read
 * in this load: no import here, forked, an error) or 'no'.
 */

import { INVITATION_EXPIRY_GRACE_SECS, keysEqual, type MemberKeys, type Role, type RosterEntry, type Verdict } from './membershipConfirmation';
import { parseStatementHex, type MembershipStatement } from './membershipStatement';
import type { Approval } from './deliveryApprovals';
import type { ChainRole } from './refreshRecord';
import type { MemberEligibility } from './refreshRules';

export type LateJoinerAnswer = 'due' | 'eligible' | 'unknown' | 'no';

const lc = (s: string): string => s.trim().toLowerCase();
const ownerOrAdmin = (role: ChainRole | undefined): boolean => role === 'owner' || role === 'admin';

/** The keys a kind-1/3 statement binds (none for an address invitation). */
const boundKeys = (s: MembershipStatement): MemberKeys | null =>
  s.kind !== 2 && s.subjectSharingKeyHex && s.subjectSigningKeyHex
    ? { sharingKeyHex: s.subjectSharingKeyHex, signingKeyHex: s.subjectSigningKeyHex }
    : null;

/** The eligibility answer, read the same way by both rules. */
function stuckBy(e: MemberEligibility | undefined): LateJoinerAnswer | null {
  if (!e) return 'unknown';
  if (e.eligible) return 'eligible';
  if (e.invitationExpired || e.invitationSignerNotChainAdmin || e.emailInvitationWithoutSignedId || e.removedByOwnerOrAdmin) return 'no';
  return null;
}

/**
 * Ask this browser's person "Let {name} into {circle}?" about `entry`. All of:
 *  (a) this account is an owner or admin in the chain;
 *  (b) the member is listed (this pass's complete roster) and isn't this
 *      account;
 *  (c) they are not eligible, with none of `stuckBy`'s flags and not removed;
 *  (d) they are confirmed here only through this account's own statement from
 *      before its reset: (i) every statement that confirms them verified only
 *      under a restored key (`byPreviousOwnKey`), or (ii) on a kept profile,
 *      this browser's own approval of them names by id a statement of this
 *      account's their row carries, that this account's current key doesn't
 *      verify (a restored key may or may not);
 *  (e) that statement binds exactly the keys they are listed with;
 *  (f) recorded, imported in this load, not forked: `eligibility` is undefined
 *      otherwise.
 * A member counted only as pending is asked like any other.
 */
export function lateJoinerQuestion(input: {
  me: string;
  myChainRole: ChainRole | undefined;
  entry: RosterEntry;
  verdict: Verdict | undefined;
  /** The statements that verified for them in this pass. */
  verified: MembershipStatement[];
  /** This account's statements that verified only under a restored key in this pass. */
  byPreviousOwnKey: Set<string>;
  /** This browser's approval of them, if any. */
  approval: Approval | undefined;
  /** Their eligibility on this pass's list; undefined: not known in this load. */
  eligibility: MemberEligibility | undefined;
  /** Whether a statement verifies under this account's current signing key. */
  verifiesUnderMyCurrentKey: (statementHex: string, signatureHex: string, signatureMldsaHex?: string) => boolean;
}): LateJoinerAnswer {
  const uid = lc(input.entry.userId);
  const me = lc(input.me);
  const listed = input.entry.keys;
  if (uid === me || !listed) return 'no';
  const stuck = stuckBy(input.eligibility);
  if (stuck) return stuck;
  if (!ownerOrAdmin(input.myChainRole)) return 'no';
  const v = input.verdict;
  if (v?.status !== 'confirmed' || v.receiveOnly) return 'no';
  if (v.via === 'statement') {
    const through = input.verified;
    const onlyOursPreReset = through.length > 0
      && through.every((st) => lc(st.signerUserId) === me && input.byPreviousOwnKey.has(lc(st.statementId)));
    return onlyOursPreReset && through.some((st) => keysEqual(boundKeys(st), listed)) ? 'due' : 'no';
  }
  if (v.via === 'approval') {
    const a = input.approval;
    if (!a || a.receiveOnly || (a.origin !== 'statement' && a.origin !== 'own') || !a.statementIds?.length) return 'no';
    const named = new Set(a.statementIds.map(lc));
    for (const s of [input.entry.invitation, ...(input.entry.vouches ?? [])]) {
      if (!s) continue;
      const st = parseStatementHex(s.statementHex);
      if (!st || !named.has(lc(st.statementId))) continue;
      if (lc(st.signerUserId) !== me || lc(st.subjectUserId ?? '') !== uid) continue;
      if (input.verifiesUnderMyCurrentKey(s.statementHex, s.signatureHex, s.signatureMldsaHex)) continue;
      if (keysEqual(boundKeys(st), listed)) return 'due';
    }
  }
  return 'no';
}

/**
 * This browser's person said "It's them" about a member whose keys changed;
 * their new keys get an admission signed here (the existing let-in path) only
 * in the stuck state: this account an owner or admin in the chain, the member
 * not counted by it (a counted one gets the key through the eligibility rule
 * after the yes), not eligible with exactly the shown keys, with none of
 * `stuckBy`'s flags and not removed, the keys still the ones shown, and never
 * for a receive-only member (their way in stays the address question). Not
 * known → nothing.
 */
export function resetAdmission(input: {
  myChainRole: ChainRole | undefined;
  /** The member's role in the chain; undefined: not counted. */
  memberChainRole: ChainRole | undefined;
  /** The keys the member is listed with now. */
  listedKeys: MemberKeys | undefined;
  /** The keys the question showed (and the person confirmed). */
  shownKeys: MemberKeys;
  receiveOnly: boolean;
  /** Their eligibility on a list with the shown keys confirmed; undefined: not known in this load. */
  eligibility: MemberEligibility | undefined;
}): LateJoinerAnswer {
  if (input.receiveOnly) return 'no';
  const stuck = stuckBy(input.eligibility);
  if (stuck) return stuck;
  if (!ownerOrAdmin(input.myChainRole) || input.memberChainRole !== undefined) return 'no';
  return keysEqual(input.listedKeys, input.shownKeys) ? 'due' : 'no';
}

// =============================================================================
// The late joiner's one question, "Let {name} into {circle}?" (a port of
// track-ios LateJoiner.ask and track-android LateJoiners; one shared vector,
// __vectors__/late-joiner-vector.json, runs on all three). Asked about a member
// confirmed here whom the eligibility rule doesn't let have the key:
//  - their invitation ran out before anyone's phone handed the circle over,
//    whoever signed it (the first case);
//  - its signer isn't an owner or admin in the chain (the second, asked at once);
//  - it went to an email address, and no owner's or admin's statement signs their
//    user id (the third, asked at once: an email invitee otherwise waits for
//    good, as no delivery may rest on the address alone);
//  - none of those, and this account invited them before its own password reset,
//    for exactly the keys listed.
// "Let them in" signs a kind-3 admission, which makes them eligible.
// =============================================================================

/** Which of the cases above a question is. */
export type LateJoinerCase = 'ranOut' | 'inviterNotChainAdmin' | 'emailInvitation' | 'ownInvitationBeforeReset';

/**
 * One invitation: the same statement id, or the same signer inviting the same
 * person (the signed subject user id, or for kind 2 the signed address) within
 * 8 days either way. A retry signs the same invitation again with a new id;
 * the answer, "Not now" included, covers them all.
 */
export interface LateJoinerInvitation {
  statementId: string;
  signerUserId: string;
  person: string;
  issuedAt: number;
  /** This account signed it before its own password reset. */
  signedBeforeReset?: boolean;
  /** The keys it binds (kinds 1 and 3); none for an address invitation. */
  boundKeys?: MemberKeys;
}

/** The 7 days an invitation lives and a day of clock skew, in seconds. */
export const SAME_INVITATION_SECS = 691_200;

/** At most this many questions pending per circle whose signer isn't a chain owner or admin, both cases together. */
export const LATE_JOINER_CAP = 3;

export function sameInvitation(a: LateJoinerInvitation, b: LateJoinerInvitation): boolean {
  if (lc(a.statementId) === lc(b.statementId)) return true;
  return lc(a.signerUserId) === lc(b.signerUserId)
    && lc(a.person) === lc(b.person)
    && Math.abs(a.issuedAt - b.issuedAt) < SAME_INVITATION_SECS;
}

/** What the eligibility rule said about the member, each of its flags as it said. */
export interface LateJoinerStanding {
  eligible: boolean;
  invitationExpired: boolean;
  signerNotChainAdmin: boolean;
  emailInvitationWithoutSignedId: boolean;
  removedByOwnerOrAdmin: boolean;
}

export const standingOf = (e: MemberEligibility): LateJoinerStanding => ({
  eligible: e.eligible,
  invitationExpired: e.invitationExpired,
  signerNotChainAdmin: e.invitationSignerNotChainAdmin,
  emailInvitationWithoutSignedId: e.emailInvitationWithoutSignedId,
  removedByOwnerOrAdmin: e.removedByOwnerOrAdmin,
});

/** The question to ask, and what its answer is kept against. */
export interface LateJoinerAsk {
  kind: LateJoinerCase;
  invitation: LateJoinerInvitation;
  /** The inviter's name for "{inviter} invited them.", or null when that line isn't shown. */
  inviterLine: string | null;
  /** Counted in the shared cap: its signer isn't an owner or admin in the chain. */
  capped: boolean;
}

/**
 * Whether this account is asked about a member, and how; null: not asked
 * (not now, or never). Pure (track-ios `LateJoiner.ask`; the cases in
 * order: ran out, then the signer, then the address).
 * - `signerChainRole`: the invitation's signer's role in the chain.
 * - `signerName`: their name on this browser's member list, if listed (an
 *   inviter not on it isn't named).
 * - `answered`: invitations this browser already answered for this
 *   circle.
 * - `pending`: the invitations of questions pending in the circle about
 *   other members (an address invitation binds no user id, so a server
 *   could put one on several rows: one question per invitation).
 * - `pendingCapped`: questions pending in the circle that count in the
 *   cap (this member's own excluded).
 * - `listedKeys`: the member's keys as the list shows them now.
 */
export function lateJoinerAsk(input: {
  me: string;
  myChainRole: ChainRole | undefined;
  invitation: LateJoinerInvitation;
  standing: LateJoinerStanding;
  signerChainRole: ChainRole | undefined;
  signerName: string | null;
  answered: readonly LateJoinerInvitation[];
  pending?: readonly LateJoinerInvitation[];
  pendingCapped: number;
  listedKeys?: MemberKeys | null;
}): LateJoinerAsk | null {
  const { invitation, standing } = input;
  if (standing.eligible) return null;
  const signedHere = lc(invitation.signerUserId) === lc(input.me);
  let kind: LateJoinerCase;
  if (standing.invitationExpired) kind = 'ranOut';
  else if (standing.signerNotChainAdmin) kind = 'inviterNotChainAdmin';
  else if (standing.emailInvitationWithoutSignedId) kind = 'emailInvitation';
  else if (
    signedHere && invitation.signedBeforeReset === true && !standing.removedByOwnerOrAdmin
    && keysEqual(invitation.boundKeys, input.listedKeys)
  ) {
    // Only for exactly the keys it binds: if theirs changed since, "Is this
    // really {name}?" decides.
    kind = 'ownInvitationBeforeReset';
  } else {
    return null;
  }
  const signerIsChainAdmin = ownerOrAdmin(input.signerChainRole);
  // Who is asked: the account that signed it, if it's an owner or admin in the
  // chain; otherwise the chain's owner.
  if (!((signedHere && signerIsChainAdmin) || (!signerIsChainAdmin && input.myChainRole === 'owner'))) return null;
  // Never about someone an owner or admin ejected, when the signer isn't one.
  // An owner's or admin's own new invitation counts.
  if (!signerIsChainAdmin && standing.removedByOwnerOrAdmin) return null;
  // Once per invitation: answered here, or asked about another member and still pending.
  if ([...input.answered, ...(input.pending ?? [])].some((a) => sameInvitation(a, invitation))) return null;
  // The shared cap; a chain owner's or admin's own invitation has none.
  if (!signerIsChainAdmin && input.pendingCapped >= LATE_JOINER_CAP) return null;
  const inviterLine = kind === 'emailInvitation'
    ? (signedHere ? null : input.signerName)
    : kind === 'ownInvitationBeforeReset' ? null : (signerIsChainAdmin ? null : input.signerName);
  return { kind, invitation, inviterLine: inviterLine || null, capped: !signerIsChainAdmin };
}

/** A line of the question's body, in order. */
export type LateJoinerLine = { line: 'ranOut' } | { line: 'invitedBy'; inviter: string };

/**
 * The first case says the invitation ran out, and adds "{inviter} invited
 * them." when the inviter isn't an owner or admin in the chain; the second
 * case is that line alone; the third is that line when another account
 * invited them, and nothing when this account did; the fourth, nothing.
 */
export function lateJoinerLines(ask: LateJoinerAsk): LateJoinerLine[] {
  const invited: LateJoinerLine[] = ask.inviterLine ? [{ line: 'invitedBy', inviter: ask.inviterLine }] : [];
  return ask.kind === 'ranOut' ? [{ line: 'ranOut' }, ...invited] : invited;
}

/** One member a pass may ask about, as `lateJoinerQuestions` reads them. */
export interface LateJoinerCandidate {
  userId: string;
  invitation: LateJoinerInvitation;
  standing: LateJoinerStanding;
  signerChainRole: ChainRole | undefined;
  signerName: string | null;
  listedKeys?: MemberKeys | null;
}

/**
 * The questions a pass asks now (track-android `LateJoiners.questions`): each
 * member judged alone, then one question per invitation, the row already
 * `raised` keeping it; every chain owner's or admin's own; and of the capped,
 * at most LATE_JOINER_CAP, the ones already raised first, then the oldest by
 * `issuedAt`. The rest wait until one of them is answered.
 */
export function lateJoinerQuestions(input: {
  me: string;
  myChainRole: ChainRole | undefined;
  candidates: readonly LateJoinerCandidate[];
  answered: readonly LateJoinerInvitation[];
  /** Members whose question is raised here already. */
  raised: ReadonlySet<string>;
}): Array<{ userId: string; ask: LateJoinerAsk }> {
  const raised = new Set(Array.from(input.raised, lc));
  const wasRaised = (userId: string) => raised.has(lc(userId));
  const found: Array<{ userId: string; ask: LateJoinerAsk }> = [];
  for (const c of input.candidates) {
    const ask = lateJoinerAsk({
      me: input.me,
      myChainRole: input.myChainRole,
      invitation: c.invitation,
      standing: c.standing,
      signerChainRole: c.signerChainRole,
      signerName: c.signerName,
      answered: input.answered,
      pendingCapped: 0,
      listedKeys: c.listedKeys,
    });
    if (ask) found.push({ userId: c.userId, ask });
  }
  const kept: Array<{ userId: string; ask: LateJoinerAsk }> = [];
  for (const q of [...found].sort((a, b) => Number(!wasRaised(a.userId)) - Number(!wasRaised(b.userId)))) {
    if (!kept.some((k) => sameInvitation(k.ask.invitation, q.ask.invitation))) kept.push(q);
  }
  const own = kept.filter((q) => !q.ask.capped);
  const capped = kept
    .filter((q) => q.ask.capped)
    .sort((a, b) => Number(!wasRaised(a.userId)) - Number(!wasRaised(b.userId)) || a.ask.invitation.issuedAt - b.ask.invitation.issuedAt)
    .slice(0, LATE_JOINER_CAP);
  return [...own, ...capped];
}

/**
 * Of the questions raised here (each member with their invitation), the
 * invitations of those now closed: the member became eligible (an admission
 * from any device), or they left the list. Their invitations stay answered, so
 * a later row carrying one is never asked. A member still not eligible closes
 * nothing.
 */
export function lateJoinerClosed(
  raised: ReadonlyArray<readonly [string, LateJoinerInvitation]>,
  eligibility: ReadonlyArray<{ userId: string; eligible: boolean }>,
): LateJoinerInvitation[] {
  return raised
    .filter(([userId]) => eligibility.find((e) => lc(e.userId) === lc(userId))?.eligible !== false)
    .map(([, invitation]) => invitation);
}

/**
 * The invitation a member joined with (track-android
 * `LateJoiners.joinedWith`): the first of the statements that verified for
 * them here (under this account's own key or the signer's pinned one; any
 * other is the server's word and asks nothing) that invites someone to this
 * circle: an address invitation, or one to their account.
 */
export function joinedWith(verified: readonly MembershipStatement[], member: string, circleId: string): MembershipStatement | null {
  return verified.find((s) =>
    lc(s.circleId) === lc(circleId)
    && (s.kind === 2 || (s.kind === 1 && lc(s.subjectUserId ?? '') === lc(member)))
    && !!(s.subjectUserId ?? s.subjectEmail),
  ) ?? null;
}

/** A statement as the once-rule reads it. */
export function invitationOf(s: MembershipStatement, signedBeforeReset = false): LateJoinerInvitation {
  return {
    statementId: s.statementId,
    signerUserId: s.signerUserId,
    person: (s.subjectUserId ?? s.subjectEmail) as string,
    issuedAt: s.issuedAt,
    ...(signedBeforeReset ? { signedBeforeReset: true } : {}),
    ...(boundKeys(s) ? { boundKeys: boundKeys(s) as MemberKeys } : {}),
  };
}

/**
 * The joiner's own screen, in the first case (track-ios `ranOutForJoiner`):
 * this browser holds no key for a circle with records, and the invitation it
 * joined with ran out (its grace period included) before it got one. It then
 * says who has been asked to let it in, not "usually within a minute".
 */
export function ranOutForJoiner(input: { expiresAt: number; nowSecs: number; holdsKey: boolean; hasRecords: boolean }): boolean {
  return !input.holdsKey && input.hasRecords && input.expiresAt > 0 && input.expiresAt + INVITATION_EXPIRY_GRACE_SECS < input.nowSecs;
}

/**
 * Who the joiner's screen names (track-ios `askedName`): the inviter when this
 * browser's member list shows them as an owner or admin, else the circle's
 * owner, who is the one asked when the inviter isn't one in the chain (the
 * joiner can't read the chain; the list is the server's word, display only).
 * Null when the one asked has no name here: the line then names nobody (no
 * fallback noun reads right in every language).
 */
export function askedName(input: { inviterRole: Role | undefined; inviterName: string | null; ownerName: string | null }): string | null {
  return input.inviterRole === 'owner' || input.inviterRole === 'admin' ? input.inviterName : input.ownerName;
}
