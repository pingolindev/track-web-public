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

// This account's name, as the members see it: the copy sealed under each circle's key. An account
// has one name, held by auth; the server mirrors it on `GET /api/v1/profile` and says where it came
// from (`name_source`). A rename here is sealed again in every circle at once. A pass that finds
// this account's own row opening to another name than this page holds asks the profile first, and
// acts only on the account's own name: a page with a stale name never seals it over a rename made
// elsewhere, and a name from before (`track`) is left as the members see it. Same pattern as
// circles.owedName.test.ts: the real store, with crypto / apiClient / auth mocked.

const H = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  C1: '33333333-3333-4333-8333-333333333333',
  C2: '44444444-4444-4444-8444-444444444444',
  apiGet: vi.fn(),
  apiPut: vi.fn(),
  inUse: vi.fn((_id: string) => true),
  sealed: vi.fn((_circle: string, text: string, _tag: string) => ({ nonce: 'nn', ciphertext: `sealed:${text}` })),
  opened: vi.fn((_circle: string, data: { ciphertext: string }, _tag: string) => {
    if (!data.ciphertext.startsWith('sealed:')) throw new Error('does not open');
    return data.ciphertext.slice('sealed:'.length);
  }),
  sessionName: 'Me Myself' as string | null,
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: H.inUse,
  hasCircleKey: () => true,
  decryptDataV2: H.opened,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: 'temp-circle-id' }),
  encryptDataV2: H.sealed,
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
  apiGet: H.apiGet,
  apiPost: vi.fn(),
  apiPut: H.apiPut,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: H.SELF_ID, display_name: H.sessionName, email: 'me@example.com' }), keysLoaded: () => true },
}));

import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

const alice = {
  user_id: H.ALICE_ID,
  role: 'owner',
  encrypted_display_name: { nonce: 'n1', ciphertext: 'sealed:Alice' },
  sharing_public_key: 'cc'.repeat(32),
  signing_public_key: 'dd'.repeat(32),
};
/** This account's own row, its name sealed as `text` (or a copy that doesn't open). */
const me = (ciphertext: string) => ({
  user_id: H.SELF_ID,
  role: 'member',
  encrypted_display_name: { nonce: 'n2', ciphertext },
  sharing_public_key: 'aa'.repeat(32),
  signing_public_key: 'dd'.repeat(32),
});
const roster = (items: object[]) => ({ success: true, data: { items } });
const profile = (display_name: string | null, name_source?: string) => ({ success: true, data: { display_name, name_source } });
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const nameUploads = (circle: string) => H.apiPut.mock.calls.filter(([url]) => url === `/api/v1/circles/${circle}/display-name`);
const sealedTexts = () => H.sealed.mock.calls.filter(([, , tag]) => tag === 'display_name').map(([, text]) => text);
const profileReads = () => H.apiGet.mock.calls.filter(([url]) => url === '/api/v1/profile').length;

/** A roster pass over `circle`, the profile answering `answer`. */
async function pass(circle: string, ownRow: object, answer: object = profile(null, 'unknown')) {
  H.apiGet.mockImplementation(async (url: string) => (url === '/api/v1/profile' ? answer : roster([alice, ownRow])));
  await circlesStore.fetchMembers(circle);
  await settle();
}

let circleNo = 0;
/** A fresh circle id per test: the store's marks are per page load. */
const freshCircle = () => `5555555${circleNo++}-5555-4555-8555-555555555555`;

