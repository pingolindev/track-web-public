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

import { describe, it, expect } from 'vitest';
import { lateJoinerQuestion, resetAdmission } from './lateJoiner';
import { encodeStatement, INVITATION_LIFETIME_SECS, type MembershipStatement } from './membershipStatement';
import type { RosterEntry, Verdict } from './membershipConfirmation';
import type { Approval } from './deliveryApprovals';
import type { MemberEligibility } from './refreshRules';

/**
 * When this browser's person is asked "Let {name} into {circle}?" about a
 * member the chain can't count whose only basis here is this account's own
 * statement from before its reset, and when "It's them" also admits a
 * key-changed member the chain doesn't count. One passing input each; every
 * test changes one term.
 */

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CIRCLE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const B_KEYS = { sharingKeyHex: 'b1'.repeat(32), signingKeyHex: 'b2'.repeat(32) };
const B_OLD = { sharingKeyHex: 'b3'.repeat(32), signingKeyHex: 'b4'.repeat(32) };

const statement = (over: Partial<MembershipStatement> = {}): MembershipStatement => {
  const kind = over.kind ?? 1;
  const issuedAt = 1_790_000_000;
  return {
    kind,
    circleId: CIRCLE,
    statementId: '11111111-2222-4333-8444-555555555555',
    signerUserId: ME,
    issuedAt,
    expiresAt: kind === 3 ? 0 : issuedAt + INVITATION_LIFETIME_SECS,
    atVersion: 1,
    subjectUserId: B,
    subjectSharingKeyHex: B_KEYS.sharingKeyHex,
    subjectSigningKeyHex: B_KEYS.signingKeyHex,
    ...over,
  };
};
const onRow = (s: MembershipStatement) => ({
  statementHex: Array.from(encodeStatement(s), (x) => x.toString(16).padStart(2, '0')).join(''),
  signatureHex: 'ee'.repeat(64),
});
const notEligible = (over: Partial<MemberEligibility> = {}): MemberEligibility => ({
  userId: B,
  eligible: false,
  invitationExpired: false,
  invitationSignerNotChainAdmin: false,
  removedByOwnerOrAdmin: false,
  emailInvitationWithoutSignedId: false,
  ...over,
});

/** (d)(i): B confirmed only through my invitation from before my reset, every term holding. */
function caseI(over: Partial<Parameters<typeof lateJoinerQuestion>[0]> = {}): Parameters<typeof lateJoinerQuestion>[0] {
  const inv = statement();
  const entry: RosterEntry = { userId: B, role: 'member', keys: B_KEYS, invitation: onRow(inv) };
  const verdict: Verdict = { status: 'confirmed', receiveOnly: false, via: 'statement', keys: B_KEYS, statementBacked: true };
  return {
    me: ME,
    myChainRole: 'owner',
    entry,
    verdict,
    verified: [inv],
    byPreviousOwnKey: new Set([inv.statementId]),
    approval: undefined,
    eligibility: notEligible(),
    verifiesUnderMyCurrentKey: () => false,
    ...over,
  };
}

/** (d)(ii): a kept profile; B confirmed by my own approval, which names my invitation by id; no key in use verifies it. */
function caseII(over: Partial<Parameters<typeof lateJoinerQuestion>[0]> = {}): Parameters<typeof lateJoinerQuestion>[0] {
  const inv = statement();
  const approval: Approval = { origin: 'statement', at: 1, statementIds: [inv.statementId] };
  return caseI({
    verdict: { status: 'confirmed', receiveOnly: false, via: 'approval', keys: B_KEYS, statementBacked: false },
    verified: [],
    byPreviousOwnKey: new Set(),
    approval,
    ...over,
  });
}

