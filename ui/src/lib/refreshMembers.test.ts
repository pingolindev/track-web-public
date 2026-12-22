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
import sodiumInit from 'libsodium-wrappers-sumo';
import { initCrypto, membershipStatementDigest } from './crypto';
import { encodeStatement, INVITATION_LIFETIME_SECS } from './membershipStatement';
import type { MemberKeys, RosterEntry, Verdict } from './membershipConfirmation';
import { recordMembers } from './refreshMembers';
import { hex, readMember } from './refreshRules';

/** The members the records are judged against, read off a roster pass. */

await sodiumInit.ready;
const sodium = sodiumInit;
beforeAll(async () => {
  await initCrypto();
});

const CIRCLE = 'c1c1c1c1-2222-4333-8444-555555555555';
const ME = '0a0a0a0a-0000-4000-8000-00000000000a';
const B = '0b0b0b0b-0000-4000-8000-00000000000b';
const C = '0c0c0c0c-0000-4000-8000-00000000000c';
const D = '0d0d0d0d-0000-4000-8000-00000000000d';
const E = '0e0e0e0e-0000-4000-8000-00000000000e';

const keysOf = (n: number): MemberKeys => ({ sharingKeyHex: hex(new Uint8Array(32).fill(n)), signingKeyHex: hex(new Uint8Array(32).fill(n + 1)) });

function statementRow(signerSeed: number, subject: string, subjectKeys: MemberKeys) {
  const pair = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(signerSeed));
  const bytes = encodeStatement({
    kind: 1,
    circleId: CIRCLE,
    statementId: crypto.randomUUID(),
    signerUserId: ME,
    issuedAt: 1_790_000_000,
    expiresAt: 1_790_000_000 + INVITATION_LIFETIME_SECS,
    atVersion: 1,
    subjectUserId: subject,
    subjectSharingKeyHex: subjectKeys.sharingKeyHex,
    subjectSigningKeyHex: subjectKeys.signingKeyHex,
  });
  return { statementHex: hex(bytes), signatureHex: hex(sodium.crypto_sign_detached(membershipStatementDigest(bytes), pair.privateKey)) };
}

describe('the records\' members, from a roster pass', () => {
  it('everyone on the judged list; confirmed with the keys the pass confirmed; others with the listed keys; keyless with none', () => {
    const entries: RosterEntry[] = [
      { userId: ME, role: 'owner', keys: keysOf(1), wrapVersion: 3 },
      { userId: B, role: 'admin', keys: keysOf(3), wrapVersion: 3, invitation: statementRow(9, B, keysOf(3)) },
      { userId: C, role: 'member', keys: keysOf(5) },
      { userId: D, role: 'member' },
      { userId: E, role: 'member', keys: keysOf(7), wrapVersion: 2, vouches: [{ statementHex: 'zz', signatureHex: '00' }] },
      { userId: 'not-a-uuid', role: 'member', keys: keysOf(9) },
    ];
    const verdicts = new Map<string, Verdict>([
      [ME, { status: 'me' }],
      [B, { status: 'confirmed', receiveOnly: false, via: 'statement', keys: keysOf(3), statementBacked: true }],
      [C, { status: 'unconfirmable', why: 'signer-unconfirmed', kinds: [1] }],
      [D, { status: 'confirmed', receiveOnly: true, via: 'statement', statementBacked: true }],
      [E, { status: 'conflict', why: 'pin' }],
    ]);
    const mine = keysOf(11);
    const members = recordMembers({ entries, verdicts, me: ME, myKeys: mine });
    expect(members.map((m) => m.userId)).toEqual([ME, B, C, D, E]);
    const by = (id: string) => members.find((m) => m.userId === id)!;
    // Me: confirmed, with my own keys (not the listed ones).
    expect(by(ME)).toMatchObject({ confirmed: true, listed: true, listedRole: 'owner', serverSaysKeyless: false });
    expect(hex(by(ME).sharing!)).toBe(mine.sharingKeyHex);
    // B: confirmed with the pass's keys, its invitation read.
    expect(by(B)).toMatchObject({ confirmed: true, listedRole: 'admin' });
    expect(by(B).statements.length).toBe(1);
    expect(by(B).statements[0].subject).toBe(B);
    // C: not confirmed: the listed keys, unconfirmed; no wrap held.
    expect(by(C)).toMatchObject({ confirmed: false, serverSaysKeyless: true });
    expect(hex(by(C).signing!)).toBe(keysOf(5).signingKeyHex);
    // D: confirmed by the pass but with no keys published: keyless, never confirmed.
    expect(by(D).confirmed).toBe(false);
    expect(by(D).sharing).toBeUndefined();
    expect(readMember(by(D))).toMatchObject({ keyless: true, confirmed: false, listed: true });
    // E: a conflict: unconfirmed with the listed keys; a statement that doesn't read is no evidence.
    expect(by(E)).toMatchObject({ confirmed: false, statements: [] });
    // Every member reads (no confirmed member without keys).
    for (const m of members) expect(() => readMember(m)).not.toThrow();
  });

  it('the person\'s own confirmation counts only for a confirmed member, never for this account', () => {
    const entries: RosterEntry[] = [
      { userId: ME, role: 'owner', keys: keysOf(1), wrapVersion: 1 },
      { userId: B, role: 'member', keys: keysOf(3), wrapVersion: 1 },
      { userId: C, role: 'member', keys: keysOf(5), wrapVersion: 1 },
    ];
    const verdicts = new Map<string, Verdict>([
      [ME, { status: 'me' }],
      [B, { status: 'confirmed', receiveOnly: false, via: 'approval', keys: keysOf(3), statementBacked: false }],
      [C, { status: 'conflict', why: 'pin' }],
    ]);
    const members = recordMembers({ entries, verdicts, me: ME, myKeys: keysOf(1), personConfirmed: () => true });
    expect(members.map((m) => [m.userId, m.personConfirmedKeys])).toEqual([[ME, false], [B, true], [C, false]]);
    const none = recordMembers({ entries, verdicts, me: ME, myKeys: keysOf(1) });
    expect(none.every((m) => !m.personConfirmedKeys)).toBe(true);
  });

  it('this account without its keys known here: listed, unconfirmed, with the listed keys', () => {
    const members = recordMembers({
      entries: [{ userId: ME, role: 'member', keys: keysOf(1), wrapVersion: 1 }],
      verdicts: new Map([[ME, { status: 'me' }]]),
      me: ME,
      myKeys: null,
    });
    expect(members[0]).toMatchObject({ confirmed: false, listed: true });
    expect(hex(members[0].sharing!)).toBe(keysOf(1).sharingKeyHex);
  });
});

