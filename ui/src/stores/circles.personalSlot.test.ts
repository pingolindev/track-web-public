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

// The trust records live in localStorage: an empty one here, as a fresh browser has.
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
 * The personal key's slot, the nil id in any spelling, never comes in as a
 * circle, and no roster pass or re-key runs for it. The key store is mocked
 * here, wrapping whatever it is asked to, so what refuses is the store's own
 * rule. The key store's refusals are tested on their own
 * (lib/crypto.personalSlot.test.ts), and both passes end to end in
 * circles.nilPasses.test.ts.
 */

const H = vi.hoisted(() => ({
  ME: '11111111-1111-4111-8111-111111111111',
  ALICE: '22222222-2222-4222-8222-222222222222',
  C: 'abcdef12-3456-4789-abcd-ef0123456789',
  NIL: '00000000-0000-0000-0000-000000000000',
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  storeCircleKey: vi.fn(),
  noteCircleKeyVersion: vi.fn(),
  inUse: vi.fn((_id: string) => true),
  activeVersion: vi.fn((_id: string): number | null => 1),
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
  hasCircleKeyInUse: H.inUse,
  hasCircleKey: () => true,
  decryptDataV2: () => 'A circle',
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: 'temp_1', encryptedCircleKey: { nonce: 'n', ciphertext: 'c' }, ephemeralPublicKey: 'e' }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  wrapCircleKeyForMember: () => ({ encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' }, ephemeralPublicKey: 'ep', wrapSignature: 'sig' }),
  createKeyChainLink: () => ({ from_version: 2, to_version: 1, encrypted_key: 'kc', nonce: 'kn' }),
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
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
  getActiveKeyVersion: H.activeVersion,
  noteCircleKeyVersion: H.noteCircleKeyVersion,
  storeCircleKey: H.storeCircleKey,
  deleteCircleKey: () => false,
  initCrypto: async () => {},
  hasUserKeys: () => true,
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: H.apiGet,
  apiPost: H.apiPost,
  apiPut: H.apiPut,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: H.ME, email: 'me@example.com' }), keysLoaded: () => true },
}));

vi.mock('../lib/previousIdentities', async (original) => ({
  ...(await original<typeof import('../lib/previousIdentities')>()),
  ensurePreviousIdentities: async () => [],
}));

vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  importRefreshRecords: async () => null,
  refreshRecords: () => ({
    sealingDecision: () => ({ kind: 'legacy' }),
    sealingVersion: () => null,
    chainRole: () => undefined,
    removedAbove: () => false,
  }),
}));

vi.mock('../lib/recordedRotation', async () => ({
  ...(await vi.importActual<typeof import('../lib/recordedRotation')>('../lib/recordedRotation')),
  transitionPlan: () => null,
}));

import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

const NIL_SPELLINGS = [H.NIL, H.NIL.replace(/-/g, '')];
const namesNil = (id: unknown) => typeof id === 'string' && NIL_SPELLINGS.includes(id.replace(/[{}]/g, '').toLowerCase());
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A listed circle this account owns, flagged, with this account's wrap riding on the row. */
const row = (id: string, extra: object = {}) => ({
  id, owner_id: H.ME, member_count: 2, key_version: 1, member_key_version: 1,
  key_rotation_needed: true, key_rotation_cause: 'member_left',
  encrypted_circle_key: 'c0', circle_key_nonce: 'n0', ephemeral_public_key: 'e0', ...extra,
});

/** Our row, and Alice keyless: owed the key, and chosen here. */
const roster = { success: true, data: { items: [
  { user_id: H.ME, role: 'owner', sharing_public_key: 'aa'.repeat(32), signing_public_key: 'dd'.repeat(32), key_version: 1 },
  { user_id: H.ALICE, role: 'member', sharing_public_key: 'cc'.repeat(32), signing_public_key: 'ee'.repeat(32) },
], has_more: false } };

beforeEach(() => {
  vi.clearAllMocks();
  H.inUse.mockImplementation(() => true);
  H.activeVersion.mockImplementation(() => 1);
  H.apiPost.mockResolvedValue({ success: true, data: {} });
  H.apiPut.mockResolvedValue({ success: true, data: {} });
  H.apiGet.mockResolvedValue(roster);
  for (const id of [H.C, ...NIL_SPELLINGS]) updateCircleTrust(H.ME, id, (t) => recordApproval(t, H.ALICE, { origin: 'own' }));
});

