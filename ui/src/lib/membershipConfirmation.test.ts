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
import { initCrypto, importSigningPrivateKey, getSigningPublicKeyHex } from './crypto';
import {
  signStatement,
  verifyStatementHex,
  INVITATION_LIFETIME_SECS,
  type MembershipStatement,
} from './membershipStatement';
import { applyPinSeed, emptyTrust, forgetInvitee, forgetInviteesNoLongerPending, recordApproval, recordInvitee, type CircleTrust } from './deliveryApprovals';
import {
  confirmMembers,
  retireDeparted,
  recordConfirmations,
  settleInvitees,
  withdrawOwnPending,
  planDeliveries,
  planRecordedDeliveries,
  planRefresh,
  planBackfill,
  legacyQuestionFor,
  keptOutCount,
  isShown,
  type ConfirmationInput,
  type MemberKeys,
  type RosterEntry,
  type StatementOnRow,
  type DeviceState,
  type Role,
} from './membershipConfirmation';

/**
 * The confirmation rules, one at a time, on real statements: each actor
 * signs with its own Ed25519 key (libsodium), and verification is the
 * production `verifyStatementHex`.
 */

const CIRCLE = '11111111-2222-4333-8444-555555555555';
const OTHER_CIRCLE = '99999999-2222-4333-8444-555555555555';
const NOW = 1_790_208_000;

interface Actor {
  id: string;
  seed: string;
  keys: MemberKeys;
}

const hex32 = (n: number) => Array.from({ length: 32 }, (_, i) => ((n * 31 + i) & 255).toString(16).padStart(2, '0')).join('');