describe('"Let them in?" about a late joiner whose only basis here is our own pre-reset statement', () => {
  it('asks when every statement that confirms them verified only under a restored key, binding the keys they are listed with', () => {
    expect(lateJoinerQuestion(caseI())).toBe('due');
  });

  it('asks when my own approval names my invitation they carry, which my current key doesn\'t verify', () => {
    expect(lateJoinerQuestion(caseII())).toBe('due');
  });

  it('asks about that invitation after a LATER restore too: the statement verifies under a restored key, still not under my current one', () => {
    // Confirmed through the approval, so the pass never looked at the statement (byPreviousOwnKey empty): (ii) decides.
    expect(lateJoinerQuestion(caseII({ byPreviousOwnKey: new Set() }))).toBe('due');
    expect(lateJoinerQuestion(caseII({ approval: { origin: 'own', at: 1, statementIds: ['11111111-2222-4333-8444-555555555555'] } }))).toBe('due');
  });

  it('never when they are eligible (an admission from any device closed it): "eligible"', () => {
    expect(lateJoinerQuestion(caseI({ eligibility: notEligible({ eligible: true }) }))).toBe('eligible');
    expect(lateJoinerQuestion(caseII({ eligibility: notEligible({ eligible: true }) }))).toBe('eligible');
  });

  it('ASKS for a member the chain counts only as pending: the chain\'s count of them is no term', () => {
    // The eligibility rule reads a pending-only member as not eligible (no inclusion of these
    // keys): the question stands.
    expect(lateJoinerQuestion(caseI())).toBe('due');
  });

  it('never for a statement my CURRENT key verifies, whether it confirms them or is the invitation they carry', () => {
    expect(lateJoinerQuestion(caseI({ byPreviousOwnKey: new Set() })), '(i): verified under the key in use').toBe('no');
    expect(lateJoinerQuestion(caseII({ verifiesUnderMyCurrentKey: () => true })), '(ii)').toBe('no');
  });

  it('never for another signer\'s statement, whether it confirms them or is the invitation they carry', () => {
    const theirs = statement({ signerUserId: OTHER });
    expect(lateJoinerQuestion(caseI({ verified: [theirs], byPreviousOwnKey: new Set([theirs.statementId]) }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ verified: [statement(), statement({ statementId: '22222222-2222-4333-8444-555555555555', signerUserId: OTHER })] })),
      '(i): another signer\'s statement confirms them too').toBe('no');
    expect(lateJoinerQuestion(caseII({ entry: { userId: B, role: 'member', keys: B_KEYS, invitation: onRow(theirs) } })), '(ii)').toBe('no');
  });

  it('never when an owner or admin removed them, nor with any of the three flags', () => {
    for (const flag of ['removedByOwnerOrAdmin', 'invitationExpired', 'invitationSignerNotChainAdmin', 'emailInvitationWithoutSignedId'] as const) {
      expect(lateJoinerQuestion(caseI({ eligibility: notEligible({ [flag]: true }) })), flag).toBe('no');
      expect(lateJoinerQuestion(caseII({ eligibility: notEligible({ [flag]: true }) })), flag).toBe('no');
    }
  });

  it('never when the statement binds other keys than they are listed with ("It\'s them" decides those)', () => {
    const old = statement({ subjectSharingKeyHex: B_OLD.sharingKeyHex, subjectSigningKeyHex: B_OLD.signingKeyHex });
    expect(lateJoinerQuestion(caseI({ verified: [old], byPreviousOwnKey: new Set([old.statementId]) }))).toBe('no');
    expect(lateJoinerQuestion(caseII({ entry: { userId: B, role: 'member', keys: B_KEYS, invitation: onRow(old) } }))).toBe('no');
  });

  it('not known (forked, not imported in this load, not recorded: no eligibility to read) asks nothing', () => {
    expect(lateJoinerQuestion(caseI({ eligibility: undefined }))).toBe('unknown');
    expect(lateJoinerQuestion(caseII({ eligibility: undefined }))).toBe('unknown');
  });

  it('never when this account isn\'t an owner or admin in the chain', () => {
    expect(lateJoinerQuestion(caseI({ myChainRole: 'member' }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ myChainRole: undefined }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ myChainRole: 'admin' }))).toBe('due');
  });

  it('never from an approval without our ids, of origin pre-round-2 or first-key, naming an id they don\'t carry, or receive-only', () => {
    expect(lateJoinerQuestion(caseII({ approval: { origin: 'statement', at: 1 } })), 'no ids: the server\'s word').toBe('no');
    expect(lateJoinerQuestion(caseII({ approval: { origin: 'pre-round-2', at: 1, statementIds: ['11111111-2222-4333-8444-555555555555'] } }))).toBe('no');
    expect(lateJoinerQuestion(caseII({ approval: { origin: 'first-key', at: 1, statementIds: ['11111111-2222-4333-8444-555555555555'] } }))).toBe('no');
    expect(lateJoinerQuestion(caseII({ approval: { origin: 'statement', at: 1, statementIds: ['99999999-2222-4333-8444-555555555555'] } }))).toBe('no');
    expect(lateJoinerQuestion(caseII({ approval: { origin: 'statement', at: 1, receiveOnly: true, statementIds: ['11111111-2222-4333-8444-555555555555'] } }))).toBe('no');
    expect(lateJoinerQuestion(caseII({ entry: { userId: B, role: 'member', keys: B_KEYS } })), 'nothing served').toBe('no');
  });

  it('never about this account itself, a keyless row, or a member not confirmed here (unconfirmable, conflict, receive-only)', () => {
    expect(lateJoinerQuestion(caseI({ entry: { userId: ME, role: 'owner', keys: B_KEYS } }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ entry: { userId: B, role: 'member' } }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ verdict: { status: 'conflict', why: 'pin' } }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ verdict: { status: 'unconfirmable', why: 'signer-unconfirmed', kinds: [1] } }))).toBe('no');
    expect(lateJoinerQuestion(caseI({ verdict: { status: 'confirmed', receiveOnly: true, via: 'statement', keys: B_KEYS, statementBacked: true } }))).toBe('no');
  });
});

