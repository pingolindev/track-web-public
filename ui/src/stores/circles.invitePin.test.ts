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

// The trust records live in localStorage: an empty one here, as a fresh
// browser has (without one, every read is a read that threw, and nothing that
// depends on the records signs or delivers).
vi.hoisted(() => {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
});

// Signed invitations. Every invitation this browser sends carries a
// membership statement signed with the account's signing key, so any member's
// app can let the invitee in without asking:
//   - an address with an account and published keys → kind 1, naming exactly
//     that account and the keys looked up, plus the circle's current key
//     wrapped to them and signed;
//   - anything else → kind 2, naming the address.
// Keys that differ from what this browser pinned for that account (a reset,
// or a server swapping them) send nothing until the inviter has seen their
// number. A browser behind the circle signs nothing.
// Drives the real store `createInvite` with crypto/apiClient/auth mocked, and
// reads the statement back with the real parser.

const {
  wrapSpy,
  approveMock,
  pinMemberKeysMock,
  checkMock,
  getPinnedKeysMock,
  apiGetMock,
  apiPostMock, apiDeleteMock,
  held,
  authoritative,
  SELF_ID,
  RECIP_ID,
  RECIP_SHARING,
  RECIP_SIGNING,
  SUBSTITUTED,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  RECIP_ID: '22222222-2222-2222-2222-222222222222',
  RECIP_SHARING: 'cc'.repeat(32),   // the sharing key we pinned / expect
  RECIP_SIGNING: 'dd'.repeat(32),
  SUBSTITUTED: 'ee'.repeat(32),     // a different sharing key a malicious server supplies
  pinMemberKeysMock: vi.fn(),
  approveMock: vi.fn(),
  checkMock: vi.fn(),
  getPinnedKeysMock: vi.fn(),
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiDeleteMock: vi.fn(async () => ({ success: true, data: {} })),
  held: { version: 3 },
  authoritative: { real: true },
  // Records (circleId, recipientKeyHex, options); returns a well-formed wrap
  // bundle. The third parameter is declared so `c[2]` type-checks.
  wrapSpy: vi.fn((
    _circleId: string,
    recipientKeyHex: string,
    _options?: {
      senderUserId?: string;
      recipientUserId?: string;
      recipientSigningPubkeyHex?: string;
      keyVersion?: number;
      domain?: string;
    },
  ) => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: `ephem-${recipientKeyHex.slice(0, 8)}`,
    wrapSignature: 'sig',
  })),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  getSigningPublicKeyHex: () => 'bb'.repeat(32),
  hasAuthoritativeSigningKey: () => authoritative.real,
  // The statement is signed by the account's key; any 64 bytes do here.
  signMembershipStatement: () => 'ab'.repeat(64),
  verifyMembershipStatementSignature: () => true,
  membershipStatementMldsaHalfStands: () => true,
  wrapCircleKeyForMember: wrapSpy,
  pinMemberKeys: pinMemberKeysMock,
  checkMemberKeys: checkMock,
  approveMemberKeyChange: approveMock,
  getPinnedKeys: getPinnedKeysMock,
  // The send side compares against the circle pin, else the identity pin.
  getPinnedKeysOrIdentity: getPinnedKeysMock,
  getIdentityPin: () => null,
  computeSafetyNumber: () => '12345 67890',
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  getActiveKeyVersion: () => held.version,
  noteCircleKeyVersion: () => {},
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
  // Remaining exports circles.ts imports (unused by the invite path, but present
  // so the module import resolves).
  storeCircleKey: () => {},
  deleteCircleKey: () => false,
  decryptDataV2: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  prepareCircleCreation: () => ({ tempCircleId: 'temp' }),
  finalizeCircleCreation: () => {},
  createKeyChainLink: () => ({ nonce: 'kn', ciphertext: 'kc' }),
  initCrypto: async () => {},
  hasUserKeys: () => true,
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiPut: vi.fn(),
  apiDelete: apiDeleteMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  // The store retries transient failures by itself; one try here.
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID, email: 'me@example.com' }), keysLoaded: () => true },
}));