describe('the nil id never comes in as a circle', () => {
  it('the circle list: rows naming no circle are dropped before a wrap is stored, a version noted or a re-key tried; a circle\'s id comes out canonical', async () => {
    H.inUse.mockImplementation(() => false);
    H.apiGet.mockImplementation(async (url: string) => (url === '/api/v1/circles'
      ? { success: true, data: { items: [row(H.NIL), row(H.NIL.replace(/-/g, '')), row('circle-x'), row(H.C.toUpperCase(), { key_rotation_needed: false })], has_more: false } }
      : roster));
    const list = await circlesStore.fetchCircles();
    expect(list.map((c) => c.id)).toEqual([H.C]);
    expect(circlesStore.circles().map((c) => c.id)).toEqual([H.C]);
    expect(H.storeCircleKey.mock.calls.map(([id]) => id)).toEqual([H.C]);
    expect(H.noteCircleKeyVersion.mock.calls.map(([id]) => id)).toEqual([H.C]);
    expect(H.apiPost.mock.calls.map(([url]) => url).filter((url: string) => url.includes('/circles/0000'))).toEqual([]);
  });

  it('the list read again after a re-key: a nil row that appears there stores nothing either', async () => {
    // C is owned, flagged and held: re-keyed (here it waits, this browser behind), then the list is read again.
    H.inUse.mockImplementation((id: string) => id === H.C);
    H.activeVersion.mockImplementation(() => 0);
    let reads = 0;
    H.apiGet.mockImplementation(async (url: string) => {
      if (url !== '/api/v1/circles') return roster;
      reads++;
      return { success: true, data: { items: reads === 1 ? [row(H.C)] : [row(H.C), row(H.NIL)], has_more: false } };
    });
    await circlesStore.fetchCircles();
    expect(reads, 'the list was read again').toBeGreaterThanOrEqual(3);
    expect(H.storeCircleKey.mock.calls.filter(([id]) => namesNil(id))).toEqual([]);
  });

  it('the single circle row a re-key reads: found by the circle\'s canonical id, whatever the server\'s spelling', async () => {
    // The row says v5 and this browser holds v5: the re-key goes on to read the roster (refused here).
    H.activeVersion.mockImplementation(() => 5);
    H.apiGet.mockImplementation(async (url: string) => (url === '/api/v1/circles'
      ? { success: true, data: { items: [row(H.C.toUpperCase(), { key_version: 5 })], has_more: false } }
      : { success: false, status: 500, error: 'no roster' }));
    await expect(circlesStore.rotateCircleKeys(H.C, { cause: 'member_left' })).rejects.toThrow(/member list could not be read in full/);
  });

  it('received invitations: one naming no circle is dropped; a circle\'s id comes out canonical', async () => {
    const invite = (id: string, circle: string) => ({
      id, circle_id: circle, invited_by: H.ALICE, invite_type: 'email', created_day_bucket: 20000, expires_day_bucket: 20007, has_encrypted_key: false,
    });
    H.apiGet.mockResolvedValue({ success: true, data: [invite('i1', H.NIL), invite('i2', H.NIL.replace(/-/g, '')), invite('i3', 'circle-x'), invite('i4', H.C.toUpperCase())] });
    const invites = await circlesStore.fetchReceivedInvites();
    expect(invites.map((i) => [i.id, i.circleId])).toEqual([['i4', H.C]]);
    expect(circlesStore.receivedInvites().map((i) => i.id)).toEqual(['i4']);
  });
});

describe('no roster pass and no re-key for the personal key\'s slot', () => {
  const deliveredTo = (circle: string) => H.apiPut.mock.calls.filter(([url]) => url === `/api/v1/circles/${circle}/members/${H.ALICE}/access`);

  it('the control: a circle\'s roster pass hands Alice (chosen here, owed) the key', async () => {
    await circlesStore.confirmCircleRoster(H.C);
    await settle();
    expect(deliveredTo(H.C)).toHaveLength(1);
  });

  it('the same roster for the nil id, by the membership sweep (confirmCircleRoster): no pass, nothing delivered, no member list', async () => {
    for (const nil of NIL_SPELLINGS) {
      expect(await circlesStore.confirmCircleRoster(nil), nil).toEqual({ complete: false, anchored: false });
      await settle();
      expect(H.apiPut.mock.calls.map(([url]) => url), nil).toEqual([]);
      expect(circlesStore.membershipView(nil), nil).toBeUndefined();
    }
  });

  it('the same roster for the nil id, by a selected "circle" (confirmRosterItems, the notification door): no pass either', async () => {
    for (const nil of NIL_SPELLINGS) {
      expect(circlesStore.confirmRosterItems(nil, roster.data.items), nil).toBeUndefined();
      await settle();
      expect(H.apiPut.mock.calls.map(([url]) => url), nil).toEqual([]);
    }
  });

  it('ejectAndRotate in the nil "circle": no pass, so nothing is re-keyed or posted (the control circle\'s eject goes)', async () => {
    H.apiGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/circles') return { success: true, data: { items: [row(H.NIL), row(H.C)], has_more: false } };
      if (url.endsWith('/member-public-keys')) {
        return { success: true, data: roster.data.items.map((m) => ({ user_id: m.user_id, sharing_public_key: m.sharing_public_key, signing_public_key: m.signing_public_key })) };
      }
      return roster;
    });
    H.apiPost.mockResolvedValue({ success: true, data: { new_key_version: 2, ejected_user_id: H.ALICE } });
    expect((await circlesStore.ejectAndRotate(H.C, H.ALICE)).success, 'the control').toBe(true);
    expect(H.apiPost.mock.calls.map(([url]) => url)).toContain(`/api/v1/circles/${H.C}/members/eject-and-rotate`);
    H.apiPost.mockClear();
    for (const nil of NIL_SPELLINGS) {
      expect((await circlesStore.ejectAndRotate(nil, H.ALICE)).success, nil).toBe(false);
    }
    expect(H.apiPost.mock.calls.map(([url]) => url)).toEqual([]);
  });

  it('rotateCircleKeys for the nil id: refused as the personal key\'s slot, before anything is asked for', async () => {
    for (const nil of NIL_SPELLINGS) {
      await expect(circlesStore.rotateCircleKeys(nil, { cause: 'member_left' }), nil).rejects.toThrow(/personal key's slot is no circle/);
    }
    expect(H.apiGet).not.toHaveBeenCalled();
    expect(H.apiPost).not.toHaveBeenCalled();
  });
});
