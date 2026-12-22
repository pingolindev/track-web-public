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

// On a circle with refresh records whose records' owner is this account, the
// hand-over is a record first (circles.recordedRotation.test.ts); on one whose
// records' owner is someone else (a claimant's), and on a circle without
// records, the server's transfer alone. Same pattern as
// circles.memberNames.test.ts: the real store, with crypto / apiClient / auth
// mocked, and the records' decision scripted.

const { apiGetMock, apiPutMock, apiPostMock, inUseMock, decision, importMock, SELF_ID, ALICE_ID, CIRCLE_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '77777777-7777-7777-7777-777777777777',
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  inUseMock: vi.fn(),
  apiPostMock: vi.fn(),
  decision: { kind: 'legacy' as 'legacy' | 'recorded' | 'unknown', afterImport: null as null | 'legacy' | 'recorded' | 'unknown' },
  importMock: vi.fn(),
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
  apiPost: apiPostMock,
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

vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  importRefreshRecords: importMock,
  refreshRecords: () => ({ sealingDecision: () => ({ kind: decision.kind }), sealingVersion: () => null, chainRole: () => undefined, removedAbove: () => false }),
}));

import { circlesStore } from './circles';

describe('ownership transfer from the web: the server\'s transfer alone where this account isn\'t the records\' owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inUseMock.mockReturnValue(true);
    apiGetMock.mockResolvedValue({ success: true, data: { items: [] } });
    apiPostMock.mockResolvedValue({ success: true });
    decision.afterImport = null;
    importMock.mockImplementation(async () => {
      if (decision.afterImport) decision.kind = decision.afterImport;
      return null;
    });
  });

  const transfers = () => apiPostMock.mock.calls.filter(([url]) => url === `/api/v1/circles/${CIRCLE_ID}/transfer-ownership`);

  it('a circle without records: transferred as before', async () => {
    decision.kind = 'legacy';
    expect(await circlesStore.transferHere(CIRCLE_ID)).toBe('yes');
    expect(await circlesStore.transferOwnership(CIRCLE_ID, ALICE_ID)).toEqual({ success: true });
    expect(transfers()).toHaveLength(1);
    expect(importMock).not.toHaveBeenCalled();
  });

  it('a circle with records whose records\' owner is someone else (a claimant\'s): the server\'s transfer alone, and the records keep their owner (logged)', async () => {
    decision.kind = 'recorded';
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(await circlesStore.transferHere(CIRCLE_ID)).toBe('recorded');
    expect(await circlesStore.transferOwnership(CIRCLE_ID, ALICE_ID)).toEqual({ success: true });
    expect(transfers()).toHaveLength(1);
    expect(info.mock.calls.some((c) => String(c[0]).includes('its records keep their owner'))).toBe(true);
    info.mockRestore();
  });

  it('a circle this load hasn\'t decided about: the records import runs first, and its answer stands', async () => {
    decision.kind = 'unknown';
    decision.afterImport = 'legacy';
    expect(await circlesStore.transferOwnership(CIRCLE_ID, ALICE_ID)).toEqual({ success: true });
    expect(importMock).toHaveBeenCalledTimes(1);
    // Still undecided after the import (no answer): nothing sent, no reason given.
    decision.kind = 'unknown';
    decision.afterImport = null;
    expect(await circlesStore.transferOwnership(CIRCLE_ID, ALICE_ID)).toEqual({ success: false });
    expect(transfers()).toHaveLength(1);
  });
});