function actor(n: number): Actor {
  const id = `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => (n * 7 + i) & 255)).toString('base64');
  importSigningPrivateKey(seed);
  return { id, seed, keys: { sharingKeyHex: hex32(n), signingKeyHex: getSigningPublicKeyHex() } };
}

/** The same account after a password reset: other keys. */
function reset(a: Actor, n: number): Actor {
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => (n * 11 + i) & 255)).toString('base64');
  importSigningPrivateKey(seed);
  return { id: a.id, seed, keys: { sharingKeyHex: hex32(n), signingKeyHex: getSigningPublicKeyHex() } };
}

let stmtCounter = 0;
function sign(by: Actor, s: Omit<MembershipStatement, 'signerUserId' | 'statementId' | 'issuedAt' | 'expiresAt'> &
  Partial<Pick<MembershipStatement, 'statementId' | 'issuedAt' | 'expiresAt'>>): StatementOnRow {
  importSigningPrivateKey(by.seed);
  stmtCounter++;
  const issuedAt = s.issuedAt ?? NOW;
  const signed = signStatement({
    statementId: s.statementId ?? `${String(stmtCounter).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`,
    issuedAt,
    expiresAt: s.expiresAt ?? (s.kind === 3 ? 0 : issuedAt + INVITATION_LIFETIME_SECS),
    signerUserId: by.id,
    ...s,
  } as MembershipStatement);
  return { statementHex: signed.statementHex, signatureHex: signed.signatureHex };
}

const invite = (by: Actor, who: Actor, extra: Partial<MembershipStatement> = {}) => sign(by, {
  kind: 1, circleId: CIRCLE, atVersion: 1,
  subjectUserId: who.id, subjectSharingKeyHex: who.keys.sharingKeyHex, subjectSigningKeyHex: who.keys.signingKeyHex,
  ...extra,
});
const admit = (by: Actor, who: Actor, extra: Partial<MembershipStatement> = {}) => sign(by, {
  kind: 3, circleId: CIRCLE, atVersion: 1,
  subjectUserId: who.id, subjectSharingKeyHex: who.keys.sharingKeyHex, subjectSigningKeyHex: who.keys.signingKeyHex,
  ...extra,
});
const inviteEmail = (by: Actor, email: string, extra: Partial<MembershipStatement> = {}) =>
  sign(by, { kind: 2, circleId: CIRCLE, atVersion: 1, subjectEmail: email, ...extra });

const row = (a: Actor, extra: Partial<RosterEntry> = {}): RosterEntry => ({
  userId: a.id, role: 'member', keys: a.keys, wrapVersion: 1, ...extra,
});

let OWNER: Actor, ADMIN: Actor, C: Actor, B: Actor, X: Actor, MALLORY: Actor, ME: Actor, D: Actor;

beforeAll(async () => {
  await initCrypto();
  OWNER = actor(1);
  ADMIN = actor(2);
  C = actor(3);
  B = actor(4);
  X = actor(5);
  MALLORY = actor(6);
  ME = actor(7);
  D = actor(8);
});

function input(roster: RosterEntry[], over: Partial<ConfirmationInput> = {}): ConfirmationInput {
  const pins = new Map<string, MemberKeys>();
  return {
    circleId: CIRCLE,
    me: ME.id,
    myKeys: ME.keys,
    myEmail: 'me@example.com',
    myPreviousSharingKeys: [],
    roster,
    trust: emptyTrust(),
    pinOf: (uid) => pins.get(uid) ?? null,
    identityAnchor: () => false,
    verify: verifyStatementHex,
    ...over,
  };
}

const pinsFrom = (entries: [Actor, MemberKeys][]) => {
  const m = new Map(entries.map(([a, k]) => [a.id, k]));
  return (uid: string) => m.get(uid) ?? null;
};

const status = (r: ReturnType<typeof confirmMembers>, a: Actor) => r.verdicts.get(a.id);

describe('anchors', () => {
  it('a newcomer anchors on the signer of its OWN invitation, and the chain confirms the rest', () => {
    const roster = [
      row(OWNER, { role: 'owner' }),
      row(ME, { wrapVersion: undefined, invitation: invite(OWNER, ME) }),
      row(C, { invitation: invite(OWNER, C) }),
      row(D, { invitation: invite(C, D) }), // invited by a member the chain reaches
    ];
    const r = confirmMembers(input(roster));
    expect(status(r, OWNER)).toMatchObject({ status: 'confirmed', via: 'anchor', receiveOnly: false });
    expect(status(r, C)).toMatchObject({ status: 'confirmed', via: 'statement' });
    expect(status(r, D)).toMatchObject({ status: 'confirmed', via: 'statement' });
    expect(r.anchored).toBe(true);
    expect(r.selfReceiveOnly).toBe(false);
  });

  it('my own statement must name ME and MY keys: one binding other keys anchors nobody', () => {
    const roster = [
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, { ...ME, keys: MALLORY.keys }) }),
    ];
    const r = confirmMembers(input(roster));
    expect(status(r, OWNER)?.status).not.toBe('confirmed');
    expect(r.anchored).toBe(false);
  });

  it('a kind-2 invitation to MY email anchors its signer, and makes me receive-only', () => {
    const roster = [row(OWNER, { role: 'owner' }), row(ME, { invitation: inviteEmail(OWNER, '  Me@Example.com ') })];
    const r = confirmMembers(input(roster));
    expect(status(r, OWNER)).toMatchObject({ status: 'confirmed', via: 'anchor' });
    expect(r.selfReceiveOnly).toBe(true);
  });

  it('my statement bound to a PREVIOUS identity whose private key I hold anchors, and makes me receive-only', () => {
    const OLD_ME = reset(ME, 70);
    const roster = [row(OWNER, { role: 'owner' }), row(ME, { invitation: invite(OWNER, OLD_ME) })];
    const r = confirmMembers(input(roster, { myPreviousSharingKeys: [OLD_ME.keys.sharingKeyHex] }));
    expect(status(r, OWNER)).toMatchObject({ status: 'confirmed', via: 'anchor' });
    expect(r.selfReceiveOnly).toBe(true);
    // A previous identity the server lists proves nothing: without the private key, no anchor.
    const r2 = confirmMembers(input(roster));
    expect(r2.anchored).toBe(false);
  });

  it('a kind-3 about my CURRENT keys lifts receive-only', () => {
    const roster = [
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: inviteEmail(OWNER, 'me@example.com'), vouches: [admit(OWNER, ME)] }),
    ];
    expect(confirmMembers(input(roster)).selfReceiveOnly).toBe(false);
  });

  it('a departed signer anchors nobody', () => {
    const roster = [row(C), row(ME, { invitation: invite(OWNER, ME) })]; // OWNER not listed
    expect(confirmMembers(input(roster)).anchored).toBe(false);
  });

  it('carried-over identity pins backed by an approval elsewhere anchor; a tombstoned user never does', () => {
    const roster = [row(OWNER, { role: 'owner' }), row(ME), row(C, { invitation: invite(OWNER, C) })];
    const anchorOwner = (uid: string, listed: MemberKeys) => uid === OWNER.id && listed.signingKeyHex === OWNER.keys.signingKeyHex;
    const r = confirmMembers(input(roster, { identityAnchor: anchorOwner }));
    expect(status(r, OWNER)).toMatchObject({ status: 'confirmed', via: 'anchor' });
    expect(status(r, C)).toMatchObject({ status: 'confirmed' });

    const trust = emptyTrust();
    trust.tombstones[OWNER.id] = { statementIds: [], version: 3, at: 0 };
    const r2 = confirmMembers(input(roster, { identityAnchor: anchorOwner, trust }));
    expect(status(r2, OWNER)?.status).not.toBe('confirmed');
  });

  it('no anchor at all: a legacy member on a new browser', () => {
    const r = confirmMembers(input([row(OWNER, { role: 'owner' }), row(ME), row(C)]));
    expect(r.anchored).toBe(false);
    expect(status(r, OWNER)).toEqual({ status: 'statement-less' });
  });

  it('approval-set members stay confirmed; a pre-round-2 seed whose keys changed is a conflict', () => {
    const trust = emptyTrust();
    trust.approvals[OWNER.id] = { origin: 'pre-round-2', at: 0 };
    trust.approvals[C.id] = { origin: 'pre-round-2', at: 0 };
    const C2 = reset(C, 33);
    const roster = [row(OWNER, { role: 'owner' }), row(ME), row(C2)];
    const r = confirmMembers(input(roster, { trust, pinOf: pinsFrom([[C, C.keys]]) }));
    expect(status(r, OWNER)).toMatchObject({ status: 'confirmed', via: 'approval' });
    expect(status(r, C)).toEqual({ status: 'conflict', why: 'pin' });
    expect(r.anchored).toBe(true);
  });
});

describe('the fixpoint', () => {
  it('a forged statement is invalid and hidden', () => {
    // The server's own key signs a statement that names the owner as its signer.
    importSigningPrivateKey(MALLORY.seed);
    const bogus = signStatement({
      kind: 1, circleId: CIRCLE, statementId: 'f1f1f1f1-aaaa-4bbb-8ccc-dddddddddddd', signerUserId: OWNER.id,
      issuedAt: NOW, expiresAt: NOW + INVITATION_LIFETIME_SECS, atVersion: 1,
      subjectUserId: X.id, subjectSharingKeyHex: X.keys.sharingKeyHex, subjectSigningKeyHex: X.keys.signingKeyHex,
    });
    const roster = [
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(X, { invitation: { statementHex: bogus.statementHex, signatureHex: bogus.signatureHex } }),
      // …and a member that "invited" itself.
      row(MALLORY, { invitation: invite(MALLORY, MALLORY) }),
    ];
    const r = confirmMembers(input(roster));
    expect(status(r, X)).toEqual({ status: 'invalid', why: 'signature' });
    expect(isShown(status(r, X))).toBe(false);
    // A statement whose signer is its subject changes no verdict, so MALLORY
    // reads as one with no statement at all.
    expect(status(r, MALLORY)).toEqual({ status: 'statement-less' });
    expect(isShown(status(r, MALLORY))).toBe(false);
    expect(keptOutCount(r)).toBe(2);
  });

  it('statement-less members are hidden on every device, asked about nowhere, and counted as kept out', () => {
    const r = confirmMembers(input([row(OWNER, { role: 'owner' }), row(ME, { invitation: invite(OWNER, ME) }), row(X)]));
    expect(status(r, X)).toEqual({ status: 'statement-less' });
    expect(isShown(status(r, X))).toBe(false);
    expect(legacyQuestionFor(status(r, X))).toBeNull();
    expect(keptOutCount(r)).toBe(1);
  });

  it('…but a member let in earlier stays confirmed: the stored answer is theirs', () => {
    const trust = emptyTrust();
    recordApproval(trust, X.id, { origin: 'own' }); // "Let them in", answered before approvals named a statement
    const r = confirmMembers(input([row(OWNER, { role: 'owner' }), row(ME, { invitation: invite(OWNER, ME) }), row(X)], { trust }));
    expect(status(r, X)).toMatchObject({ status: 'confirmed', via: 'approval' });
    expect(keptOutCount(r)).toBe(0);
  });

  it('a statement by someone nobody here confirms: unconfirmable, with the "can’t confirm who invited them" question', () => {
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(X),
      row(D, { invitation: invite(X, D) }),
    ]));
    expect(status(r, D)).toMatchObject({ status: 'unconfirmable', why: 'signer-unconfirmed', kinds: [1] });
    expect(legacyQuestionFor(status(r, D))).toBe('unconfirmed-inviter');
  });

  it('kind-2 reuse: both rows invalid; a kind-1 copy on another row: only that row invalid', () => {
    const email = inviteEmail(OWNER, 'someone@example.com');
    const k1 = invite(OWNER, C);
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(X, { invitation: email }),
      row(D, { invitation: email }),
      row(C, { invitation: k1 }),
      row(B, { invitation: k1 }),
    ]));
    expect(status(r, X)).toEqual({ status: 'invalid', why: 'invitation used twice' });
    expect(status(r, D)).toEqual({ status: 'invalid', why: 'invitation used twice' });
    expect(status(r, C)).toMatchObject({ status: 'confirmed' });
    expect(status(r, B)).toEqual({ status: 'invalid', why: 'about someone else' });
  });

  it('a statement for another circle is invalid', () => {
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(C, { invitation: invite(OWNER, C, { circleId: OTHER_CIRCLE }) }),
    ]));
    expect(status(r, C)).toEqual({ status: 'invalid', why: 'another circle' });
  });

  it('a signer who LEFT, processed in the same pass: retired first, so their statement confirms nobody', () => {
    const trust = emptyTrust();
    trust.approvals[ADMIN.id] = { origin: 'pre-round-2', at: 0 };
    trust.approvals[OWNER.id] = { origin: 'pre-round-2', at: 0 };
    trust.seenStatementIds[ADMIN.id] = ['0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd'];
    const roster = [row(OWNER, { role: 'owner' }), row(ME), row(D, { invitation: invite(ADMIN, D) })];
    const retired = retireDeparted(trust, roster.map((m) => m.userId), 4, ME.id, 123);
    expect(retired).toEqual([ADMIN.id]);
    expect(trust.approvals[ADMIN.id]).toBeUndefined();
    expect(trust.tombstones[ADMIN.id]).toEqual({ statementIds: ['0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd'], version: 4, at: 123 });
    expect(trust.deadStatementIds).toContain('0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd');
    const r = confirmMembers(input(roster, { trust }));
    expect(status(r, D)).toMatchObject({ status: 'unconfirmable', why: 'signer-left' });
  });

  it('a tombstoned statement id never confirms again; a re-add needs a NEW statement at or after the removal', () => {
    const old = invite(OWNER, X, { statementId: '0b0b0b0b-aaaa-4bbb-8ccc-dddddddddddd', atVersion: 2 });
    const trust = emptyTrust();
    trust.approvals[OWNER.id] = { origin: 'own', at: 0 };
    trust.seenStatementIds[X.id] = ['0b0b0b0b-aaaa-4bbb-8ccc-dddddddddddd'];
    retireDeparted(trust, [OWNER.id, ME.id], 5, ME.id);

    const back = (inv: StatementOnRow) => confirmMembers(input(
      [row(OWNER, { role: 'owner' }), row(ME), row(X, { invitation: inv })],
      { trust },
    ));
    expect(status(back(old), X)).toEqual({ status: 'invalid', why: 'from before a removal' });
    expect(status(back(invite(OWNER, X, { atVersion: 4 })), X)).toEqual({ status: 'invalid', why: 'older than their removal' });
    expect(status(back(invite(OWNER, X, { atVersion: 5 })), X)).toMatchObject({ status: 'confirmed', via: 'statement' });
  });

  it('subject conflict: a statement binding keys other than this browser pinned is a conflict, never a confirmation', () => {
    const C2 = reset(C, 34);
    const roster = [row(OWNER, { role: 'owner' }), row(ME, { invitation: invite(OWNER, ME) }), row(C2, { invitation: invite(OWNER, C2) })];
    const r = confirmMembers(input(roster, { pinOf: pinsFrom([[C, C.keys]]) }));
    expect(status(r, C)).toEqual({ status: 'conflict', why: 'subject' });
    expect(isShown(status(r, C))).toBe(true); // shown, with "Is this really…?"
    expect(legacyQuestionFor(status(r, C))).toBeNull(); // never a kind-3
  });

  it('a statement naming keys the member no longer lists is a conflict too', () => {
    const C2 = reset(C, 35);
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(C2, { invitation: invite(OWNER, C) }), // signed for C's old keys
    ]));
    expect(status(r, C)).toEqual({ status: 'conflict', why: 'subject' });
  });

  it('an admission for the new keys confirms a member whose invitation names the old ones', () => {
    const C2 = reset(C, 36);
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(C2, { invitation: invite(OWNER, C), vouches: [admit(OWNER, C2)] }),
    ]));
    expect(status(r, C)).toMatchObject({ status: 'confirmed', via: 'statement', keys: C2.keys });
  });

  it('kind 2 confirms RECEIVE-ONLY: their signature confirms nobody', () => {
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(X, { invitation: inviteEmail(OWNER, 'x@example.com') }),
      row(D, { invitation: invite(X, D) }),
      row(B, { invitation: inviteEmail(X, 'b@example.com') }),
    ]));
    expect(status(r, X)).toMatchObject({ status: 'confirmed', receiveOnly: true, keys: X.keys });
    expect(status(r, D)).toMatchObject({ status: 'unconfirmable', why: 'signer-receive-only' });
    // A kind-2-only member nobody can confirm is never asked about, only counted.
    expect(legacyQuestionFor(status(r, B))).toBeNull();
    expect(keptOutCount(r)).toBe(1);
  });

  it('a wrong key hands out nothing: invalid rows count as kept out, and so do statement-less ones', () => {
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(X, { invitation: invite(OWNER, X, { circleId: OTHER_CIRCLE }) }),
      row(D), // statement-less: kept out, never asked about
    ]));
    expect(keptOutCount(r)).toBe(2);
  });
});

describe('recording what a pass learned', () => {
  it('statement confirmations are kept, receive-only with their keys; seen ids are recorded', () => {
    const inv = invite(OWNER, C);
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(C, { invitation: inv }),
      row(X, { invitation: inviteEmail(OWNER, 'x@example.com') }),
    ]));
    const trust = emptyTrust();
    recordConfirmations(trust, r, ME.id);
    expect(trust.approvals[C.id]).toMatchObject({ origin: 'statement' });
    expect(trust.approvals[C.id].receiveOnly).toBeUndefined();
    expect(trust.approvals[X.id]).toMatchObject({ origin: 'statement', receiveOnly: true, sharingKeyHex: X.keys.sharingKeyHex });
    expect(trust.seenStatementIds[C.id]).toHaveLength(1);
    expect(trust.seenStatementIds[ME.id]).toBeUndefined();
    // The anchor is not recorded as a statement approval (it is re-derived each pass).
    expect(trust.approvals[OWNER.id]).toBeUndefined();
  });

  it('a member confirmed once stays confirmed after their inviter leaves', () => {
    const trust = emptyTrust();
    const r1 = confirmMembers(input([
      row(OWNER, { role: 'owner' }),
      row(ADMIN, { role: 'admin', invitation: invite(OWNER, ADMIN) }),
      row(ME, { invitation: invite(OWNER, ME) }),
      row(D, { invitation: invite(ADMIN, D) }),
    ], { trust }));
    recordConfirmations(trust, r1, ME.id);
    const roster2 = [row(OWNER, { role: 'owner' }), row(ME, { invitation: invite(OWNER, ME) }), row(D, { invitation: invite(ADMIN, D) })];
    retireDeparted(trust, roster2.map((m) => m.userId), 1, ME.id);
    const r2 = confirmMembers(input(roster2, { trust }));
    expect(status(r2, D)).toMatchObject({ status: 'confirmed', via: 'approval', statementBacked: false });
  });
});

const device = (over: Partial<DeviceState> = {}): DeviceState => ({
  me: ME.id, myRole: 'member' as Role, circleVersion: 3, activeVersion: 3, nowSecs: NOW + 60, ...over,
});

describe('delivery', () => {
  const rosterWith = (newcomer: Partial<RosterEntry>) => [
    row(OWNER, { role: 'owner', wrapVersion: 3 }),
    row(ME, { wrapVersion: 3, invitation: invite(OWNER, ME) }),
    row(B, { wrapVersion: undefined, invitation: invite(OWNER, B), ...newcomer }),
  ];

  it('a keyless member with an unexpired invitation gets the key from ANY member, with no question', () => {
    const roster = rosterWith({});
    const r = confirmMembers(input(roster));
    expect(planDeliveries(device(), roster, r, emptyTrust())).toEqual([{ userId: B.id, keys: B.keys, why: 'invitation' }]);
  });

  it('an invitation past its expiry (plus 5 minutes) no longer opens the door on a plain member’s device', () => {
    const roster = rosterWith({ invitation: invite(OWNER, B, { issuedAt: NOW - INVITATION_LIFETIME_SECS - 3600 }) });
    const r = confirmMembers(input(roster));
    expect(status(r, B)).toMatchObject({ status: 'confirmed' }); // expiry never affects confirmation
    expect(planDeliveries(device(), roster, r, emptyTrust())).toEqual([]);
    expect(planDeliveries(device({ nowSecs: NOW - 3600 + 4 * 60 }), roster, r, emptyTrust())).toHaveLength(1);
  });

  it('a role the server claims grants no extra delivery: only the browser that created the circle delivers to more people', () => {
    const roster = rosterWith({ invitation: invite(OWNER, B, { issuedAt: NOW - INVITATION_LIFETIME_SECS - 3600 }) });
    const r = confirmMembers(input(roster));
    expect(status(r, B)).toMatchObject({ status: 'confirmed' });
    // The server says this user is an admin, or even the owner: nothing more.
    expect(planDeliveries(device({ myRole: 'admin' }), roster, r, emptyTrust())).toEqual([]);
    expect(planDeliveries(device({ myRole: 'owner' }), roster, r, emptyTrust())).toEqual([]);
    // This browser's own record that it created the circle, while it is still listed as owner.
    const created = { ...emptyTrust(), createdHere: true as const };
    expect(planDeliveries(device({ myRole: 'owner' }), roster, r, created)).toEqual([{ userId: B.id, keys: B.keys, why: 'creator' }]);
    // The server can narrow that (ownership moved), never widen it.
    expect(planDeliveries(device({ myRole: 'admin' }), roster, r, created)).toEqual([]);
    expect(planDeliveries(device({ myRole: 'member' }), roster, r, created)).toEqual([]);
  });

  it('the same for a member who asked for a fresh copy', () => {
    const roster = rosterWith({ wrapVersion: 3, accessRequested: true });
    const r = confirmMembers(input(roster));
    expect(planDeliveries(device(), roster, r, emptyTrust())).toHaveLength(1);
    const notAsked = rosterWith({ wrapVersion: 3 });
    expect(planDeliveries(device(), notAsked, confirmMembers(input(notAsked)), emptyTrust())).toEqual([]);
  });

  it('by an admission made at this browser’s version or later, and by this user’s own choice', () => {
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { wrapVersion: 3, invitation: invite(OWNER, ME) }),
      row(C, { wrapVersion: 2, vouches: [admit(OWNER, C, { atVersion: 3 })] }),
      row(D, { wrapVersion: 2, vouches: [admit(OWNER, D, { atVersion: 2 })] }),
      row(X, { wrapVersion: 2, vouches: [admit(OWNER, X, { atVersion: 2 })] }),
    ];
    const r = confirmMembers(input(roster));
    const trust = emptyTrust();
    recordApproval(trust, X.id, { origin: 'own' });
    const plan = planDeliveries(device(), roster, r, trust);
    expect(plan.map((d) => [d.userId, d.why])).toEqual([[C.id, 'admission'], [X.id, 'own-choice']]);
  });

  it('a behind device neither delivers nor refreshes; a receive-only one neither', () => {
    const roster = rosterWith({});
    const r = confirmMembers(input(roster));
    expect(planDeliveries(device({ activeVersion: 2 }), roster, r, emptyTrust())).toEqual([]);
    expect(planDeliveries(device({ activeVersion: null }), roster, r, emptyTrust())).toEqual([]);
    const plan = planRefresh(device({ activeVersion: 2, myRole: 'owner' }), roster, r, roster.map((m) => m.userId));
    expect(plan.mayRefresh).toBe(false);

    const asEmail = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { wrapVersion: 3, invitation: inviteEmail(OWNER, 'me@example.com') }),
      row(B, { wrapVersion: undefined, invitation: invite(OWNER, B) }),
    ];
    const r2 = confirmMembers(input(asEmail));
    expect(r2.selfReceiveOnly).toBe(true);
    expect(planDeliveries(device(), asEmail, r2, emptyTrust())).toEqual([]);
    expect(planRefresh(device(), asEmail, r2, asEmail.map((m) => m.userId)).mayRefresh).toBe(false);
  });

  it('an unconfirmed, conflicting or forged member is never delivered to', () => {
    const C2 = reset(C, 37);
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { wrapVersion: 3, invitation: invite(OWNER, ME) }),
      row(X, { wrapVersion: undefined }), // statement-less
      row(C2, { wrapVersion: undefined, invitation: invite(OWNER, C2) }), // keys differ from the pin
      row(D, { wrapVersion: undefined, invitation: invite(MALLORY, D) }),
    ];
    const r = confirmMembers(input(roster, { pinOf: pinsFrom([[C, C.keys]]) }));
    expect(planDeliveries(device({ myRole: 'owner' }), roster, r, emptyTrust())).toEqual([]);
  });
});

describe('delivery on a circle with refresh records', () => {
  const rosterOf = (extra: RosterEntry[]) => [
    row(OWNER, { role: 'owner', wrapVersion: 3 }),
    row(ME, { wrapVersion: 3, invitation: invite(OWNER, ME) }),
    ...extra,
  ];
  const e = (who: Actor, eligible: boolean, basis?: 'countedByChain' | 'admission' | 'invitation' | 'personConfirmed') => ({ userId: who.id, eligible, basis });

  it('only whom the records allow, owed the key and confirmed here, with why they are eligible as the reason', () => {
    const roster = rosterOf([
      row(B, { wrapVersion: undefined, invitation: invite(OWNER, B) }),
      row(C, { wrapVersion: 2, invitation: invite(OWNER, C) }),
      row(D, { wrapVersion: 3, accessRequested: true, invitation: invite(OWNER, D) }),
      row(X, { wrapVersion: 3, invitation: invite(OWNER, X) }),
    ]);
    const r = confirmMembers(input(roster));
    const all = [e(B, true, 'invitation'), e(C, true, 'countedByChain'), e(D, true, 'personConfirmed'), e(X, true, 'admission'), e(ME, true, 'countedByChain')];
    expect(planRecordedDeliveries(device(), roster, r, all)).toEqual([
      { userId: B.id, keys: B.keys, why: 'invitation' },
      { userId: C.id, keys: C.keys, why: 'chain' },
      { userId: D.id, keys: D.keys, why: 'own-choice' },
    ]);
    // X holds the current version and asked for nothing: not owed. Me: never. Not eligible:
    // nothing, whatever `planDeliveries` would have said (an unexpired invitation, an own choice,
    // the creator).
    const refused = [e(B, false), e(C, false), e(D, false)];
    expect(planRecordedDeliveries(device({ myRole: 'owner' }), roster, r, refused)).toEqual([]);
    expect(planDeliveries(device(), roster, r, emptyTrust()), 'without records she would be handed the key').not.toEqual([]);
  });

  it('nothing from a browser that may not act here (behind, or receive-only), and nobody unconfirmed or without keys', () => {
    const roster = rosterOf([row(B, { wrapVersion: undefined, invitation: invite(OWNER, B) }), row(MALLORY, { wrapVersion: undefined })]);
    const r = confirmMembers(input(roster));
    const all = [e(B, true, 'invitation'), e(MALLORY, true, 'countedByChain')];
    expect(planRecordedDeliveries(device({ activeVersion: 2 }), roster, r, all), 'behind').toEqual([]);
    expect(planRecordedDeliveries(device({ activeVersion: null }), roster, r, all), 'nothing sealed here').toEqual([]);
    expect(planRecordedDeliveries(device(), roster, r, all).map((d) => d.userId), 'Mallory is unconfirmed').toEqual([B.id]);
  });
});

/**
 * A pin alone never creates trust or a tombstone, and a pending invitee
 * lives in this browser's invitee record, never in its approvals, so no
 * roster pass can tombstone them. On real statements.
 */
describe('the pin seed meets its first complete roster', () => {
  const run = (trust: CircleTrust, roster: RosterEntry[], version = 3) => {
    const ids = roster.map((m) => m.userId);
    applyPinSeed(trust, ids, 1);
    retireDeparted(trust, ids, version, ME.id, 1);
    const r = confirmMembers(input(roster, { trust }));
    recordConfirmations(trust, r, ME.id);
    settleInvitees(trust, roster, r, (NOW + 60) * 1000);
    return r;
  };

  it('a legacy invitee pinned and pending at the seed is not tombstoned; joining, they stay hidden and are counted as kept out — never confirmed by itself', () => {
    const trust = emptyTrust();
    // The older build pinned Owner on view and X when inviting them; X has
    // not accepted.
    trust.seedPending = [OWNER.id, X.id];
    const first = [row(OWNER, { role: 'owner', wrapVersion: 3 }), row(ME, { role: 'admin', wrapVersion: 3 })];
    run(trust, first);
    expect(trust.approvals[OWNER.id]?.origin).toBe('pre-round-2');
    expect(trust.approvals[X.id]).toBeUndefined();
    expect(trust.tombstones[X.id]).toBeUndefined();
    expect(trust.invitees).toEqual({});
    expect(trust.seedPending).toBeUndefined();

    // X accepts the invitation, which carries no statement.
    const joined = [...first, row(X, { wrapVersion: undefined })];
    const r = run(trust, joined);
    expect(status(r, X)).toEqual({ status: 'statement-less' });
    expect(isShown(status(r, X))).toBe(false);
    expect(legacyQuestionFor(status(r, X))).toBeNull(); // nobody is asked
    expect(keptOutCount(r)).toBe(1);
    expect(planDeliveries(device({ myRole: 'admin' }), joined, r, trust)).toEqual([]);
  });

  it('negative control: a REMOVED member pinned at the seed and re-listed by the server is neither confirmed nor delivered to', () => {
    const trust = emptyTrust();
    trust.createdHere = true;
    // Mallory left before the update; the older build never retired a departed
    // member's pin.
    trust.seedPending = [OWNER.id, MALLORY.id];
    const first = [row(OWNER, { role: 'owner', wrapVersion: 3 }), row(ME, { role: 'owner', wrapVersion: 3 })];
    run(trust, first);
    expect(trust.approvals[MALLORY.id]).toBeUndefined();
    expect(trust.tombstones[MALLORY.id]).toBeUndefined();

    const relisted = [...first, row(MALLORY, { wrapVersion: undefined })];
    const r = run(trust, relisted);
    expect(status(r, MALLORY)).toEqual({ status: 'statement-less' });
    expect(trust.approvals[MALLORY.id]).toBeUndefined();
    // Not even the browser that created the circle hands them the key.
    expect(planDeliveries(device({ myRole: 'owner' }), relisted, r, trust)).toEqual([]);
  });
});

describe('the invitee record', () => {
  const S = '0e0e0e0e-aaaa-4bbb-8ccc-dddddddddddd';
  const EXPIRES = (NOW + INVITATION_LIFETIME_SECS) * 1000;
  const inviter = () => [row(OWNER, { role: 'owner', wrapVersion: 2 }), row(ME, { role: 'admin', wrapVersion: 2, invitation: invite(OWNER, ME) })];
  /** This browser (an admin) invited X at version 1: the record, as createInvite writes it. */
  const invited = () => {
    const trust = emptyTrust();
    recordInvitee(trust, S, X.id, EXPIRES);
    return { trust, inv: invite(ME, X, { statementId: S, atVersion: 1 }) };
  };
  const pass = (trust: CircleTrust, roster: RosterEntry[], version: number, nowSecs: number) => {
    const ids = roster.map((m) => m.userId);
    retireDeparted(trust, ids, version, ME.id, nowSecs * 1000);
    const r = confirmMembers(input(roster, { trust }));
    recordConfirmations(trust, r, ME.id);
    settleInvitees(trust, roster, r, nowSecs * 1000);
    return r;
  };
  const at2 = (nowSecs: number) => device({ myRole: 'admin', circleVersion: 2, activeVersion: 2, nowSecs });

  it('invite → key change → roster pass: not tombstoned, still pending (renewable), and they join', () => {
    const { trust, inv } = invited();
    // The circle moves to v2 before this browser's next pass, which runs at v2 without X.
    pass(trust, inviter(), 2, NOW + 60);
    expect(trust.tombstones[X.id]).toBeUndefined();
    expect(trust.approvals[X.id]).toBeUndefined();
    expect(trust.invitees[S]).toEqual({ userId: X.id, expiresAt: EXPIRES }); // what the renewal facts read

    // X joins with the invitation made at v1.
    const joined = [...inviter(), row(X, { wrapVersion: undefined, invitation: inv })];
    const r = pass(trust, joined, 2, NOW + 120);
    expect(status(r, X)).toMatchObject({ status: 'confirmed', via: 'statement' });
    expect(trust.approvals[X.id]?.origin).toBe('own'); // chosen: they came with our invitation
    expect(trust.invitees).toEqual({}); // a member now; nothing left behind
    expect(planDeliveries(at2(NOW + 120), joined, r, trust)).toEqual([{ userId: X.id, keys: X.keys, why: 'invitation' }]);

    // An approval recorded at invite time instead would be retired by that
    // pass at v2, and the v1 invitation then refused.
    const old = emptyTrust();
    recordApproval(old, X.id, { origin: 'own' });
    retireDeparted(old, inviter().map((m) => m.userId), 2, ME.id);
    expect(status(confirmMembers(input(joined, { trust: old })), X)).toEqual({ status: 'invalid', why: 'older than their removal' });
  });

  it('withdrawn → re-listed: not chosen, not delivered to', () => {
    const { trust, inv } = invited();
    forgetInvitee(trust, S);
    const relisted = [...inviter(), row(X, { wrapVersion: undefined, invitation: inv })];
    const r = pass(trust, relisted, 2, NOW + 60);
    expect(status(r, X)).toEqual({ status: 'invalid', why: 'from before a removal' });
    expect(trust.approvals[X.id]).toBeUndefined();
    expect(planDeliveries(at2(NOW + 60), relisted, r, trust)).toEqual([]);
    expect(planDeliveries(device({ myRole: 'owner', circleVersion: 2, activeVersion: 2, nowSecs: NOW + 60 }), relisted, r, { ...trust, createdHere: true })).toEqual([]);
  });

  it('expired → re-listed: not chosen, not delivered to', () => {
    const { trust, inv } = invited();
    const late = NOW + INVITATION_LIFETIME_SECS + 6 * 60; // past the expiry and its 5 minutes
    pass(trust, inviter(), 2, late);
    expect(trust.invitees).toEqual({}); // lapsed

    const relisted = [...inviter(), row(X, { wrapVersion: undefined, invitation: inv })];
    const r = pass(trust, relisted, 2, late + 60);
    // The statement still confirms them (expiry never affects confirmation), but
    // they are nobody's choice here, and an expired invitation opens no door.
    expect(trust.approvals[X.id]?.origin).not.toBe('own');
    expect(planDeliveries(at2(late + 60), relisted, r, trust)).toEqual([]);
  });

  it('they appear with a DIFFERENT statement: not chosen through the record — their own statement decides', () => {
    const { trust } = invited();
    const theirs = invite(OWNER, X, { atVersion: 2 });
    const joined = [...inviter(), row(X, { wrapVersion: undefined, invitation: theirs })];
    const r = pass(trust, joined, 2, NOW + 60);
    expect(status(r, X)).toMatchObject({ status: 'confirmed', via: 'statement' });
    expect(trust.approvals[X.id]?.origin).toBe('statement');
    expect(trust.invitees).toEqual({});
  });

  it('listed with our statement before this browser can check it: the record waits for the next pass', () => {
    const { trust, inv } = invited();
    const joined = [...inviter(), row(X, { wrapVersion: undefined, invitation: inv })];
    const r = confirmMembers(input(joined, { trust, myKeys: null }));
    expect(settleInvitees(trust, joined, r, (NOW + 60) * 1000)).toEqual([]);
    expect(trust.invitees[S]).toBeDefined();
    pass(trust, joined, 2, NOW + 120);
    expect(trust.approvals[X.id]?.origin).toBe('own');
  });

  it('an invitation to an address chooses whoever it confirmed — receive-only, with the keys it confirmed', () => {
    const trust = emptyTrust();
    const S2 = '0f0f0f0f-aaaa-4bbb-8ccc-dddddddddddd';
    recordInvitee(trust, S2, null, EXPIRES);
    const joined = [...inviter(), row(X, { wrapVersion: undefined, invitation: inviteEmail(ME, 'x@example.com', { statementId: S2, atVersion: 2 }) })];
    const r = pass(trust, joined, 2, NOW + 60);
    expect(status(r, X)).toMatchObject({ status: 'confirmed', receiveOnly: true });
    expect(trust.approvals[X.id]).toMatchObject({
      origin: 'own', receiveOnly: true, sharingKeyHex: X.keys.sharingKeyHex, signingKeyHex: X.keys.signingKeyHex,
    });
    expect(trust.invitees).toEqual({});
  });
});

/**
 * A statement this account signed before a password reset. The reset gives it
 * a new signing key, so the invitations it had signed no longer verify here
 * and everyone they brought in looks forged (invalid, hidden). With the
 * earlier identity restored together with its signing key, they verify again:
 * they confirm, and never make anyone this browser's choice.
 */
describe('my statements from before a password reset', () => {
  const S = '0d0d0d0d-aaaa-4bbb-8ccc-dddddddddddd';
  const EXPIRES = (NOW + INVITATION_LIFETIME_SECS) * 1000;
  let ME2: Actor; // this account after the reset
  let inv: StatementOnRow; // X's invitation, signed by this account before it

  beforeAll(() => {
    inv = invite(ME, X, { statementId: S, atVersion: 1 });
    ME2 = reset(ME, 71);
  });

  const roster = (invitation = inv) => [
    row(OWNER, { role: 'owner', wrapVersion: 2 }),
    row(ME2, { role: 'admin', wrapVersion: 2, invitation: admit(OWNER, ME2) }),
    row(X, { wrapVersion: undefined, invitation }),
  ];
  const mine = (over: Partial<ConfirmationInput> = {}) => input(roster(), { me: ME2.id, myKeys: ME2.keys, ...over });

  it('without the earlier signing key, an invitation I signed before the reset does not verify', () => {
    expect(status(confirmMembers(mine()), X)).toEqual({ status: 'invalid', why: 'signature' });
  });

  it('with it (v2), it verifies: they are confirmed', () => {
    const r = confirmMembers(mine({ myPreviousSigningKeys: [ME.keys.signingKeyHex] }));
    expect(status(r, X)).toMatchObject({ status: 'confirmed', via: 'statement', keys: X.keys });
    expect(r.byPreviousOwnKey.has(S)).toBe(true);
  });

  it('it chooses nobody, and records nothing: no approval outlives the restored identity, none to vouch from', () => {
    const trust = emptyTrust();
    recordInvitee(trust, S, X.id, EXPIRES);
    const r = confirmMembers(mine({ trust, myPreviousSigningKeys: [ME.keys.signingKeyHex] }));
    recordConfirmations(trust, r, ME2.id);
    expect(settleInvitees(trust, roster(), r, (NOW + 60) * 1000)).toEqual([]);
    expect(trust.approvals[X.id]).toBeUndefined();
    expect(trust.invitees[S]).toBeDefined(); // it lapses at its expiry
    // The next pass, without that identity: nothing here vouches for them.
    expect(status(confirmMembers(mine({ trust })), X)).toEqual({ status: 'invalid', why: 'signature' });
  });

  it('a member some statement under a key in use also confirms is recorded as usual', () => {
    const trust = emptyTrust();
    const both = roster(inv).map((m) => (m.userId === X.id ? { ...m, vouches: [admit(OWNER, X)] } : m));
    const r = confirmMembers(input(both, { me: ME2.id, myKeys: ME2.keys, trust, myPreviousSigningKeys: [ME.keys.signingKeyHex] }));
    expect(status(r, X)).toMatchObject({ status: 'confirmed' });
    recordConfirmations(trust, r, ME2.id);
    expect(trust.approvals[X.id]?.origin).toBe('statement');
  });

  it('a key that is not my earlier identity\'s does not help', () => {
    expect(status(confirmMembers(mine({ myPreviousSigningKeys: [MALLORY.keys.signingKeyHex] })), X))
      .toEqual({ status: 'invalid', why: 'signature' });
  });

  it("only MY statements: another member's never verifies under my earlier key", () => {
    // Signed with this account's old key, but naming C as its signer.
    const forged = invite({ id: C.id, seed: ME.seed, keys: C.keys }, X, { atVersion: 1 });
    const r = confirmMembers(input([
      row(OWNER, { role: 'owner', wrapVersion: 2 }),
      row(ME2, { role: 'admin', wrapVersion: 2, invitation: admit(OWNER, ME2) }),
      row(C, { invitation: invite(OWNER, C) }),
      row(X, { wrapVersion: undefined, invitation: forged }),
    ], { me: ME2.id, myKeys: ME2.keys, myPreviousSigningKeys: [ME.keys.signingKeyHex] }));
    expect(status(r, C)).toMatchObject({ status: 'confirmed' });
    expect(status(r, X)).toEqual({ status: 'invalid', why: 'signature' });
  });
});

/**
 * When this account stops being an owner or admin, the server withdraws its
 * pending invitations; this browser takes that as withdrawals, only for its own
 * pending records and never for a statement a listed member holds.
 */
describe('an inviter who can no longer invite', () => {
  const S1 = '1a1a1a1a-aaaa-4bbb-8ccc-dddddddddddd';
  const S2 = '1b1b1b1b-aaaa-4bbb-8ccc-dddddddddddd';
  const EXPIRES = (NOW + INVITATION_LIFETIME_SECS) * 1000;

  it('its own pending invitations are withdrawn here: each id dead, its record gone', () => {
    const trust = emptyTrust();
    recordInvitee(trust, S1, X.id, EXPIRES);
    recordInvitee(trust, S2, null, EXPIRES);
    const roster = [row(OWNER, { role: 'owner' }), row(ME, { role: 'member', invitation: invite(OWNER, ME) })];
    expect(withdrawOwnPending(trust, roster).sort()).toEqual([S1, S2].sort());
    expect(trust.invitees).toEqual({});
    expect(trust.deadStatementIds.sort()).toEqual([S1, S2].sort());
    // Listed later with the withdrawn invitation: refused, and nothing is handed over.
    const relisted = [...roster, row(X, { wrapVersion: undefined, invitation: invite(ME, X, { statementId: S1 }) })];
    const r = confirmMembers(input(relisted, { trust }));
    expect(status(r, X)).toEqual({ status: 'invalid', why: 'from before a removal' });
  });

  it('a server that "withdraws" the invitation of someone already listed changes nothing: they stay confirmed', () => {
    const trust = emptyTrust();
    const inv = invite(ME, X, { statementId: S1 });
    recordInvitee(trust, S1, X.id, EXPIRES);
    // Their app accepted before this browser's pass chose them: listed, holding S1.
    const roster = [
      row(OWNER, { role: 'owner' }),
      row(ME, { role: 'member', invitation: invite(OWNER, ME) }),
      row(X, { invitation: inv }),
    ];
    expect(withdrawOwnPending(trust, roster)).toEqual([]);
    expect(trust.deadStatementIds).toEqual([]);
    expect(status(confirmMembers(input(roster, { trust })), X)).toMatchObject({ status: 'confirmed', via: 'statement' });
  });

  /**
   * As iOS's forgetInviteesNoLongerPending: a fresh, complete list of pending
   * invitations that no longer shows one of ours drops its record only.
   * Absence can be an accept in flight, so the id never dies.
   */
  describe('an invitation of ours no longer on the pending list', () => {
    const LATER = (NOW + 3600) * 1000; // an hour after sending
    const floorAt = (nowMs: number) => nowMs + (INVITATION_LIFETIME_SECS - 120) * 1000;

    it('loses its record, and only its record: the id stays alive', () => {
      const trust = emptyTrust();
      recordInvitee(trust, S1, X.id, EXPIRES);
      recordInvitee(trust, S2, null, EXPIRES);
      expect(forgetInviteesNoLongerPending(trust, [S2.toUpperCase()], floorAt(LATER))).toEqual([S1]);
      expect(Object.keys(trust.invitees)).toEqual([S2]);
      expect(trust.deadStatementIds).toEqual([]);
    });

    it('one sent moments ago waits for the next list (a replica may not show it yet)', () => {
      const trust = emptyTrust();
      recordInvitee(trust, S1, X.id, EXPIRES);
      expect(forgetInviteesNoLongerPending(trust, [], floorAt(NOW * 1000 + 60_000))).toEqual([]);
      expect(trust.invitees[S1]).toBeDefined();
    });

    it('if it was an accept in flight, the member still joins: confirmed by their statement, not as this browser\'s choice', () => {
      const trust = emptyTrust();
      recordInvitee(trust, S1, X.id, EXPIRES);
      forgetInviteesNoLongerPending(trust, [], floorAt(LATER));
      const roster = [
        row(OWNER, { role: 'owner' }),
        row(ME, { role: 'admin', invitation: invite(OWNER, ME) }),
        row(X, { wrapVersion: undefined, invitation: invite(ME, X, { statementId: S1 }) }),
      ];
      const r = confirmMembers(input(roster, { trust }));
      recordConfirmations(trust, r, ME.id);
      expect(settleInvitees(trust, roster, r, LATER)).toEqual([]);
      expect(status(r, X)).toMatchObject({ status: 'confirmed', via: 'statement' });
      expect(trust.approvals[X.id]?.origin).toBe('statement');
    });
  });
});

describe('refresh', () => {
  const base = () => [
    row(OWNER, { role: 'owner', wrapVersion: 3 }),
    row(ME, { wrapVersion: 3, invitation: invite(OWNER, ME) }),
    row(C, { wrapVersion: 3, invitation: invite(OWNER, C) }),
  ];

  it('a plain member refreshes when it confirms everyone listed', () => {
    const roster = base();
    const r = confirmMembers(input(roster));
    const plan = planRefresh(device(), roster, r, roster.map((m) => m.userId));
    expect(plan.mayRefresh).toBe(true);
    expect(plan.pending).toEqual([]);
    expect(plan.wrap.find((w) => w.userId === ME.id)?.keys).toBeNull(); // own slot: own key, never the server's
  });

  it('…and leaves it to an owner/admin when anyone would be left pending', () => {
    const roster = [...base(), row(X)];
    const r = confirmMembers(input(roster));
    const ghost = '77777777-0000-4000-8000-777777777777';
    const wrapSet = [...roster.map((m) => m.userId), ghost];
    const plain = planRefresh(device(), roster, r, wrapSet);
    expect(plain.mayRefresh).toBe(false);
    expect(plain.pending).toEqual([X.id, ghost]);
    const owner = planRefresh(device({ myRole: 'owner' }), roster, r, wrapSet);
    expect(owner.mayRefresh).toBe(true);
    expect(owner.pending).toEqual([X.id, ghost]);
  });

  it('an owner/admin’s explicit removal goes ahead from a receive-only device; the automatic refresh does not', () => {
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { role: 'admin', wrapVersion: 3, invitation: inviteEmail(OWNER, 'me@example.com') }),
    ];
    const r = confirmMembers(input(roster));
    expect(planRefresh(device({ myRole: 'admin' }), roster, r, roster.map((m) => m.userId)).mayRefresh).toBe(false);
    expect(planRefresh(device({ myRole: 'admin' }), roster, r, roster.map((m) => m.userId), { explicit: true }).mayRefresh).toBe(true);
  });
});

describe('backfill', () => {
  const wrapOf = (signer: Actor) => ({ nonceHex: '00', ciphertextHex: '00', ephemeralPublicKeyHex: '00', signatureHex: 'aa', signerUserId: signer.id, version: 3 });
  const verifyWrap = (signerKey: string, wrap: { signerUserId?: string }) => signerKey.length === 64 && wrap.signerUserId !== MALLORY.id;

  it('re-vouches pre-round-2 seeds with nothing others can follow on the seed alone, once each', () => {
    const trust = emptyTrust();
    for (const a of [C, D, X]) trust.approvals[a.id] = { origin: 'pre-round-2', at: 0 };
    recordApproval(trust, B.id, { origin: 'own' });
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }), // no wrap evidence served at all
      row(ME, { role: 'admin', wrapVersion: 3 }),
      row(C, { wrap: wrapOf(OWNER) }),
      row(D, { wrap: wrapOf(MALLORY) }), // wrap signer not confirmed here: nothing to go on
      row(X, { wrap: wrapOf(OWNER), invitation: invite(OWNER, X) }), // statement-backed: others can follow it
      row(B, { wrap: wrapOf(OWNER) }), // 'own': per device only, never backfilled
    ];
    trust.approvals[OWNER.id] = { origin: 'pre-round-2', at: 0 };
    const r = confirmMembers(input(roster, { trust }));
    expect(status(r, X)).toMatchObject({ statementBacked: true });
    const plan = planBackfill(device({ myRole: 'admin' }), roster, r, trust, verifyWrap);
    expect(plan.map((p) => p.userId)).toEqual([OWNER.id, C.id, D.id]);
    trust.backfilled.push(OWNER.id, C.id, D.id);
    expect(planBackfill(device({ myRole: 'admin' }), roster, r, trust, verifyWrap)).toEqual([]);
    // Never from a plain member, a behind device, or from entries that aren't the
    // older build's.
    expect(planBackfill(device(), roster, r, emptyTrust(), verifyWrap)).toEqual([]);
    expect(planBackfill(device({ myRole: 'owner', activeVersion: 2 }), roster, r, trust, verifyWrap)).toEqual([]);
  });

  it('signs ONLY for seed members: never for own, first-key or receive-only entries', () => {
    const trust = emptyTrust();
    trust.approvals[OWNER.id] = { origin: 'own', at: 0 };
    trust.approvals[C.id] = { origin: 'pre-round-2', at: 0 };
    recordApproval(trust, D.id, { origin: 'first-key' });
    recordApproval(trust, B.id, { origin: 'own' });
    recordApproval(trust, X.id, { origin: 'pre-round-2', receiveOnly: true, ...X.keys });
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { role: 'admin', wrapVersion: 3 }),
      row(C), row(D), row(B), row(X),
    ];
    const r = confirmMembers(input(roster, { trust }));
    const plan = planBackfill(device({ myRole: 'owner' }), roster, r, trust, verifyWrap);
    expect(plan.map((p) => p.userId)).toEqual([C.id]);
    expect(plan[0].keys).toEqual(C.keys);
  });

  it('a statement-confirmed member’s own wrap is no evidence: someone else must have handed it over', () => {
    const trust = emptyTrust();
    trust.approvals[OWNER.id] = { origin: 'own', at: 0 };
    recordApproval(trust, D.id, { origin: 'statement' });
    const selfSigned = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { role: 'admin', wrapVersion: 3 }),
      row(D, { invitation: invite(ADMIN, D), wrap: wrapOf(D) }), // D re-signed its own slot
    ];
    const r = confirmMembers(input(selfSigned, { trust }));
    expect(status(r, D)).toMatchObject({ status: 'confirmed', via: 'approval', statementBacked: false });
    expect(planBackfill(device({ myRole: 'owner' }), selfSigned, r, trust, verifyWrap)).toEqual([]);
    // The same member with a wrap this user (a confirmed signer) made is vouched for.
    const byMe = [selfSigned[0], selfSigned[1], row(D, { invitation: invite(ADMIN, D), wrap: wrapOf(ME) })];
    const r2 = confirmMembers(input(byMe, { trust }));
    expect(planBackfill(device({ myRole: 'owner' }), byMe, r2, trust, verifyWrap).map((p) => p.userId)).toEqual([D.id]);
  });

  it('a statement-confirmed member still needs the wrap evidence', () => {
    const trust = emptyTrust();
    trust.approvals[OWNER.id] = { origin: 'own', at: 0 };
    recordApproval(trust, D.id, { origin: 'statement' });
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { role: 'admin', wrapVersion: 3 }),
      row(D, { invitation: invite(ADMIN, D), wrap: wrapOf(MALLORY) }), // ADMIN left; wrap signer unconfirmed
    ];
    const r = confirmMembers(input(roster, { trust }));
    expect(status(r, D)).toMatchObject({ status: 'confirmed', via: 'approval', statementBacked: false });
    expect(planBackfill(device({ myRole: 'owner' }), roster, r, trust, verifyWrap)).toEqual([]);
  });

  it('also re-vouches a member whose only statement’s signer has left', () => {
    const trust = emptyTrust();
    trust.approvals[OWNER.id] = { origin: 'own', at: 0 };
    recordApproval(trust, D.id, { origin: 'statement' });
    const roster = [
      row(OWNER, { role: 'owner', wrapVersion: 3 }),
      row(ME, { role: 'admin', wrapVersion: 3 }),
      row(D, { invitation: invite(ADMIN, D), wrap: wrapOf(OWNER) }), // ADMIN left
    ];
    const r = confirmMembers(input(roster, { trust }));
    expect(status(r, D)).toMatchObject({ status: 'confirmed', via: 'approval', statementBacked: false });
    expect(planBackfill(device({ myRole: 'owner' }), roster, r, trust, verifyWrap).map((p) => p.userId)).toEqual([D.id]);
  });
});

describe('a statement whose signer is its subject confirms nobody, and lifts no receive-only', () => {
  // A self-statement changes no verdict at all. A conflict comes from the roster's keys differing
  // from the pin, never from the statement.
  const verdictOf = (rowExtra: Partial<RosterEntry>, over: Partial<ConfirmationInput>, who: Actor = B) =>
    confirmMembers(input([row(OWNER, { role: 'owner' }), row(who, rowExtra)], over)).verdicts.get(who.id);
  const approvedB = () => {
    const trust = emptyTrust();
    recordApproval(trust, B.id, { origin: 'own' });
    return trust;
  };

  it('roster = pin (approved), plus its own admission binding OTHER keys: the verdict is unchanged', () => {
    const other = reset(B, 42);
    const over = { trust: approvedB(), pinOf: pinsFrom([[B, B.keys]]) };
    const before = verdictOf({}, over);
    expect(before).toMatchObject({ status: 'confirmed', via: 'approval', keys: B.keys });
    expect(verdictOf({ vouches: [admit(B, other)] }, over)).toEqual(before);
  });

  it('roster ≠ pin: a conflict, with or without its own admission of the listed keys', () => {
    const B_NEW = reset(B, 40);
    const over = { trust: approvedB(), pinOf: pinsFrom([[B, B.keys]]) };
    expect(verdictOf({}, over, B_NEW)).toEqual({ status: 'conflict', why: 'pin' });
    expect(verdictOf({ vouches: [admit(B_NEW, B_NEW)] }, over, B_NEW)).toEqual({ status: 'conflict', why: 'pin' });
  });

  it('no pin: its own admission never confirms, and changes nothing about the verdict', () => {
    const B_NEW = reset(B, 41);
    const without = verdictOf({}, {}, B_NEW);
    expect(without?.status).not.toBe('confirmed');
    expect(verdictOf({ vouches: [admit(B_NEW, B_NEW)] }, {}, B_NEW)).toEqual(without);
  });

  it('confirmed by approval with its pin, plus its own admission (of the same keys, or of others): still confirmed with the pinned keys', () => {
    const over = { trust: approvedB(), pinOf: pinsFrom([[B, B.keys]]) };
    for (const vouch of [admit(B, B), admit(B, reset(B, 43))]) {
      expect(verdictOf({ vouches: [vouch] }, over)).toMatchObject({ status: 'confirmed', via: 'approval', keys: B.keys });
    }
  });

  it('a pin alone (no approval, no statement) never makes a member confirmed', () => {
    expect(verdictOf({}, { pinOf: pinsFrom([[B, B.keys]]) })?.status).not.toBe('confirmed');
  });

  it('receive-only RO-a: my own admission of my current keys never lifts my receive-only (an address invitation made it so); an owner\'s admission of them does', () => {
    const mine = admit(ME, ME);
    const byAddress = inviteEmail(OWNER, 'me@example.com');
    const r = confirmMembers(input([row(OWNER, { role: 'owner' }), row(ME, { invitation: byAddress, vouches: [mine] })]));
    expect(r.selfReceiveOnly, 'signed by me about me').toBe(true);
    const r2 = confirmMembers(input([row(OWNER, { role: 'owner' }), row(ME, { invitation: byAddress, vouches: [admit(OWNER, ME)] })]));
    expect(r2.selfReceiveOnly, 'the owner admits my keys').toBe(false);
  });
});
