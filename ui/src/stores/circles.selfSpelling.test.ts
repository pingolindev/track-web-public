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

/**
 * Every user-id equality goes through the canonical spelling: a server that
 * spells this account otherwise in a list (upper case, or 32 hex with no
 * hyphens) gets the same answers as for the canonical spelling. The rotation
 * wraps our slot to our own key and doesn't abort; the owner flags, the
 * hand-over read-back and the invitation check read the same. An id that
 * isn't a UUID matches nobody, and fails closed.
 */

const { wrapSpy, pinSpy, apiGetMock, apiPostMock, OWN_KEY_HEX, SERVER_SELF_KEY, SELF_ID, MEMBER_ID, MEMBER_KEY, account } = vi.hoisted(() => ({
  account: { id: 'abcdef12-3456-4789-abcd-ef0123456789' },
  pinSpy: vi.fn((..._args: unknown[]) => ({ state: 'Matched' })),
  OWN_KEY_HEX: 'aa'.repeat(32),
  SERVER_SELF_KEY: 'bb'.repeat(32),
  SELF_ID: 'abcdef12-3456-4789-abcd-ef0123456789',
  MEMBER_ID: 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddd',
  MEMBER_KEY: 'cc'.repeat(32),
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  wrapSpy: vi.fn(
    (
      _circleId: string,
      recipientKeyHex: string,
      _options?: { senderUserId?: string; recipientUserId?: string; recipientSigningPubkeyHex?: string; keyVersion?: number; domain?: string; signCircleId?: string },
    ) => ({
      encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
      ephemeralPublicKey: `ephem-${recipientKeyHex.slice(0, 8)}`,
      wrapSignature: 'sig',
    }),
  ),
}));

// The classical path: this file's mocks know no seals, and the writers' own tests cover sealing.
vi.mock('../lib/pqWriters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/pqWriters')>()),
  pqSealWritersEnabled: () => false,
  pqSealAloneWritersEnabled: () => false,
}));
vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => false,
  getMyPublicKeyHex: () => OWN_KEY_HEX,
  prepareCircleCreation: () => ({ tempCircleId: 'temp-circle-id' }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  wrapCircleKeyForMember: wrapSpy,
  createKeyChainLink: () => ({ nonce: 'kn', ciphertext: 'kc' }),
  finalizeCircleCreation: () => {},
  pinMemberKeys: pinSpy,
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
  verifyMembershipStatementSignature: () => true,
  membershipStatementMldsaHalfStands: () => true,
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
  getActiveKeyVersion: () => 1,
  noteCircleKeyVersion: () => {},
  storeCircleKey: () => {},
  deleteCircleKey: () => false,
  decryptDataV2: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  initCrypto: async () => {},
  hasUserKeys: () => true,
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('../lib/recordedRotation', async () => ({
  ...(await vi.importActual<typeof import('../lib/recordedRotation')>('../lib/recordedRotation')),
  transitionPlan: () => null,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: account.id }), keysLoaded: () => true },
}));

vi.mock('../lib/previousIdentities', () => ({
  ensurePreviousIdentities: async () => {},
}));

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
    circleHasRefreshRecords: () => false,
    refreshEligibility: () => ({ ok: false, reason: 'legacy' }),
  }),
}));

