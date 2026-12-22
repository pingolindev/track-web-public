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
 * Who a refresh (rotation) gives the new circle key to, who is handed the
 * current one, and what the user is asked.
 *
 * The server alone lists who is in a circle. This browser gives a key only to
 * members it confirms, here through its approval set (lib/membershipConfirmation
 * covers the statement rules on real signatures), and to the keys it confirmed
 * for them, never the server's latest word. Everyone else is left pending; a
 * plain member leaves such a refresh to an owner or admin. A join changes no key:
 * the newcomer is handed the current one.
 *
 * Real store, crypto/api/auth mocked (the pattern of circles.rotateSelfWrap).
 */

const {
  apiGetMock, apiPostMock, apiPutMock, wrapSpy, checkMock, pinMock, approveMock, pinnedMock,
  heldVersion, authoritative, decryptImpl, inUseImpl, finalizeSpy, deleteKeySpy, myRole, chain,
  SELF_ID, BOB, NEWBIE, GHOST, CHANGED, CIRCLE_ID, TEMP_ID, signSpy,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-1111-1111-111111111111',
  BOB: '22222222-2222-2222-2222-222222222222',      // confirmed here, holds the current key
  NEWBIE: '33333333-3333-3333-3333-333333333333',   // listed, nobody here confirms them
  GHOST: '44444444-4444-4444-4444-444444444444',    // offered for wrapping, absent from the roster
  CHANGED: '55555555-5555-5555-5555-555555555555',  // confirmed here once; their keys changed since
  CIRCLE_ID: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  TEMP_ID: 'temp_rot',
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiPutMock: vi.fn(),
  finalizeSpy: vi.fn(),
  deleteKeySpy: vi.fn(() => true),
  /** Every statement signed (admissions included). */
  signSpy: vi.fn((_bytes: Uint8Array) => 'ab'.repeat(64)),
  wrapSpy: vi.fn((
    _circleId: string,
    _recipientKeyHex: string,
    _options?: { senderUserId?: string; recipientUserId?: string; recipientSigningPubkeyHex?: string; keyVersion?: number; domain?: string; signCircleId?: string },
  ) => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: 'ep',
    wrapSignature: 'sig',
  })),
  checkMock: vi.fn(),
  pinMock: vi.fn(() => ({ state: 'Matched', previousPinnedAt: 0 })),
  approveMock: vi.fn(),
  pinnedMock: vi.fn((_c: string, _u: string): { sharingPubkeyHex: string; signingPubkeyHex: string; firstPinnedAt: number } | null => null),
  heldVersion: { v: 4 },
  authoritative: { real: true },
  myRole: { role: 'owner' as 'owner' | 'admin' | 'member' },
  decryptImpl: { fn: ((_c: string, _p: unknown, _t: string) => 'Family') as (c: string, p: unknown, t: string) => string },
  // The reader of the key in use; unset, the same as decryptImpl.
  inUseImpl: { fn: null as null | ((c: string, p: unknown, t: string) => string) },
  /** The records' answers for the circle: legacy unless a test says otherwise; 'none': no records engine. */
  chain: {
    kind: 'legacy' as 'legacy' | 'recorded' | 'unknown' | 'none',
    sealing: 4 as number | null,
    roles: new Map<string, 'owner' | 'admin' | 'member'>(),
  },
}));

// The classical path: this file's mocks know no seals, and the writers' own tests cover sealing.
vi.mock('../lib/pqWriters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/pqWriters')>()),
  pqSealWritersEnabled: () => false,
  pqSealAloneWritersEnabled: () => false,
}));
vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  importRefreshRecords: async () => null,
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  refreshRecords: () => chain.kind === 'none' ? null : ({
    sealingDecision: () => (chain.kind === 'recorded' ? { kind: 'recorded', version: chain.sealing } : { kind: chain.kind }),
    sealingVersion: () => (chain.kind === 'recorded' ? chain.sealing : null),
    chainRole: (_c: string, uid: string) => chain.roles.get(uid.toLowerCase()),
    removedAbove: () => false,
    circleHasRefreshRecords: () => chain.kind === 'recorded',
    refreshEligibility: () => ({ ok: false, reason: 'notImported' }),
  }),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  hasCircleKeyInUse: () => true,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  getSigningPublicKeyHex: () => 'dd'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: TEMP_ID }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  decryptDataV2: (c: string, p: unknown, t: string) => decryptImpl.fn(c, p, t),
  // The name is re-sealed only from the key in use, at the version the
  // rotation replaces: here the key in use is heldVersion.v.
  decryptCircleFieldInUse: (c: string, v: number, p: unknown, t: string) => {
    if (v !== heldVersion.v) throw new Error(`No key in use at v${v}`);
    return (inUseImpl.fn ?? decryptImpl.fn)(c, p, t);
  },
  wrapCircleKeyForMember: wrapSpy,
  createKeyChainLink: () => ({ from_version: 5, to_version: 4, encrypted_key: 'k', nonce: 'n' }),
  finalizeCircleCreation: finalizeSpy,
  pinMemberKeys: pinMock,
  checkMemberKeys: checkMock,
  approveMemberKeyChange: approveMock,
  getPinnedKeys: pinnedMock,
  getPinnedKeysOrIdentity: pinnedMock,
  getIdentityPin: () => null,
  computeSafetyNumber: (_me: string, peer: string) => `number-of-${peer.slice(0, 4)}`,
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  // Admissions are signed with the account's key; any 64 bytes do here.
  signMembershipStatement: signSpy,
  // No statement verifies in this harness: members are confirmed through the
  // approval set, and lib/membershipConfirmation tests the statements.
  verifyMembershipStatementSignature: () => false,
  membershipStatementMldsaHalfStands: () => true,
  retainMemberPins: () => 0,
  forgetCircle: () => {},
  signOwnWrap: () => null,
  verifyWrap: () => false,
  getActiveKeyVersion: () => heldVersion.v,
  noteCircleKeyVersion: () => {},
  hasAuthoritativeSigningKey: () => authoritative.real,
  storeCircleKey: () => {},
  deleteCircleKey: deleteKeySpy,
  initCrypto: async () => {},
  hasUserKeys: () => true,
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiPut: apiPutMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e instanceof Error ? e.message : e),
  // The store retries transient failures by itself: the real rule, without
  // the waits.
  withRetries: async (call: () => Promise<{ success?: boolean; status?: number }>) => {
    let r = await call();
    for (let i = 0; i < 3 && transient(r); i++) r = await call();
    return r;
  },
  isTransientFailure: (r: { success?: boolean; status?: number }) => transient(r),
}));

