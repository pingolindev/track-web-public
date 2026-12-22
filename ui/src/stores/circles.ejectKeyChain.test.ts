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

// Eject-and-rotate has to carry everything a plain rotation carries.
//
// Both phones send `encrypted_name` and `key_chain_link` with `{eject_user_id,
// new_key_version, member_wraps}`, and the server takes both as
// `#[serde(default)] Option<…>`: a body without them is accepted with a 200 and
// looks like a working eject. Without them:
//
//   * the circle name stays sealed under the key the eject just retired, so
//     nobody who imports keys fresh can read it again; and
//   * the N+1 -> N rung of the key chain is never written. `importKeyChain`
//     walks backwards from the key it holds, so it stops at the first hop
//     and every earlier key goes with it.
//
// The re-seal can also fail another way: the store's `name` field falls back to
// the literal string 'Circle' when the key could not be imported, so
// re-encrypting that would overwrite the real name for good. The plaintext must
// come from the server's ciphertext, and a name that cannot be decrypted must
// be left alone rather than replaced.

const {
  apiGetMock,
  apiPostMock,
  encryptSpy,
  keyChainSpy,
  decryptImpl,
  inUseImpl,
  SELF_ID,
  MEMBER_ID,
  EJECT_ID,
  CIRCLE_ID,
  TEMP_ID,
  CURRENT_VERSION,
  SEALED_NAME,
  REAL_NAME,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  MEMBER_ID: '22222222-2222-2222-2222-222222222222',
  EJECT_ID: '33333333-3333-3333-3333-333333333333',
  CIRCLE_ID: '44444444-4444-4444-4444-444444444444',
  TEMP_ID: 'temp_deadbeef',
  CURRENT_VERSION: 4,
  SEALED_NAME: { nonce: 'old-nonce', ciphertext: 'old-ct' },
  REAL_NAME: 'Weekend Hikers' as string,
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  encryptSpy: vi.fn((keyId: string, plaintext: string, _tag: string) => ({
    nonce: `nonce-under-${keyId}`,
    ciphertext: `${plaintext}-under-${keyId}`,
  })),
  keyChainSpy: vi.fn((oldId: string, newId: string, version: number) => ({
    from_version: version + 1,
    to_version: version,
    encrypted_key: `${oldId}-sealed-under-${newId}`,
    nonce: 'kn',
  })),
  // Decryptable by default; a test flips it to throw, standing in for a key we
  // do not hold.
  decryptImpl: { fn: ((_c: string, _p: unknown, _t: string) => 'Weekend Hikers') as (c: string, p: unknown, t: string) => string },
  // The reader of the key in use; unset, the same as decryptImpl.
  inUseImpl: { fn: null as null | ((c: string, p: unknown, t: string) => string) },
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: TEMP_ID }),
  encryptDataV2: encryptSpy,
  decryptDataV2: (c: string, p: unknown, t: string) => decryptImpl.fn(c, p, t),
  // The name is re-sealed only from the key in use, at the version the
  // rotation replaces: here the key in use is CURRENT_VERSION.
  decryptCircleFieldInUse: (c: string, v: number, p: unknown, t: string) => {
    if (v !== CURRENT_VERSION) throw new Error(`No key in use at v${v}`);
    return (inUseImpl.fn ?? decryptImpl.fn)(c, p, t);
  },
  wrapCircleKeyForMember: () => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: 'ephem',
    wrapSignature: 'sig',
  }),
  createKeyChainLink: keyChainSpy,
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
  getActiveKeyVersion: () => CURRENT_VERSION,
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
import { recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';

/** The eject body, as it went over the wire. */
const ejectBody = () => {
  const call = apiPostMock.mock.calls.find(
    (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('eject-and-rotate'),
  );
  expect(call, 'eject-and-rotate must have been posted').toBeDefined();
  return call![1];
};

describe('eject-and-rotate carries the name and the key-chain rung', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    encryptSpy.mockClear();
    keyChainSpy.mockClear();
    decryptImpl.fn = () => REAL_NAME;
    inUseImpl.fn = null;
    // The surviving member is confirmed here, so the new key is wrapped for them.
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => recordApproval(t, MEMBER_ID, { origin: 'pre-round-2' }));

    apiGetMock.mockImplementation((url: string) => {
      if (url.includes('member-public-keys')) {
        return Promise.resolve({
          success: true,
          data: [
            { user_id: SELF_ID, sharing_public_key: 'bb'.repeat(32), signing_public_key: 'dd'.repeat(32), key_version: CURRENT_VERSION },
            { user_id: MEMBER_ID, sharing_public_key: 'cc'.repeat(32), signing_public_key: 'ee'.repeat(32), key_version: CURRENT_VERSION },
            { user_id: EJECT_ID, sharing_public_key: 'ff'.repeat(32), signing_public_key: 'ab'.repeat(32), key_version: CURRENT_VERSION },
          ],
        });
      }
      if (url.includes('/members')) {
        return Promise.resolve({
          success: true,
          data: {
            items: [
              { user_id: SELF_ID, role: 'owner', key_version: CURRENT_VERSION },
              { user_id: MEMBER_ID, role: 'member', key_version: CURRENT_VERSION, sharing_public_key: 'cc'.repeat(32), signing_public_key: 'ee'.repeat(32) },
              { user_id: EJECT_ID, role: 'member', key_version: CURRENT_VERSION, sharing_public_key: 'ff'.repeat(32), signing_public_key: 'ab'.repeat(32) },
            ],
            has_more: false,
          },
        });
      }
      if (url.includes('/api/v1/circles') && !url.includes('/members')) {
        return Promise.resolve({
          success: true,
          data: {
            items: [{
              id: CIRCLE_ID,
              encrypted_name: SEALED_NAME,
              key_version: CURRENT_VERSION,
              member_count: 3,
              owner_id: SELF_ID,
            }],
          },
        });
      }
      return Promise.resolve({ success: true, data: [] });
    });

    apiPostMock.mockResolvedValue({
      success: true,
      data: { new_key_version: CURRENT_VERSION + 1, ejected_user_id: EJECT_ID },
    });
  });

  it('sends key_chain_link, built from the CURRENT key sealed under the new one', async () => {
    const res = await circlesStore.ejectAndRotate(CIRCLE_ID, EJECT_ID);
    expect(res.success).toBe(true);

    expect(keyChainSpy).toHaveBeenCalledWith(CIRCLE_ID, TEMP_ID, CURRENT_VERSION);

    const link = ejectBody().key_chain_link;
    expect(link, 'without this rung the backwards walk dies at the first hop').toBeDefined();
    // N+1 -> N: the new version can open the one it replaced, and through it
    // everything before that.
    expect(link.from_version).toBe(CURRENT_VERSION + 1);
    expect(link.to_version).toBe(CURRENT_VERSION);
  });

  it('re-seals the circle name under the NEW key', async () => {
    await circlesStore.ejectAndRotate(CIRCLE_ID, EJECT_ID);

    // Sealed under the rotation key, not the outgoing one.
    expect(encryptSpy).toHaveBeenCalledWith(TEMP_ID, REAL_NAME, 'name');
    expect(ejectBody().encrypted_name).toEqual({
      nonce: `nonce-under-${TEMP_ID}`,
      ciphertext: `${REAL_NAME}-under-${TEMP_ID}`,
    });
  });

  it("takes the plaintext from the server's ciphertext, never the store's fallback name", async () => {
    const seen: Array<{ tag: string; blob: unknown }> = [];
    decryptImpl.fn = (_c: string, blob: unknown, tag: string) => {
      seen.push({ tag, blob });
      return REAL_NAME;
    };

    await circlesStore.ejectAndRotate(CIRCLE_ID, EJECT_ID);

    // The name that gets re-sealed is the one the server is holding. The store's
    // `name` is 'Circle' whenever the key could not be imported, and re-encrypting
    // that would overwrite the real name permanently.
    expect(seen.some(s => s.tag === 'name' && JSON.stringify(s.blob) === JSON.stringify(SEALED_NAME)))
      .toBe(true);
    expect(encryptSpy).not.toHaveBeenCalledWith(TEMP_ID, 'Circle', 'name');
  });

  it('omits encrypted_name rather than overwriting a name it cannot read', async () => {
    decryptImpl.fn = () => {
      throw new Error('no key for this version');
    };

    const res = await circlesStore.ejectAndRotate(CIRCLE_ID, EJECT_ID);

    // The eject itself still has to happen: removing the member can't wait.
    expect(res.success).toBe(true);
    expect(ejectBody().encrypted_name).toBeUndefined();
    // Leaving it sealed under the old key is recoverable by a later rename.
    // Writing a placeholder over it is not.
    expect(encryptSpy).not.toHaveBeenCalledWith(TEMP_ID, 'Circle', 'name');
    // The rung is unaffected by the name being unreadable.
    expect(ejectBody().key_chain_link).toBeDefined();
  });

  it('a name that opens only under an OLDER version (a removed member holds it) is never re-sealed: the eject omits it, and the server keeps the stored one', async () => {
    decryptImpl.fn = () => 'Renamed by a removed member';
    inUseImpl.fn = () => {
      throw new Error('the key in use does not open it');
    };

    const res = await circlesStore.ejectAndRotate(CIRCLE_ID, EJECT_ID);

    expect(res.success).toBe(true);
    expect(ejectBody().encrypted_name).toBeUndefined();
    expect(encryptSpy).not.toHaveBeenCalledWith(TEMP_ID, 'Renamed by a removed member', 'name');
  });

  it('still sends the wraps and the version it always sent', async () => {
    await circlesStore.ejectAndRotate(CIRCLE_ID, EJECT_ID);

    const body = ejectBody();
    expect(body.eject_user_id).toBe(EJECT_ID);
    expect(body.new_key_version).toBe(CURRENT_VERSION + 1);
    // Every survivor, and only survivors.
    expect(body.member_wraps.map((w: { user_id: string }) => w.user_id).sort())
      .toEqual([SELF_ID, MEMBER_ID].sort());
  });
});