describe('at the member read: a statement whose signer is its subject', () => {
  /** A statement by `signer` about `subject` (kind 1 or 3), with a signature nobody checks here (the read only parses). */
  const about = (kind: 1 | 3, signer: string, subject: string, keys: MemberKeys) => ({
    statementHex: hex(encodeStatement({
      kind,
      circleId: CIRCLE,
      statementId: crypto.randomUUID(),
      signerUserId: signer,
      issuedAt: 1_790_000_000,
      expiresAt: kind === 3 ? 0 : 1_790_000_000 + INVITATION_LIFETIME_SECS,
      atVersion: 2,
      subjectUserId: subject,
      subjectSharingKeyHex: keys.sharingKeyHex,
      subjectSigningKeyHex: keys.signingKeyHex,
    })),
    signatureHex: '00'.repeat(64),
  });
  const kinds = (rows: ReturnType<typeof recordMembers>, uid: string) =>
    rows.find((m) => m.userId === uid)!.statements.map((st) => `${st.fields.kind}:${st.signer === st.subject ? 'self' : 'other'}`);

  it('is kept only when it is an admission on keys this device pinned for them (its own row: its current keys); every other one is dropped as read', () => {
    const mine = keysOf(11);
    const entries: RosterEntry[] = [
      // This account: its own admission of its current keys.
      { userId: ME, role: 'owner', keys: mine, wrapVersion: 3, vouches: [about(3, ME, ME, mine)] },
      // B: pinned with these keys; its own admission is kept, beside an invitation by me.
      { userId: B, role: 'admin', keys: keysOf(3), wrapVersion: 3, invitation: about(1, ME, B, keysOf(3)), vouches: [about(3, B, B, keysOf(3))] },
      // C: confirmed with the listed keys but no pin here: its own admission is dropped.
      { userId: C, role: 'admin', keys: keysOf(5), wrapVersion: 3, vouches: [about(3, C, C, keysOf(5))] },
      // D: pinned with other keys: dropped.
      { userId: D, role: 'admin', keys: keysOf(7), wrapVersion: 3, vouches: [about(3, D, D, keysOf(7))] },
      // E: pinned with these keys, but its own "invitation" (kind 1): dropped.
      { userId: E, role: 'admin', keys: keysOf(9), wrapVersion: 3, vouches: [about(1, E, E, keysOf(9))] },
    ];
    const verdicts = new Map<string, Verdict>([
      [ME, { status: 'me' }],
      [B, { status: 'confirmed', receiveOnly: false, via: 'approval', keys: keysOf(3), statementBacked: false }],
      [C, { status: 'confirmed', receiveOnly: false, via: 'approval', keys: keysOf(5), statementBacked: false }],
      [D, { status: 'conflict', why: 'pin' }],
      [E, { status: 'confirmed', receiveOnly: false, via: 'approval', keys: keysOf(9), statementBacked: false }],
    ]);
    const pins = new Map<string, MemberKeys>([[B, keysOf(3)], [D, keysOf(13)], [E, keysOf(9)]]);
    const rows = recordMembers({ entries, verdicts, me: ME, myKeys: mine, pinOf: (uid) => pins.get(uid) ?? null });
    expect(kinds(rows, ME), 'its own row, its current keys').toEqual(['3:self']);
    expect(kinds(rows, B), 'pinned').toEqual(['1:other', '3:self']);
    expect(kinds(rows, C), 'no pin').toEqual([]);
    expect(kinds(rows, D), 'pinned with other keys').toEqual([]);
    expect(kinds(rows, E), 'a self-invitation never').toEqual([]);
    // With only the stand-in signing key loaded, its own row isn't its current keys here: dropped too.
    expect(kinds(recordMembers({ entries, verdicts, me: ME, myKeys: null, pinOf: (uid) => pins.get(uid) ?? null }), ME)).toEqual([]);
  });
});
