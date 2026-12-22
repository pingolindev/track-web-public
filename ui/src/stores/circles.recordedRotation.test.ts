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
 * On a circle with refresh records, the web's key changes carry their record.
 * The real store, with crypto, the API and the records engine scripted: what
 * the store asks the builder for (the plan and the list), what it sends, and
 * what it does with each of the server's answers. lib/refreshBuild's own tests
 * (in refreshImport.test.ts) run the builder on real records.
 */

const {
  apiGetMock, apiPostMock, apiPutMock, wrapSpy, finalizeSpy, deleteKeySpy, linkSpy, importSpy, ownLinkSpy, currentKeySpy, takeKeySpy, signInSpy, engine, order, pins, myRole, held,
  SELF_ID, BOB, CAROL, NEWBIE, EVE, CIRCLE_ID, TEMP_ID,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-4111-8111-111111111111',
  BOB: '22222222-2222-4222-8222-222222222222',      // confirmed here; the records allow him
  CAROL: '33333333-3333-4333-8333-333333333333',    // counted by the chain; the records don't allow her here (keys changed)
  NEWBIE: '44444444-4444-4444-8444-444444444444',   // listed, never in the chain, not allowed
  EVE: '55555555-5555-4555-8555-555555555555',      // a record rejected here includes her: carried pending
  CIRCLE_ID: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  TEMP_ID: 'temp_rec',
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiPutMock: vi.fn(),
  finalizeSpy: vi.fn(),
  deleteKeySpy: vi.fn(() => true),
  linkSpy: vi.fn((_c: string, _t: string, from: number, to: number) => ({ from_version: from, to_version: to, encrypted_key: 'lk', nonce: 'ln' })),
  importSpy: vi.fn(async () => null),
  /** lib/refreshRecords' noteOwnLink: the link of a change the server took. */
  ownLinkSpy: vi.fn(),
  currentKeySpy: vi.fn(async (): Promise<string | null> => null),
  takeKeySpy: vi.fn(async (_hex: string) => false),
  signInSpy: vi.fn(),
  wrapSpy: vi.fn((_circleId: string, _recipientKeyHex: string, _options?: { recipientUserId?: string; keyVersion?: number; domain?: string }) => ({
    encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' },
    ephemeralPublicKey: 'ep',
    wrapSignature: 'sig',
  })),
  order: [] as string[],
  /** This browser's pins (lib/crypto's getPinnedKeysOrIdentity), by user id; "It's them" re-pins (approveMemberKeyChange). */
  pins: new Map<string, { sharingPubkeyHex: string; signingPubkeyHex: string }>(),
  myRole: { role: 'owner' as 'owner' | 'admin' | 'member' },
  held: { newest: 4 as number | null, active: 4, inUse: true, nameReadable: true, nameInUse: null as boolean | null },
  engine: {
    kind: 'recorded' as 'recorded' | 'legacy' | 'unknown' | 'none',
    eligible: new Set<string>(),
    roles: new Map<string, 'owner' | 'admin' | 'member'>(),
    namedByTip: [] as string[],
    /** The members the record the next one goes on names, listed or not. */
    tipNames: [] as string[],
    refuse: null as string | null,
    version: 5,
    requests: [] as Array<{ kind: string; planned: Array<{ userId: string; state: string; role?: string }>; listed: Array<{ userId: string; listed: boolean; sharing?: Uint8Array; signing?: Uint8Array }>; rosterComplete: boolean }>,
    kindBuilt: 'rotation' as string,
    linkTo: 4,
    fromBelow: false,
    took: [] as unknown[],
    /** The builder refuses a plan that names this account owner (its claim isn't accepted yet). */
    refuseClaim: false,
    /** Runs when this browser takes its own record (after the server took it, before it settles anything). */
    onTake: undefined as undefined | (() => void),
  },
}));

// The classical path: this file's mocks know no seals, and the writers' own tests cover sealing.
vi.mock('../lib/pqWriters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/pqWriters')>()),
  pqSealWritersEnabled: () => false,
  pqSealAloneWritersEnabled: () => false,
}));
vi.mock('../lib/refreshRecords', async () => {
  const { RecordRefused } = await vi.importActual<typeof import('../lib/refreshBuild')>('../lib/refreshBuild');
  const { encodeBody, parseWire, uuidToBytes } = await vi.importActual<typeof import('../lib/refreshRecord')>('../lib/refreshRecord');
  // A well-formed rotation's wire bytes: the store only sends them.
  const code = new Uint8Array(32).fill(0x5c);
  const body = encodeBody({
    format: 2, kind: 'rotation', circleId: uuidToBytes(CIRCLE_ID), version: 5, prevVersion: 4, prevChain: new Uint8Array(32).fill(9), linkTo: 4,
    signerCode: code, issuedAt: 1_790_000_000n, entries: [{ code, state: 'included', role: 'owner', commitment: new Uint8Array(32).fill(3) }],
  });
  const wire = parseWire(new Uint8Array([...body, ...new Uint8Array(32).fill(0x7a)]));
  // One engine for the signed-in account, as lib/refreshRecords keeps it.
  const records = {
      sealingDecision: () => (engine.kind === 'recorded' ? { kind: 'recorded', version: 4 } : { kind: engine.kind }),
      sealingVersion: () => 4,
      chainRole: (_c: string, uid: string) => engine.roles.get(uid.toLowerCase()),
      removedAbove: () => false,
      circleHasRefreshRecords: () => engine.kind === 'recorded',
      importedHere: () => true,
      refreshEligibility: (_c: string, listed: Array<{ userId: string }>) => ({
        ok: true,
        members: listed.map((m) => ({ userId: m.userId, eligible: engine.eligible.has(m.userId.toLowerCase()) })),
      }),
      fromBelowAllowed: (_c: string, version: number) => engine.fromBelow && version === 4,
      namedByTip: (_c: string, listed: Array<{ userId: string; listed: boolean }>) =>
        listed.filter((m) => m.listed && engine.namedByTip.includes(m.userId.toLowerCase())).map((m) => m.userId),
      tipNames: (_c: string, userIds: Iterable<string>) => [...userIds].filter((uid) => engine.tipNames.includes(uid.toLowerCase())),
      prepareRecordedRotation: (req: (typeof engine.requests)[number]) => {
        engine.requests.push(req);
        if (engine.refuse) throw new RecordRefused(engine.refuse);
        if (engine.refuseClaim && req.planned.some((p) => p.userId === SELF_ID && p.role === 'owner')) {
          throw new RecordRefused('the plan needs a right this device lacks (role)');
        }
        return {
          kind: req.kind,
          version: engine.version,
          linkTo: engine.linkTo,
          wire,
          signature: new Uint8Array(64).fill(0x51),
          wrapTo: req.planned.filter((p) => p.state === 'included').map((p) => {
            const row = req.listed.find((m) => m.userId === p.userId)!;
            return { userId: p.userId, sharing: row.sharing!, signing: row.signing! };
          }),
        };
      },
      takeOwnRecord: (_c: string, built: unknown) => {
        order.push('take');
        engine.took.push(built);
        engine.onTake?.();
      },
  };
  return {
    anyUndecided: () => false,
    importAfterRosterPass: () => {},
    importRefreshRecords: importSpy,
    noteCircleCreatedWithoutRecords: () => {},
    noteOwnLink: ownLinkSpy,
    refreshRecords: () => (engine.kind === 'none' ? null : records),
  };
});

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  hasCircleKeyInUse: () => held.inUse,
  hasCircleKey: () => true,
  getMyPublicKeyHex: () => '11'.repeat(32),
  getSigningPublicKeyHex: () => '12'.repeat(32),
  prepareCircleCreation: () => ({ tempCircleId: TEMP_ID }),
  recordMaterial: () => ({ ownSharing: new Uint8Array(32), ownSigning: new Uint8Array(32), keyTag: () => new Uint8Array(32), sign: () => new Uint8Array(64) }),
  createKeyChainLinkDown: linkSpy,
  newestHeldKeyVersion: () => held.newest,
  createKeyChainLink: () => ({ from_version: 5, to_version: 4, encrypted_key: 'k', nonce: 'n' }),
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  decryptDataV2: () => {
    if (!held.nameReadable) throw new Error('no key for the name');
    return 'Family';
  },
  // The name is re-sealed only from the key in use, at the version the
  // rotation replaces: here the key in use is held.active, and unset, it
  // opens what any held key opens.
  decryptCircleFieldInUse: (_c: string, v: number) => {
    if (!held.inUse || v !== held.active) throw new Error(`No key in use at v${v}`);
    if (!(held.nameInUse ?? held.nameReadable)) throw new Error('the key in use does not open the name');
    return 'Family';
  },
  wrapCircleKeyForMember: wrapSpy,
  finalizeCircleCreation: (...args: unknown[]) => {
    order.push('finalize');
    return finalizeSpy(...args);
  },
  deleteCircleKey: deleteKeySpy,
  pinMemberKeys: () => ({ state: 'Matched' }),
  checkMemberKeys: () => ({ state: 'Matched', previousPinnedAt: 1 }),
  approveMemberKeyChange: (_c: string, uid: string, sharingPubkeyHex: string, signingPubkeyHex: string) => {
    pins.set(uid, { sharingPubkeyHex, signingPubkeyHex });
  },
  getPinnedKeys: () => null,
  getPinnedKeysOrIdentity: (_c: string, uid: string) => pins.get(uid) ?? null,
  getIdentityPin: () => null,
  computeSafetyNumber: () => '',
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  signMembershipStatement: () => 'ab'.repeat(64),
  verifyMembershipStatementSignature: () => false,
  membershipStatementMldsaHalfStands: () => true,
  retainMemberPins: () => 0,
  forgetCircle: () => {},
  signOwnWrap: () => null,
  verifyWrap: () => false,
  getActiveKeyVersion: () => held.active,
  noteCircleKeyVersion: () => {},
  hasAuthoritativeSigningKey: () => true,
  storeCircleKey: () => {},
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
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => ({ id: SELF_ID, email: 'me@example.com' }),
    keysLoaded: () => true,
    currentSigningPublicKeyHex: currentKeySpy,
    takeCurrentSigningKey: takeKeySpy,
  },
}));