function transient(r: { success?: boolean; status?: number }): boolean {
  if (r?.success === true) return false;
  return r?.status === undefined || r.status === 0 || r.status === 429 || r.status >= 500;
}

// The record-less path under test: this list gets no first record here (a
// circle with no records whose owner's browser writes none), so its key
// changes go without one. circles.recordedRotation.test.ts covers the
// transition.
vi.mock('../lib/recordedRotation', async () => ({
  ...(await vi.importActual<typeof import('../lib/recordedRotation')>('../lib/recordedRotation')),
  transitionPlan: () => null,
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: SELF_ID, email: 'me@example.com' }), keysLoaded: () => true },
}));

import { circlesStore, ROTATION_NEEDS_REAL_SIGNING_KEY, WAITING_TO_SYNC } from './circles';
import { __setPendingChangesOnForTests } from './pendingChanges';
import { forgetDeliveryApprovals, readCircleTrust, recordApproval, recordCircleCreated, updateCircleTrust } from '../lib/deliveryApprovals';
import { parseStatementHex, signInvitationToAccount } from '../lib/membershipStatement';

/** Each member's keys, as the roster lists them now. */
const keysOf = (id: string) => ({ sharing_public_key: id.slice(0, 2).repeat(32), signing_public_key: id.slice(2, 4).repeat(32) });
const NEW_KEYS = { sharing_public_key: '99'.repeat(32), signing_public_key: '98'.repeat(32) };

type Row = {
  id: string;
  wrap?: number;
  keys?: { sharing_public_key: string; signing_public_key: string };
  asked?: boolean;
  /** Joined with an invitation signed by this user (nobody here confirms them, so it is left open). */
  invitedBy?: string;
  /** Statements the server holds about them (admissions others stored). */
  vouches?: Array<{ statement: string; signature: string }>;
};

/** A kind-1 invitation for `id`, signed by `signer` (the harness's signatures never verify). */
const invitationFrom = (signer: string, id: string) => {
  const signed = signInvitationToAccount({
    circleId: CIRCLE_ID, signerUserId: signer, atVersion: 4, subjectUserId: id,
    subjectSharingKeyHex: keysOf(id).sharing_public_key, subjectSigningKeyHex: keysOf(id).signing_public_key,
  });
  return { statement: signed.statementHex, signature: signed.signatureHex };
};

/** The server: the circle at v4 with `cause`, the wrap set, and the roster everyone sees. */
function server(opts: { cause?: string; wrapSet: string[]; roster: Row[] }) {
  apiGetMock.mockImplementation((url: string) => {
    if (url.includes('member-public-keys')) {
      // The server's own word on keys, never what a wrap is sealed to.
      return Promise.resolve({ success: true, data: opts.wrapSet.map((id) => ({ user_id: id, sharing_public_key: 'ee'.repeat(32), signing_public_key: 'ef'.repeat(32), key_version: 4, email: `${id.slice(0, 4)}@example.test` })) });
    }
    if (url.includes('/members')) {
      return Promise.resolve({
        success: true,
        data: {
          items: opts.roster.map((r) => ({
            user_id: r.id,
            role: r.id === SELF_ID ? myRole.role : 'member',
            display_name: `name-${r.id.slice(0, 4)}`,
            ...(r.keys ?? keysOf(r.id)),
            ...(r.wrap !== undefined ? { key_version: r.wrap } : {}),
            ...(r.asked ? { access_requested: true } : {}),
            ...(r.invitedBy ? { invitation: invitationFrom(r.invitedBy, r.id) } : {}),
            ...(r.vouches ? { vouches: r.vouches } : {}),
          })),
          has_more: false,
        },
      });
    }
    if (url.endsWith('/api/v1/circles')) {
      return Promise.resolve({
        success: true,
        data: { items: [{
          id: CIRCLE_ID, owner_id: SELF_ID, key_version: 4, member_count: opts.roster.length,
          key_rotation_needed: !!opts.cause, key_rotation_cause: opts.cause,
          encrypted_name: { nonce: 'n', ciphertext: 'c' },
        }] },
      });
    }
    return Promise.resolve({ success: true, data: [] });
  });
}

