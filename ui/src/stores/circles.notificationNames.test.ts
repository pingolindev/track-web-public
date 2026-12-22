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

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Names in notifications: one name map for every circle the person is in.
//
// `members()` holds one circle (the last one fetched), so the place-alert
// evaluator can't name people from it. The map is filled by each circle's roster
// pass (syncMembership runs one per circle per page load), from the names this
// browser opened itself, for the members the pass shows, and nobody else. Never
// the plaintext a server sends, only confirmed members, and a miss reads the
// roster again once.
//
// Same harness as circles.memberNames.test.ts: the real store, with crypto /
// apiClient / auth mocked.

const { apiGetMock, decryptMock, hasKeyMock, SELF_ID, ALICE_ID, BOB_ID, STRANGER_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  BOB_ID: '55555555-5555-5555-5555-555555555555',
  STRANGER_ID: '44444444-4444-4444-4444-444444444444',
  apiGetMock: vi.fn(),
  decryptMock: vi.fn(),
  hasKeyMock: vi.fn(),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: hasKeyMock,
  hasCircleKey: hasKeyMock,
  decryptDataV2: decryptMock,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: 'temp-circle-id' }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  wrapCircleKeyForMember: () => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: 'ep',
    wrapSignature: 'sig',
  }),
  createKeyChainLink: () => ({ nonce: 'kn', ciphertext: 'kc' }),
  finalizeCircleCreation: () => {},
  pinMemberKeys: () => ({ state: 'Matched' }),
  getPinnedKeys: () => null,
  checkMemberKeys: () => ({ state: 'Matched', previousPinnedAt: 0 }),
  getPinnedKeysOrIdentity: () => null,
  getIdentityPin: () => null,
  computeSafetyNumber: () => '',
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  approveMemberKeyChange: () => {},
  retainMemberPins: () => 0,
  forgetCircle: () => {},
  signOwnWrap: () => null,
  verifyWrap: () => false,
  getSigningPublicKeyHex: () => 'dd'.repeat(32),
  hasAuthoritativeSigningKey: () => true,
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
  getActiveKeyVersion: () => 1,
  noteCircleKeyVersion: () => {},
  storeCircleKey: () => {},
  deleteCircleKey: () => false,
  initCrypto: async () => {},
  hasUserKeys: () => true,
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID }), keysLoaded: () => true },
}));

import { circlesStore, type Circle } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

// A fresh circle per test: a pass, its names and its "read again" gap are per circle.
let circleSeq = 0;
const newCircleId = () => `66666666-0000-0000-0000-${String(++circleSeq).padStart(12, '0')}`;

/** A roster row as the members endpoint serves it: a sealed name, and no plaintext beside it. */
const member = (userId: string, sealedName: string, extra: object = {}) => ({
  user_id: userId,
  role: 'member',
  encrypted_display_name: { nonce: `n-${sealedName}`, ciphertext: sealedName },
  sharing_public_key: 'cc'.repeat(32),
  signing_public_key: 'dd'.repeat(32),
  ...extra,
});

const page = (items: object[]) => ({ success: true, data: { items, has_more: false } });

/** Each circle's roster, as the server answers it now. */
const rosters = new Map<string, object[]>();
let rosterReads: string[] = [];

/** A sealed name opens to the name it stands for here; "sealed:<name>" is the fixture's spelling. */
const opens = (ciphertext: string) => ciphertext.replace(/^sealed:/, '');

const approve = (circleId: string, userId: string) =>
  updateCircleTrust(SELF_ID, circleId, (t) => recordApproval(t, userId, { origin: 'pre-round-2' }));

const circle = (id: string): Circle => ({
  id,
  name: 'circle',
  memberCount: 2,
  isOwner: false,
  keyRotationNeeded: false,
  keyVersion: 1,
  canRotateKeys: false,
});