vi.mock('../lib/storeHealth', async (original) => ({
  ...(await original<typeof import('../lib/storeHealth')>()),
  noteSignInNeeded: signInSpy,
}));

// The trust records live in the browser.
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

import { circlesStore, WAITING_TO_SYNC } from './circles';
import { forgetDeliveryApprovals, recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';
import { forgetLedger, noteRemoval, noteRoleChange, readLedger, updateLedger } from '../lib/refreshLedger';
import { statusOf } from '../lib/refreshRules';
import type { RefreshRecordsReport } from '../lib/refreshImport';
import { signInvitationToEmail } from '../lib/membershipStatement';

const keysOf = (id: string) => ({ sharing_public_key: id.slice(0, 2).repeat(32), signing_public_key: id.slice(2, 4).repeat(32) });

/** The server: the circle at v4 (flagged unless said otherwise), its roster, and the wrap set. */
/** This account's own row carries only an invitation to its address: its membership is receive-only here. */
const selfByAddress = { on: false };
/** The circle's owner as the server reads it back (the hand-over). */
const ownerOf = { id: SELF_ID };

function server(roster: string[], flagged = true, version = 4) {
  apiGetMock.mockImplementation((url: string) => {
    // An address looked up: CAROL's account (a re-invite).
    if (url.includes('/users/public-key')) {
      return Promise.resolve({ success: true, data: { user_id: CAROL, ...keysOf(CAROL) } });
    }
    if (url.includes('member-public-keys')) {
      return Promise.resolve({ success: true, data: roster.map((id) => ({ user_id: id, ...keysOf(id), key_version: 4 })) });
    }
    if (url.includes('/members')) {
      return Promise.resolve({
        success: true,
        data: {
          items: roster.map((id) => ({
            user_id: id, role: id === SELF_ID ? myRole.role : 'member', display_name: `n-${id.slice(0, 4)}`, ...keysOf(id), key_version: 4,
            ...(id === SELF_ID && selfByAddress.on ? { invitation: addressInvitation() } : {}),
          })),
          has_more: false,
        },
      });
    }
    if (url.endsWith('/api/v1/circles')) {
      return Promise.resolve({
        success: true,
        data: { items: [{ id: CIRCLE_ID, owner_id: ownerOf.id, key_version: version, member_count: roster.length, key_rotation_needed: flagged, key_rotation_cause: flagged ? 'member_left' : undefined, encrypted_name: { nonce: 'n', ciphertext: 'c' } }] },
      });
    }
    return Promise.resolve({ success: true, data: [] });
  });
}

/** A kind-2 invitation of this account's address by BOB (its signature is the harness's). */
function addressInvitation() {
  const signed = signInvitationToEmail({ circleId: CIRCLE_ID, signerUserId: BOB, atVersion: 4, email: 'me@example.com' });
  return { statement: signed.statementHex, signature: signed.signatureHex };
}

const posted = (path: string) => apiPostMock.mock.calls.filter((c) => String(c[0]).includes(path)).map((c) => c[1] as Record<string, unknown>);
const plannedOf = (i = 0) => Object.fromEntries(engine.requests[i].planned.map((p) => [p.userId, p.role ? `${p.state}:${p.role}` : p.state]));

describe('key changes on a circle with records carry their record', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    order.length = 0;
    pins.clear();
    engine.kind = 'recorded';
    engine.eligible = new Set([SELF_ID, BOB]);
    engine.roles = new Map([[SELF_ID, 'owner'], [BOB, 'member'], [CAROL, 'member']]);
    engine.namedByTip = [];
    engine.tipNames = [];
    engine.refuse = null;
    engine.version = 5;
    engine.requests = [];
    engine.took = [];
    myRole.role = 'owner';
    held.newest = 4;
    held.active = 4;
    held.inUse = true;
    held.nameReadable = true;
    held.nameInUse = null;
    selfByAddress.on = false;
    engine.linkTo = 4;
    engine.fromBelow = false;
    engine.refuseClaim = false;
    forgetDeliveryApprovals(SELF_ID, CIRCLE_ID);
    localStorage.removeItem(`pingolin.refresh_ledger.${SELF_ID}`);
    // Everyone listed is confirmed here through the approval set (CAROL too: the records decide
    // about her keys).
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => { for (const id of [BOB, CAROL, NEWBIE, EVE]) recordApproval(t, id, { origin: 'pre-round-2' }); });
    server([SELF_ID, BOB, CAROL, NEWBIE]);
    apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5 } });
    apiPutMock.mockResolvedValue({ success: true, data: {} });
  });

  it('a name that opens only under an OLDER version (a removed member holds it) is never re-sealed by a refresh with its record: it goes without the name', async () => {
    held.nameReadable = true;
    held.nameInUse = false;
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
    expect(posted('/rotate-keys')[0], 'the stored name stays').not.toHaveProperty('encrypted_name');
  });

  it('a name the key in use opens is re-sealed by a refresh with its record', async () => {
    held.nameReadable = true;
    held.nameInUse = true;
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
    expect(posted('/rotate-keys')[0]).toHaveProperty('encrypted_name');
  });

  it('receive-only by its address, on a circle with records, lifts exactly when its own row is eligible: the refresh goes', async () => {
    selfByAddress.on = true;
    engine.eligible = new Set([SELF_ID, BOB]);
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
  });

  it('its own row isn\'t eligible (its own admission not stored yet, or a plain member\'s, which counts nowhere): it stays receive-only and leaves the refresh', async () => {
    selfByAddress.on = true;
    engine.eligible = new Set([BOB]);
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
    expect(posted('/rotate-keys')).toHaveLength(0);
  });

  it('a refresh: planned from eligibility and the chain, sent with its record, and taken as this browser\'s own before its key goes in', async () => {
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
    expect(engine.requests).toHaveLength(1);
    expect(engine.requests[0]).toMatchObject({ kind: 'rotation', rosterComplete: true });
    // This account and those the records allow included; the chain's other member pending;
    // nobody else named.
    expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [BOB]: 'included', [CAROL]: 'pending' });
    const [body] = posted('/rotate-keys');
    expect(body.refresh_record).toEqual({ record: expect.stringMatching(/^[0-9a-f]+$/), signature: '51'.repeat(64) });
    expect(body.expected_key_version).toBe(4);
    expect(body.key_chain_link).toEqual({ from_version: 5, to_version: 4, encrypted_key: 'lk', nonce: 'ln' });
    expect(linkSpy).toHaveBeenCalledWith(CIRCLE_ID, TEMP_ID, 5, 4);
    expect((body.member_keys as Array<{ user_id: string }>).map((m) => m.user_id)).toEqual([SELF_ID, BOB]);
    expect([...(body.pending_members as string[])].sort()).toEqual([CAROL, NEWBIE].sort());
    // Wrapped to the keys the record commits to, at its version.
    const bobWrap = wrapSpy.mock.calls.find((c) => c[2]?.recipientUserId === BOB)!;
    expect([bobWrap[1], bobWrap[2]?.keyVersion]).toEqual([keysOf(BOB).sharing_public_key, 5]);
    expect(order).toEqual(['take', 'finalize']);
    expect(finalizeSpy).toHaveBeenCalledWith(TEMP_ID, CIRCLE_ID, 5);
    expect(deleteKeySpy).not.toHaveBeenCalled();
  });

  it('carries pending the listed members a record rejected here names, and passes everyone listed to the builder', async () => {
    server([SELF_ID, BOB, CAROL, NEWBIE, EVE]);
    engine.namedByTip = [EVE];
    await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' });
    expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [BOB]: 'included', [CAROL]: 'pending', [EVE]: 'pending' });
    expect(engine.requests[0].listed.map((m) => [m.userId, m.listed])).toEqual([SELF_ID, BOB, CAROL, NEWBIE, EVE].map((id) => [id, true]));
  });

  it('a record the builder refuses: nothing is sent, the new key goes', async () => {
    engine.refuse = 'the plan needs a right this device lacks (removal)';
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
    expect(posted('/rotate-keys')).toHaveLength(0);
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
    expect(engine.took).toHaveLength(0);
  });

  it('nothing while this load hasn\'t decided about the circle, or with no records engine', async () => {
    for (const kind of ['unknown', 'none'] as const) {
      engine.kind = kind;
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
    }
    expect(engine.requests).toHaveLength(0);
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it('a plain member leaves a refresh that would leave anyone pending to an owner or admin, as before', async () => {
    myRole.role = 'member';
    engine.roles.set(SELF_ID, 'member');
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
    expect(engine.requests).toHaveLength(0);
    // Nobody pending: a plain member's refresh goes.
    engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
  });

  it('the chain moved (409 stale): the records are imported and the change built again, once', async () => {
    apiPostMock
      .mockResolvedValueOnce({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'stale' })
      .mockResolvedValueOnce({ success: true, data: { new_key_version: 5 } });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(engine.requests).toHaveLength(2);
    expect(posted('/rotate-keys')).toHaveLength(2);
    expect(deleteKeySpy).toHaveBeenCalledTimes(1);
    // Twice stale: it stops there.
    vi.clearAllMocks();
    engine.requests = [];
    apiPostMock.mockResolvedValue({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'stale' });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
    expect(posted('/rotate-keys')).toHaveLength(2);
    expect(importSpy).toHaveBeenCalledTimes(2);
  });

  it('records this browser hasn\'t taken (400 required): imported, nothing retried, nothing kept', async () => {
    apiPostMock.mockResolvedValue({ success: false, status: 400, errorCode: 'key_refresh_record_required', error: 'Update Pingolin to make this change.' });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(posted('/rotate-keys')).toHaveLength(1);
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
    expect(engine.took).toHaveLength(0);
  });

  describe('a record refused under the account\'s CURRENT signing key: automatic first', () => {
    const refusedInvalid = () =>
      apiPostMock.mockResolvedValue({ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'the signature does not verify under your current signing key' });
    const LOADED = '12'.repeat(32);
    const NEW_KEY = '34'.repeat(32);

    it('the same key as this page\'s: another cause; nothing taken, no sign-in asked, the sweep keeps trying', async () => {
      refusedInvalid();
      currentKeySpy.mockResolvedValue(LOADED.toUpperCase());
      await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
      expect(currentKeySpy).toHaveBeenCalledTimes(1);
      expect(takeKeySpy).not.toHaveBeenCalled();
      expect(signInSpy).not.toHaveBeenCalled();
      expect(engine.took).toHaveLength(0);
    });

    it('another key that this page can open with what it holds: taken, no prompt; nothing marked done', async () => {
      refusedInvalid();
      currentKeySpy.mockResolvedValue(NEW_KEY);
      takeKeySpy.mockResolvedValue(true);
      await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
      expect(takeKeySpy).toHaveBeenCalledWith(NEW_KEY);
      expect(signInSpy).not.toHaveBeenCalled();
      expect(engine.took).toHaveLength(0);
    });

    it('another key that needs the password: "Sync error. Please sign in again." (the banner), once', async () => {
      refusedInvalid();
      currentKeySpy.mockResolvedValue(NEW_KEY);
      takeKeySpy.mockResolvedValue(false);
      await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
      expect(takeKeySpy).toHaveBeenCalledWith(NEW_KEY);
      expect(signInSpy).toHaveBeenCalledTimes(1);
    });

    it('the current key can\'t be read: nothing taken, nothing asked', async () => {
      refusedInvalid();
      currentKeySpy.mockResolvedValue(null);
      await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
      expect(takeKeySpy).not.toHaveBeenCalled();
      expect(signInSpy).not.toHaveBeenCalled();
    });

    it('another refusal never reads the key again', async () => {
      apiPostMock.mockResolvedValue({ success: false, status: 400, errorCode: 'bad_request', error: 'no' });
      await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
      expect(currentKeySpy).not.toHaveBeenCalled();
    });

    it('an eject refused the same way: the key is read again, and the removal isn\'t done', async () => {
      refusedInvalid();
      currentKeySpy.mockResolvedValue(NEW_KEY);
      takeKeySpy.mockResolvedValue(false);
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toMatchObject({ success: false, waitingToSync: true });
      expect(signInSpy).toHaveBeenCalledTimes(1);
      expect(engine.took).toHaveLength(0);
    });
  });

  it('a record the server refuses: the new key goes, and the server\'s words stay in the log', async () => {
    apiPostMock.mockResolvedValue({ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'its link goes below the circle\'s anchor' });
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
    expect(engine.took).toHaveLength(0);
  });

  it('a lost race, or another version than the record\'s: nothing taken, the new key goes', async () => {
    // Another browser's v5 won: the server rolled ours back, record and all.
    apiPostMock.mockResolvedValueOnce({ success: true, data: { new_key_version: 5, already_rotated: true } });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('lost-race');
    apiPostMock.mockResolvedValueOnce({ success: true, data: { new_key_version: 6 } });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('lost-race');
    expect(engine.took).toHaveLength(0);
    expect(finalizeSpy).not.toHaveBeenCalled();
    expect(deleteKeySpy).toHaveBeenCalledTimes(2);
  });

  it('another account signed in while the change was out: nothing is taken for it', async () => {
    apiPostMock.mockImplementationOnce(async () => {
      engine.kind = 'none';
      return { success: true, data: { new_key_version: 5 } };
    });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('lost-race');
    expect(engine.took).toHaveLength(0);
    expect(finalizeSpy).not.toHaveBeenCalled();
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
  });

  it('a record not on the circle\'s version: never sent', async () => {
    engine.version = 7;
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
    expect(posted('/rotate-keys')).toHaveLength(0);
    expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
  });

  it('a refresh the server takes notes the very link it sent, for the imports after it', async () => {
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
    const [body] = posted('/rotate-keys');
    expect(ownLinkSpy).toHaveBeenCalledTimes(1);
    expect(ownLinkSpy.mock.calls[0][0]).toBe(CIRCLE_ID);
    expect(ownLinkSpy.mock.calls[0][1], 'the object sent as key_chain_link').toBe(body.key_chain_link);
  });

  it('a change the server doesn\'t take notes no link (a lost race, another version, another account, a refused record, the chain moved)', async () => {
    apiPostMock.mockResolvedValueOnce({ success: true, data: { new_key_version: 5, already_rotated: true } });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('lost-race');
    apiPostMock.mockResolvedValueOnce({ success: true, data: { new_key_version: 6 } });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('lost-race');
    apiPostMock.mockImplementationOnce(async () => {
      engine.kind = 'none';
      return { success: true, data: { new_key_version: 5 } };
    });
    expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('lost-race');
    engine.kind = 'recorded';
    apiPostMock.mockResolvedValueOnce({ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'refused' });
    await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).rejects.toThrow(WAITING_TO_SYNC);
    apiPostMock.mockResolvedValue({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'the chain moved' });
    await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' });
    expect(posted('/rotate-keys').length, 'every one of them was sent').toBe(6);
    expect(ownLinkSpy).not.toHaveBeenCalled();
  });

  describe('an eject', () => {
    // An owner's eject of an unflagged circle (the list read after it rotates nothing else).
    beforeEach(() => server([SELF_ID, BOB, CAROL, NEWBIE], false));
    it('an eject the server takes notes the very link it sent, before the roster pass that follows it', async () => {
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      const [body] = posted('/eject-and-rotate');
      expect(ownLinkSpy).toHaveBeenCalledTimes(1);
      expect(ownLinkSpy.mock.calls[0][0]).toBe(CIRCLE_ID);
      expect(ownLinkSpy.mock.calls[0][1], 'the object sent as key_chain_link').toBe(body.key_chain_link);
      // The list is read again after the change (fetchMembers' roster pass, whose import takes the link).
      const memberReads = apiGetMock.mock.calls.flatMap((c, i) => (String(c[0]).includes('/members') ? [apiGetMock.mock.invocationCallOrder[i]] : []));
      expect(memberReads.some((at) => at > ownLinkSpy.mock.invocationCallOrder[0]), 'a roster read after the note').toBe(true);
    });


    it('an eject whose member names no account is refused, never sent as one that unlists nobody', async () => {
      const result = await circlesStore.ejectAndRotate(CIRCLE_ID, 'not-an-account');
      expect(result).toMatchObject({ success: false, waitingToSync: true });
      expect(posted('/eject-and-rotate')).toHaveLength(0);
      expect(engine.requests).toHaveLength(0);
    });

    it('an eject names the member in any spelling of their id', async () => {
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL.toUpperCase())).toEqual({ success: true });
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [CAROL]: 'removed', [BOB]: 'included' });
    });

    it('names them removed, passes them off the list, and sends eject-and-rotate with the record', async () => {
      const result = await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL);
      expect(result).toEqual({ success: true });
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [CAROL]: 'removed', [BOB]: 'included' });
      expect(engine.requests[0].listed.find((m) => m.userId === CAROL)?.listed).toBe(false);
      const [body] = posted('/eject-and-rotate');
      expect(body).toMatchObject({ eject_user_id: CAROL, new_key_version: 5, key_chain_link: { from_version: 5, to_version: 4 } });
      expect(body.refresh_record).toEqual({ record: expect.stringMatching(/^[0-9a-f]+$/), signature: '51'.repeat(64) });
      expect((body.member_wraps as Array<{ user_id: string }>).map((w) => w.user_id)).toEqual([SELF_ID, BOB]);
      expect(body.pending_members).toEqual([NEWBIE]);
      expect(order).toEqual(['take', 'finalize']);
    });

    it('someone the chain never counted is not named at all, and never wrapped', async () => {
      await circlesStore.ejectAndRotate(CIRCLE_ID, NEWBIE);
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [BOB]: 'included', [CAROL]: 'pending' });
    });

    it('someone the chain doesn\'t count but the record it goes on names is named removed', async () => {
      engine.tipNames = [NEWBIE];
      await circlesStore.ejectAndRotate(CIRCLE_ID, NEWBIE);
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [NEWBIE]: 'removed', [BOB]: 'included', [CAROL]: 'pending' });
      expect(engine.requests[0].listed.find((m) => m.userId === NEWBIE)?.listed, 'passed off the list').toBe(false);
    });

    it('what can\'t be done here goes as a removal without a new key (the caller\'s revoke): refused, not decided, not taken', async () => {
      engine.refuse = 'the plan needs a right this device lacks (removal)';
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: false, waitingToSync: true, error: WAITING_TO_SYNC });
      expect(posted('/eject-and-rotate')).toHaveLength(0);
      engine.refuse = null;
      engine.kind = 'unknown';
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toMatchObject({ success: false, waitingToSync: true });
      engine.kind = 'recorded';
      apiPostMock.mockResolvedValue({ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'x' });
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toMatchObject({ success: false, waitingToSync: true });
      expect(engine.took).toHaveLength(0);
    });

    it('from below: an owner in the chain, behind the circle whose version is the records\' head, ejects linking down to what it holds; the name it can\'t read goes unchanged', async () => {
      held.inUse = false;
      held.active = 3;
      held.nameReadable = false;
      engine.linkTo = 3;
      // Not allowed by the records (their head isn't the circle's version, or it waits): the caller's revoke.
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: false, waitingToSync: true, error: WAITING_TO_SYNC });
      expect(engine.requests).toHaveLength(0);
      engine.fromBelow = true;
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      expect(plannedOf()[CAROL]).toBe('removed');
      const [body] = posted('/eject-and-rotate');
      expect(body).toMatchObject({ eject_user_id: CAROL, new_key_version: 5, key_chain_link: { from_version: 5, to_version: 3 } });
      expect(body.encrypted_name, 'the stored name stays').toBeUndefined();
      expect(linkSpy).toHaveBeenCalledWith(CIRCLE_ID, TEMP_ID, 5, 3);
      // Not an owner or admin in the chain: never from below.
      vi.clearAllMocks();
      engine.requests = [];
      engine.roles.set(SELF_ID, 'member');
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toMatchObject({ success: false, waitingToSync: true });
      expect(engine.requests).toHaveLength(0);
    });

    it('from below, a name the key in use opens is still not carried: that key is below the circle\'s version, one a member removed since holds', async () => {
      held.inUse = true;
      held.active = 3;
      held.nameReadable = true;
      held.nameInUse = true;
      engine.linkTo = 3;
      engine.fromBelow = true;
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      const [body] = posted('/eject-and-rotate');
      expect(body).toMatchObject({ eject_user_id: CAROL, new_key_version: 5, key_chain_link: { from_version: 5, to_version: 3 } });
      expect(body.encrypted_name, 'the stored name stays').toBeUndefined();
    });

    it('an eject at the circle\'s version re-seals the name the key in use opens', async () => {
      held.nameReadable = true;
      held.nameInUse = true;
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      const [body] = posted('/eject-and-rotate');
      expect(body).toMatchObject({ eject_user_id: CAROL, new_key_version: 5, key_chain_link: { from_version: 5, to_version: 4 } });
      expect(body.encrypted_name).toBeDefined();
    });

    it('the chain moved (409 stale): built again once', async () => {
      apiPostMock
        .mockResolvedValueOnce({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'stale' })
        .mockResolvedValueOnce({ success: true, data: { new_key_version: 5 } });
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      expect(importSpy).toHaveBeenCalledTimes(1);
      expect(posted('/eject-and-rotate')).toHaveLength(2);
    });
  });

  describe('the ledger: this person\'s removals, and repairs', () => {
    const report = (versions: RefreshRecordsReport['versions'], forked = false): RefreshRecordsReport =>
      ({ versions, sealingVersion: 3, askForFreshCopy: false, forked, headConfirmedMembers: [] });
    const rejectedV4 = () => ({ ...statusOf(4, 'rejected', 'r2NotAllowed'), notAllowed: [NEWBIE] });
    const imported = (r: RefreshRecordsReport) => circlesStore.noteRecordsImported(new Map([[CIRCLE_ID, r]]));

    it('a removal kept in the ledger is named removed in the next record (an owner or admin in the chain), and leaves the ledger once taken', async () => {
      noteRemoval(SELF_ID, CIRCLE_ID, CAROL, Math.floor(Date.now() / 1000) - 100);
      expect(circlesStore.removalsOwed(CIRCLE_ID)).toBe(true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [CAROL]: 'removed', [BOB]: 'included' });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals).toEqual([]);
      expect(circlesStore.removalsOwed(CIRCLE_ID)).toBe(false);
    });

    it('a plain member in the chain names nobody removed; the removal still leaves the ledger with the change', async () => {
      myRole.role = 'member';
      engine.roles.set(SELF_ID, 'member');
      engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
      noteRemoval(SELF_ID, CIRCLE_ID, CAROL, Math.floor(Date.now() / 1000) - 100);
      expect(circlesStore.removalsOwed(CIRCLE_ID), 'not an owner or admin in the chain').toBe(false);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()[CAROL]).toBe('included');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals).toEqual([]);
    });

    it('nothing is planned while the ledger can\'t be read', async () => {
      localStorage.setItem(`pingolin.refresh_ledger.${SELF_ID}`, 'not json');
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
      expect(engine.requests).toHaveLength(0);
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toMatchObject({ success: false, waitingToSync: true });
      expect(localStorage.getItem(`pingolin.refresh_ledger.${SELF_ID}`), 'never written over').toBe('not json');
    });

    it('a removal without a new key is kept for the next record', async () => {
      // Unflagged: the list read after it rotates nothing by itself.
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      apiPostMock.mockResolvedValue({ success: true, data: { warning: 'They can no longer reach this circle.' } });
      expect(await circlesStore.revokeAccess(CIRCLE_ID, CAROL)).toMatchObject({ success: true });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals.map((r) => r.userId)).toEqual([CAROL]);
      expect(circlesStore.removalsOwed(CIRCLE_ID), 'the next record is owed').toBe(true);
      // Owed whatever the spelling of the circle.
      expect(circlesStore.removalsOwed(CIRCLE_ID.toUpperCase())).toBe(true);
    });

    it('a repair is due only on the pass after the one that saw the version rejected; made on it, with its key; counted in the budget', async () => {
      imported(report([rejectedV4()]));
      expect(circlesStore.repairDue(CIRCLE_ID), 'first seen: waits a pass').toBe(false);
      expect(readLedger(SELF_ID, CIRCLE_ID)!.rejectedSeen).toEqual([4]);
      imported(report([rejectedV4()]));
      expect(circlesStore.repairDue(CIRCLE_ID)).toBe(true);
      // The page's own maps key by the canonical circle.
      expect(circlesStore.repairDue(CIRCLE_ID.toUpperCase()), 'any spelling').toBe(true);
      expect(circlesStore.repairDue(CIRCLE_ID.replace(/-/g, '')), 'any spelling').toBe(true);
      expect(await circlesStore.repairCircle(CIRCLE_ID)).toBe('rotated');
      expect(engine.requests[0].kind).toBe('repair');
      expect(posted('/rotate-keys')[0]).toMatchObject({ expected_key_version: 4 });
      const ledger = readLedger(SELF_ID, CIRCLE_ID)!;
      expect(ledger.repaired).toEqual([4]);
      expect(ledger.repairs).toEqual({ 5: [NEWBIE] });
      expect(Math.abs(ledger.lastRepairAt! - Date.now() / 1000)).toBeLessThan(5);
      expect(circlesStore.repairDue(CIRCLE_ID)).toBe(false);
      imported(report([rejectedV4()]));
      expect(circlesStore.repairDue(CIRCLE_ID), 'once per version').toBe(false);
    });

    it('a plain member\'s browser repairs a flagged circle, never an unflagged one (4.4; the rule is the store\'s too)', async () => {
      myRole.role = 'member';
      engine.roles.set(SELF_ID, 'member');
      imported(report([rejectedV4()]));
      imported(report([rejectedV4()]));
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'unflagged').toBe('skipped');
      expect(engine.requests).toHaveLength(0);
      server([SELF_ID, BOB, CAROL, NEWBIE], true);
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'flagged').toBe('rotated');
    });

    it('a removal the browser can\'t keep is kept for this page, and its next record names them removed', async () => {
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      apiPostMock.mockResolvedValue({ success: true, data: { warning: 'They can no longer reach this circle.' } });
      const setItem = localStorage.setItem;
      localStorage.setItem = (k: string, v: string) => {
        if (k.startsWith('pingolin.refresh_ledger.')) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        expect(await circlesStore.revokeAccess(CIRCLE_ID, CAROL)).toMatchObject({ success: true });
        expect(readLedger(SELF_ID, CIRCLE_ID)!.removals, 'not kept in the browser').toEqual([]);
        expect(circlesStore.removalsOwed(CIRCLE_ID), 'kept for this page').toBe(true);
        apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5 } });
        expect(await circlesStore.rotateCircleKeys(CIRCLE_ID)).toBe('rotated');
        expect(plannedOf()[CAROL]).toBe('removed');
        expect(circlesStore.removalsOwed(CIRCLE_ID), 'carried: gone from the page too').toBe(false);
      } finally {
        localStorage.setItem = setItem;
      }
    });

    it('a removal kept only for this page goes into the ledger at the next sweep once a write holds, so a reload keeps it', async () => {
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      apiPostMock.mockResolvedValue({ success: true, data: { warning: 'They can no longer reach this circle.' } });
      const setItem = localStorage.setItem;
      localStorage.setItem = (k: string, v: string) => {
        if (k.startsWith('pingolin.refresh_ledger.')) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        expect(await circlesStore.revokeAccess(CIRCLE_ID, CAROL)).toMatchObject({ success: true });
        circlesStore.keepPageLedger();
        expect(readLedger(SELF_ID, CIRCLE_ID)!.removals, 'a sweep while writes still fail').toEqual([]);
        expect(circlesStore.removalsOwed(CIRCLE_ID), 'kept for this page').toBe(true);
      } finally {
        localStorage.setItem = setItem;
      }
      circlesStore.keepPageLedger();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals.map((r) => r.userId), 'the next sweep, with a working store').toEqual([CAROL]);
      // A later removal the ledger holds (another page's) is never set back by this page's older copy.
      localStorage.setItem = (k: string, v: string) => {
        if (k.startsWith('pingolin.refresh_ledger.')) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        await circlesStore.revokeAccess(CIRCLE_ID, NEWBIE);
      } finally {
        localStorage.setItem = setItem;
      }
      const later = Math.floor(Date.now() / 1000) + 60;
      updateLedger(SELF_ID, CIRCLE_ID, (c) => { c.removals = [...c.removals, { userId: NEWBIE, at: later }]; });
      circlesStore.keepPageLedger();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals.find((r) => r.userId === NEWBIE)?.at, 'the newer removal stays').toBe(later);
    });

    it('a page-kept removal is taken back by this person\'s later re-invite: the next record doesn\'t name them removed', async () => {
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      const setItem = localStorage.setItem;
      localStorage.setItem = (k: string, v: string) => {
        if (k.startsWith('pingolin.refresh_ledger.')) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        apiPostMock.mockResolvedValue({ success: true, data: { warning: 'They can no longer reach this circle.' } });
        await circlesStore.revokeAccess(CIRCLE_ID, CAROL);
        expect(circlesStore.removalsOwed(CIRCLE_ID), 'kept for this page').toBe(true);
        apiPostMock.mockResolvedValue({ success: true, data: { invite_token: 'tok' } });
        await new Promise((r) => setTimeout(r, 1100)); // the re-invite is decided a second later
        expect(await circlesStore.createInvite(CIRCLE_ID, 'carol@example.com')).toMatchObject({ success: true });
        expect(circlesStore.removalsOwed(CIRCLE_ID), 'taken back').toBe(false);
        apiPostMock.mockResolvedValue({ success: true, data: { new_key_version: 5 } });
        expect(await circlesStore.rotateCircleKeys(CIRCLE_ID)).toBe('rotated');
        expect(plannedOf()[CAROL]).not.toBe('removed');
      } finally {
        localStorage.setItem = setItem;
      }
    });

    it('a re-invite that ran out unused gives its removal back at the next plan when the member is off the list; one who joined with it is never named removed', async () => {
      const past = Math.floor(Date.now() / 1000) - 10;
      const cleared = { 'aaaaaaaa-0000-4000-8000-00000000000a': { removal: { userId: CAROL, at: past - 100 }, expiresAt: past } };
      // Joined with it: CAROL on the complete list.
      updateLedger(SELF_ID, CIRCLE_ID, (c) => { c.cleared = { ...cleared }; });
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()[CAROL]).toBe('pending');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.cleared, 'settled').toBeUndefined();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals).toEqual([]);
      // Ran out unused: CAROL off the list, still counted by the chain → the removal back, and named.
      engine.requests = [];
      updateLedger(SELF_ID, CIRCLE_ID, (c) => { c.cleared = { ...cleared }; });
      server([SELF_ID, BOB, NEWBIE]);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()[CAROL]).toBe('removed');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.removals, 'carried and gone').toEqual([]);
    });

    it('the ping-pong stop remembers the tip\'s unmatched listed names too', async () => {
      const unmatchedV4 = () => ({ ...statusOf(4, 'rejected', 'r2UnmatchedEntry'), notAllowed: [] as string[] });
      engine.namedByTip = [NEWBIE];
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      imported(report([unmatchedV4()]));
      imported(report([unmatchedV4()]));
      expect(await circlesStore.repairCircle(CIRCLE_ID)).toBe('rotated');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.repairs).toEqual({ 5: [NEWBIE] });
      // The other side's repair of ours, rejected here for the same unmatched member: no repair again.
      updateLedger(SELF_ID, CIRCLE_ID, (c) => { c.lastRepairAt = 1; });
      const unmatchedV6 = () => ({ ...statusOf(6, 'rejected', 'r2UnmatchedEntry'), notAllowed: [] as string[] });
      imported(report([unmatchedV6()]));
      imported(report([unmatchedV6()]));
      expect(circlesStore.repairDue(CIRCLE_ID), 'the same member again').toBe(false);
      engine.namedByTip = [EVE];
      server([SELF_ID, BOB, CAROL, NEWBIE, EVE]);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      imported(report([unmatchedV6()]));
      expect(circlesStore.repairDue(CIRCLE_ID), 'another member').toBe(true);
    });

    it('a version rejected as MISATTRIBUTED is repaired from below at once, on any version held; never with none held', async () => {
      const misattributedV4 = () => statusOf(4, 'rejected', 'misattributed');
      imported(report([misattributedV4()]));
      imported(report([misattributedV4()]));
      expect(circlesStore.repairDue(CIRCLE_ID), 'a repair answers it').toBe(true);
      // Its key was made by the member who signed it, and may have reached nobody.
      held.newest = null;
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'no key held at all').toBe('skipped');
      expect(engine.requests).toHaveLength(0);
      // v4's name is sealed under key 4, which nobody here holds: the repair is never held back by it.
      held.newest = 3;
      held.nameReadable = false;
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'v4\'s key not held: from below').toBe('rotated');
      expect(engine.requests[0].kind).toBe('repair');
      expect(posted('/rotate-keys')[0]).toMatchObject({ expected_key_version: 4 });
      expect(posted('/rotate-keys')[0], 'no name: none is known here').not.toHaveProperty('encrypted_name');
    });

    it('a misattributed version\'s name moves nothing: its repair never re-seals it, even where its key is held', async () => {
      const misattributedV4 = () => statusOf(4, 'rejected', 'misattributed');
      imported(report([misattributedV4()]));
      imported(report([misattributedV4()]));
      held.newest = 4;
      held.nameReadable = true;
      expect(await circlesStore.repairCircle(CIRCLE_ID)).toBe('rotated');
      expect(posted('/rotate-keys')[0], 'the name sealed under key 4 isn\'t re-sealed').not.toHaveProperty('encrypted_name');
    });

    it('the repair of a record rejected for whom it includes goes without the name: the version it replaces, rejected here, is never the key in use, so neither its name nor one under the accepted version below is carried', async () => {
      imported(report([rejectedV4()]));
      imported(report([rejectedV4()]));
      // v4's key is held for reading only (a rejected record's version is
      // never sealed under); the key in use is the accepted v3.
      held.newest = 4;
      held.active = 3;
      held.nameReadable = true;
      held.nameInUse = true;
      expect(await circlesStore.repairCircle(CIRCLE_ID)).toBe('rotated');
      expect(engine.requests[0].kind).toBe('repair');
      expect(posted('/rotate-keys')[0], 'the stored name stays').not.toHaveProperty('encrypted_name');
    });

    it('no repair without the rejected version\'s key, off the circle\'s version, on a forked circle, or while the ledger can\'t be read', async () => {
      imported(report([rejectedV4()]));
      imported(report([rejectedV4()]));
      held.newest = 3;
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'the rejected v4\'s key not held').toBe('skipped');
      held.newest = 5;
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'a newer key held than the circle\'s').toBe('skipped');
      // The circle moved on to v5 (held here): the repair of v4 is no longer the one due there.
      server([SELF_ID, BOB, CAROL, NEWBIE], true, 5);
      expect(await circlesStore.repairCircle(CIRCLE_ID), 'off the circle\'s version').toBe('skipped');
      server([SELF_ID, BOB, CAROL, NEWBIE]);
      expect(engine.requests).toHaveLength(0);
      imported(report([rejectedV4()], true));
      expect(circlesStore.repairDue(CIRCLE_ID), 'forked').toBe(false);
      forgetLedger(SELF_ID, CIRCLE_ID);
      imported(report([rejectedV4()]));
      imported(report([rejectedV4()]));
      expect(circlesStore.repairDue(CIRCLE_ID)).toBe(true);
      localStorage.setItem(`pingolin.refresh_ledger.${SELF_ID}`, '[]');
      imported(report([rejectedV4()]));
      expect(circlesStore.repairDue(CIRCLE_ID), 'the ledger can\'t be read').toBe(false);
    });
  });

  describe('a circle made before records: its first record', () => {
    beforeEach(() => {
      engine.kind = 'legacy';
    });

    it('an owner\'s refresh writes the transition, every role as listed, confirmed members included; a plain member\'s goes as before, record-less', async () => {
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(engine.requests[0].kind).toBe('transition');
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included:owner', [BOB]: 'included:member', [CAROL]: 'included:member', [NEWBIE]: 'included:member' });
      const [body] = posted('/rotate-keys');
      expect(body.refresh_record).toEqual({ record: expect.stringMatching(/^[0-9a-f]+$/), signature: '51'.repeat(64) });
      expect(order).toEqual(['take', 'finalize']);
      // A plain member: no record.
      vi.clearAllMocks();
      engine.requests = [];
      myRole.role = 'member';
      await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' });
      expect(engine.requests).toHaveLength(0);
      expect(posted('/rotate-keys')[0]?.refresh_record).toBeUndefined();
    });

    it('a transition the builder refuses: the refresh goes record-less, and that list isn\'t tried again', async () => {
      engine.refuse = 'the circle\'s owner has no published keys yet: no transition until they do';
      server([SELF_ID, BOB, CAROL]);
      await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' });
      expect(engine.requests).toHaveLength(1);
      expect(posted('/rotate-keys')).toHaveLength(1);
      expect(posted('/rotate-keys')[0].refresh_record, 'record-less').toBeUndefined();
      expect(deleteKeySpy).toHaveBeenCalledWith(TEMP_ID);
      await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' });
      expect(engine.requests, 'the same list: not tried again').toHaveLength(1);
    });

    it('a browser whose own membership is receive-only writes no first record: its refresh waits as before, its eject goes record-less', async () => {
      selfByAddress.on = true;
      server([SELF_ID, BOB, CAROL, NEWBIE]);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('skipped');
      expect(engine.requests, 'no transition').toHaveLength(0);
      expect(posted('/rotate-keys'), 'and no refresh from a receive-only browser, as before').toHaveLength(0);
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      expect(engine.requests, 'no transition').toHaveLength(0);
      expect(posted('/eject-and-rotate')[0].refresh_record, 'record-less').toBeUndefined();
    });

    it('made only for the transition: none now (no owner on the list) sends nothing', async () => {
      myRole.role = 'admin';
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { transitionOnly: true })).toBe('skipped');
      expect(engine.requests).toHaveLength(0);
      expect(apiPostMock).not.toHaveBeenCalled();
    });

    it('an owner\'s eject writes the first record, the member removed passed off the list and unnamed; refused, the eject goes record-less', async () => {
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      expect(engine.requests[0].kind).toBe('transition');
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included:owner', [BOB]: 'included:member', [NEWBIE]: 'included:member' });
      expect(engine.requests[0].listed.find((m) => m.userId === CAROL)?.listed).toBe(false);
      expect(posted('/eject-and-rotate')[0].refresh_record).toBeDefined();
      vi.clearAllMocks();
      engine.requests = [];
      engine.refuse = 'refused';
      server([SELF_ID, BOB, NEWBIE], false);
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, NEWBIE)).toEqual({ success: true });
      expect(posted('/eject-and-rotate')[0].refresh_record, 'record-less').toBeUndefined();
    });

    it('due at once for an owner or admin with the key in use and a list it can be written for, and only then', async () => {
      server([SELF_ID, BOB, CAROL], false);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(circlesStore.transitionDue(CIRCLE_ID)).toBe(true);
      held.inUse = false;
      expect(circlesStore.transitionDue(CIRCLE_ID), 'not holding the current key').toBe(false);
      held.inUse = true;
      engine.kind = 'recorded';
      expect(circlesStore.transitionDue(CIRCLE_ID), 'it has records').toBe(false);
      engine.kind = 'legacy';
      myRole.role = 'member';
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(circlesStore.transitionDue(CIRCLE_ID), 'a plain member').toBe(false);
      myRole.role = 'owner';
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(circlesStore.transitionDue(CIRCLE_ID)).toBe(true);
      engine.refuse = 'refused';
      await circlesStore.rotateCircleKeys(CIRCLE_ID, { transitionOnly: true });
      expect(circlesStore.transitionDue(CIRCLE_ID), 'refused for this list').toBe(false);
    });

    it('never due from a browser whose own membership is receive-only: its sweep would only end skipped', async () => {
      // A list no earlier case refused (the store keeps refused lists).
      selfByAddress.on = true;
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(circlesStore.transitionDue(CIRCLE_ID)).toBe(false);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { transitionOnly: true }), 'what a sweep would get').toBe('skipped');
      expect(engine.requests).toHaveLength(0);
      selfByAddress.on = false;
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(circlesStore.transitionDue(CIRCLE_ID), 'the same list, the membership signed').toBe(true);
    });
  });

  describe('the owner\'s role changes and ownership claims', () => {
    const LEDGER = `pingolin.refresh_ledger.${SELF_ID}`;
    const rolePuts = () => apiPutMock.mock.calls.filter((c) => String(c[0]).endsWith('/role'));
    beforeEach(() => {
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      engine.eligible = new Set([SELF_ID, BOB, CAROL]);
      engine.roles = new Map([[SELF_ID, 'owner'], [BOB, 'admin'], [CAROL, 'member']]);
    });

    it('the chain owner\'s role change is kept, due, written into its next record, and settled once the server takes it', async () => {
      expect(await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member')).toEqual({ success: true });
      expect(rolePuts()).toHaveLength(1);
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles).toEqual({ [BOB]: 'member' });
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(true);
      expect(circlesStore.roleChangesTakeEffect(CIRCLE_ID)).toBe(true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included', [BOB]: 'included:member', [CAROL]: 'included' });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'settled once taken').toBeUndefined();
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(false);
    });

    it('a promotion: its admission first, then the role, then kept for the record', async () => {
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(await circlesStore.updateMemberRole(CIRCLE_ID, CAROL, 'admin')).toEqual({ success: true });
      expect(rolePuts().map((c) => c[1])).toEqual([{ role: 'admin' }]);
      const puts = apiPutMock.mock.calls.map((c) => String(c[0]));
      expect(puts.findIndex((u) => u.endsWith(`/members/${CAROL}/statement`)), 'the admission first').toBeLessThan(puts.findIndex((u) => u.endsWith('/role')));
      expect(puts.some((u) => u.endsWith(`/members/${CAROL}/statement`))).toBe(true);
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles).toEqual({ [CAROL]: 'admin' });
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      expect(plannedOf()[CAROL]).toBe('included:admin');
    });

    it('a promotion of a member the chain never named is due once they are eligible, and its record names them admin', async () => {
      engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'admin');
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      expect(plannedOf()[NEWBIE]).toBe('included:admin');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'settled once taken').toBeUndefined();
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(false);
    });

    it('…never while they aren\'t eligible (nothing a record could name: no loop), and due once they are', async () => {
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'admin');
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'E doesn\'t admit them').toBe(false);
      engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'admitted').toBe(true);
    });

    it('…and never on a browser that isn\'t the chain\'s owner, never-named member or not', async () => {
      engine.roles = new Map([[SELF_ID, 'admin'], [BOB, 'admin'], [CAROL, 'owner']]);
      engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'admin');
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(false);
    });

    it('a demotion of a member the chain never named stays owed and isn\'t due; a record made for anything else names them a member and settles it', async () => {
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      expect(await circlesStore.updateMemberRole(CIRCLE_ID, NEWBIE, 'member')).toEqual({ success: true });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'kept, not settled at once').toEqual({ [NEWBIE]: 'member' });
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'not includable').toBe(false);
      engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'includable: still nothing due').toBe(false);
      server([SELF_ID, BOB, CAROL, NEWBIE], true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()[NEWBIE]).toBe('included:member');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'settled by the record that names them').toBeUndefined();
    });

    it('a "Remove admin" made while the promotion\'s record is on its way is not settled by it: due again, and the next record writes it', async () => {
      engine.eligible = new Set([SELF_ID, BOB, CAROL, NEWBIE]);
      await circlesStore.confirmCircleRoster(CIRCLE_ID);
      noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'admin');
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(true);
      // The demotion lands in the ledger while the record is on its way: before it is settled.
      engine.onTake = () => { noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'member'); };
      try {
        expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      } finally {
        engine.onTake = undefined;
      }
      expect(plannedOf()[NEWBIE]).toBe('included:admin');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'the demotion stays owed').toEqual({ [NEWBIE]: 'member' });
      engine.roles = new Map([[SELF_ID, 'owner'], [BOB, 'admin'], [CAROL, 'member'], [NEWBIE, 'admin']]);
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'the chain shows admin, the ledger member').toBe(true);
    });

    it('not due once the chain has the role, nor for a member the chain doesn\'t count who isn\'t eligible; not settled by a change the server didn\'t take', async () => {
      await circlesStore.updateMemberRole(CIRCLE_ID, CAROL, 'member');
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles).toEqual({ [CAROL]: 'member' });
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'the chain has it already').toBe(false);
      noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'admin');
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'a member the chain doesn\'t count, whom E doesn\'t admit').toBe(false);
      noteRoleChange(SELF_ID, CIRCLE_ID, CAROL, 'member');
      updateLedger(SELF_ID, CIRCLE_ID, (c) => { delete c.roles![NEWBIE]; });
      await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member');
      apiPostMock.mockResolvedValue({ success: false, status: 500, error: 'x' });
      await expect(circlesStore.rotateCircleKeys(CIRCLE_ID, {})).rejects.toThrow();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'kept for the next try').toEqual({ [CAROL]: 'member', [BOB]: 'member' });
    });

    it('settled with the record: a change it writes, and one of a member off the list; one it can\'t write yet stays', async () => {
      noteRoleChange(SELF_ID, CIRCLE_ID, BOB, 'member');
      noteRoleChange(SELF_ID, CIRCLE_ID, NEWBIE, 'admin');
      noteRoleChange(SELF_ID, CIRCLE_ID, EVE, 'admin');
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      expect(plannedOf()[BOB]).toBe('included:member');
      expect(plannedOf()[NEWBIE], 'listed, not in the chain, not allowed in: not in the record').toBeUndefined();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'BOB written, EVE off the list: settled; NEWBIE waits').toEqual({ [NEWBIE]: 'admin' });
    });

    it('a browser that isn\'t the chain\'s owner (a completed claim): its changes stay the server\'s, are never due, go in no record, and are let go with its next one; the control isn\'t offered', async () => {
      engine.roles = new Map([[SELF_ID, 'admin'], [BOB, 'admin'], [CAROL, 'owner']]);
      expect(await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member')).toEqual({ success: true });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles).toEqual({ [BOB]: 'member' });
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(false);
      expect(circlesStore.roleChangesTakeEffect(CIRCLE_ID)).toBe(false);
      server([SELF_ID, BOB, CAROL, NEWBIE], true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf(), 'no role written, and no claim: the chain\'s owner is listed').toEqual({ [SELF_ID]: 'included', [BOB]: 'included', [CAROL]: 'included' });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'let go').toBeUndefined();
    });

    it('role changes are offered neither while this load hasn\'t decided the records (as iOS\'s .wait), nor to anyone but the chain\'s owner', () => {
      for (const kind of ['unknown', 'none'] as const) {
        engine.kind = kind;
        expect(circlesStore.roleChangesTakeEffect(CIRCLE_ID), kind).toBe(false);
      }
      engine.kind = 'legacy';
      expect(circlesStore.roleChangesTakeEffect(CIRCLE_ID), 'no records: today\'s rules').toBe(true);
      engine.kind = 'recorded';
      expect(circlesStore.roleChangesTakeEffect(CIRCLE_ID), 'the chain\'s owner').toBe(true);
    });

    it('an invitation from here counts only where the chain makes this person an owner or admin; without records the roster decides; while undecided, none', () => {
      expect(circlesStore.invitesTakeEffect(CIRCLE_ID), 'the chain\'s owner').toBe(true);
      engine.roles = new Map([[SELF_ID, 'admin'], [BOB, 'owner'], [CAROL, 'member']]);
      expect(circlesStore.invitesTakeEffect(CIRCLE_ID), 'a chain admin').toBe(true);
      engine.roles = new Map([[SELF_ID, 'member'], [BOB, 'owner'], [CAROL, 'member']]);
      expect(circlesStore.invitesTakeEffect(CIRCLE_ID), 'an admin on the server\'s word only: the chain says member').toBe(false);
      engine.roles = new Map([[BOB, 'owner'], [CAROL, 'member']]);
      expect(circlesStore.invitesTakeEffect(CIRCLE_ID), 'not in the chain at all').toBe(false);
      engine.kind = 'legacy';
      expect(circlesStore.invitesTakeEffect(CIRCLE_ID), 'no records: the roster decides').toBe(true);
      // Undecided: none, even for the chain's owner.
      engine.roles = new Map([[SELF_ID, 'owner'], [BOB, 'admin'], [CAROL, 'member']]);
      for (const kind of ['unknown', 'none'] as const) {
        engine.kind = kind;
        expect(circlesStore.invitesTakeEffect(CIRCLE_ID), kind).toBe(false);
      }
    });

    it('while the ledger can\'t be read, no role is changed (nothing signed or sent); on a circle without records nothing is kept', async () => {
      localStorage.setItem(LEDGER, 'not json');
      const refused = await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member');
      expect(refused.success).toBe(false);
      expect(rolePuts()).toHaveLength(0);
      expect(localStorage.getItem(LEDGER)).toBe('not json');
      localStorage.removeItem(LEDGER);
      engine.kind = 'legacy';
      expect(await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member')).toEqual({ success: true });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles).toBeUndefined();
      expect(circlesStore.roleChangesTakeEffect(CIRCLE_ID)).toBe(true);
    });

    it('a role change kept only for this page goes into the ledger at the next sweep once a write holds', async () => {
      const setItem = localStorage.setItem;
      localStorage.setItem = (k: string, v: string) => {
        if (k === LEDGER) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        expect(await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member')).toEqual({ success: true });
        circlesStore.keepPageLedger();
        expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'a sweep while writes still fail').toBeUndefined();
      } finally {
        localStorage.setItem = setItem;
      }
      circlesStore.keepPageLedger();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'the next sweep, with a working store').toEqual({ [BOB]: 'member' });
      expect(circlesStore.roleChangesDue(CIRCLE_ID)).toBe(true);
    });

    it('a change the ledger can\'t keep after the server took it is kept for this page, written into the next record, and settled', async () => {
      const setItem = localStorage.setItem;
      localStorage.setItem = (k: string, v: string) => {
        if (k === LEDGER) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        expect(await circlesStore.updateMemberRole(CIRCLE_ID, BOB, 'member')).toEqual({ success: true });
      } finally {
        localStorage.setItem = setItem;
      }
      expect(readLedger(SELF_ID, CIRCLE_ID)!.roles, 'not in the ledger').toBeUndefined();
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'this page keeps it').toBe(true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      expect(plannedOf()[BOB]).toBe('included:member');
      expect(circlesStore.roleChangesDue(CIRCLE_ID), 'settled').toBe(false);
      engine.requests = [];
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, {})).toBe('rotated');
      expect(plannedOf()[BOB], 'not written again').toBe('included');
    });

    it('removing the chain\'s owner, an admin in the chain whom the list shows as owner names itself owner', async () => {
      engine.roles = new Map([[SELF_ID, 'admin'], [BOB, 'admin'], [CAROL, 'owner']]);
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toEqual({ success: true });
      expect(plannedOf()).toEqual({ [SELF_ID]: 'included:owner', [CAROL]: 'removed', [BOB]: 'included' });
      // Refused (the removal doesn't count yet): never tried again without the claim.
      vi.clearAllMocks();
      engine.requests = [];
      engine.refuseClaim = true;
      expect(await circlesStore.ejectAndRotate(CIRCLE_ID, CAROL)).toMatchObject({ success: false, waitingToSync: true });
      expect(engine.requests).toHaveLength(1);
    });

    it('the listed owner\'s claim once no owner the chain counts is listed: claimed in the next record; refused, that record goes without the claim, once', async () => {
      engine.roles = new Map([[SELF_ID, 'admin'], [BOB, 'admin'], [CAROL, 'member']]);
      server([SELF_ID, BOB, CAROL, NEWBIE], true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()[SELF_ID]).toBe('included:owner');
      engine.requests = [];
      engine.refuseClaim = true;
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(engine.requests).toHaveLength(2);
      expect(plannedOf(0)[SELF_ID]).toBe('included:owner');
      expect(plannedOf(1)[SELF_ID], 'the second plan, without the claim').toBe('included');
      // Not an admin in the chain, or not the owner on the list: no claim.
      engine.requests = [];
      engine.refuseClaim = false;
      myRole.role = 'admin';
      server([SELF_ID, BOB, CAROL, NEWBIE], true);
      expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
      expect(plannedOf()[SELF_ID]).toBe('included');
    });
  });

  describe('a flagged refresh after a member\'s password reset', () => {
    /** CAROL reset: the list shows her new keys (keysOf), this browser pinned her old ones. */
    const OLD = { sharingPubkeyHex: 'a1'.repeat(32), signingPubkeyHex: 'a2'.repeat(32) };
    const wrappedTo = (call = 0) => (posted('/rotate-keys')[call]?.member_keys as Array<{ user_id: string }> | undefined)?.map((m) => m.user_id) ?? [];
    const carolWrap = () => wrapSpy.mock.calls.filter((c) => c[2]?.recipientUserId === CAROL);

    for (const kind of ['recorded', 'legacy'] as const) {
      it(`${kind === 'recorded' ? 'with its record' : 'record-less (a circle made before records, its transition refused)'}: neither includes nor wraps her while her keys are a conflict here; after "It's them", wraps her NEW keys only`, async () => {
        engine.kind = kind;
        if (kind === 'legacy') engine.refuse = 'no transition here';
        engine.eligible = new Set([SELF_ID, BOB]);
        pins.set(CAROL, OLD);
        server([SELF_ID, BOB, CAROL]);
        expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
        if (kind === 'recorded') {
          expect(engine.requests[0].listed.find((m) => m.userId === CAROL), 'passed as unconfirmed (a conflict): never includable').toMatchObject({ confirmed: false });
          expect(plannedOf()[CAROL]).toBe('pending');
        }
        expect(wrappedTo(), 'not wrapped').not.toContain(CAROL);
        expect(carolWrap(), 'to no key of hers').toHaveLength(0);
        // Her person here answers "It's them": re-pinned to the new keys.
        const q = circlesStore.questions().find((x) => x.userId === CAROL && x.kind === 'reset');
        expect(q, 'the reset question').toBeDefined();
        expect((await circlesStore.answerQuestion(q!, true)).ok).toBe(true);
        expect(pins.get(CAROL)).toEqual({ sharingPubkeyHex: keysOf(CAROL).sharing_public_key, signingPubkeyHex: keysOf(CAROL).signing_public_key });
        // With records, her new keys count only with an admission of them (scripted here).
        engine.eligible.add(CAROL);
        expect(await circlesStore.rotateCircleKeys(CIRCLE_ID, { cause: 'member_left' })).toBe('rotated');
        expect(wrappedTo(1)).toContain(CAROL);
        expect(carolWrap().map((c) => c[1]), 'her NEW sharing key only').toEqual([keysOf(CAROL).sharing_public_key]);
      });
    }
  });

  describe('the owner\'s hand-over: the record first, with transfer_to, done only when the circle reads back the new owner', () => {
    const LEDGER = `pingolin.refresh_ledger.${SELF_ID}`;
    const transfers = () => apiPostMock.mock.calls.filter(([url]) => String(url).endsWith('/transfer-ownership'));
    /** rotate-keys answers `rotate`; the server's owner becomes BOB when `moves` says so; a plain transfer moves it. */
    const answer = (rotate: Record<string, unknown> | Error, moves: boolean) => {
      apiPostMock.mockImplementation(async (url: string) => {
        if (url.endsWith('/rotate-keys')) {
          if (rotate instanceof Error) {
            if (moves) ownerOf.id = BOB;
            throw rotate;
          }
          if (moves && rotate.success) ownerOf.id = BOB;
          return rotate;
        }
        if (url.endsWith('/transfer-ownership')) {
          ownerOf.id = BOB;
          return { success: true };
        }
        return { success: true };
      });
    };
    const taken = { success: true, data: { new_key_version: 5 } };

    beforeEach(() => {
      server([SELF_ID, BOB, CAROL, NEWBIE], false);
      ownerOf.id = SELF_ID;
      forgetLedger(SELF_ID, CIRCLE_ID);
    });

    it('the record names BOB owner and this account member, goes with transfer_to, and the circle reads back BOB: done, nothing kept', async () => {
      answer(taken, true);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: true });
      expect(plannedOf()[BOB]).toBe('included:owner');
      expect(plannedOf()[SELF_ID]).toBe('included:member');
      expect(posted('/rotate-keys')[0].transfer_to).toBe(BOB);
      expect(transfers()).toHaveLength(0);
      expect(readLedger(SELF_ID, CIRCLE_ID)!.handOver).toBeUndefined();
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('a server that drops transfer_to (note 4): 200, the owner unchanged, so it\'s kept; the sweep sends the plain transfer once the record is in the chain, and it is done only on the read-back', async () => {
      answer(taken, false);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      expect(readLedger(SELF_ID, CIRCLE_ID)!.handOver).toEqual({ target: BOB, version: 5 });
      // The record not imported yet: the sweep builds nothing new while the owner stays, and waits.
      engine.roles.set(BOB, 'owner');
      engine.roles.set(SELF_ID, 'member');
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('done');
      expect(transfers()).toHaveLength(1);
      expect(transfers()[0][1]).toEqual({ new_owner_id: BOB });
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('the read-back reads the new owner in any spelling: done; an owner id that isn\'t a UUID is no answer, kept', async () => {
      answer(new Error('network'), false);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      ownerOf.id = 'not-a-uuid';
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('pending');
      expect(circlesStore.handOverKept(CIRCLE_ID)).toEqual({ target: BOB, version: 5 });
      ownerOf.id = BOB.replace(/-/g, '');
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('done');
      expect(transfers()).toHaveLength(0);
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('no answer to the send: kept; the sweep reads back BOB (the server did it): done', async () => {
      answer(new Error('network'), true);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      expect(circlesStore.handOverKept(CIRCLE_ID)).toEqual({ target: BOB, version: 5 });
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('done');
      expect(transfers()).toHaveLength(0);
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('the record didn\'t land (the chain moved): the sweep builds it again on the current head, with the transfer, and the memory\'s version follows', async () => {
      answer({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'moved' }, false);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      expect(circlesStore.handOverKept(CIRCLE_ID)).toEqual({ target: BOB, version: 5 });
      // Another member's rotation took v5: this browser holds it now, and builds v6.
      server([SELF_ID, BOB, CAROL, NEWBIE], false, 5);
      held.active = 5;
      held.newest = 5;
      engine.version = 6;
      let keptAtSend: unknown = null;
      apiPostMock.mockImplementation(async (url: string) => {
        if (url.endsWith('/rotate-keys')) {
          keptAtSend = readLedger(SELF_ID, CIRCLE_ID)!.handOver;
          ownerOf.id = BOB;
          return { success: true, data: { new_key_version: 6 } };
        }
        return { success: true };
      });
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('done');
      expect(keptAtSend).toEqual({ target: BOB, version: 6 });
      expect(posted('/rotate-keys').map((b) => b.transfer_to)).toEqual([BOB, BOB]);
      expect(engine.requests).toHaveLength(2);
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('refused as key_refresh_record_invalid: not for good; kept, the key read again, and the next sweep builds it again', async () => {
      answer({ success: false, status: 400, errorCode: 'key_refresh_record_invalid', error: 'the signature does not verify under your current signing key' }, false);
      currentKeySpy.mockResolvedValue('12'.repeat(32));
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      expect(currentKeySpy, 'answerRefusedRecord ran').toHaveBeenCalledTimes(1);
      expect(circlesStore.handOverKept(CIRCLE_ID)).toEqual({ target: BOB, version: 5 });
      answer(taken, true);
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('done');
      expect(posted('/rotate-keys').map((b) => b.transfer_to)).toEqual([BOB, BOB]);
      expect(engine.requests).toHaveLength(2);
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('refused for good (BOB no longer a member): stops, nothing kept, not handed over', async () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      answer({ success: false, status: 400, errorCode: 'bad_request', error: 'New owner must be an active member of the circle' }, false);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'notNow' });
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
      expect(info.mock.calls.some((c) => String(c[0]).includes('refused for good'))).toBe(true);
      info.mockRestore();
    });

    it('the hand-over stops: BOB not included here, the builder refusing (forked, a wait), behind the circle, or the ledger unreadable: nothing sent, nothing kept', async () => {
      answer(taken, true);
      engine.eligible = new Set([SELF_ID]);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'notNow' });
      engine.eligible = new Set([SELF_ID, BOB]);
      engine.refuse = 'this circle\'s chain forked: it waits';
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'notNow' });
      engine.refuse = null;
      held.active = 3;
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'notNow' });
      held.active = 4;
      localStorage.setItem(LEDGER, 'not json');
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'notNow' });
      localStorage.removeItem(LEDGER);
      expect(posted('/rotate-keys')).toHaveLength(0);
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
    });

    it('one hand-over per circle: while BOB\'s is kept, CAROL\'s starts nothing; BOB\'s again reads back', async () => {
      answer(taken, false);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      engine.eligible = new Set([SELF_ID, BOB, CAROL]);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, CAROL)).toEqual({ success: false, errorKey: 'notNow' });
      expect(posted('/rotate-keys')).toHaveLength(1);
      ownerOf.id = BOB;
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: true });
      expect(posted('/rotate-keys')).toHaveLength(1);
    });

    it('a ledger write that fails: this page keeps the hand-over, and the next sweep writes it into the ledger', async () => {
      answer(taken, false);
      const setItem = localStorage.setItem;
      localStorage.setItem = (k: string, v: string) => {
        if (k === LEDGER) throw new Error('QuotaExceededError');
        setItem.call(localStorage, k, v);
      };
      try {
        expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
        expect(readLedger(SELF_ID, CIRCLE_ID)!.handOver).toBeUndefined();
        expect(circlesStore.handOverKept(CIRCLE_ID), 'kept for the page').toEqual({ target: BOB, version: 5 });
      } finally {
        localStorage.setItem = setItem;
      }
      circlesStore.keepPageLedger();
      expect(readLedger(SELF_ID, CIRCLE_ID)!.handOver).toEqual({ target: BOB, version: 5 });
    });

    it('note 1: the circle reads back BOB but this browser\'s record isn\'t in its chain: done, logged; and a circle that has another owner now stops', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      answer({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'moved' }, false);
      expect(await circlesStore.transferOwnership(CIRCLE_ID, BOB)).toEqual({ success: false, errorKey: 'willFinish' });
      ownerOf.id = BOB;
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('done');
      expect(warn.mock.calls.some((c) => String(c[0]).includes('without this browser\'s record'))).toBe(true);
      expect(engine.roles.get(BOB), 'nothing writes BOB owner here').toBe('member');
      // Another hand-over, then the circle goes to CAROL some other way: it stops.
      ownerOf.id = SELF_ID;
      answer({ success: false, status: 409, errorCode: 'key_refresh_record_stale', error: 'moved' }, false);
      await circlesStore.transferOwnership(CIRCLE_ID, BOB);
      ownerOf.id = CAROL;
      expect(await circlesStore.finishHandOver(CIRCLE_ID)).toBe('notNow');
      expect(circlesStore.handOverKept(CIRCLE_ID)).toBeNull();
      warn.mockRestore();
    });
  });
});