const approve = (ids: string[], origin: 'pre-round-2' | 'own' = 'pre-round-2') =>
  updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => { for (const id of ids) recordApproval(t, id, { origin }); });

const postedRotation = () =>
  apiPostMock.mock.calls.find((c) => String(c[0]).includes('rotate-keys'))?.[1] as
    { member_keys: Array<{ user_id: string }>; pending_members: string[]; encrypted_name?: unknown } | undefined;
const rotationWraps = () => wrapSpy.mock.calls.filter((c) => c[2]?.domain === 'pingolin.sig.v1.rotation_member_wrap');
const rotatedFor = () => (postedRotation()?.member_keys ?? []).map((m) => m.user_id);
const deliveries = () => apiPutMock.mock.calls.filter((c) => String(c[0]).endsWith('/access'));
/** Admissions stored, about `subject` when given (an owner's browser also backfills its seed). */
const admissions = (subject?: string) => apiPutMock.mock.calls.filter((c) => String(c[0]).endsWith('/statement')
  && (!subject || String(c[0]).includes(`/members/${subject}/`)));
/** Deliveries and admissions run detached after a pass; let them finish. */
const settle = () => new Promise((r) => setTimeout(r, 0));

// The trust records are kept in the browser: the backfill keeps each
// admission's id there before it goes out.
const backing = new Map<string, string>();
/** Writes that fail, as a full quota does. */
const storageFull = { on: false };
(globalThis as { localStorage?: Storage }).localStorage = {
  get length() { return backing.size; },
  clear: () => backing.clear(),
  getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
  key: (i: number) => Array.from(backing.keys())[i] ?? null,
  removeItem: (k: string) => { backing.delete(k); },
  setItem: (k: string, v: string) => {
    if (storageFull.on) throw new Error('QuotaExceededError');
    backing.set(k, String(v));
  },
};

