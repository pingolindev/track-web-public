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

// Deliveries after a roster pass: on a circle with refresh records, the
// records decide who is handed the key; on a circle this load's import hasn't
// decided about, nobody is. Same pattern as circles.memberNames.test.ts: the
// real store, with crypto / apiClient / auth mocked, and the records' answers
// scripted.

const { apiGetMock, apiPutMock, inUseMock, engine, SELF_ID, ALICE_ID, CIRCLE_ID } = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  ALICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '88888888-8888-8888-8888-888888888888',
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  inUseMock: vi.fn(),
  engine: {
    kind: 'recorded' as 'legacy' | 'recorded' | 'unknown' | 'none',
    answer: null as null | { ok: true; members: Array<{ userId: string; eligible: boolean; basis?: string }> } | { ok: false; reason: string },
    asked: 0,
    listed: [] as Array<{ userId: string; personConfirmedKeys: boolean }>,
  },
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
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

vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  importRefreshRecords: async () => null,
  refreshRecords: () => engine.kind === 'none' ? null : ({
    sealingDecision: () => ({ kind: engine.kind }),
    // The backfill's questions: nothing to vouch for here.
    sealingVersion: () => null,
    chainRole: () => undefined,
    removedAbove: () => false,
    refreshEligibility: (_circleId: string, listed: Array<{ userId: string; personConfirmedKeys: boolean }>) => {
      engine.asked++;
      engine.listed = listed;
      return engine.answer;
    },
  }),
}));

import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

const roster = (items: object[]) => ({ success: true, data: { items } });
// We hold v1 (our own wrap); Alice, confirmed here, holds no key yet: owed.
const me = { user_id: SELF_ID, role: 'owner', sharing_public_key: 'aa'.repeat(32), signing_public_key: 'dd'.repeat(32), key_version: 1, encrypted_circle_key: { nonce: 'n0', ciphertext: 'c0' }, ephemeral_public_key: 'e0' };
const alice = { user_id: ALICE_ID, role: 'member', sharing_public_key: 'cc'.repeat(32), signing_public_key: 'ee'.repeat(32) };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const deliveries = () => apiPutMock.mock.calls.filter(([url]) => url === `/api/v1/circles/${CIRCLE_ID}/members/${ALICE_ID}/access`);

describe('deliveries after a pass: by the records on a circle that has them, nobody on one not decided yet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inUseMock.mockReturnValue(true);
    apiPutMock.mockResolvedValue({ success: true });
    apiGetMock.mockResolvedValue(roster([me, alice]));
    engine.asked = 0;
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => recordApproval(t, ALICE_ID, { origin: 'own' }));
  });

  it('recorded, and the records allow her: she is handed the current key', async () => {
    engine.kind = 'recorded';
    engine.answer = { ok: true, members: [{ userId: SELF_ID, eligible: true, basis: 'countedByChain' }, { userId: ALICE_ID, eligible: true, basis: 'countedByChain' }] };
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(engine.asked).toBe(1);
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0][1]).toMatchObject({ key_version: 1, wrap_signature: 'sig' });
  });

  it('recorded, the records allowing her, but the trust records can\'t be read or kept here: nobody (eligibility goes by them)', async () => {
    engine.kind = 'recorded';
    engine.answer = { ok: true, members: [{ userId: SELF_ID, eligible: true, basis: 'countedByChain' }, { userId: ALICE_ID, eligible: true, basis: 'countedByChain' }] };
    const key = `pingolin.circle_delivery_approvals.${SELF_ID}`;
    const good = localStorage.getItem(key)!;
    try {
      for (const [what, text] of [
        ['a malformed entry', JSON.stringify({ [CIRCLE_ID]: { ...JSON.parse(good)[CIRCLE_ID], deadStatementIds: [7] } })],
        ['text that can\'t be read', '{"cccc'],
      ] as const) {
        localStorage.setItem(key, text);
        await circlesStore.confirmCircleRoster(CIRCLE_ID);
        await settle();
        expect(deliveries(), what).toEqual([]);
      }
    } finally {
      localStorage.setItem(key, good);
    }
    // The control: the records read in full again, and she is handed the key.
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(deliveries()).toHaveLength(1);
  });

  it('recorded, and the records don\'t allow her (or can\'t be read): nobody, whatever the approvals say', async () => {
    engine.kind = 'recorded';
    engine.answer = { ok: true, members: [{ userId: ALICE_ID, eligible: false }] };
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(deliveries()).toEqual([]);
    engine.answer = { ok: false, reason: 'notImported' };
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(deliveries()).toEqual([]);
  });

  it('a circle this load\'s import hasn\'t decided about: nobody, and nothing asked', async () => {
    engine.kind = 'unknown';
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(engine.asked).toBe(0);
    expect(deliveries()).toEqual([]);
  });

  it('being let in by choice is the person\'s own choice only: a pre-round-2 approval is not one', async () => {
    engine.kind = 'recorded';
    engine.answer = { ok: true, members: [] };
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(engine.listed.find((m) => m.userId === ALICE_ID)?.personConfirmedKeys, 'her own-choice approval').toBe(true);
    const other = '99999999-9999-9999-9999-999999999999';
    updateCircleTrust(SELF_ID, other, (t) => recordApproval(t, ALICE_ID, { origin: 'pre-round-2' }));
    await circlesStore.confirmCircleRoster(other);
    await settle();
    expect(engine.listed.find((m) => m.userId === ALICE_ID)?.personConfirmedKeys, 'a pre-round-2 approval').toBe(false);
  });

  it('a circle without records: as before (her own-choice approval lets her in)', async () => {
    engine.kind = 'legacy';
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(engine.asked).toBe(0);
    expect(deliveries()).toHaveLength(1);
  });

  it('a circle without records whose trust record holds a malformed entry: nobody, and the record stays verbatim', async () => {
    engine.kind = 'legacy';
    const key = `pingolin.circle_delivery_approvals.${SELF_ID}`;
    const blob = JSON.parse(localStorage.getItem(key)!);
    blob[CIRCLE_ID].tombstones = { '99999999-9999-9999-9999-999999999999': { statementIds: [], at: 1 } };
    localStorage.setItem(key, JSON.stringify(blob));
    const kept = JSON.stringify(blob[CIRCLE_ID]);
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(deliveries()).toEqual([]);
    expect(JSON.stringify(JSON.parse(localStorage.getItem(key)!)[CIRCLE_ID])).toBe(kept);
    // Text that can't be read at all: nobody either, and it stays as it was.
    localStorage.setItem(key, '{"cccc');
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(deliveries()).toEqual([]);
    expect(localStorage.getItem(key)).toBe('{"cccc');
    localStorage.removeItem(key);
  });

  it('no records engine at all (nobody signed in): nobody, even with her own-choice approval (fail closed)', async () => {
    engine.kind = 'none';
    await circlesStore.confirmCircleRoster(CIRCLE_ID);
    await settle();
    expect(deliveries()).toEqual([]);
  });
});