// A circle this account's records import found no records for: the rules for a
// circle without records. With no records engine at all, nothing is signed.
vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  importRefreshRecords: async () => null,
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  refreshRecords: () => ({
    sealingDecision: () => ({ kind: 'legacy' }),
    sealingVersion: () => null,
    chainRole: () => undefined,
    removedAbove: () => false,
  }),
}));

// Imported after the mocks are registered (vi.mock is hoisted above this line).
import { circlesStore } from './circles';
import { noteRemoval, readLedger } from '../lib/refreshLedger';
import { __forgetCircleNamesForTests, __setPendingChangesOnForTests, noteCircleName } from './pendingChanges';
import { forgetDeliveryApprovals, readCircleTrust } from '../lib/deliveryApprovals';
import { parseStatementHex } from '../lib/membershipStatement';

const CIRCLE = 'c1c1c1c1-0000-4000-8000-000000000001';

describe('signed invitations', () => {
  beforeEach(() => {
    wrapSpy.mockClear();
    approveMock.mockClear();
    pinMemberKeysMock.mockReset();
    checkMock.mockReset();
    checkMock.mockReturnValue({ state: 'NewPinning', previousPinnedAt: 0 });
    getPinnedKeysMock.mockReset();
    getPinnedKeysMock.mockReturnValue(null); // default: unpinned
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    apiPostMock.mockResolvedValue({ success: true, data: { invite_token: 'tok' } });
    held.version = 3;
    authoritative.real = true;
    forgetDeliveryApprovals(SELF_ID, CIRCLE);
  });

  /** /users/public-key → `lookup`; /api/v1/circles → the circle at `version`. */
  const server = (lookup: unknown, version = 3) =>
    apiGetMock.mockImplementation((url: string) => {
      // "No account" is a 200 with nulls, as the server answers it (a failure
      // is no answer at all, which waits).
      if (url.includes('/users/public-key')) return Promise.resolve(lookup ? { success: true, data: lookup } : { success: true, data: { sharing_public_key: null } });
      if (url.endsWith('/api/v1/circles')) {
        return Promise.resolve({ success: true, data: { items: [{ id: CIRCLE, owner_id: SELF_ID, key_version: version }] } });
      }
      return Promise.resolve({ success: true, data: [] });
    });

  const account = { sharing_public_key: RECIP_SHARING, user_id: RECIP_ID, signing_public_key: RECIP_SIGNING };
  const lastInviteBody = () => apiPostMock.mock.calls[0][1] as Record<string, unknown>;
  const statement = () => parseStatementHex(String(lastInviteBody().statement));

  it('an account with keys: kind 1 naming exactly that account and those keys, at the circle’s current version', async () => {
    server(account);

    const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com', 'Friends');

    expect(res.success).toBe(true);
    expect(lastInviteBody().statement_signature).toBe('ab'.repeat(64));
    expect(statement()).toMatchObject({
      kind: 1,
      circleId: CIRCLE,
      signerUserId: SELF_ID,
      atVersion: 3,
      subjectUserId: RECIP_ID,
      subjectSharingKeyHex: RECIP_SHARING,
      subjectSigningKeyHex: RECIP_SIGNING,
    });
  });

  it('…and carries the current key wrapped to them and SIGNED (member-wrap domain, current version)', async () => {
    server(account);

    await circlesStore.createInvite(CIRCLE, 'friend@example.com');

    expect(wrapSpy).toHaveBeenCalledTimes(1);
    const [, recipientKey, opts] = wrapSpy.mock.calls[0];
    expect(recipientKey).toBe(RECIP_SHARING);
    expect(opts).toMatchObject({
      senderUserId: SELF_ID,
      recipientUserId: RECIP_ID,
      recipientSigningPubkeyHex: RECIP_SIGNING,
      keyVersion: 3,
      domain: 'pingolin.sig.v1.circle_member_wrap',
    });
    expect(lastInviteBody().wrap_signature).toBe('sig');
  });

  it('the invitation is recorded as this browser’s invitee — by its statement id, account and expiry, never as an approval — and the invitee pinned', async () => {
    server(account);

    await circlesStore.createInvite(CIRCLE, 'friend@example.com');

    const trust = readCircleTrust(SELF_ID, CIRCLE);
    const s = statement()!;
    expect(trust.invitees).toEqual({ [s.statementId.toLowerCase()]: { userId: RECIP_ID, expiresAt: s.expiresAt * 1000 } });
    // Not an approval: no roster pass can retire someone who is not a member yet.
    expect(trust.approvals[RECIP_ID]).toBeUndefined();
    expect(pinMemberKeysMock).toHaveBeenCalledWith(CIRCLE, RECIP_ID, RECIP_SHARING, RECIP_SIGNING);
  });

  it('an invitation of someone this person removed before takes the removal back; a removal made after it stays', async () => {
    server(account);
    noteRemoval(SELF_ID, CIRCLE, RECIP_ID, 1000);
    await circlesStore.createInvite(CIRCLE, 'friend@example.com');
    expect(readLedger(SELF_ID, CIRCLE)!.removals).toEqual([]);
    noteRemoval(SELF_ID, CIRCLE, RECIP_ID, 9_999_999_999);
    await circlesStore.createInvite(CIRCLE, 'friend@example.com');
    expect(readLedger(SELF_ID, CIRCLE)!.removals.map((r) => r.userId)).toEqual([RECIP_ID]);
  });

  it('withdrawing the re-invite that took a removal back notes the removal again, as it was', async () => {
    server(account);
    noteRemoval(SELF_ID, CIRCLE, RECIP_ID, 1000);
    await circlesStore.createInvite(CIRCLE, 'friend@example.com');
    expect(readLedger(SELF_ID, CIRCLE)!.removals).toEqual([]);
    const statementHex = String(lastInviteBody().statement);
    apiGetMock.mockImplementation((url: string) => Promise.resolve(url.endsWith('/invites')
      ? { success: true, data: [{ id: 'inv-1', invite_type: 'email', status: 'pending', created_day_bucket: 20000, expires_day_bucket: 20007, has_encrypted_key: true, statement: statementHex }] }
      : { success: true, data: [] }));
    await circlesStore.fetchPendingInvites(CIRCLE);
    expect(await circlesStore.revokeInvite(CIRCLE, 'inv-1')).toEqual({ success: true });
    expect(readLedger(SELF_ID, CIRCLE)!.removals).toEqual([{ userId: RECIP_ID, at: 1000 }]);
  });

  it('…and "It\'s not them" to its renewal (a withdrawal too) notes the removal again', async () => {
    server(account);
    noteRemoval(SELF_ID, CIRCLE, RECIP_ID, 1000);
    await circlesStore.createInvite(CIRCLE, 'friend@example.com');
    expect(readLedger(SELF_ID, CIRCLE)!.removals).toEqual([]);
    const res = await circlesStore.answerQuestion({
      kind: 'renew', circleId: CIRCLE, circleName: 'Friends', userId: RECIP_ID, name: 'Friend',
      sharingKeyHex: RECIP_SHARING, signingKeyHex: RECIP_SIGNING, number: '1',
      renewInviteId: 'inv-2', renewStatementHex: String(lastInviteBody().statement), renewSignatureHex: String(lastInviteBody().statement_signature),
    }, false);
    expect(res.ok).toBe(true);
    expect(readLedger(SELF_ID, CIRCLE)!.removals).toEqual([{ userId: RECIP_ID, at: 1000 }]);
  });

  it('an invitation the server refuses records nothing', async () => {
    server(account);
    apiPostMock.mockResolvedValue({ success: false, error: 'nope' });

    const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com');

    expect(res.success).toBe(false);
    const trust = readCircleTrust(SELF_ID, CIRCLE);
    expect(trust.invitees).toEqual({});
    expect(trust.approvals[RECIP_ID]).toBeUndefined();
    expect(pinMemberKeysMock).not.toHaveBeenCalled();
  });

  it('no account (or no published keys): kind 2 naming the normalized address, and no key sent', async () => {
    server(null);

    const res = await circlesStore.createInvite(CIRCLE, '  New.Person@Example.COM ');

    expect(res.success).toBe(true);
    expect(statement()).toMatchObject({ kind: 2, subjectEmail: 'new.person@example.com', atVersion: 3 });
    expect(wrapSpy).not.toHaveBeenCalled();
    expect(lastInviteBody().encrypted_circle_key).toBeUndefined();
    const s = statement()!;
    expect(readCircleTrust(SELF_ID, CIRCLE).invitees).toEqual({ [s.statementId.toLowerCase()]: { userId: null, expiresAt: s.expiresAt * 1000 } });

    // An account that has not published both keys is invited by address too,
    // exactly as the server checks it.
    apiPostMock.mockClear();
    server({ user_id: RECIP_ID, sharing_public_key: RECIP_SHARING });
    await circlesStore.createInvite(CIRCLE, 'friend@example.com');
    expect(statement()).toMatchObject({ kind: 2, subjectEmail: 'friend@example.com' });
  });

  it('a plus address is looked up as itself: `+` goes out as %2B, never as a space', async () => {
    server(account);

    await circlesStore.createInvite(CIRCLE, 'someone+tag@example.com');

    const url = String(apiGetMock.mock.calls.map((c) => c[0]).find((u) => String(u).includes('/users/public-key')));
    expect(url).toBe('/api/v1/users/public-key?email=someone%2Btag%40example.com');
    // The server reads the query form-urlencoded, where a bare `+` is a space:
    // this is what it gets from us, and what it would have got from a bare `+`.
    expect(new URLSearchParams(url.split('?')[1]).get('email')).toBe('someone+tag@example.com');
    expect(new URLSearchParams('email=someone+tag%40example.com').get('email'))
      .toBe('someone tag@example.com');
    // The account was found, so the invitation names it (kind 1), to the same address.
    expect(statement()).toMatchObject({ kind: 1, subjectUserId: RECIP_ID });
    expect(lastInviteBody().email).toBe('someone+tag@example.com');
  });

  it('keys that differ from the pin send NOTHING until the inviter has seen their number', async () => {
    server({ ...account, sharing_public_key: SUBSTITUTED });
    getPinnedKeysMock.mockReturnValue({ sharingPubkeyHex: RECIP_SHARING, signingPubkeyHex: RECIP_SIGNING, firstPinnedAt: 1, lastVerifiedAt: 1 });

    const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com');

    expect(res.success).toBe(false);
    expect(apiPostMock).not.toHaveBeenCalled();
    expect(wrapSpy).not.toHaveBeenCalled();
    expect(res.needsConfirmation).toMatchObject({
      userId: RECIP_ID,
      sharingKeyHex: SUBSTITUTED,
      signingKeyHex: RECIP_SIGNING,
      number: '12345 67890',
    });

    // "It's them": this browser pins the new keys, and only then does it send.
    circlesStore.confirmInvitee(CIRCLE, res.needsConfirmation!);
    expect(approveMock).toHaveBeenCalledWith(CIRCLE, RECIP_ID, SUBSTITUTED, RECIP_SIGNING);
    getPinnedKeysMock.mockReturnValue({ sharingPubkeyHex: SUBSTITUTED, signingPubkeyHex: RECIP_SIGNING, firstPinnedAt: 1, lastVerifiedAt: 2 });
    const again = await circlesStore.createInvite(CIRCLE, 'friend@example.com');
    expect(again.success).toBe(true);
    expect(statement()?.subjectSharingKeyHex).toBe(SUBSTITUTED);
  });

  it('a pinned person whose lookup comes back upper-cased, or without hyphens, with other keys gets "Is this really…?"', async () => {
    // Pins are kept by the canonical id; the send side asks for exactly that.
    const LETTERS = 'abcdef12-3456-4789-abcd-ef0123456789';
    getPinnedKeysMock.mockImplementation((_circle: string, userId: string) => (userId === LETTERS
      ? { sharingPubkeyHex: RECIP_SHARING, signingPubkeyHex: RECIP_SIGNING, firstPinnedAt: 1, lastVerifiedAt: 1 }
      : null));
    for (const spelling of [LETTERS.toUpperCase(), LETTERS.replace(/-/g, ''), LETTERS.toUpperCase().replace(/-/g, '')]) {
      apiPostMock.mockClear();
      wrapSpy.mockClear();
      server({ user_id: spelling, sharing_public_key: SUBSTITUTED, signing_public_key: RECIP_SIGNING });
      const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com');
      expect(res.success, spelling).toBe(false);
      expect(apiPostMock, spelling).not.toHaveBeenCalled();
      expect(wrapSpy, spelling).not.toHaveBeenCalled();
      expect(res.needsConfirmation, spelling).toMatchObject({ userId: LETTERS, sharingKeyHex: SUBSTITUTED });
    }
  });

  it('a lookup whose id isn\'t a UUID is no answer: nothing signed, wrapped or sent, and never an invitation by address', async () => {
    server({ user_id: 'not-a-uuid', sharing_public_key: RECIP_SHARING, signing_public_key: RECIP_SIGNING });
    // Nothing kept to go out later either (the switch off): "couldn't check".
    __setPendingChangesOnForTests(false);
    try {
      const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com');
      expect(res).toMatchObject({ success: false, couldNotCheck: true });
      expect(apiPostMock).not.toHaveBeenCalled();
      expect(wrapSpy).not.toHaveBeenCalled();
      expect(pinMemberKeysMock).not.toHaveBeenCalled();
    } finally {
      __setPendingChangesOnForTests(null);
    }
  });

  it('a browser behind the circle signs nothing: "Waiting to sync"', async () => {
    server(account, 4); // the circle moved to v4; this browser holds v3

    // Refused, with nothing kept (the switch off); kept to go out later
    // instead: pendingKinds.circles.test.ts.
    __setPendingChangesOnForTests(false);
    try {
      const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com');

      expect(res).toMatchObject({ success: false, waitingToSync: true });
      expect(apiPostMock).not.toHaveBeenCalled();
      expect(wrapSpy).not.toHaveBeenCalled();
    } finally {
      __setPendingChangesOnForTests(null);
    }
  });

  it('with only the stand-in signing key nothing is signed or sent', async () => {
    server(account);
    authoritative.real = false;

    const res = await circlesStore.createInvite(CIRCLE, 'friend@example.com');

    expect(res.success).toBe(false);
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  // The circle's name goes in the clear only to an address with no account, for
  // the server to put in their invitation e-mail, which is all they can read
  // before they sign up. The caller hands in the name it shows: the store's own
  // `circles()` is filled only by MapView (`replaceCircles`) and by the store's
  // own re-reads, so it can be empty or late.
  it('sends the circle name the caller holds, in the clear, to an address with no account', async () => {
    server(null);

    const res = await circlesStore.createInvite(CIRCLE, 'new-person@example.com', 'Friends');
    expect(res.success).toBe(true);
    expect(statement()).toMatchObject({ kind: 2 });
    expect(lastInviteBody().circle_name).toBe('Friends');
  });

  it('sends no name to an account with keys: they see who invited them until they join', async () => {
    server(account);

    const res = await circlesStore.createInvite(CIRCLE, 'other@example.com', 'Friends');
    expect(res.success).toBe(true);
    expect(statement()).toMatchObject({ kind: 1 });
    expect('circle_name' in lastInviteBody()).toBe(false);
  });

  it('sends no name to a keyless account, though it is invited by address (kind 2): "no account" decides, not the kind', async () => {
    server({ sharing_public_key: null, user_id: RECIP_ID, signing_public_key: null });

    const res = await circlesStore.createInvite(CIRCLE, 'keyless@example.com', 'Friends');
    expect(res.success).toBe(true);
    expect(statement()).toMatchObject({ kind: 2 });
    expect('circle_name' in lastInviteBody()).toBe(false);
  });

  it('sends no name when the lookup gave no answer (a refusal it goes on without)', async () => {
    apiGetMock.mockImplementation((url: string) => {
      if (url.includes('/users/public-key')) return Promise.resolve({ success: false, status: 404, error: 'not found' });
      if (url.endsWith('/api/v1/circles')) {
        return Promise.resolve({ success: true, data: { items: [{ id: CIRCLE, owner_id: SELF_ID, key_version: 3 }] } });
      }
      return Promise.resolve({ success: true, data: [] });
    });

    const res = await circlesStore.createInvite(CIRCLE, 'unknown@example.com', 'Friends');
    expect(res.success).toBe(true);
    expect(statement()).toMatchObject({ kind: 2 });
    expect('circle_name' in lastInviteBody()).toBe(false);
  });

  it('falls back to a name this page could read, as MapView mirrors the list and notes its readable names', async () => {
    server(null);
    circlesStore.replaceCircles([
      { id: CIRCLE, name: 'Friends', memberCount: 2, isOwner: true, keyRotationNeeded: false, keyVersion: 3, canRotateKeys: true },
    ]);
    noteCircleName(CIRCLE, 'Friends');
    try {
      const res = await circlesStore.createInvite(CIRCLE, 'new-person@example.com');
      expect(res.success).toBe(true);
      expect(lastInviteBody().circle_name).toBe('Friends');
    } finally {
      circlesStore.replaceCircles([]);
      __forgetCircleNamesForTests();
    }
  });

  it('a circle this page can\'t read sends no circle_name, never the list\'s placeholder', async () => {
    // Without a name the e-mail to someone with no account must not say "Locked circle":
    // MapView mirrors a locked circle with its placeholder, and notes no name for it.
    server(null);
    circlesStore.replaceCircles([
      { id: CIRCLE, name: 'Locked circle', memberCount: 2, isOwner: true, keyRotationNeeded: false, keyVersion: 3, canRotateKeys: true },
    ]);
    try {
      const res = await circlesStore.createInvite(CIRCLE, 'new-person@example.com');
      expect(res.success).toBe(true);
      expect('circle_name' in lastInviteBody()).toBe(false);
    } finally {
      circlesStore.replaceCircles([]);
    }
  });

  it('replaceCircles keeps a canRotateKeys grant already learned for a circle', () => {
    const base = { name: 'Friends', memberCount: 2, isOwner: false, keyRotationNeeded: false, keyVersion: 1 };
    try {
      circlesStore.replaceCircles([{ id: 'circle-1', ...base, canRotateKeys: true }]);
      // The 20 s poll re-mirrors with the conservative default; the grant survives.
      circlesStore.replaceCircles([{ id: 'circle-1', ...base, canRotateKeys: false }, { id: 'circle-2', ...base, canRotateKeys: false }]);
      expect(circlesStore.circles().map((c) => [c.id, c.canRotateKeys])).toEqual([['circle-1', true], ['circle-2', false]]);
    } finally {
      circlesStore.replaceCircles([]);
    }
  });

  it('omits circle_name rather than sending an empty one when nobody knows the name', async () => {
    server(null);

    const res = await circlesStore.createInvite(CIRCLE, 'new-person@example.com', '');
    expect(res.success).toBe(true);
    expect('circle_name' in lastInviteBody()).toBe(false);
  });
});

describe('Manage Invites\' read of a circle\'s invitations', () => {
  it('a refused or failed read is null, never an empty list "No pending invites" would read as none sent', async () => {
    apiGetMock.mockImplementationOnce(() => Promise.resolve({ success: false, error: 'Circle not found or you\'re not a member', status: 404 }));
    expect(await circlesStore.fetchPendingInvites(CIRCLE)).toBeNull();
    apiGetMock.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    expect(await circlesStore.fetchPendingInvites(CIRCLE)).toBeNull();
  });

  it('a read that answers is the list, empty or not', async () => {
    apiGetMock.mockImplementationOnce(() => Promise.resolve({ success: true, data: [] }));
    expect(await circlesStore.fetchPendingInvites(CIRCLE)).toEqual([]);
    apiGetMock.mockImplementationOnce(() => Promise.resolve({ success: true, data: [
      { id: 'inv-9', invite_type: 'email', target_email: 'a@example.com', status: 'pending', created_day_bucket: 20000, expires_day_bucket: 20007, has_encrypted_key: false },
    ] }));
    expect((await circlesStore.fetchPendingInvites(CIRCLE))?.map((i) => [i.id, i.email])).toEqual([['inv-9', 'a@example.com']]);
  });
});