describe('refresh, delivery and questions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chain.kind = 'legacy';
    chain.sealing = 4;
    chain.roles = new Map();
    heldVersion.v = 4;
    authoritative.real = true;
    myRole.role = 'owner';
    decryptImpl.fn = () => 'Family';
    inUseImpl.fn = null;
    pinnedMock.mockImplementation(() => null);
    checkMock.mockImplementation(() => ({ state: 'Matched', previousPinnedAt: 1 }));
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5 } });
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    for (const q of circlesStore.questions()) circlesStore.dismissQuestion(q.circleId, q.userId);
    forgetDeliveryApprovals(SELF_ID, CIRCLE_ID);
    circlesStore.replaceCircles([]);
  });

  it('a refresh wraps for this user and every member confirmed here — to the keys confirmed here, not the server’s', async () => {
    approve([BOB]);
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('rotated');

    expect(rotatedFor()).toEqual([SELF_ID, BOB]);
    expect(postedRotation()?.pending_members).toEqual([]);
    const bob = rotationWraps().find((c) => c[2]?.recipientUserId === BOB)!;
    expect(bob[1]).toBe(keysOf(BOB).sharing_public_key);
    expect(bob[2]?.recipientSigningPubkeyHex).toBe(keysOf(BOB).signing_public_key);
    // Our own slot: our own key.
    expect(rotationWraps().find((c) => c[2]?.recipientUserId === SELF_ID)?.[1]).toBe('aa'.repeat(32));
  });

  it('someone listed for wrapping but not on the roster is left pending — never wrapped', async () => {
    approve([BOB]);
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB, GHOST], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('rotated');

    expect(rotationWraps().map((c) => c[2]?.recipientUserId)).not.toContain(GHOST);
    expect(postedRotation()?.pending_members).toEqual([GHOST]);
  });

  it('a member whose keys changed is left pending and asked about ("Is this really…?"); the removal still goes ahead', async () => {
    approve([BOB, CHANGED]);
    // This browser pinned CHANGED's old keys; the roster now lists new ones.
    pinnedMock.mockImplementation((_c: string, u: string) => (u === CHANGED
      ? { sharingPubkeyHex: keysOf(CHANGED).sharing_public_key, signingPubkeyHex: keysOf(CHANGED).signing_public_key, firstPinnedAt: 1 }
      : null));
    server({
      cause: 'member_removed',
      wrapSet: [SELF_ID, BOB, CHANGED],
      roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: CHANGED, wrap: 4, keys: NEW_KEYS }],
    });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('rotated');

    expect(rotatedFor()).toEqual([SELF_ID, BOB]);
    expect(postedRotation()?.pending_members).toEqual([CHANGED]);
    expect(pinMock).not.toHaveBeenCalledWith(CIRCLE_ID, CHANGED, expect.anything(), expect.anything());
    expect(circlesStore.questions().find((q) => q.userId === CHANGED)).toMatchObject({
      kind: 'reset',
      sharingKeyHex: NEW_KEYS.sharing_public_key,
      number: `number-of-${CHANGED.slice(0, 4)}`,
    });
  });

  it('a member whose row is spelt without hyphens: the same plan, pending by the canonical id, and asked about by name', async () => {
    approve([BOB, CHANGED]);
    pinnedMock.mockImplementation((_c: string, u: string) => (u === CHANGED
      ? { sharingPubkeyHex: keysOf(CHANGED).sharing_public_key, signingPubkeyHex: keysOf(CHANGED).signing_public_key, firstPinnedAt: 1 }
      : null));
    const bareChanged = CHANGED.replace(/-/g, '');
    server({
      cause: 'member_removed',
      wrapSet: [SELF_ID, BOB, bareChanged],
      roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: bareChanged, wrap: 4, keys: NEW_KEYS }],
    });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('rotated');

    expect(rotatedFor()).toEqual([SELF_ID, BOB]);
    expect(postedRotation()?.pending_members).toEqual([CHANGED]);
    expect(circlesStore.questions().find((q) => q.userId === CHANGED)).toMatchObject({
      kind: 'reset',
      name: `name-${CHANGED.slice(0, 4)}`,
      sharingKeyHex: NEW_KEYS.sharing_public_key,
    });
  });

  it('a member nobody confirms: an owner/admin browser refreshes with them pending, asks nothing, and counts them as kept out', async () => {
    approve([BOB]);
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE }] });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('rotated');
    await settle();

    expect(postedRotation()?.pending_members).toEqual([NEWBIE]);
    expect(pinMock).not.toHaveBeenCalledWith(CIRCLE_ID, NEWBIE, expect.anything(), expect.anything());
    // A member with no statement at all is never asked about: hidden from the
    // list and counted as kept out.
    expect(circlesStore.questions().find((q) => q.userId === NEWBIE)).toBeUndefined();
    expect(circlesStore.membershipView(CIRCLE_ID)?.shown.has(NEWBIE)).toBe(false);
    expect(circlesStore.membershipView(CIRCLE_ID)?.keptOut).toBe(1);
  });

  it('…while a plain member’s browser leaves that refresh to an owner or admin, and asks nothing', async () => {
    myRole.role = 'member';
    approve([BOB]);
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE }] });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('skipped');
    await settle();

    expect(postedRotation()).toBeUndefined();
    expect(circlesStore.questions()).toEqual([]);
  });

  it('a plain member’s browser DOES refresh when it confirms everyone listed', async () => {
    myRole.role = 'member';
    approve([BOB]);
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('rotated');
    expect(rotatedFor()).toEqual([SELF_ID, BOB]);
  });

  it('a join changes no key: the newcomer is handed the CURRENT one — no rotation, no question', async () => {
    approve([BOB]);
    approve([NEWBIE], 'own'); // this user invited them
    server({ cause: 'member_joined', wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE }] });
    myRole.role = 'member';

    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('skipped');

    expect(postedRotation()).toBeUndefined();
    expect(deliveries()).toHaveLength(1);
    const [url, body] = deliveries()[0] as [string, { key_version: number; wrap_signature: string }];
    expect(url).toBe(`/api/v1/circles/${CIRCLE_ID}/members/${NEWBIE}/access`);
    expect(body).toMatchObject({ key_version: 4, wrap_signature: 'sig' });
    const wrap = wrapSpy.mock.calls.find((c) => c[2]?.domain === 'pingolin.sig.v1.circle_member_wrap')!;
    expect(wrap[0]).toBe(CIRCLE_ID); // the current key, not a new one
    expect(wrap[1]).toBe(keysOf(NEWBIE).sharing_public_key);
    expect(wrap[2]).toMatchObject({ senderUserId: SELF_ID, recipientUserId: NEWBIE, keyVersion: 4 });
    expect(circlesStore.questions()).toEqual([]);
  });

  it('a plain member does not hand the key to someone owed it whom it has no invitation or choice for', async () => {
    myRole.role = 'member';
    approve([BOB, NEWBIE]); // confirmed only through an old approval: left to owners and admins
    server({ cause: 'member_joined', wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE }] });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    expect(deliveries()).toEqual([]);

    // A server that calls this user the owner is not enough…
    myRole.role = 'owner';
    await circlesStore.deliverNow(CIRCLE_ID);
    expect(deliveries()).toEqual([]);

    // …the browser that created the circle does.
    recordCircleCreated(SELF_ID, CIRCLE_ID);
    await circlesStore.deliverNow(CIRCLE_ID);
    expect(deliveries()).toHaveLength(1);
  });

  it('"It\'s them" trusts the new keys on THIS browser only, and hands them the key', async () => {
    approve([BOB, CHANGED]);
    pinnedMock.mockImplementation((_c: string, u: string) => (u === CHANGED
      ? { sharingPubkeyHex: keysOf(CHANGED).sharing_public_key, signingPubkeyHex: keysOf(CHANGED).signing_public_key, firstPinnedAt: 1 }
      : null));
    server({ wrapSet: [SELF_ID, BOB, CHANGED], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: CHANGED, wrap: 4, keys: NEW_KEYS, asked: true }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    const q = circlesStore.questions().find((x) => x.userId === CHANGED)!;
    expect(q.kind).toBe('reset');

    // Once answered, the pin holds the new keys.
    approveMock.mockImplementation(() => {
      pinnedMock.mockImplementation((_c: string, u: string) => (u === CHANGED
        ? { sharingPubkeyHex: NEW_KEYS.sharing_public_key, signingPubkeyHex: NEW_KEYS.signing_public_key, firstPinnedAt: 1 }
        : null));
    });
    await expect(circlesStore.answerQuestion(q, true)).resolves.toMatchObject({ ok: true });
    await settle();

    expect(approveMock).toHaveBeenCalledWith(CIRCLE_ID, CHANGED, NEW_KEYS.sharing_public_key, NEW_KEYS.signing_public_key);
    expect(readCircleTrust(SELF_ID, CIRCLE_ID).approvals[CHANGED]?.origin).toBe('own');
    expect(deliveries().map((c) => c[0])).toContain(`/api/v1/circles/${CIRCLE_ID}/members/${CHANGED}/access`);
    // Nothing is signed about them: a reset never produces an admission.
    expect(admissions(CHANGED)).toEqual([]);
    expect(circlesStore.questions().some((x) => x.userId === CHANGED)).toBe(false);
  });

  it('"Let them in" signs an admission for their current keys, at the circle’s version, and hands them the key', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    const q = circlesStore.questions().find((x) => x.userId === NEWBIE)!;
    expect(q.kind).toBe('let-in');
    expect(q.reason).toBe('unconfirmed-inviter'); // an inviter nobody confirms is asked about; a statement-less member never is

    await expect(circlesStore.answerQuestion(q, true)).resolves.toMatchObject({ ok: true });
    await settle();

    expect(admissions(NEWBIE)).toHaveLength(1);
    const [url, body] = admissions(NEWBIE)[0] as [string, { statement: string; statement_signature: string }];
    expect(url).toBe(`/api/v1/circles/${CIRCLE_ID}/members/${NEWBIE}/statement`);
    expect(parseStatementHex(body.statement)).toMatchObject({
      kind: 3,
      circleId: CIRCLE_ID,
      signerUserId: SELF_ID,
      atVersion: 4,
      subjectUserId: NEWBIE,
      subjectSharingKeyHex: keysOf(NEWBIE).sharing_public_key,
      subjectSigningKeyHex: keysOf(NEWBIE).signing_public_key,
    });
    expect(readCircleTrust(SELF_ID, CIRCLE_ID).approvals[NEWBIE]?.origin).toBe('own');
    expect(deliveries().map((c) => c[0])).toContain(`/api/v1/circles/${CIRCLE_ID}/members/${NEWBIE}/access`);
  });

  it('"Let them in" is answered once: a server hiccup is retried by itself, the same admission', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    const q = circlesStore.questions().find((x) => x.userId === NEWBIE)!;
    apiPutMock.mockImplementation((url: string) => Promise.resolve(
      url.endsWith(`/members/${NEWBIE}/statement`) && admissions(NEWBIE).length === 1
        ? { success: false, error: 'Service Unavailable', status: 503 }
        : { success: true, data: {} },
    ));

    await expect(circlesStore.answerQuestion(q, true)).resolves.toMatchObject({ ok: true });
    await settle();

    expect(admissions(NEWBIE)).toHaveLength(2);
    expect(admissions(NEWBIE)[1][1]).toEqual(admissions(NEWBIE)[0][1]);
    expect(circlesStore.questions().some((x) => x.userId === NEWBIE)).toBe(false);
    expect(deliveries().map((c) => c[0])).toContain(`/api/v1/circles/${CIRCLE_ID}/members/${NEWBIE}/access`);
  });

  it('…and a server that stays away keeps the question, with no server words for the modal to show', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    const q = circlesStore.questions().find((x) => x.userId === NEWBIE)!;
    apiPutMock.mockImplementation((url: string) => Promise.resolve(
      url.endsWith(`/members/${NEWBIE}/statement`)
        ? { success: false, error: 'Request failed with status 502', status: 502 }
        : { success: true, data: {} },
    ));

    const answer = await circlesStore.answerQuestion(q, true);
    // `error` undefined: the modal says "couldn't reach the server, so nothing
    // has changed yet" instead of a raw status line.
    expect(answer).toEqual({ ok: false, error: undefined });
    expect(admissions(NEWBIE)).toHaveLength(4);
    expect(circlesStore.questions().some((x) => x.userId === NEWBIE)).toBe(true);
  });

  it('…while a refusal of the admission itself is told in the app\'s words, never the server\'s, and not repeated', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    const q = circlesStore.questions().find((x) => x.userId === NEWBIE)!;
    apiPutMock.mockImplementation((url: string) => Promise.resolve(
      url.endsWith(`/members/${NEWBIE}/statement`)
        ? { success: false, error: 'That person is not a member of this circle', status: 404, errorCode: 'circle_target_not_member' }
        : { success: true, data: {} },
    ));

    await expect(circlesStore.answerQuestion(q, true)).resolves.toEqual({ ok: false, refused: 'memberLeft' });
    expect(admissions(NEWBIE)).toHaveLength(1);
  });

  it('"Let them in" from a browser behind the circle signs nothing: "Waiting to sync"', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    const q = circlesStore.questions().find((x) => x.userId === NEWBIE)!;
    heldVersion.v = 3;

    // Refused, with nothing kept (the switch off); the "yes" kept to be signed
    // later instead: pendingKinds.circles.test.ts.
    __setPendingChangesOnForTests(false);
    try {
      await expect(circlesStore.answerQuestion(q, true)).resolves.toMatchObject({ ok: false, waitingToSync: true });
      expect(admissions(NEWBIE)).toEqual([]);
    } finally {
      __setPendingChangesOnForTests(null);
    }
  });

  it('"Not now" is remembered: not asked again the same day', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    const q = circlesStore.questions().find((x) => x.userId === NEWBIE)!;

    await circlesStore.answerQuestion(q, false);
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();

    expect(circlesStore.questions().some((x) => x.userId === NEWBIE)).toBe(false);
    expect(admissions(NEWBIE)).toEqual([]);
  });

  it('an owner’s browser vouches once for a pre-round-2 seed with no statement, on the seed alone', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();

    expect(admissions(BOB)).toHaveLength(1);
    const [, body] = admissions(BOB)[0] as [string, { statement: string }];
    expect(parseStatementHex(body.statement)).toMatchObject({
      kind: 3, circleId: CIRCLE_ID, signerUserId: SELF_ID, atVersion: 4, subjectUserId: BOB,
    });
    // Asked once.
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toHaveLength(1);
  });

  it('nobody else is vouched for: not an own approval, and never from a plain member’s browser', async () => {
    approve([BOB], 'own');
    server({ wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions()).toEqual([]);

    myRole.role = 'member';
    approve([NEWBIE]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, wrap: 4 }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions()).toEqual([]);
  });

  it('an unanswered "Let … in?" comes back on the next load — only "Not now" puts it off', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE, invitedBy: GHOST }] });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(circlesStore.questions().some((x) => x.userId === NEWBIE)).toBe(true);

    circlesStore.dismissQuestion(CIRCLE_ID, NEWBIE); // the page went away unanswered
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(circlesStore.questions().some((x) => x.userId === NEWBIE)).toBe(true);
  });

  it('a browser behind the circle neither refreshes nor hands anything over', async () => {
    heldVersion.v = 3;
    approve([BOB, NEWBIE], 'own');
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB, NEWBIE], roster: [{ id: SELF_ID, wrap: 3 }, { id: BOB, wrap: 4 }, { id: NEWBIE }] });

    // "Not done: … still waiting to sync …", never "Reload to fetch the current key": the page
    // catches up on its own clock.
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).rejects.toThrow(WAITING_TO_SYNC);
    await circlesStore.deliverNow(CIRCLE_ID);
    expect(postedRotation()).toBeUndefined();
    expect(deliveries()).toEqual([]);
  });

  it('an eject wraps the confirmed survivors and leaves the unconfirmed pending', async () => {
    approve([BOB]);
    server({ cause: 'member_removed', wrapSet: [SELF_ID, BOB, NEWBIE, CHANGED], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: NEWBIE }, { id: CHANGED, wrap: 4 }] });
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5, ejected_user_id: CHANGED } });

    await expect(circlesStore.ejectAndRotate(CIRCLE_ID, CHANGED)).resolves.toMatchObject({ success: true });
    const body = apiPostMock.mock.calls.find((c) => String(c[0]).includes('eject-and-rotate'))?.[1] as
      { member_wraps: Array<{ user_id: string }>; pending_members: string[] };
    expect(body.member_wraps.map((m) => m.user_id).sort()).toEqual([SELF_ID, BOB].sort());
    expect(body.pending_members).toEqual([NEWBIE]);
  });

  it('a name that opens only under an OLDER version (a removed member holds it) is never re-sealed: the rotation goes without it', async () => {
    approve([BOB]);
    decryptImpl.fn = () => 'Renamed by a removed member';
    inUseImpl.fn = () => { throw new Error('the key in use does not open it'); };
    server({ cause: 'periodic', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    expect(postedRotation()).toBeDefined();
    expect(postedRotation()!.encrypted_name, 'the stored name stays').toBeUndefined();
  });

  it('a name the key in use opens is re-sealed under the new key', async () => {
    approve([BOB]);
    server({ cause: 'periodic', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    expect(postedRotation()!.encrypted_name).toBeDefined();
  });

  it('a name this browser cannot decrypt is left alone, never re-sealed as a placeholder', async () => {
    approve([BOB]);
    decryptImpl.fn = () => { throw new Error('no key for that version'); };
    server({ cause: 'periodic', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });

    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    expect(postedRotation()).toBeDefined();
    expect(postedRotation()!.encrypted_name).toBeUndefined();
  });

  it('refuses to rotate with only the stand-in signing key', async () => {
    authoritative.real = false;
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).rejects.toThrow(ROTATION_NEEDS_REAL_SIGNING_KEY);
    expect(postedRotation()).toBeUndefined();
  });

  it('every rotation wrap is signed over the REAL circle id, not the temp key id', async () => {
    approve([BOB]);
    server({ cause: 'periodic', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    expect(rotationWraps().length).toBe(2);
    for (const call of rotationWraps()) {
      expect(call[0]).toBe(TEMP_ID);
      expect(call[2]?.signCircleId).toBe(CIRCLE_ID);
    }
  });

  it('installs the new key at the version the server assigned; discards it when another client won', async () => {
    approve([BOB]);
    server({ cause: 'periodic', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    expect(finalizeSpy).toHaveBeenCalledWith(TEMP_ID, CIRCLE_ID, 5);

    finalizeSpy.mockClear();
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 6, already_rotated: true } });
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).resolves.toBe('lost-race');
    expect(finalizeSpy).not.toHaveBeenCalled();
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
  });
});

describe('the backfill follows the chain on a circle with records, and keeps its ids', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chain.kind = 'recorded';
    chain.sealing = 4;
    chain.roles = new Map([[SELF_ID, 'owner'], [BOB, 'member']]);
    heldVersion.v = 4;
    authoritative.real = true;
    myRole.role = 'owner';
    decryptImpl.fn = () => 'Family';
    inUseImpl.fn = null;
    pinnedMock.mockImplementation(() => null);
    checkMock.mockImplementation(() => ({ state: 'Matched', previousPinnedAt: 1 }));
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    forgetDeliveryApprovals(SELF_ID, CIRCLE_ID);
    circlesStore.replaceCircles([]);
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
  });

  const kept = () => readCircleTrust(SELF_ID, CIRCLE_ID).backfillIds[BOB.toLowerCase()] ?? [];

  it('while the chain counts them, as an owner in the chain: signed, its id kept BEFORE the request went out', async () => {
    let keptAtSend: string[] = [];
    apiPutMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/statement')) keptAtSend = kept();
      return { success: true, data: {} };
    });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toHaveLength(1);
    const [, body] = admissions(BOB)[0] as [string, { statement: string }];
    const id = parseStatementHex(body.statement)!.statementId.toLowerCase();
    expect(keptAtSend).toEqual([id]);
    expect(readCircleTrust(SELF_ID, CIRCLE_ID).backfilled).toContain(BOB.toLowerCase());
  });

  it('nothing when the chain doesn\'t count them, when this browser isn\'t an owner or admin in the chain (whatever the server says), when the circle waits, before this load decides, or with no records engine', async () => {
    const tries: Array<[string, () => void]> = [
      ['not counted', () => { chain.roles.delete(BOB); }],
      ['a member in the chain', () => { chain.roles.set(SELF_ID, 'member'); }],
      ['nothing accepted to seal under (forked)', () => { chain.sealing = null; }],
      ['undecided', () => { chain.kind = 'unknown'; }],
      ['no records engine (fail closed)', () => { chain.kind = 'none'; }],
    ];
    for (const [why, set] of tries) {
      chain.kind = 'recorded';
      chain.sealing = 4;
      chain.roles = new Map([[SELF_ID, 'owner'], [BOB, 'member']]);
      set();
      await circlesStore.fetchMembers(CIRCLE_ID);
      await settle();
      expect(admissions(BOB), why).toEqual([]);
    }
    expect(kept()).toEqual([]);
  });

  it('the look: an admission signed here that the server holds is found on their row, and nothing is signed again', async () => {
    apiPutMock.mockImplementation(async (url: string) =>
      (String(url).endsWith('/statement') ? { success: false, status: 503, error: 'down' } : { success: true, data: {} }));
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    // One try, answered 503: not done, its id kept.
    const statements = new Set(admissions(BOB).map((c) => (c[1] as { statement: string }).statement));
    expect(statements.size).toBe(1);
    const [statement] = [...statements];
    expect(readCircleTrust(SELF_ID, CIRCLE_ID).backfilled).not.toContain(BOB.toLowerCase());
    // The server did store it after all: it is on their row now.
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    server({ wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4, vouches: [{ statement, signature: 'ab'.repeat(64) }] }] });
    const before = admissions(BOB).length;
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB).length, 'nothing signed again').toBe(before);
    expect(readCircleTrust(SELF_ID, CIRCLE_ID).backfilled).toContain(BOB.toLowerCase());
  });

  it('an id that can\'t be kept in the browser: nothing goes out, and it goes once the id is kept', async () => {
    storageFull.on = true;
    try {
      await circlesStore.fetchMembers(CIRCLE_ID);
      await settle();
      expect(admissions(BOB)).toEqual([]);
    } finally {
      storageFull.on = false;
    }
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toHaveLength(1);
  });

  it('at most 20 ids for a member: with 20 kept and none held, nothing more is signed', async () => {
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => {
      t.backfillIds[BOB.toLowerCase()] = Array.from({ length: 20 }, (_, i) => `0000000${i.toString(16)}-0000-4000-8000-000000000000`.slice(-36));
    });
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toEqual([]);
    expect(kept()).toHaveLength(20);
  });

  it('a circle without records: the same as before records (the chain isn\'t asked)', async () => {
    chain.kind = 'legacy';
    chain.roles = new Map();
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toHaveLength(1);
  });
});