beforeEach(() => {
  vi.clearAllMocks();
  H.sessionName = 'Me Myself';
  H.inUse.mockImplementation(() => true);
  H.apiPut.mockResolvedValue({ success: true });
  circlesStore.noteOwnName('Me Myself', 'account');
  for (const id of [H.C1, H.C2]) updateCircleTrust(H.SELF_ID, id, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
});

describe('this account\'s name: one name, sealed again where it changed', () => {
  it('a rename here is sealed again in every circle at once, as the new name', async () => {
    H.apiGet.mockImplementation(async (url: string) => (url === '/api/v1/circles'
      ? { success: true, data: { items: [H.C1, H.C2].map((id) => ({ id, owner_id: H.ALICE_ID, member_count: 2, key_version: 1, member_key_version: 1, encrypted_circle_key: 'c0', circle_key_nonce: 'n0', ephemeral_public_key: 'e0' })), has_more: false } }
      : roster([alice, me('sealed:Me Myself')])));
    await circlesStore.fetchCircles();
    H.apiPut.mockClear();
    H.sealed.mockClear();
    circlesStore.ownNameChanged('Olivia');
    await settle();
    expect(nameUploads(H.C1)).toHaveLength(1);
    expect(nameUploads(H.C2)).toHaveLength(1);
    expect(sealedTexts()).toEqual(['Olivia', 'Olivia']);
    expect(circlesStore.ownName()).toBe('Olivia');
  });

  it('a name cleared here: the address is sealed, as members see an account with no name', async () => {
    const circle = freshCircle();
    updateCircleTrust(H.SELF_ID, circle, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
    circlesStore.ownNameChanged(null);
    await pass(circle, me('sealed:Me Myself'), profile(null, 'account'));
    expect(sealedTexts()).toContain('me@example.com');
  });

  it('a row that opens to another name asks the profile; the account\'s name is sealed, read fresh', async () => {
    const circle = freshCircle();
    updateCircleTrust(H.SELF_ID, circle, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
    // Renamed elsewhere (the account page): the page still holds the name from before.
    await pass(circle, me('sealed:Me Myself'), profile('Me Again', 'account'));
    expect(profileReads(), 'nothing differs: nothing asked').toBe(0);
    await pass(circle, me('sealed:Somebody else'), profile('Me Again', 'account'));
    expect(profileReads()).toBe(1);
    expect(nameUploads(circle)).toHaveLength(1);
    expect(sealedTexts()).toEqual(['Me Again']);
    expect(circlesStore.ownName()).toBe('Me Again');
  });

  it('renamed on another device, which sealed it already: this page takes the name and seals nothing', async () => {
    const circle = freshCircle();
    updateCircleTrust(H.SELF_ID, circle, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
    await pass(circle, me('sealed:Olivia'), profile('Olivia', 'account'));
    expect(profileReads()).toBe(1);
    expect(nameUploads(circle), 'never the old name over the new one').toEqual([]);
    expect(circlesStore.ownName()).toBe('Olivia');
  });

  it('a name from before, or auth not answering: nothing is sealed, and the page keeps its name', async () => {
    for (const source of ['track', 'unknown', undefined]) {
      const circle = freshCircle();
      updateCircleTrust(H.SELF_ID, circle, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
      await pass(circle, me('sealed:Track name'), profile('Track name', source));
      expect(nameUploads(circle), String(source)).toEqual([]);
      expect(circlesStore.ownName()).toBe('Me Myself');
    }
  });

  it('asked once in a while, not at every pass; a row that doesn\'t open asks nothing', async () => {
    const circle = freshCircle();
    updateCircleTrust(H.SELF_ID, circle, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
    H.apiGet.mockImplementation(async (url: string) => (url === '/api/v1/profile' ? { success: false } : roster([alice, me('sealed:Somebody else')])));
    await circlesStore.fetchMembers(circle);
    await settle();
    await circlesStore.fetchMembers(circle);
    await settle();
    expect(profileReads()).toBe(1);
    expect(nameUploads(circle)).toEqual([]);
    const other = freshCircle();
    updateCircleTrust(H.SELF_ID, other, (t) => recordApproval(t, H.ALICE_ID, { origin: 'pre-round-2' }));
    await pass(other, me('garbled'), profile('Anything', 'account'));
    expect(profileReads()).toBe(1);
  });

  it('the profile\'s name stands in for the session\'s once the page has read it, only when it is the account\'s', async () => {
    H.sessionName = 'Session name';
    circlesStore.noteOwnName('Ignored', 'track');
    circlesStore.noteOwnName('Ignored too', 'unknown');
    expect(circlesStore.ownName()).toBe('Me Myself');
    circlesStore.noteOwnName('From the profile', 'account');
    expect(circlesStore.ownName()).toBe('From the profile');
  });
});
