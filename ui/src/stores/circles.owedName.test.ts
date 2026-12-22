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

// A join into a circle with refresh records: its key is in use only once this
// browser has accepted the records, which the join's own upload of this
// account's encrypted name comes too early for. The name is owed, and goes
// after the import that puts the key in use; a pass that finds the list showing
// no name for us owes it too. The records ask for a pass when they wait on a
// list none judged. Same pattern as circles.memberNames.test.ts: the real
// store, with crypto / apiClient / auth mocked.

const { apiGetMock, apiPutMock, inUseMock, SELF_ID, ALICE_ID, CIRCLE_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  inUseMock: vi.fn(),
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

const roster = (items: object[]) => ({ success: true, data: { items } });
const alice = {
  user_id: ALICE_ID,
  role: 'owner',
  encrypted_display_name: { nonce: 'n1', ciphertext: 'c1' },
  sharing_public_key: 'cc'.repeat(32),
  signing_public_key: 'dd'.repeat(32),
};
const meWithout = { user_id: SELF_ID, role: 'member', sharing_public_key: 'aa'.repeat(32), signing_public_key: 'dd'.repeat(32) };
const meWith = { ...meWithout, encrypted_display_name: { nonce: 'n2', ciphertext: 'c2' } };
const nameUploads = () => apiPutMock.mock.calls.filter(([url]) => url === `/api/v1/circles/${CIRCLE_ID}/display-name`);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('this account\'s name in a circle whose key is not in use yet: owed, then sent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiPutMock.mockResolvedValue({ success: true });
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => recordApproval(t, ALICE_ID, { origin: 'pre-round-2' }));
  });

  it('a pass that finds no name for us owes it; it goes once the key is in use, once', async () => {
    inUseMock.mockReturnValue(false);
    apiGetMock.mockResolvedValue(roster([alice, meWithout]));
    await circlesStore.fetchMembers(CIRCLE_ID);
    circlesStore.sendOwedNames();
    await settle();
    expect(nameUploads(), 'the key is not in use yet: nothing sealed').toEqual([]);
    // The import that accepts the records: the key is in use.
    inUseMock.mockReturnValue(true);
    circlesStore.sendOwedNames();
    await settle();
    expect(nameUploads()).toHaveLength(1);
    expect(nameUploads()[0][1]).toEqual({ encrypted_display_name: { nonce: 'nn', ciphertext: 'cc' } });
    // Sent: a list read before the upload landed owes nothing again.
    await circlesStore.fetchMembers(CIRCLE_ID);
    circlesStore.sendOwedNames();
    await settle();
    expect(nameUploads()).toHaveLength(1);
  });

  it('our own row spelt without hyphens and showing no name: owed, and sent once the key is in use', async () => {
    const circle = '66666666-6666-4666-8666-666666666666';
    updateCircleTrust(SELF_ID, circle, (t) => recordApproval(t, ALICE_ID, { origin: 'pre-round-2' }));
    inUseMock.mockReturnValue(true);
    apiGetMock.mockResolvedValue(roster([alice, { ...meWithout, user_id: SELF_ID.replace(/-/g, '') }]));
    await circlesStore.fetchMembers(circle);
    circlesStore.sendOwedNames();
    await settle();
    expect(apiPutMock.mock.calls.filter(([url]) => url === `/api/v1/circles/${circle}/display-name`)).toHaveLength(1);
  });

  it('a list that shows our name owes nothing', async () => {
    const other = '44444444-4444-4444-4444-444444444444';
    updateCircleTrust(SELF_ID, other, (t) => recordApproval(t, ALICE_ID, { origin: 'pre-round-2' }));
    inUseMock.mockReturnValue(true);
    apiGetMock.mockResolvedValue(roster([alice, meWith]));
    await circlesStore.fetchMembers(other);
    circlesStore.sendOwedNames();
    await settle();
    expect(apiPutMock.mock.calls.filter(([url]) => url === `/api/v1/circles/${other}/display-name`)).toEqual([]);
  });

  it('records waiting on a list no pass judged: one pass now, not again within the gap', async () => {
    const circle = '55555555-5555-5555-5555-555555555555';
    inUseMock.mockReturnValue(false);
    apiGetMock.mockResolvedValue(roster([alice, meWith]));
    circlesStore.judgeRosterForRecords(circle);
    circlesStore.judgeRosterForRecords(circle);
    await settle();
    const reads = apiGetMock.mock.calls.filter(([url]) => String(url).startsWith(`/api/v1/circles/${circle}/members`));
    expect(reads).toHaveLength(1);
    expect(circlesStore.recordMembersOf(circle).complete, 'the list judged').toBe(true);
  });
});