describe('trust records that can\'t be read or kept here: nothing that depends on them signs or delivers', () => {
  const KEY = `pingolin.circle_delivery_approvals.${SELF_ID}`;
  /** One malformed entry in the circle's record (a tombstone without its version); returns the record as stored. */
  const breakRecord = (): string => {
    const blob = JSON.parse(backing.get(KEY) ?? '{}');
    blob[CIRCLE_ID] = { ...(blob[CIRCLE_ID] ?? { v: 2 }), tombstones: { [GHOST]: { statementIds: [], at: 1 } } };
    backing.set(KEY, JSON.stringify(blob));
    return JSON.stringify(blob[CIRCLE_ID]);
  };
  const recordNow = () => JSON.stringify(JSON.parse(backing.get(KEY)!)[CIRCLE_ID]);

  beforeEach(() => {
    vi.clearAllMocks();
    chain.kind = 'legacy';
    chain.sealing = 4;
    chain.roles = new Map();
    heldVersion.v = 4;
    authoritative.real = true;
    myRole.role = 'owner';
    decryptImpl.fn = () => 'Family';
    inUseImpl.fn = null;
    pinnedMock.mockImplementation(() => null);
    checkMock.mockImplementation(() => ({ state: 'Matched', previousPinnedAt: 1 }));
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5 } });
    apiPutMock.mockResolvedValue({ success: true, data: {} });
    for (const q of circlesStore.questions()) circlesStore.dismissQuestion(q.circleId, q.userId);
    forgetDeliveryApprovals(SELF_ID, CIRCLE_ID);
    circlesStore.replaceCircles([]);
  });

  it('a malformed tombstone: the circle\'s record stays verbatim, and its legacy backfill signs nothing', async () => {
    approve([BOB]);
    server({ wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    const kept = breakRecord();
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toEqual([]);
    expect(signSpy, 'nothing is even signed').not.toHaveBeenCalled();
    expect(recordNow()).toBe(kept);
    // The control: the same record without the malformed entry backfills.
    forgetDeliveryApprovals(SELF_ID, CIRCLE_ID);
    approve([BOB]);
    await circlesStore.fetchMembers(CIRCLE_ID);
    await settle();
    expect(admissions(BOB)).toHaveLength(1);
  });

  it('…and a refresh waits: no new key is handed out by records that can\'t be kept; it says so', async () => {
    approve([BOB]);
    server({ cause: 'member_left', wrapSet: [SELF_ID, BOB], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }] });
    const kept = breakRecord();
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID)).rejects.toThrow('Sync error. Please sign in again.');
    expect(postedRotation()).toBeUndefined();
    expect(rotationWraps()).toEqual([]);
    expect(recordNow()).toBe(kept);
  });

  it('a live "It\'s them" that can\'t be kept says so, and the question stays: nothing pinned, approved or delivered', async () => {
    approve([BOB, CHANGED]);
    pinnedMock.mockImplementation((_c: string, u: string) => (u === CHANGED
      ? { sharingPubkeyHex: keysOf(CHANGED).sharing_public_key, signingPubkeyHex: keysOf(CHANGED).signing_public_key, firstPinnedAt: 1 }
      : null));
    server({ cause: 'member_removed', wrapSet: [SELF_ID, BOB, CHANGED], roster: [{ id: SELF_ID, wrap: 4 }, { id: BOB, wrap: 4 }, { id: CHANGED, wrap: 4, keys: NEW_KEYS }] });
    await circlesStore.rotateCircleKeys(CIRCLE_ID);
    const q = circlesStore.questions().find((x) => x.userId === CHANGED)!;
    expect(q.kind).toBe('reset');
    const kept = breakRecord();
    vi.clearAllMocks();
    const res = await circlesStore.answerQuestion(q, true);
    expect(res).toEqual({ ok: false, error: 'Sync error. Please sign in again.' });
    expect(circlesStore.questions().find((x) => x.userId === CHANGED), 'the question stays').toBeDefined();
    expect(approveMock).not.toHaveBeenCalled();
    expect(pinMock).not.toHaveBeenCalled();
    await settle();
    expect(deliveries()).toEqual([]);
    expect(recordNow()).toBe(kept);
    // "Not now" is still an answer: asking is fine.
    expect(await circlesStore.answerQuestion(q, false)).toEqual({ ok: true });
  });
});