import { circlesStore } from './circles';
import { readCircleTrust, recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

const CIRCLE = 'c1c1e0ab-0000-4000-8000-000000000001';
const upper = (id: string) => id.toUpperCase();
const bare = (id: string) => id.replace(/-/g, '');

/** member-public-keys and the roster both list this account as `self`, and the member; the circle's owner is `owner` (this account unless said). */
const serverListing = (self: string, owner = self) => (url: string) => {
  const rows = [
    { user_id: self, sharing_public_key: SERVER_SELF_KEY, signing_public_key: 'dd'.repeat(32), key_version: 1, can_rotate_keys: true },
    { user_id: MEMBER_ID, sharing_public_key: MEMBER_KEY, signing_public_key: 'ee'.repeat(32), key_version: 1 },
  ];
  if (url.includes('member-public-keys')) return Promise.resolve({ success: true, data: rows });
  if (url.includes('/members')) {
    return Promise.resolve({
      success: true,
      data: {
        items: rows.map((m) => ({ ...m, role: m.user_id === owner ? 'owner' : m.user_id === self ? 'admin' : 'member' })),
        has_more: false,
      },
    });
  }
  if (url.endsWith('/api/v1/circles')) {
    return Promise.resolve({ success: true, data: { items: [{ id: CIRCLE, owner_id: owner, key_version: 1, member_count: 2 }] } });
  }
  return Promise.resolve({ success: true, data: [] });
};

describe('a server that spells this account otherwise gets the same answers', () => {
  beforeEach(() => {
    wrapSpy.mockClear();
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    account.id = SELF_ID;
    updateCircleTrust(SELF_ID, CIRCLE, (t) => recordApproval(t, MEMBER_ID, { origin: 'pre-round-2' }));
  });

  it('this account\'s own id in another spelling (as nothing past sign-in hands it) still finds itself on the list: rotates with its own key', async () => {
    account.id = bare(SELF_ID);
    apiGetMock.mockImplementation(serverListing(SELF_ID));
    apiPostMock.mockResolvedValue({ success: true, data: { key_version: 2, key_rotation_needed: false } });
    await circlesStore.rotateCircleKeys(CIRCLE);
    expect(apiPostMock.mock.calls.filter(([url]) => String(url).endsWith('/rotate-keys'))).toHaveLength(1);
    expect(wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === SELF_ID)?.[1]).toBe(OWN_KEY_HEX);
  });

  it('…and its own row in the member list says whether it may rotate', async () => {
    account.id = bare(SELF_ID);
    apiGetMock.mockImplementation(serverListing(SELF_ID, MEMBER_ID));
    const list = await circlesStore.fetchCircles();
    expect(list.find((c) => c.id === CIRCLE)?.canRotateKeys, 'not the owner').toBe(false);
    await circlesStore.fetchMembers(CIRCLE);
    expect(circlesStore.circles().find((c) => c.id === CIRCLE)?.canRotateKeys, 'its own row: an admin who may rotate').toBe(true);
  });

  it('a roster listing you in upper case or as 32 hex rotates with your own key and doesn\'t abort', async () => {
    for (const spelling of [upper(SELF_ID), bare(SELF_ID), bare(upper(SELF_ID))]) {
      wrapSpy.mockClear();
      apiPostMock.mockReset();
      apiGetMock.mockImplementation(serverListing(spelling));
      apiPostMock.mockResolvedValue({ success: true, data: { key_version: 2, key_rotation_needed: false } });

      await circlesStore.rotateCircleKeys(CIRCLE);

      const rotations = apiPostMock.mock.calls.filter(([url]) => String(url).endsWith('/rotate-keys'));
      expect(rotations, spelling).toHaveLength(1);
      const selfCall = wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === SELF_ID);
      expect(selfCall?.[1], `${spelling}: our slot is wrapped to our own key`).toBe(OWN_KEY_HEX);
      expect(wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === MEMBER_ID)?.[1], spelling).toBe(MEMBER_KEY);
      const body = rotations[0][1] as { member_keys: Array<{ user_id: string }> };
      expect(body.member_keys.map((k) => k.user_id).sort(), spelling).toEqual([SELF_ID, MEMBER_ID].sort());
    }
  });

  it('a self row whose id isn\'t a UUID matches nobody: nothing is wrapped for it, and no rotation goes', async () => {
    apiGetMock.mockImplementation(serverListing('not-a-uuid'));
    apiPostMock.mockResolvedValue({ success: true, data: { key_version: 2, key_rotation_needed: false } });
    await circlesStore.rotateCircleKeys(CIRCLE).catch(() => 'threw');
    expect(apiPostMock.mock.calls.filter(([url]) => String(url).endsWith('/rotate-keys'))).toEqual([]);
    expect(wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === 'not-a-uuid')).toBeUndefined();
  });

  it('the circle list\'s owner and the member list\'s own row read as this account under any spelling', async () => {
    for (const spelling of [upper(SELF_ID), bare(SELF_ID)]) {
      apiGetMock.mockImplementation(serverListing(spelling));
      const list = await circlesStore.fetchCircles();
      expect(list.find((c) => c.id === CIRCLE)?.isOwner, spelling).toBe(true);
      expect(list.find((c) => c.id === CIRCLE)?.canRotateKeys, spelling).toBe(true);
      const members = await circlesStore.fetchMembers(CIRCLE);
      expect(members.map((m) => m.id).sort(), spelling).toEqual([SELF_ID, MEMBER_ID].sort());
    }
    apiGetMock.mockImplementation(serverListing('not-a-uuid'));
    const list = await circlesStore.fetchCircles();
    expect(list.find((c) => c.id === CIRCLE)?.isOwner, 'an id that isn\'t a UUID is nobody').toBe(false);
  });

  it('a first key\'s sender is anchored on under any spelling of its id; one that isn\'t a UUID, never', async () => {
    apiGetMock.mockImplementation(serverListing(SELF_ID));
    await circlesStore.fetchMembers(CIRCLE);
    pinSpy.mockClear();
    circlesStore.anchorOnFirstKey(CIRCLE, 'not-a-uuid');
    expect(pinSpy).not.toHaveBeenCalled();
    circlesStore.anchorOnFirstKey(CIRCLE, bare(upper(MEMBER_ID)));
    expect(pinSpy).toHaveBeenCalledWith(CIRCLE, MEMBER_ID, MEMBER_KEY, 'ee'.repeat(32));
    expect(readCircleTrust(SELF_ID, CIRCLE).approvals[MEMBER_ID], 'approved by the canonical id').toBeTruthy();
  });
});
