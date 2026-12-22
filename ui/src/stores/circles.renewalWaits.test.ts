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

/**
 * The invitations this browser waits to see renewed are kept by the account's
 * canonical id, never under a shared 'anon' key, and a wait kept under another
 * spelling of the account is adopted. Driven through the real store: an accept
 * the server refuses as out of date is waited on.
 */

const { apiGetMock, apiPostMock, auth } = vi.hoisted(() => {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
  return {
    apiGetMock: vi.fn(),
    apiPostMock: vi.fn(),
    auth: { user: null as { id: string; email: string } | null },
  };
});

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  getSigningPublicKeyHex: () => 'bb'.repeat(32),
  hasAuthoritativeSigningKey: () => true,
  signMembershipStatement: () => 'ab'.repeat(64),
  verifyMembershipStatementSignature: () => true,
  membershipStatementMldsaHalfStands: () => true,
  wrapCircleKeyForMember: vi.fn(),
  pinMemberKeys: vi.fn(),
  checkMemberKeys: vi.fn(() => ({ state: 'NewPinning', previousPinnedAt: 0 })),
  approveMemberKeyChange: vi.fn(),
  getPinnedKeys: () => null,
  getPinnedKeysOrIdentity: () => null,
  getIdentityPin: () => null,
  computeSafetyNumber: () => '12345 67890',
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  getActiveKeyVersion: () => 1,
  noteCircleKeyVersion: () => {},
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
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
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => auth.user, keysLoaded: () => true },
}));

vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  importRefreshRecords: async () => null,
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  refreshRecords: () => null,
}));

import { circlesStore } from './circles';
import { encodeStatement, INVITATION_LIFETIME_SECS, INVITATION_TO_EMAIL } from '../lib/membershipStatement';

const ME = 'abcdef12-3456-4789-abcd-ef0123456789';
const CIRCLE = 'c1c1c1c1-0000-4000-8000-000000000001';
const WAITS = (account: string) => `pingolin.invite_renewal_waits.${account}`;
const waitKeys = () => {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith('pingolin.invite_renewal_waits')) out.push(k);
  }
  return out.sort();
};

/** One invitation received (unsigned, so it names this account), which the server refuses as out of date. */
async function waitOn(inviteId: string) {
  apiGetMock.mockImplementation((url: string) => Promise.resolve(url.endsWith('/invites/received')
    ? { success: true, data: [{ id: inviteId, circle_id: CIRCLE, invited_by: 'dddddddd-0000-4000-8000-000000000001', invite_type: 'email', created_day_bucket: 20000, expires_day_bucket: 20007, has_encrypted_key: false }] }
    : { success: true, data: [] }));
  apiPostMock.mockImplementation((url: string) => Promise.resolve(url.endsWith('/accept')
    ? { success: false, errorCode: 'invite_out_of_date', error: 'out of date' }
    : { success: true, data: {} }));
  await circlesStore.fetchReceivedInvites();
  return circlesStore.acceptReceivedInvite(inviteId, 'v1');
}

describe('renewal waits are kept by the canonical account id', () => {
  beforeEach(() => {
    localStorage.clear();
    apiGetMock.mockReset();
    apiPostMock.mockReset();
  });

  it('under another spelling of the account, the wait goes under the canonical id', async () => {
    auth.user = { id: ME.toUpperCase(), email: 'me@example.com' };
    const res = await waitOn('inv-1');
    expect(res.errorKey).toBe('invitationRenewing');
    expect(waitKeys()).toEqual([WAITS(ME)]);
    expect(Object.keys(JSON.parse(localStorage.getItem(WAITS(ME))!))).toEqual(['inv-1']);
  });

  it('with no account, a wait is kept in memory only: never under \'anon\' or any shared key', async () => {
    auth.user = null;
    await waitOn('inv-2');
    expect(waitKeys()).toEqual([]);
  });

  it('a wait kept under another spelling is adopted, and that spelling removed', async () => {
    auth.user = { id: ME, email: 'me@example.com' };
    const kept = { noticeVersion: 'v1', since: Date.now() };
    localStorage.setItem(WAITS(ME.replace(/-/g, '')), JSON.stringify({ 'inv-old': kept }));
    // Another account's first, so this account's waits are read afresh.
    auth.user = { id: 'f0f0f0f0-0000-4000-8000-00000000f0f0', email: 'other@example.com' };
    await circlesStore.retryRenewedInvites();
    auth.user = { id: ME, email: 'me@example.com' };
    await waitOn('inv-3');
    expect(waitKeys()).toEqual([WAITS(ME)]);
    expect(Object.keys(JSON.parse(localStorage.getItem(WAITS(ME))!)).sort()).toEqual(['inv-3', 'inv-old']);
    expect(localStorage.getItem(WAITS(ME.replace(/-/g, '')))).toBeNull();
  });
});

describe('the invitation check reads the invite\'s ids in any spelling', () => {
  const INVITER = 'dddddddd-0000-4000-8000-000000000001';
  const now = Math.floor(Date.now() / 1000);
  const statement = Array.from(encodeStatement({
    kind: INVITATION_TO_EMAIL, circleId: CIRCLE, statementId: 'e0e0e0e0-0000-4000-8000-00000000e0e0', signerUserId: INVITER,
    issuedAt: now, expiresAt: now + INVITATION_LIFETIME_SECS, atVersion: 1, subjectEmail: 'me@example.com',
  }), (x) => x.toString(16).padStart(2, '0')).join('');

  const receive = (circleId: string, invitedBy: string) => {
    apiGetMock.mockImplementation((url: string) => Promise.resolve(url.endsWith('/invites/received')
      ? { success: true, data: [{ id: 'inv-s', circle_id: circleId, invited_by: invitedBy, invite_type: 'email', created_day_bucket: 20000, expires_day_bucket: 20007, has_encrypted_key: false, statement, statement_signature: 'ab'.repeat(64) }] }
      : { success: true, data: [] }));
    apiPostMock.mockImplementation((url: string) => Promise.resolve(url.endsWith('/accept')
      ? { success: false, errorCode: 'invite_out_of_date', error: 'out of date' }
      : { success: true, data: {} }));
  };

  beforeEach(() => {
    localStorage.clear();
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    auth.user = { id: ME, email: 'me@example.com' };
  });

  it('an invite listing its circle and inviter upper-cased or as 32 hex names this account, as the canonical spelling does', async () => {
    for (const [circleId, invitedBy] of [[CIRCLE, INVITER], [CIRCLE.toUpperCase(), INVITER.toUpperCase()], [CIRCLE.replace(/-/g, ''), INVITER.replace(/-/g, '')]]) {
      receive(circleId, invitedBy);
      await circlesStore.fetchReceivedInvites();
      const res = await circlesStore.acceptReceivedInvite('inv-s', 'v1');
      expect(res.errorKey, `${circleId} / ${invitedBy}`).toBe('invitationRenewing');
      expect(apiPostMock.mock.calls.some(([url]) => String(url).endsWith('/accept')), circleId).toBe(true);
    }
  });

  it('an inviter id that isn\'t a UUID names nobody: not this account\'s invitation, nothing sent', async () => {
    receive(CIRCLE, 'not-a-uuid');
    await circlesStore.fetchReceivedInvites();
    const res = await circlesStore.acceptReceivedInvite('inv-s', 'v1');
    expect(res.errorKey).toBe('invitationOtherAddress');
    expect(apiPostMock.mock.calls.some(([url]) => String(url).endsWith('/accept'))).toBe(false);
  });
});