describe('names in notifications: one name map for every circle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rosters.clear();
    rosterReads = [];
    hasKeyMock.mockReturnValue(true);
    decryptMock.mockImplementation((_circle: string, blob: { ciphertext: string }, tag: string) => {
      if (tag !== 'display_name' || !blob.ciphertext.startsWith('sealed:')) throw new Error('will not open');
      return opens(blob.ciphertext);
    });
    apiGetMock.mockImplementation(async (url: string) => {
      const m = url.match(/^\/api\/v1\/circles\/([^/]+)\/members\?/);
      // Whatever else a pass reads afterwards is not this test's business.
      if (!m) return { success: false, error: 'not served here' };
      rosterReads.push(m[1]);
      return page(rosters.get(m[1]) ?? []);
    });
  });

  it("names every circle's members from the passes the page runs at load, not from the one circle on screen", async () => {
    const family = newCircleId();
    const work = newCircleId();
    approve(family, ALICE_ID);
    approve(work, ALICE_ID);
    approve(work, BOB_ID);
    rosters.set(family, [member(ALICE_ID, 'sealed:Alice')]);
    rosters.set(work, [member(ALICE_ID, 'sealed:Alice W.'), member(BOB_ID, 'sealed:Bob')]);

    await circlesStore.syncMembership([circle(family), circle(work)]);

    expect(circlesStore.memberName(family, ALICE_ID)).toBe('Alice');
    expect(circlesStore.memberName(work, ALICE_ID), "each circle keeps its own name for a person").toBe('Alice W.');
    expect(circlesStore.memberName(work, BOB_ID)).toBe('Bob');
    // Bob is in Work only: a row naming no circle still finds him.
    expect(circlesStore.memberNameAnywhere(BOB_ID)).toBe('Bob');
    // Any spelling of the id.
    expect(circlesStore.memberName(work, BOB_ID.toUpperCase())).toBe('Bob');
    // And none of it came through members(), which holds one circle.
    expect(circlesStore.members()).toEqual([]);
  });

  it('never names anyone from a plaintext name, even where the member list falls back to one', async () => {
    // People no other test names: the map spans every circle the page has read.
    const carol = '77777777-7777-7777-7777-777777777777';
    const dave = '88888888-8888-8888-8888-888888888888';
    const c = newCircleId();
    approve(c, carol);
    approve(c, dave);
    rosters.set(c, [
      // A sealed name that will not open here, with the server's plaintext beside it.
      member(carol, 'garbage', { display_name: 'Mallory (from the server)' }),
      // No sealed name at all: a plaintext name only.
      { ...member(dave, 'x'), encrypted_display_name: undefined, display_name: 'Dave (plaintext)' },
    ]);

    const listed = await circlesStore.fetchMembers(c);

    // The member list keeps its fallbacks (unchanged)...
    expect(listed.map((m) => m.name).sort()).toEqual(['Dave (plaintext)', 'Mallory (from the server)']);
    // ...the notification names never take them.
    expect(circlesStore.memberName(c, carol)).toBeNull();
    expect(circlesStore.memberName(c, dave)).toBeNull();
    expect(circlesStore.memberNameAnywhere(carol)).toBeNull();
    expect(circlesStore.memberNameAnywhere(dave)).toBeNull();
  });

  it('never names anyone without the circle key', async () => {
    const c = newCircleId();
    approve(c, ALICE_ID);
    hasKeyMock.mockReturnValue(false);
    rosters.set(c, [member(ALICE_ID, 'sealed:Alice')]);

    await circlesStore.confirmCircleRoster(c);

    expect(circlesStore.memberName(c, ALICE_ID)).toBeNull();
  });

  it('names only members this browser confirms: someone the server lists and nobody vouched for stays unnamed', async () => {
    const c = newCircleId();
    approve(c, ALICE_ID);
    rosters.set(c, [member(ALICE_ID, 'sealed:Alice'), member(STRANGER_ID, 'sealed:Trudy')]);

    await circlesStore.confirmCircleRoster(c);

    expect(circlesStore.memberName(c, ALICE_ID)).toBe('Alice');
    expect(circlesStore.memberName(c, STRANGER_ID)).toBeNull();
    expect(circlesStore.memberNameAnywhere(STRANGER_ID)).toBeNull();
  });

  it('a miss reads the roster again ONCE, and names someone confirmed since', async () => {
    const c = newCircleId();
    approve(c, ALICE_ID);
    rosters.set(c, [member(ALICE_ID, 'sealed:Alice')]);
    await circlesStore.confirmCircleRoster(c);
    expect(circlesStore.memberName(c, BOB_ID)).toBeNull();

    // Bob joins, and is confirmed by the time a row about him arrives.
    approve(c, BOB_ID);
    rosters.set(c, [member(ALICE_ID, 'sealed:Alice'), member(BOB_ID, 'sealed:Bob')]);
    rosterReads = [];

    // Two rows about him at once: one read between them, both named.
    const [first, second] = await Promise.all([
      circlesStore.resolveMemberName(c, BOB_ID),
      circlesStore.resolveMemberName(c, BOB_ID),
    ]);
    expect([first, second]).toEqual(['Bob', 'Bob']);
    expect(rosterReads).toEqual([c]);

    // A known name reads nothing.
    expect(await circlesStore.resolveMemberName(c, ALICE_ID)).toBe('Alice');
    expect(rosterReads).toEqual([c]);
  });

  it('after that one read, a miss stays a miss ("A member") without reading the roster again', async () => {
    const c = newCircleId();
    approve(c, ALICE_ID);
    rosters.set(c, [member(ALICE_ID, 'sealed:Alice')]);
    await circlesStore.confirmCircleRoster(c);
    rosterReads = [];

    // Someone who left: no roster lists them.
    expect(await circlesStore.resolveMemberName(c, BOB_ID)).toBeNull();
    expect(await circlesStore.resolveMemberName(c, BOB_ID)).toBeNull();
    expect(await circlesStore.resolveMemberName(c, STRANGER_ID)).toBeNull();
    expect(rosterReads, 'one read per circle per minute, however many rows miss').toEqual([c]);
  });

  it("isMemberOfCircle answers from each circle's own pass: yes, no, or not known", async () => {
    const c = newCircleId();
    approve(c, ALICE_ID);
    expect(circlesStore.isMemberOfCircle(c, ALICE_ID), 'no pass yet: not known').toBeNull();

    rosters.set(c, [member(ALICE_ID, 'sealed:Alice'), member(STRANGER_ID, 'sealed:Trudy')]);
    await circlesStore.confirmCircleRoster(c);

    expect(circlesStore.isMemberOfCircle(c, ALICE_ID)).toBe(true);
    expect(circlesStore.isMemberOfCircle(c, ALICE_ID.toUpperCase())).toBe(true);
    // Listed, and not confirmed here.
    expect(circlesStore.isMemberOfCircle(c, STRANGER_ID)).toBe(false);
    // Not listed at all (joined after the pass): not known, so a circle-wide alert still fires.
    expect(circlesStore.isMemberOfCircle(c, BOB_ID)).toBeNull();
    expect(circlesStore.isMemberOfCircle(c, 'not-a-uuid')).toBeNull();
  });
});
