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

/**
 * Circle-key rotation and the server's optimistic lock.
 *
 * The server rotates under `UPDATE circles ... WHERE id = $1 AND key_version = $4`
 * and, when that matches no row, answers 200 with `already_rotated: true` having
 * changed nothing. These tests pin what this side needs for that:
 *
 *  1. `expected_key_version` is the version the server holds now. `circles()`
 *     can't supply it: that list lags the server by up to a poll, and is empty
 *     until the page hands it one. A stale version, or a `|| 1` fallback past v1,
 *     loses the lock.
 *     2. `already_rotated` is read, and nothing is installed then.
 *  finalizeCircleCreation would otherwise install a key the server had just
 *     refused to distribute: this client would encrypt under a key no other
 *     member holds, and fail to read its own writes after a reload, because the
 *     stored wrap is for the winner's key.
 *
 * Neither shows up as an error anywhere: the POST is a 200 and the console says
 * "Key rotation successful".
 */

const {
  apiGetMock, apiPostMock, finalizeSpy, deleteKeySpy, wrapSpy, held,
  SELF_ID, CIRCLE_ID, TEMP_ID,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  CIRCLE_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  TEMP_ID: 'temp-circle-id',
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  held: { version: 1 },
  finalizeSpy: vi.fn(),
  deleteKeySpy: vi.fn(() => true),
  // Parameters must be declared, not just passed: with a zero-arg signature
  // TypeScript types mock.calls as an empty tuple and `c[2]` below is a compile
  // error. As in circles.rotateSelfWrap.test.ts.
  wrapSpy: vi.fn((
    _circleId: string,
    _recipientKeyHex: string,
    _options?: { senderUserId?: string; recipientUserId?: string; keyVersion?: number; domain?: string },
  ) => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: 'ephem',
    wrapSignature: 'sig',
  })),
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
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: TEMP_ID }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  wrapCircleKeyForMember: wrapSpy,
  createKeyChainLink: () => ({ nonce: 'kn', ciphertext: 'kc' }),
  finalizeCircleCreation: finalizeSpy,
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
  getActiveKeyVersion: () => held.version,
  noteCircleKeyVersion: () => {},
  storeCircleKey: () => {},
  deleteCircleKey: deleteKeySpy,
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
  // The store retries transient failures by itself; one try here.
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

// The record-less path under test: this list gets no first record here (a
// circle with no records whose owner's browser writes none), so its key
// changes go without one. circles.recordedRotation.test.ts covers the
// transition.
vi.mock('../lib/recordedRotation', async () => ({
  ...(await vi.importActual<typeof import('../lib/recordedRotation')>('../lib/recordedRotation')),
  transitionPlan: () => null,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID }), keysLoaded: () => true },
}));

// A circle this load's records import found no records for (legacy), so its
// key changes go with no record.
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

/** member-public-keys → one member (us); /api/v1/circles → the circle at
 *  `serverVersion`, which is the value the store must send as expected. */
const routes = (serverVersion: number) => (url: string) => {
  // This browser holds the circle's current key, the precondition for rotating.
  held.version = serverVersion;
  if (url.includes('member-public-keys')) {
    return Promise.resolve({
      success: true,
      data: [{ user_id: SELF_ID, sharing_public_key: 'bb'.repeat(32), signing_public_key: 'cc'.repeat(32), key_version: serverVersion }],
    });
  }
  if (url.endsWith('/api/v1/circles')) {
    return Promise.resolve({
      success: true,
      data: { items: [{ id: CIRCLE_ID, key_version: serverVersion, owner_id: SELF_ID, member_count: 1 }] },
    });
  }
  // The roster every member sees: just us, the owner.
  if (url.includes('/members')) {
    return Promise.resolve({
      success: true,
      data: { items: [{ user_id: SELF_ID, role: 'owner', key_version: serverVersion }], has_more: false },
    });
  }
  return Promise.resolve({ success: true, data: [] });
};

const postedBody = () => apiPostMock.mock.calls.find(c => String(c[0]).includes('rotate-keys'))?.[1] as
  { expected_key_version?: number } | undefined;

describe('rotateCircleKeys and the optimistic lock', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    finalizeSpy.mockClear();
    deleteKeySpy.mockClear();
    wrapSpy.mockClear();
  });

  it('sends the server\'s CURRENT key_version, not 1', async () => {
    apiGetMock.mockImplementation(routes(7));
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 8 } });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);

    // 1 is the fallback, which would lose the lock on every rotation past the
    // first.
    expect(postedBody()?.expected_key_version).toBe(7);
    expect(postedBody()?.expected_key_version).not.toBe(1);
  });

  it('wraps the new key for the version it is claiming', async () => {
    apiGetMock.mockImplementation(routes(4));
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5 } });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);

    // The wraps must describe v5, or recipients verify a signature over the
    // wrong version.
    expect(wrapSpy).toHaveBeenCalled();
    const opts = wrapSpy.mock.calls[0]?.[2] as { keyVersion?: number } | undefined;
    expect(opts?.keyVersion).toBe(5);
  });

  it('installs the new key when the rotation actually happened', async () => {
    apiGetMock.mockImplementation(routes(2));
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 3 } });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);

    // Installed at the version the server assigned.
    expect(finalizeSpy).toHaveBeenCalledWith(TEMP_ID, CIRCLE_ID, 3);
    expect(deleteKeySpy).not.toHaveBeenCalled();
  });

  it('DISCARDS the candidate key when the server says already_rotated', async () => {
    // 200 + already_rotated means the server rolled back and kept somebody
    // else's key, so ours was never distributed. Installing it leaves this
    // client encrypting under a key nobody else has.
    apiGetMock.mockImplementation(routes(2));
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 9, already_rotated: true } });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);

    expect(finalizeSpy, 'must NOT install a key the server refused to distribute').not.toHaveBeenCalled();
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
  });
});