describe('"It\'s them" admits a key-changed member the chain doesn\'t count, in the stuck state only', () => {
  const stuck = (over: Partial<Parameters<typeof resetAdmission>[0]> = {}): Parameters<typeof resetAdmission>[0] => ({
    myChainRole: 'owner',
    memberChainRole: undefined,
    listedKeys: B_KEYS,
    shownKeys: B_KEYS,
    receiveOnly: false,
    eligibility: notEligible(),
    ...over,
  });

  it('due: an owner or admin in the chain, the member not counted, the shown keys not eligible, no flag, not removed', () => {
    expect(resetAdmission(stuck())).toBe('due');
    expect(resetAdmission(stuck({ myChainRole: 'admin' }))).toBe('due');
  });

  it('a member the chain counts gets no admission (after the yes they are eligible for the key)', () => {
    expect(resetAdmission(stuck({ memberChainRole: 'member' }))).toBe('no');
  });

  it('never on a browser whose account isn\'t an owner or admin in the chain', () => {
    expect(resetAdmission(stuck({ myChainRole: 'member' }))).toBe('no');
    expect(resetAdmission(stuck({ myChainRole: undefined }))).toBe('no');
  });

  it('the keys changed again since the question: void', () => {
    expect(resetAdmission(stuck({ listedKeys: B_OLD }))).toBe('no');
    expect(resetAdmission(stuck({ listedKeys: undefined }))).toBe('no');
  });

  it('eligible → nothing ("eligible"); any of the three flags → nothing (the existing question decides); removed → nothing; not known → nothing', () => {
    expect(resetAdmission(stuck({ eligibility: notEligible({ eligible: true }) }))).toBe('eligible');
    for (const flag of ['invitationExpired', 'invitationSignerNotChainAdmin', 'emailInvitationWithoutSignedId', 'removedByOwnerOrAdmin'] as const) {
      expect(resetAdmission(stuck({ eligibility: notEligible({ [flag]: true }) })), flag).toBe('no');
    }
    expect(resetAdmission(stuck({ eligibility: undefined }))).toBe('unknown');
  });

  it('a receive-only member\'s "It\'s them" admits nobody', () => {
    expect(resetAdmission(stuck({ receiveOnly: true }))).toBe('no');
  });
});
