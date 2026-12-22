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

// The roster names people by an encrypted display name. The server suppresses
// the plaintext `display_name` whenever an encrypted one exists
// (routes/circles.rs, the members handler), and every current client uploads
// one, so a store that only read the plaintext fields would name every member
// "Member" in the circle dialog, the key-changed alert, place-alert
// notifications and shared-destination attribution. Same pattern as
// circles.rotateSelfWrap.test.ts: the real store, with crypto / apiClient /
// auth mocked.

const { apiGetMock, decryptMock, hasKeyMock, SELF_ID, ALICE_ID, CIRCLE_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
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
  // Reading a name is a read: the read gate (any key held), as the store asks it.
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
  // The store retries transient failures by itself; one try here.
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID }), keysLoaded: () => true },
}));

import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

const roster = (items: object[]) => ({ success: true, data: { items } });

// What the members endpoint serves for a member who uploaded a name: the
// encrypted blob, and no plaintext beside it.
const aliceEncrypted = {
  user_id: ALICE_ID,
  role: 'member',
  encrypted_display_name: { nonce: 'n1', ciphertext: 'c1' },
  sharing_public_key: 'cc'.repeat(32),
  signing_public_key: 'dd'.repeat(32),
};

describe('roster names: the encrypted display name IS the name', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasKeyMock.mockReturnValue(true);
    decryptMock.mockReturnValue('Alice Example');
    // Alice is a member this browser confirms (through its approval set); a
    // member it does not confirm is not listed at all.
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => recordApproval(t, ALICE_ID, { origin: 'pre-round-2' }));
  });

  it("fetchMembers decrypts encrypted_display_name with the circle key, under the upload's field tag", async () => {
    apiGetMock.mockResolvedValue(roster([aliceEncrypted]));

    const members = await circlesStore.fetchMembers(CIRCLE_ID);

    expect(members.map((m) => m.name)).toEqual(['Alice Example']);
    // 'display_name' is the tag uploadEncryptedDisplayName seals under; any
    // other tag fails the AAD check and reads as "cannot decrypt".
    expect(decryptMock).toHaveBeenCalledWith(CIRCLE_ID, { nonce: 'n1', ciphertext: 'c1' }, 'display_name');
    // The shared signal every other consumer reads carries it too.
    expect(circlesStore.members()[0]?.name).toBe('Alice Example');
  });

  it('a member the server lists but this browser does not confirm is not listed at all', async () => {
    const stranger = { ...aliceEncrypted, user_id: '44444444-4444-4444-4444-444444444444' };
    apiGetMock.mockResolvedValue(roster([aliceEncrypted, stranger]));

    const members = await circlesStore.fetchMembers(CIRCLE_ID);

    expect(members.map((m) => m.id)).toEqual([ALICE_ID]);
    expect(circlesStore.membershipView(CIRCLE_ID)?.verdicts.get(stranger.user_id)?.status).toBe('statement-less');
  });

  it('fetchMemberNames, the read-only attribution lookup, decrypts the same way', async () => {
    apiGetMock.mockResolvedValue(roster([aliceEncrypted]));

    const names = await circlesStore.fetchMemberNames(CIRCLE_ID);

    expect(names).toEqual([{ id: ALICE_ID, name: 'Alice Example', sharing: { sharing: 'on', pausedUntil: null } }]);
  });

  it('falls back to the generic name when the blob will not open, rather than failing the fetch', async () => {
    decryptMock.mockImplementation(() => {
      throw new Error('bad AAD');
    });
    apiGetMock.mockResolvedValue(roster([aliceEncrypted]));

    const members = await circlesStore.fetchMembers(CIRCLE_ID);

    expect(members.map((m) => m.name)).toEqual(['Member']);
  });

  it('does not try to decrypt without the circle key, and takes whatever plaintext is served', async () => {
    hasKeyMock.mockReturnValue(false);
    apiGetMock.mockResolvedValue(roster([{ ...aliceEncrypted, display_name: 'Alice (legacy)' }]));

    const members = await circlesStore.fetchMembers(CIRCLE_ID);

    expect(decryptMock).not.toHaveBeenCalled();
    expect(members.map((m) => m.name)).toEqual(['Alice (legacy)']);
  });
});
