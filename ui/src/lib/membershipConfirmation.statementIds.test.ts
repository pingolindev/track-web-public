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
import { recordConfirmations, type ConfirmationResult, type Verdict } from './membershipConfirmation';
import { emptyTrust, noteConfirmingStatements, recordApproval, readCircleTrust, trustStrict, updateCircleTrust, forgetDeliveryApprovals, MAX_APPROVAL_STATEMENT_IDS } from './deliveryApprovals';
import { INVITATION_LIFETIME_SECS, type MembershipStatement } from './membershipStatement';

/**
 * This browser's own record of which statement of ours let a member in, noted
 * on their approval on every pass, so that after a reset on this kept profile
 * the question can be asked on our own record and never on the server's word.
 */

// The trust records live in the browser.
const backing = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() { return backing.size; },
  clear: () => backing.clear(),
  getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
  key: (i: number) => Array.from(backing.keys())[i] ?? null,
  removeItem: (k: string) => { backing.delete(k); },
  setItem: (k: string, v: string) => { backing.set(k, String(v)); },
};

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CIRCLE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ID1 = '11111111-2222-4333-8444-555555555555';
const ID2 = '22222222-2222-4333-8444-555555555555';

const st = (statementId: string, signerUserId: string, subjectUserId = B): MembershipStatement => ({
  kind: 1,
  circleId: CIRCLE,
  statementId,
  signerUserId,
  issuedAt: 1_790_000_000,
  expiresAt: 1_790_000_000 + INVITATION_LIFETIME_SECS,
  atVersion: 1,
  subjectUserId,
  subjectSharingKeyHex: 'b1'.repeat(32),
  subjectSigningKeyHex: 'b2'.repeat(32),
});

const result = (over: { verdicts?: Array<[string, Verdict]>; verified?: Array<[string, MembershipStatement[]]>; byPreviousOwnKey?: string[] } = {}): ConfirmationResult => ({
  verdicts: new Map(over.verdicts ?? [[B, { status: 'confirmed', receiveOnly: false, via: 'statement', statementBacked: true }]]),
  verified: new Map(over.verified ?? [[B, [st(ID1, ME)]]]),
  anchored: true,
  selfReceiveOnly: false,
  seen: {},
  signers: new Map(),
  byPreviousOwnKey: new Set(over.byPreviousOwnKey ?? []),
});

describe('our own confirming statements on the approval, every pass', () => {
  it('recordConfirmations notes the ids of OUR statements verified under the key in use; never another signer\'s, never one only a restored key verified', () => {
    const t = emptyTrust();
    recordConfirmations(t, result({ verified: [[B, [st(ID1, ME), st(ID2, C)]]] }), ME, true);
    expect(t.approvals[B]).toMatchObject({ origin: 'statement', statementIds: [ID1] });

    const pre = emptyTrust();
    recordConfirmations(pre, result({ byPreviousOwnKey: [ID1] }), ME, true);
    expect(pre.approvals[B], 'confirmed only by our pre-reset statement: never recorded (:547)').toBeUndefined();

    const mixed = emptyTrust();
    recordApproval(mixed, B, { origin: 'own' });
    recordConfirmations(mixed, result({
      verdicts: [[B, { status: 'confirmed', receiveOnly: false, via: 'approval', statementBacked: true }]],
      verified: [[B, [st(ID1, ME), st(ID2, ME)]]],
      byPreviousOwnKey: [ID2],
    }), ME, true);
    expect(mixed.approvals[B].statementIds, 'only the one the key in use verified').toEqual([ID1]);
  });

  it('with only the stand-in signing key loaded, nothing is noted (the key the list shows for us is the server\'s word)', () => {
    const t = emptyTrust();
    recordConfirmations(t, result(), ME, false);
    expect(t.approvals[B].statementIds).toBeUndefined();
  });

  it('an approval an earlier build wrote (no ids) gets them on the first pass on this build, and keeps them on every later pass', () => {
    forgetDeliveryApprovals(ME, CIRCLE);
    // As an earlier build left it: an approval with no ids, read back from storage.
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, B, { origin: 'statement' }));
    expect(readCircleTrust(ME, CIRCLE).approvals[B].statementIds).toBeUndefined();
    updateCircleTrust(ME, CIRCLE, (t) => recordConfirmations(t, result({
      verdicts: [[B, { status: 'confirmed', receiveOnly: false, via: 'approval', statementBacked: true }]],
    }), ME, true));
    expect(readCircleTrust(ME, CIRCLE).approvals[B].statementIds, 'the first pass').toEqual([ID1]);
    // A later pass where the approval is recorded again keeps them (recordApproval carries them).
    updateCircleTrust(ME, CIRCLE, (t) => recordConfirmations(t, result(), ME, true));
    expect(readCircleTrust(ME, CIRCLE).approvals[B].statementIds, 'every later pass').toEqual([ID1]);
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, B, { origin: 'own' }));
    expect(readCircleTrust(ME, CIRCLE).approvals[B]).toMatchObject({ origin: 'own', statementIds: [ID1] });
  });

  it('noted only on a statement or own approval, deduplicated, at most MAX_APPROVAL_STATEMENT_IDS, the newest kept', () => {
    const t = emptyTrust();
    noteConfirmingStatements(t, B, [ID1]);
    expect(t.approvals[B], 'no approval: nothing').toBeUndefined();
    recordApproval(t, B, { origin: 'pre-round-2' });
    noteConfirmingStatements(t, B, [ID1]);
    expect(t.approvals[B].statementIds, 'pre-round-2: not ours to name').toBeUndefined();
    recordApproval(t, C, { origin: 'own' });
    noteConfirmingStatements(t, C, [ID1, ID1.toUpperCase()]);
    expect(t.approvals[C].statementIds).toEqual([ID1]);
    const many = Array.from({ length: MAX_APPROVAL_STATEMENT_IDS + 5 }, (_, i) => `${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`);
    noteConfirmingStatements(t, C, many);
    expect(t.approvals[C].statementIds).toHaveLength(MAX_APPROVAL_STATEMENT_IDS);
    expect(t.approvals[C].statementIds!.at(-1)).toBe(many.at(-1));
  });

  it('kept text with ids reads in full; a list past the cap makes the circle strict, never trimmed silently', () => {
    forgetDeliveryApprovals(ME, CIRCLE);
    updateCircleTrust(ME, CIRCLE, (t) => {
      recordApproval(t, B, { origin: 'statement' });
      noteConfirmingStatements(t, B, [ID1, ID2]);
    });
    expect(readCircleTrust(ME, CIRCLE).approvals[B].statementIds).toEqual([ID1, ID2]);
    expect(trustStrict(ME, CIRCLE)).toBe(false);
    const tooMany = Array.from({ length: MAX_APPROVAL_STATEMENT_IDS + 1 }, (_, i) => `${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`);
    localStorage.setItem(`pingolin.circle_delivery_approvals.${ME}`, JSON.stringify({ [CIRCLE]: { v: 2, approvals: { [B]: { origin: 'statement', at: 1, statementIds: tooMany } } } }));
    expect(trustStrict(ME, CIRCLE)).toBe(true);
  });
});
