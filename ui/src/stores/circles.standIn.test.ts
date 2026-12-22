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

// The members the refresh records are judged against, with only the stand-in
// signing key loaded: the signing key the list shows for this account is the
// server's word, so this account is not confirmed with it, and the list goes as
// not complete. What names us waits until the real key is here. Same pattern as
// circles.memberNames.test.ts: the real store, with crypto / apiClient / auth
// mocked.

const { apiGetMock, apiPutMock, inUseMock, realKeyMock, SELF_ID, ALICE_ID, CIRCLE_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '66666666-6666-6666-6666-666666666666',
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  inUseMock: vi.fn(),
  realKeyMock: vi.fn(),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: inUseMock,
  hasCircleKey: () => true,
  decryptDataV2: () => 'Alice Example',
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: 'temp-circle-id' }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  wrapCircleKeyForMember: () => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: 'ep',
    wrapSignature: 'sig',
  }),
  createKeyChainLink: () => ({ nonce: 'kn', ciphertext: 'kc' }),
  finalizeCircleCreation: () => true,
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
  hasAuthoritativeSigningKey: realKeyMock,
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
  apiPut: apiPutMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID, display_name: 'Me Myself' }), keysLoaded: () => true },
}));

import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';
import { hex } from '../lib/refreshRules';

const roster = (items: object[]) => ({ success: true, data: { items } });
const alice = {
  user_id: ALICE_ID,
  role: 'owner',
  encrypted_display_name: { nonce: 'n1', ciphertext: 'c1' },
  sharing_public_key: 'cc'.repeat(32),
  signing_public_key: 'ee'.repeat(32),
};
// The list shows a signing key for us that is not the one loaded here.
const me = { user_id: SELF_ID, role: 'member', sharing_public_key: 'aa'.repeat(32), signing_public_key: 'bb'.repeat(32), encrypted_display_name: { nonce: 'n2', ciphertext: 'c2' } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the records\' members with only the stand-in signing key loaded', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inUseMock.mockReturnValue(true);
    apiPutMock.mockResolvedValue({ success: true });
    apiGetMock.mockResolvedValue(roster([alice, me]));
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => recordApproval(t, ALICE_ID, { origin: 'pre-round-2' }));
  });

  it('the real key: we are confirmed with our own keys, and the list is complete', async () => {
    realKeyMock.mockReturnValue(true);
    await circlesStore.fetchMembers(CIRCLE_ID);
    const { members, complete } = circlesStore.recordMembersOf(CIRCLE_ID);
    const self = members.find((m) => m.userId === SELF_ID)!;
    expect(complete).toBe(true);
    expect(self.confirmed).toBe(true);
    expect(hex(self.signing!), 'the key loaded here').toBe('dd'.repeat(32));
  });

  it('the stand-in: we are listed with the list\'s keys, unconfirmed, and the list goes as not complete', async () => {
    realKeyMock.mockReturnValue(false);
    await circlesStore.fetchMembers(CIRCLE_ID);
    const { members, complete } = circlesStore.recordMembersOf(CIRCLE_ID);
    const self = members.find((m) => m.userId === SELF_ID)!;
    expect(complete).toBe(false);
    expect(self).toMatchObject({ confirmed: false, listed: true });
    expect(hex(self.signing!), 'the server\'s word, never confirmed').toBe('bb'.repeat(32));
    // A pass ran: the records wait on our key, which another pass won't bring.
    circlesStore.judgeRosterForRecords(CIRCLE_ID);
    await settle();
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    // The real key loads: the same pass's list is complete, and we are confirmed.
    realKeyMock.mockReturnValue(true);
    expect(circlesStore.recordMembersOf(CIRCLE_ID).complete).toBe(true);
    expect(circlesStore.recordMembersOf(CIRCLE_ID).members.find((m) => m.userId === SELF_ID)!.confirmed).toBe(true);
  });
});
