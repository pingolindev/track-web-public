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

// Send-side self-slot pin: circle-key rotation must wrap the requester's own copy
// of the new key to the requester's locally-held public key, never the "self" key
// the (untrusted) backend returns from /member-public-keys.
// `gateMembersForRotation` skips self (we never pin our own identity), so a
// compromised server that substitutes the requester's self key would otherwise
// have the requester seal the new circle key to the attacker's key and leak it.
// This test drives the real store logic with crypto/apiClient/auth mocked (same
// pattern as locations.replayGuard.test.ts) and asserts the self slot is wrapped
// to our own key even when the server hands back a different self key.

const {
  wrapSpy,
  apiGetMock,
  apiPostMock,
  OWN_KEY_HEX,
  SERVER_SELF_KEY,
  SELF_ID,
  MEMBER_ID,
  MEMBER_KEY,
} = vi.hoisted(() => ({
  OWN_KEY_HEX: 'aa'.repeat(32),      // what getMyPublicKeyHex() returns (our real key)
  SERVER_SELF_KEY: 'bb'.repeat(32),  // the different self key a malicious server supplies
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  MEMBER_ID: '22222222-2222-2222-2222-222222222222',
  MEMBER_KEY: 'cc'.repeat(32),
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  // Records (circleId, recipientKeyHex, options); returns a well-formed bundle.
  //
  // The third parameter has to be declared, not just passed: every assertion
  // below identifies a call by `c[2]?.recipientUserId`, and with a two-arg
  // signature TypeScript types mock.calls as a 2-tuple, so `c[2]` is a compile
  // error ("Tuple type ... has no element at index '2'"). Mirrors the real
  // wrapCircleKeyForMember(circleId, memberPublicKeyHex, options?) in
  // lib/crypto.ts.
  wrapSpy: vi.fn(
    (
      _circleId: string,
      recipientKeyHex: string,
      _options?: {
        senderUserId?: string;
        recipientUserId?: string;
        recipientSigningPubkeyHex?: string;
        keyVersion?: number;
        domain?: string;
        signCircleId?: string;
      },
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
  getMyPublicKeyHex: () => OWN_KEY_HEX,
  prepareCircleCreation: () => ({ tempCircleId: 'temp-circle-id' }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  wrapCircleKeyForMember: wrapSpy,
  createKeyChainLink: () => ({ nonce: 'kn', ciphertext: 'kc' }),
  finalizeCircleCreation: () => {},
  // Full-identity present + Matched → gate lets a non-self member through.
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

// Imported after the mocks are registered (vi.mock is hoisted above this line).
import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

describe('circle-key rotation wraps the self slot to our OWN key, not the server-supplied self key', () => {
  beforeEach(() => {
    wrapSpy.mockClear();
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    // The member is confirmed here (through the approval set), so a
    // refresh wraps for them, to the keys this browser confirmed.
    updateCircleTrust(SELF_ID, 'circle-1', (t) => recordApproval(t, MEMBER_ID, { origin: 'pre-round-2' }));
  });

  // Server returns a self entry whose sharing_public_key is NOT our real key,
  // plus a normal (gated-OK) member.
  const memberPublicKeys = {
    success: true,
    data: [
      { user_id: SELF_ID, sharing_public_key: SERVER_SELF_KEY, signing_public_key: 'dd'.repeat(32), key_version: 1 },
      { user_id: MEMBER_ID, sharing_public_key: MEMBER_KEY, signing_public_key: 'ee'.repeat(32), key_version: 1 },
    ],
  };

  // member-public-keys → the key list; anything else (trailing fetchCircles /
  // fetchMembers refresh) → a paginated-empty response that can't throw.
  const keyAwareGet = (data: unknown) => (url: string) =>
    Promise.resolve(
      url.includes('member-public-keys')
        ? { success: true, data }
        // The roster everyone sees: a member missing from it is never wrapped.
        : url.includes('/members')
          ? {
              success: true,
              data: {
                items: (data as Array<{ user_id: string; sharing_public_key: string; signing_public_key: string }>).map((m) => ({
                  user_id: m.user_id,
                  role: m.user_id === SELF_ID ? 'owner' : 'member',
                  sharing_public_key: m.sharing_public_key,
                  signing_public_key: m.signing_public_key,
                })),
                has_more: false,
              },
            }
          : { success: true, data: [] },
    );

  it('rotateCircleKeys: self is sealed to getMyPublicKeyHex(), non-self to the server key', async () => {
    apiGetMock.mockImplementation(keyAwareGet(memberPublicKeys.data));
    apiPostMock.mockResolvedValue({ success: true, data: { key_version: 2, key_rotation_needed: false } });

    await circlesStore.rotateCircleKeys('circle-1');

    const selfCall = wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === SELF_ID);
    expect(selfCall, 'self must be wrapped').toBeDefined();
    // Self is wrapped to our key, not the server's self key.
    expect(selfCall![1]).toBe(OWN_KEY_HEX);
    expect(selfCall![1]).not.toBe(SERVER_SELF_KEY);

    // The member is wrapped to the key this browser confirmed for them.
    const memberCall = wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === MEMBER_ID);
    expect(memberCall?.[1]).toBe(MEMBER_KEY);
  });

  it('ejectAndRotate: surviving self is sealed to getMyPublicKeyHex(), not the server self key', async () => {
    // Eject a third user; self + MEMBER_ID survive. Server again supplies a bogus self key.
    const EJECT_ID = '33333333-3333-3333-3333-333333333333';
    apiGetMock.mockImplementation(
      keyAwareGet([
        ...memberPublicKeys.data,
        { user_id: EJECT_ID, sharing_public_key: 'ff'.repeat(32), signing_public_key: 'ab'.repeat(32), key_version: 1 },
      ]),
    );
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 2, ejected_user_id: EJECT_ID } });

    const res = await circlesStore.ejectAndRotate('circle-1', EJECT_ID);
    expect(res.success).toBe(true);

    const selfCall = wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === SELF_ID);
    expect(selfCall![1]).toBe(OWN_KEY_HEX);
    expect(selfCall![1]).not.toBe(SERVER_SELF_KEY);

    // Ejected user is never wrapped.
    expect(wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === EJECT_ID)).toBeUndefined();
    // Every rotation wrap's signature binds the real circle, not the temp key id.
    const rotationWraps = wrapSpy.mock.calls.filter((c) => c[2]?.domain === 'pingolin.sig.v1.rotation_member_wrap');
    expect(rotationWraps.length).toBeGreaterThan(0);
    for (const c of rotationWraps) expect(c[2]?.signCircleId).toBe('circle-1');
  });
});
