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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolve } from 'path';

/**
 * The kept changes that sign (invite, make admin, let in, renew) on the web, through the store
 * functions the buttons and questions call (`createInvite`, the members
 * menu's `updateMemberRole`, `answerQuestion`), with the real statements, the
 * real runner and the real trust records; crypto, the API and auth mocked:
 *  - queued, not refused: behind the circle each keeps a change with the
 *    right inputs and signs, wraps and sends nothing;
 *  - runs when current, signed at the version current then;
 *  - every statement id saved before its request goes out, a look before
 *    signing again, ids killed only on a positive answer, one id alive;
 *  - "Make admin" in order: the admission first, then the role;
 *  - the re-checks, the person-again questions (asked once), the password.
 */

// The trust records live in localStorage: a real one here, so what must be
// stored (the dead statement ids) is stored, as in a browser. `quota.next`
// makes that many writes fail, as a full quota does (only the writes
// `quota.when` picks, when it is set).
const quota = vi.hoisted(() => {
  const backing = new Map<string, string>();
  const quota: { next: number; when?: (value: string) => boolean } = { next: 0 };
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => {
      if (quota.next > 0 && (!quota.when || quota.when(String(v)))) {
        quota.next--;
        throw new Error('QuotaExceededError');
      }
      backing.set(k, String(v));
    },
  };
  return quota;
});

const h = vi.hoisted(() => ({
  SELF: '11111111-1111-4111-8111-111111111111',
  RECIP: '22222222-2222-4222-8222-222222222222',
  MEMBER: '33333333-3333-4333-8333-333333333333',
  CIRCLE: 'c1c1c1c1-0000-4000-8000-000000000001',
  PERSONAL: '00000000-0000-0000-0000-000000000000',
  /** The circle's version this browser holds, and the server's. */
  held: { version: 3 },
  server: { version: 3 },
  authoritative: { real: true },
  /** This browser's pins, by user id. */
  pins: new Map<string, { sharingPubkeyHex: string; signingPubkeyHex: string }>(),
  /** Every signature made (the SDK's sign call), and every wrap. */
  signed: [] as string[],
  wraps: [] as string[],
  /** What the directory answers for an address. */
  directory: { value: null as null | { user_id: string; sharing_public_key: string; signing_public_key: string } },
  /**
   * How the lookup answers: the directory's value (or "no account"); no answer
   * (the server's 503, offline, a 408, a 429); or a refusal (another 4xx).
   */
  lookup: { mode: 'answer' as 'answer' | 'unavailable' | 'offline' | 'timeout' | 'rateLimited' | 'refused' },
  /** The roster the server lists, and the pending invitations. */
  roster: { value: [] as Array<Record<string, unknown>> },
  invites: { value: [] as Array<Record<string, unknown>> },
  /** The ids (32 hex) the server really holds, as the primary would answer. */
  serverHeld: new Set<string>(),
  lookFails: { next: 0 },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  invitePost: vi.fn(),
  admissionPut: vi.fn(),
  rolePut: vi.fn(),
  renewPut: vi.fn(),
  /**
   * The records' answers: legacy unless a test says otherwise; on a recorded
   * circle, the version each removed member was removed at (null: this load
   * can't tell yet). 'none': no records engine at all.
   */
  records: {
    kind: 'legacy' as 'legacy' | 'recorded' | 'unknown' | 'none',
    removed: new Map<string, number | null>(),
    /** Each account's role in the chain; one not set here is an owner. */
    roles: new Map<string, 'owner' | 'admin' | 'member' | undefined>(),
    /**
     * Each member's eligibility once this load imported the records (null:
     * not imported, so nothing is known about anyone).
     */
    eligibility: null as null | Map<string, { eligible: boolean; removedByOwnerOrAdmin?: boolean }>,
  },
  /** How signatures verify (null: every one does); and the restored identity's signing keys. */
  verifyWith: { fn: null as null | ((signatureHex: string, signerKeyHex: string) => boolean) },
  previousSigning: { keys: [] as string[] },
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
  refreshRecords: () => h.records.kind === 'none' ? null : ({
    sealingDecision: () => (h.records.kind === 'recorded' ? { kind: 'recorded', version: h.held.version } : { kind: h.records.kind }),
    sealingVersion: () => (h.records.kind === 'recorded' ? h.held.version : null),
    chainRole: (_c: string, uid: string) => (h.records.roles.has(uid.toLowerCase()) ? h.records.roles.get(uid.toLowerCase()) : 'owner'),
    removedAbove: (_c: string, uid: string, v: number) => {
      if (!h.records.removed.has(uid.toLowerCase())) return false;
      const at = h.records.removed.get(uid.toLowerCase());
      return at === null ? undefined : (at as number) > v;
    },
    circleHasRefreshRecords: () => h.records.kind === 'recorded',
    importedHere: () => h.records.eligibility !== null,
    refreshEligibility: (_c: string, listed: Array<{ userId: string }>) => {
      const e = h.records.eligibility;
      if (!e) return { ok: false, reason: 'notImported' };
      return {
        ok: true,
        members: listed.map((m) => {
          const one = e.get(m.userId.toLowerCase()) ?? { eligible: true };
          return {
            userId: m.userId, eligible: one.eligible, invitationExpired: false, invitationSignerNotChainAdmin: false,
            removedByOwnerOrAdmin: !!one.removedByOwnerOrAdmin, emailInvitationWithoutSignedId: false,
          };
        }),
      };
    },
  }),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  SELF_CIRCLE_ID: h.PERSONAL,
  PENDING_CHANGE_SEAL: 'pc',
  PENDING_NOTICE_SEAL: 'pn',
  sealWithPersonalKey: () => { throw new Error('the test seals with its own'); },
  openWithPersonalKeys: () => null,
  hasCircleKeyInUse: () => true,
  getActiveKeyVersion: () => h.held.version,
  noteCircleKeyVersion: () => {},
  hasAuthoritativeSigningKey: () => h.authoritative.real,
  getMyPublicKeyHex: () => 'aa'.repeat(32),
  getSigningPublicKeyHex: () => 'bb'.repeat(32),
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => h.previousSigning.keys,
  // Every signature is recorded when it is asked for.
  signMembershipStatement: (bytes: Uint8Array) => {
    h.signed.push(Buffer.from(bytes).toString('hex'));
    return 'ab'.repeat(64);
  },
  verifyMembershipStatementSignature: (_b: Uint8Array, sig: string, pub: string) => (h.verifyWith.fn ? h.verifyWith.fn(sig, pub) : true),
  membershipStatementMldsaHalfStands: () => true,
  wrapCircleKeyForMember: (_c: string, recipientKeyHex: string) => {
    h.wraps.push(recipientKeyHex);
    return { encryptedCircleKey: { nonce: 'wn', ciphertext: 'wc' }, ephemeralPublicKey: 'ep', wrapSignature: 'ws' };
  },
  getPinnedKeysOrIdentity: (_c: string, uid: string) => h.pins.get(uid.toLowerCase()) ?? null,
  getPinnedKeys: (_c: string, uid: string) => h.pins.get(uid.toLowerCase()) ?? null,
  getIdentityPin: () => null,
  checkMemberKeys: (_c: string, uid: string, s: string, g: string) => {
    const p = h.pins.get(uid.toLowerCase());
    if (!p) return { state: 'NewPinning', previousPinnedAt: 0 };
    return { state: p.sharingPubkeyHex === s && p.signingPubkeyHex === g ? 'Matched' : 'Changed', previousPinnedAt: 1 };
  },
  pinMemberKeys: (_c: string, uid: string, s: string, g: string) => {
    h.pins.set(uid.toLowerCase(), { sharingPubkeyHex: s, signingPubkeyHex: g });
  },
  approveMemberKeyChange: (_c: string, uid: string, s: string, g: string) => {
    h.pins.set(uid.toLowerCase(), { sharingPubkeyHex: s, signingPubkeyHex: g });
  },
  retainMemberPins: () => 0,
  computeSafetyNumber: () => '12345 67890',
  decryptDataV2: () => 'Friends',
  encryptDataV2: () => ({ nonce: 'nn', ciphertext: 'cc' }),
  verifyWrap: () => true,
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
}));

vi.mock('../lib/circleKeyHeal', () => ({
  // The key of some version is held; whether it is the current one, the
  // version check decides (no catch-up wait in a test).
  awaitCircleKey: async () => true,
  ensureCircleKey: async () => true,
  CIRCLE_NOT_OPEN_HERE: 'not open here',
  PERSONAL_NOT_OPEN_HERE: 'personal not open here',
  notOpenHere: () => 'not open here',
}));

const compact = (id: string) => id.replace(/-/g, '').toLowerCase();

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: h.apiPost,
  apiPut: h.apiPut,
  apiDelete: h.apiDelete,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  isTransientFailure: (r: { success?: boolean; status?: number }) =>
    !r.success && (r.status === undefined || r.status === 0 || r.status === 429 || r.status >= 500),
  formatApiError: (e: unknown) => String(e),
  withRetries: (f: () => unknown) => f(),
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => ({ id: h.SELF, email: 'me@example.com' }),
    keysLoaded: () => true,
    upgradeSigningKey: async () => false,
    unlockSigningAtAccountPage: async () => {},
  },
}));

import { circlesStore, type MembershipQuestion } from './circles';
import { inviteWithOneRelookup } from '../lib/inviteRetry';
import { noteRemoval, readLedger } from '../lib/refreshLedger';
import { pendingChangesStore, __setPendingChangesOnForTests, noteCircleList } from './pendingChanges';
import { MemoryPendingStorage } from '../lib/pending/storage';
import type { Sealer } from '../lib/pending/records';
import type { PendingChange } from '../lib/pending/model';
import { renderLine, waitingLine } from '../lib/pending/lines';
import { translate } from '../lib/i18n/translate';
import { forgetDeliveryApprovals, readCircleTrust, recordApproval, recordInvitee, updateCircleTrust } from '../lib/deliveryApprovals';
import { encodeStatement, INVITATION_LIFETIME_SECS, parseStatementHex, signAdmission, signInvitationToAccount } from '../lib/membershipStatement';
import { readCode } from '../lib/readCode.fixture';

const { SELF, RECIP, MEMBER, CIRCLE } = h;
const KEYS_A = { sharingKeyHex: 'c1'.repeat(32), signingKeyHex: 'd1'.repeat(32) };
const KEYS_B = { sharingKeyHex: 'c2'.repeat(32), signingKeyHex: 'd2'.repeat(32) };
const KEYS_C = { sharingKeyHex: 'c3'.repeat(32), signingKeyHex: 'd3'.repeat(32) };
const EMAIL = 'friend@example.com';

const plainSealer: Sealer = {
  seal: (domain, bind, plaintext) => ({ nonce: 'n', ciphertext: JSON.stringify({ ad: [domain, bind.account, bind.id, bind.extra], p: plaintext }) }),
  open: (domain, bind, sealed) => {
    const o = JSON.parse(sealed.ciphertext);
    return JSON.stringify(o.ad) === JSON.stringify([domain, bind.account, bind.id, bind.extra]) ? o.p : null;
  },
};

let storage: MemoryPendingStorage;
const kept = async (): Promise<PendingChange[]> => pendingChangesStore.__engine.load(SELF);
const notices = async () => (await pendingChangesStore.__engine.notices(SELF)).map((n) => n.line.key);
const run = () => pendingChangesStore.__engine.runAll();
const ok = <T,>(data: T) => ({ success: true, data });
const fail = (status: number, errorCode?: string) => ({ success: false, error: 'server words', status, errorCode });
/** Past any backoff: the next pass may try again. */
const later = () => vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
const statementOf = (body: unknown) => parseStatementHex(String((body as { statement: string }).statement))!;
const directory = (userId: string | null, keys = KEYS_A) => {
  h.directory.value = userId ? { user_id: userId, sharing_public_key: keys.sharingKeyHex, signing_public_key: keys.signingKeyHex } : null;
};
const member = (userId: string, role: string, keys: { sharingKeyHex: string; signingKeyHex: string } | null, extra: Record<string, unknown> = {}) => ({
  user_id: userId,
  role,
  display_name: userId === SELF ? 'Me' : 'Sam',
  sharing_public_key: keys?.sharingKeyHex,
  signing_public_key: keys?.signingKeyHex,
  // Holds the current key already: nobody is owed a delivery in these tests.
  encrypted_circle_key: { nonce: 'n', ciphertext: 'c' },
  ephemeral_public_key: 'ep',
  key_version: h.server.version,
  ...extra,
});
const ME_ROW = () => member(SELF, 'owner', { sharingKeyHex: 'aa'.repeat(32), signingKeyHex: 'bb'.repeat(32) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-25T09:00:00Z'));
  storage = new MemoryPendingStorage();
  pendingChangesStore.__setStorageForTests(storage, plainSealer);
  __setPendingChangesOnForTests(true);
  noteCircleList([CIRCLE]);
  h.held.version = 3;
  h.server.version = 3;
  h.authoritative.real = true;
  h.pins.clear();
  h.signed.length = 0;
  h.wraps.length = 0;
  h.serverHeld.clear();
  h.lookFails.next = 0;
  h.lookup.mode = 'answer';
  h.records.kind = 'legacy';
  h.records.removed = new Map();
  h.records.roles = new Map();
  h.records.eligibility = null;
  h.verifyWith.fn = null;
  h.previousSigning.keys = [];
  quota.next = 0;
  quota.when = undefined;
  // This account, the owner: what an invitation's re-check reads its role from (the
  // whole roster).
  h.roster.value = [ME_ROW()];
  h.invites.value = [];
  directory(RECIP);
  forgetDeliveryApprovals(SELF, CIRCLE);
  circlesStore.replaceCircles([
    { id: CIRCLE, name: 'Friends', memberCount: 2, isOwner: true, keyRotationNeeded: false, keyVersion: 3, canRotateKeys: true },
  ]);
  for (const m of [h.apiGet, h.apiPost, h.apiPut, h.apiDelete, h.invitePost, h.admissionPut, h.rolePut, h.renewPut]) m.mockReset();
  h.invitePost.mockResolvedValue(ok({ invite_token: 'tok' }));
  h.admissionPut.mockResolvedValue(ok({}));
  h.rolePut.mockResolvedValue(ok({}));
  h.renewPut.mockResolvedValue(ok({}));
  h.apiGet.mockImplementation(async (url: string) => {
    if (url === '/api/v1/circles') {
      return ok({ items: [{ id: CIRCLE, owner_id: SELF, key_version: h.server.version }], has_more: false });
    }
    if (url.startsWith('/api/v1/users/public-key')) {
      if (h.lookup.mode === 'unavailable') return fail(503, 'lookup_unavailable');
      if (h.lookup.mode === 'offline') return { success: false, error: 'Network error' };
      if (h.lookup.mode === 'timeout') return fail(408);
      if (h.lookup.mode === 'rateLimited') return fail(429, 'rate_limit_exceeded');
      if (h.lookup.mode === 'refused') return fail(400);
      // "No account" is a 200 with nulls, as the server answers it.
      return ok(h.directory.value ?? { email: EMAIL, sharing_public_key: null, signing_public_key: null });
    }
    if (url.startsWith(`/api/v1/circles/${CIRCLE}/members`)) return ok({ items: h.roster.value, has_more: false });
    if (url === `/api/v1/circles/${CIRCLE}/invites`) return ok(h.invites.value);
    return ok([]);
  });
  h.apiPost.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (url === `/api/v1/circles/${CIRCLE}/invite/email`) return h.invitePost(body);
    if (url === `/api/v1/circles/${CIRCLE}/statements/held`) {
      if (h.lookFails.next > 0) {
        h.lookFails.next--;
        return fail(503);
      }
      const ids = (body.statement_ids as string[]).filter((id) => h.serverHeld.has(id));
      return ok({ held: ids.map((statement_id) => ({ statement_id, held_as: 'pending_invitation' })) });
    }
    return ok({});
  });
  h.apiPut.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (/\/members\/[^/]+\/statement$/.test(url)) return h.admissionPut(body, url);
    if (/\/members\/[^/]+\/role$/.test(url)) return h.rolePut(body, url);
    if (/\/invites\/[^/]+\/statement$/.test(url)) return h.renewPut(body, url);
    return ok({});
  });
});

afterEach(() => {
  vi.useRealTimers();
  __setPendingChangesOnForTests(null);
});

/** Behind: this browser holds v3, the circle moved to v4. */
const behind = () => {
  h.held.version = 3;
  h.server.version = 4;
};
/** Caught up: the key import brought v4. */
const catchUp = () => {
  h.held.version = 4;
};
/** The server stores what this request carried (a 2xx, or a lost answer after storing). */
const stores = (body: Record<string, unknown>) => h.serverHeld.add(compact(statementOf(body).statementId));

/** A renewal question for RECIP's invitation, now asking about KEYS_B. */
const renewQuestion = (): MembershipQuestion => {
  const original = signInvitationToAccount({
    circleId: CIRCLE, signerUserId: SELF, atVersion: 3, subjectUserId: RECIP,
    subjectSharingKeyHex: KEYS_A.sharingKeyHex, subjectSigningKeyHex: KEYS_A.signingKeyHex,
  });
  updateCircleTrust(SELF, CIRCLE, (tr) => recordInvitee(tr, original.statement.statementId, RECIP, original.statement.expiresAt * 1000));
  h.invites.value = [{
    id: 'inv-1', invite_type: 'email', target_email: EMAIL, status: 'pending', created_day_bucket: 0, expires_day_bucket: 0,
    has_encrypted_key: true, statement: original.statementHex, statement_signature: original.signatureHex, renewal_requested: true,
  }];
  h.signed.length = 0;
  directory(RECIP, KEYS_B);
  return {
    kind: 'renew', circleId: CIRCLE, circleName: 'Friends', userId: RECIP, name: EMAIL, email: EMAIL, ...KEYS_B,
    number: '12345 67890', renewInviteId: 'inv-1', renewStatementHex: original.statementHex, renewSignatureHex: original.signatureHex,
  };
};

describe('invite someone', () => {
  it('behind: kept with its inputs, and nothing is signed, wrapped or sent', async () => {
    behind();
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(res).toMatchObject({ success: false, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.wraps).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'invite', circleId: CIRCLE, inputs: { email: EMAIL }, signed: [] });
    // No invitee record, no approval, no pin from queuing.
    expect(readCircleTrust(SELF, CIRCLE).invitees).toEqual({});
    expect(h.pins.size).toBe(0);

    await run(); // still behind: the live gate refuses, the change stays
    expect(h.signed).toEqual([]);
    expect(await kept()).toHaveLength(1);
  });

  it('current: signed at the version current THEN, its id saved before the send, once, with the change as its request id', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    const [c] = await kept();
    catchUp();
    let savedAtSend: string[] = [];
    h.invitePost.mockImplementation(async (body: Record<string, unknown>) => {
      savedAtSend = (await kept())[0].signed.map((s) => s.id);
      stores(body);
      return ok({ invite_token: 'tok' });
    });
    await run();

    expect(h.invitePost).toHaveBeenCalledTimes(1);
    const body = h.invitePost.mock.calls[0][0];
    const s = statementOf(body);
    expect(s).toMatchObject({ kind: 1, atVersion: 4, subjectUserId: RECIP, subjectSharingKeyHex: KEYS_A.sharingKeyHex });
    expect(body.client_request_id).toBe(c.id);
    expect(savedAtSend).toEqual([s.statementId.toLowerCase()]);
    expect(await kept()).toEqual([]);
    // The invitee record binds exactly the invitation the server holds.
    expect(Object.keys(readCircleTrust(SELF, CIRCLE).invitees)).toEqual([s.statementId.toLowerCase()]);
    expect(body.share_past, 'not asked: not sent').toBeUndefined();
  });

  it('the past, when the person shows it, is kept with the change and sent with it', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { sharePast: true });
    const [c] = await kept();
    expect(c.inputs).toMatchObject({ email: EMAIL, sharePast: true });
    catchUp();
    h.invitePost.mockImplementation(async (body: Record<string, unknown>) => {
      stores(body);
      return ok({ invite_token: 'tok' });
    });
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(h.invitePost.mock.calls[0][0].share_past).toBe(true);
  });

  it('5xx twice, then 2xx: one id alive here, the two spares dead, and a spare is never taken as ours', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(fail(503)).mockImplementationOnce(async (body) => {
      stores(body);
      return ok({ invite_token: 'tok' });
    });
    await run();
    later();
    await run();
    later();
    await run();

    const ids = h.invitePost.mock.calls.map(([body]) => statementOf(body).statementId.toLowerCase());
    expect(new Set(ids).size).toBe(3);
    // Each run looked first, at every id it had saved.
    const looks = h.apiPost.mock.calls.filter(([url]) => String(url).endsWith('/statements/held'));
    expect(looks.map(([, b]) => (b as { statement_ids: string[] }).statement_ids.length)).toEqual([1, 2]);
    const trust = readCircleTrust(SELF, CIRCLE);
    expect(Object.keys(trust.invitees)).toEqual([ids[2]]);
    expect(trust.deadStatementIds).toEqual(expect.arrayContaining([ids[0], ids[1]]));
    expect(trust.deadStatementIds).not.toContain(ids[2]);
    expect(await kept()).toEqual([]);

    // The server later shows the invitee with a spare: this browser does not
    // take them as let in through it (a dead id), and hands them nothing.
    const spare = h.invitePost.mock.calls[0][0] as { statement: string; statement_signature: string };
    const wrapsBefore = h.wraps.length;
    h.roster.value = [
      ME_ROW(),
      // Joined with the spare, holding no key yet: a confirmed member would be owed one.
      { ...member(RECIP, 'member', KEYS_A, { invitation: { statement: spare.statement, signature: spare.statement_signature } }),
        encrypted_circle_key: undefined, ephemeral_public_key: undefined, key_version: undefined },
    ];
    await circlesStore.fetchMembers(CIRCLE);
    await vi.waitFor(() => expect(circlesStore.membershipView(CIRCLE)).toBeDefined());
    expect(circlesStore.membershipView(CIRCLE)?.verdicts.get(RECIP)?.status).not.toBe('confirmed');
    expect(h.wraps.length).toBe(wrapsBefore);
    expect(h.apiPut.mock.calls.filter(([url]) => String(url).endsWith(`/members/${RECIP}/access`))).toEqual([]);
  });

  it('a lost answer the server did store: the look finds it, and nothing is signed again', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockImplementationOnce(async (body) => {
      stores(body);
      return fail(504);
    });
    await run();
    expect(h.signed).toHaveLength(1);
    later();
    await run();
    expect(h.signed).toHaveLength(1);
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
    const id = statementOf(h.invitePost.mock.calls[0][0]).statementId.toLowerCase();
    expect(Object.keys(readCircleTrust(SELF, CIRCLE).invitees)).toEqual([id]);
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('a look that cannot run kills nothing: the change waits, and a Cancel stays "Cancelling…"', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(503));
    await run();
    later();
    h.lookFails.next = 2;
    await run();
    expect(h.signed).toHaveLength(1); // no second signature without a look
    const [c] = await kept();
    expect(c.state).toBe('waiting');
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelling');
    expect((await kept())[0].state).toBe('cancelling');
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([]);
    // Once the look runs: none of its ids is held, so they die and it goes.
    later();
    await run();
    expect(await kept()).toEqual([]);
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([c.signed[0].id]);
    expect(await notices()).toEqual([]);
  });

  it('someone else already invited them: the "already" line, and this change\'s ids die', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(400, 'invite_already_exists'));
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.alreadyInvited']);
    const id = statementOf(h.invitePost.mock.calls[0][0]).statementId.toLowerCase();
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([id]);
  });

  it('"already" when the pending invitation is this change\'s own (a lost answer): done, with no line', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockImplementationOnce(async (body) => {
      stores(body);
      return fail(503);
    });
    h.lookFails.next = 1; // the next run's look can't run: it waits, then signs nothing new
    await run();
    later();
    await run();
    expect(h.signed).toHaveLength(1);
    later();
    // The look runs now and finds the first one held.
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('no longer an owner or admin as this browser knows it: the "not an owner or admin" line, and nothing is signed', async () => {
    circlesStore.replaceCircles([
      { id: CIRCLE, name: 'Friends', memberCount: 2, isOwner: false, keyRotationNeeded: false, keyVersion: 3, canRotateKeys: false },
    ]);
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    h.roster.value = [{ ...ME_ROW(), role: 'member' }, member(MEMBER, 'owner', KEYS_A)];
    await circlesStore.fetchMembers(CIRCLE);
    catchUp();
    await run();
    expect(await notices()).toEqual(['pending.notOwnerOrAdmin']);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
  });

  it('already a member: the "already" line ("{email} is already in {circle}.")', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(400, 'circle_already_member'));
    await run();
    expect(await notices()).toEqual(['pending.alreadyMember']);
  });

  it('a 403 at send proves nothing on its own: it waits; the whole roster then says "not an owner": the "not an owner or admin" line', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(403));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    h.roster.value = [{ ...ME_ROW(), role: 'member' }];
    later();
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.notOwnerOrAdmin']);
    expect(h.invitePost).toHaveBeenCalledTimes(1);
  });

  it('a limit (402): the "limit" line, never the server\'s words', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, 'other@example.com', 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce({
      ...fail(402, 'subscription_limit'),
      quota: { resource: 'members', limit: 5, is_count_limit: true },
    });
    await run();
    const all = await pendingChangesStore.__engine.notices(SELF);
    expect(all.map((n) => n.line.key)).toEqual(['pending.limitReached']);
    expect(JSON.stringify(all)).not.toContain('server words');
  });

  it('past the inviter\'s allowance of invitation e-mails (a 429 invite_limit_reached): dropped with its own line, its ids dead, never sent again', async () => {
    directory(null); // only an address with no account is e-mailed, and only that is refused so
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(429, 'invite_limit_reached'));
    await run();
    expect(await kept()).toEqual([]);
    const all = await pendingChangesStore.__engine.notices(SELF);
    expect(all.map((n) => n.line.key)).toEqual(['pending.inviteLimitReached']);
    expect(JSON.stringify(all)).not.toContain('server words');
    const id = statementOf(h.invitePost.mock.calls[0][0]).statementId.toLowerCase();
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([id]);
    later();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
  });

  it('…while any other 429 is a wait: kept, no line, and sent again later', async () => {
    directory(null);
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.invitePost.mockResolvedValueOnce(fail(429, 'rate_limit_exceeded'));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    later();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(2);
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('the dialog\'s Invite: a coded refusal comes back with its code for the dialog to word, and nothing is kept', async () => {
    directory(null);
    for (const [status, code] of [[429, 'invite_limit_reached'], [400, 'invite_already_exists'], [400, 'circle_already_member']] as const) {
      h.invitePost.mockResolvedValueOnce(fail(status, code));
      expect(await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).toMatchObject({ success: false, errorCode: code });
    }
    // A refusal with no code: its text.
    h.invitePost.mockResolvedValueOnce(fail(400));
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(res.success).toBe(false);
    expect(res.error).toContain('server words');
    expect(res.errorCode).toBeUndefined();
    expect(h.invitePost).toHaveBeenCalledTimes(4);
    expect(await kept()).toEqual([]);
  });

  it('the dialog\'s Invite returns how far it got, the server\'s delivery', async () => {
    h.invitePost.mockResolvedValueOnce(ok({ invite_token: 'tok', delivery: 'notified' }));
    expect(await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).toEqual({ success: true, delivery: 'notified' });
    directory(null);
    h.invitePost.mockResolvedValueOnce(ok({ invite_token: 'tok2', delivery: 'emailed_no_account' }));
    expect(await circlesStore.createInvite(CIRCLE, 'new@example.com', 'Friends')).toEqual({ success: true, delivery: 'emailed_no_account' });
    // An older server says nothing: nothing is claimed.
    h.invitePost.mockResolvedValueOnce(ok({ invite_token: 'tok3' }));
    expect(await circlesStore.createInvite(CIRCLE, 'other@example.com', 'Friends')).toEqual({ success: true, delivery: undefined });
  });

  it('a roster that can\'t be read (or doesn\'t list this account) says nothing: it waits', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.roster.value = [];
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
  });

  it('their keys changed: asked ONCE ("Is this really…?"), nothing signed; the answer goes on with exactly those keys', async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    directory(RECIP, KEYS_B);
    catchUp();
    await run();
    let [c] = await kept();
    expect(c).toMatchObject({ state: 'needsPerson', needs: 'question' });
    expect(circlesStore.keptQuestion(c)).toEqual({ userId: RECIP, ...KEYS_B });
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();

    await run(); // a question waits for its answer
    expect(h.signed).toEqual([]);

    await circlesStore.answerKeptQuestion(c);
    [c] = await kept();
    expect(c.state).toBe('waiting');
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ subjectUserId: RECIP, subjectSharingKeyHex: KEYS_B.sharingKeyHex, subjectSigningKeyHex: KEYS_B.signingKeyHex });
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_B.sharingKeyHex);
  });

  it('…and if they change again after that answer, it is dropped (the "keeps changing" line), never asked a second time', async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    directory(RECIP, KEYS_B);
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    directory(RECIP, KEYS_C);
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.keepsChanging.invite']);
    expect(h.signed).toEqual([]);
  });

  it('a lookup that doesn\'t answer (the server\'s lookup_unavailable, offline, a 408, a 429) is never "no account": the kept invitation waits, nothing signed; once it answers, it goes out to the account', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    for (const mode of ['unavailable', 'offline', 'timeout', 'rateLimited'] as const) {
      h.lookup.mode = mode;
      await run();
      expect((await kept())[0].state).toBe('waiting');
      expect(h.signed).toEqual([]);
      expect(h.invitePost).not.toHaveBeenCalled();
      later();
    }
    h.lookup.mode = 'answer';
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 1, subjectUserId: RECIP });
  });

  it('…while a lookup that answers "no account" still invites by address, as it should', async () => {
    directory(null);
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    await run();
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 2 });
  });

  it('"It\'s them" (kept), then the address names ANOTHER account: dropped with the "keeps changing" line — never a first contact, nothing signed, nobody pinned', async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    directory(RECIP, KEYS_B);
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    directory(MEMBER, KEYS_C);
    await run();
    expect(await notices()).toEqual(['pending.keepsChanging.invite']);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_A.sharingKeyHex);
  });

  it('…or another account presenting the very keys shown: dropped with the "keeps changing" line — the account is part of what was confirmed', async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    directory(RECIP, KEYS_B);
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    directory(MEMBER, KEYS_B);
    await run();
    expect(await notices()).toEqual(['pending.keepsChanging.invite']);
    expect(h.signed).toEqual([]);
    expect(h.pins.has(MEMBER)).toBe(false);
  });

  it('…or no account any more: dropped with the "keeps changing" line — never an invitation by address', async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    directory(RECIP, KEYS_B);
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    directory(null);
    await run();
    expect(await notices()).toEqual(['pending.keepsChanging.invite']);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
  });

  it('…or no answer: it waits, nothing signed; the answer then decides', async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    directory(RECIP, KEYS_B);
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    h.lookup.mode = 'unavailable';
    await run();
    expect((await kept())[0].state).toBe('waiting');
    expect(h.signed).toEqual([]);
    h.lookup.mode = 'answer';
    later();
    await run();
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 1, subjectUserId: RECIP, subjectSharingKeyHex: KEYS_B.sharingKeyHex });
  });

  it('the password: "Waiting for your password", nothing signed; once it is given, the next pass sends it', async () => {
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.authoritative.real = false;
    await run();
    expect((await kept())[0]).toMatchObject({ state: 'needsPerson', needs: 'password' });
    expect(h.signed).toEqual([]);
    await run();
    expect(h.signed).toEqual([]);
    h.authoritative.real = true;
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
  });

  it('20 already waiting for the circle: the 21st is refused with the "20 already waiting" line, nothing kept', async () => {
    behind();
    for (let i = 0; i < 20; i++) await circlesStore.createInvite(CIRCLE, `p${i}@example.com`, 'Friends');
    const res = await circlesStore.createInvite(CIRCLE, 'one-more@example.com', 'Friends');
    expect(res).toMatchObject({ success: false, tooMany: true });
    expect(await kept()).toHaveLength(20);
  });

  it('with the switch off it is refused as today: "Not done", nothing kept', async () => {
    __setPendingChangesOnForTests(false);
    behind();
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(res).toMatchObject({ success: false, waitingToSync: true });
    expect(await kept()).toEqual([]);
  });
});

describe('the invite dialog\'s "It\'s them": the invitation goes to exactly the account and keys shown, or to nobody', () => {
  const confirmedB = { userId: RECIP, ...KEYS_B };
  /** The dialog asks: the address's account changed its keys since this browser saw it. */
  const asked = async () => {
    h.pins.set(RECIP, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    directory(RECIP, KEYS_B);
    const first = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(first.needsConfirmation).toMatchObject({ userId: RECIP, ...KEYS_B });
  };
  const nothingSent = () => {
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
  };

  // A 409 invite_lookup_changed is looked up and signed again once, with
  // the same confirmation (lib/inviteRetry).
  const NEWCOMER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const relookup = (confirmed?: { userId: string; sharingKeyHex: string; signingKeyHex: string }) =>
    inviteWithOneRelookup((c?: typeof confirmed) => circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', c ? { confirmed: c } : undefined), confirmed);

  it('"It\'s them" to one account, a 409, and the address now names another: "details changed", nothing signed for the other', async () => {
    await asked();
    h.signed.length = 0;
    h.invitePost.mockImplementationOnce(async () => {
      directory(NEWCOMER, KEYS_C);
      return fail(409, 'invite_lookup_changed');
    });
    const res = await relookup(confirmedB);
    expect(res).toMatchObject({ success: false, detailsChanged: true });
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(h.signed).toHaveLength(1);
    expect(statementOf(h.invitePost.mock.calls[0][0]).subjectUserId).toBe(RECIP);
  });

  it('no confirmation, a 409, and a new account: signed for it once, as Invite pressed again would', async () => {
    h.invitePost.mockImplementationOnce(async () => {
      directory(NEWCOMER, KEYS_C);
      return fail(409, 'invite_lookup_changed');
    });
    const res = await relookup();
    expect(res.success).toBe(true);
    expect(h.invitePost).toHaveBeenCalledTimes(2);
    expect(statementOf(h.invitePost.mock.calls[1][0]).subjectUserId).toBe(NEWCOMER);
  });

  it('a second 409 is the answer; there is no third send', async () => {
    h.invitePost.mockResolvedValueOnce(fail(409, 'invite_lookup_changed')).mockResolvedValueOnce(fail(409, 'invite_lookup_changed'));
    const res = await relookup();
    expect(res).toMatchObject({ success: false, errorCode: 'invite_lookup_changed' });
    expect(h.invitePost).toHaveBeenCalledTimes(2);
  });

  it('the same account and keys: invited, and this browser now knows those keys as theirs', async () => {
    await asked();
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res.success).toBe(true);
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 1, subjectUserId: RECIP, subjectSharingKeyHex: KEYS_B.sharingKeyHex });
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_B.sharingKeyHex);
  });

  it('the address now names ANOTHER account: "details changed", nothing sent, nobody pinned — never a first contact', async () => {
    await asked();
    directory(MEMBER, KEYS_C);
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res).toMatchObject({ success: false, detailsChanged: true });
    nothingSent();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_A.sharingKeyHex);
  });

  it('…another account presenting the very keys shown: "details changed", nothing sent, nobody pinned', async () => {
    await asked();
    directory(MEMBER, KEYS_B);
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res).toMatchObject({ success: false, detailsChanged: true });
    nothingSent();
    expect(h.pins.has(MEMBER)).toBe(false);
  });

  it('…other keys again: "details changed", nothing sent', async () => {
    await asked();
    directory(RECIP, KEYS_C);
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res).toMatchObject({ success: false, detailsChanged: true });
    nothingSent();
  });

  it('…no account: "details changed" — never an invitation by address', async () => {
    await asked();
    directory(null);
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res).toMatchObject({ success: false, detailsChanged: true });
    nothingSent();
  });

  it('…no answer (the server\'s lookup_unavailable, or offline): kept, carrying the confirmation; nothing pinned, approved or signed now', async () => {
    await asked();
    h.lookup.mode = 'unavailable';
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res).toMatchObject({ success: false, kept: true, waitsForCheck: true });
    nothingSent();
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_A.sharingKeyHex);
    const [c] = await kept();
    expect(c.inputs).toMatchObject({ email: EMAIL, waitsFor: 'check', confirmed: confirmedB });
    // The check answers: exactly that account with those keys goes out, and only now is it trusted here.
    h.lookup.mode = 'answer';
    later();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 1, subjectUserId: RECIP, subjectSharingKeyHex: KEYS_B.sharingKeyHex });
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_B.sharingKeyHex);
  });

  it('…a 429 (or a 408) is no answer the same way: kept, carrying the confirmation; nothing pinned, approved or signed', async () => {
    await asked();
    h.lookup.mode = 'rateLimited';
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends', { confirmed: confirmedB });
    expect(res).toMatchObject({ success: false, kept: true, waitsForCheck: true });
    nothingSent();
    expect(h.pins.get(RECIP)?.sharingPubkeyHex).toBe(KEYS_A.sharingKeyHex);
    expect((await kept())[0].inputs).toMatchObject({ email: EMAIL, waitsFor: 'check', confirmed: confirmedB });
  });

  it('the dialog passes what the person saw, and trusts nothing before the invitation checks it', () => {
    const src = readCode(resolve(__dirname, '../components/InviteModal.tsx'));
    expect(src).toContain('await handleInvite(c);');
    expect(src).toContain('{ confirmed: { userId: confirmed.userId, sharingKeyHex: confirmed.sharingKeyHex, signingKeyHex: confirmed.signingKeyHex } }');
    expect(src).not.toContain('circlesStore.confirmInvitee(');
    // Kept because the address couldn't be checked: that line, else the ordinary
    // waiting one.
    expect(src).toContain("t(result()?.waitsForCheck ? 'pending.waiting.inviteCheck' : 'pending.waiting.invite', { email: result()?.sentTo || '' })");
    expect(src).toContain('setResult({ success: true, sentTo: emailValue, kept: true, waitsForCheck: inviteResult.waitsForCheck });');
  });

  it('the dialog words the invite route\'s coded refusals itself (inviteRefusalText); any other keeps its text', () => {
    const src = readCode(resolve(__dirname, '../components/InviteModal.tsx'));
    expect(src).toContain(
      "inviteRefusalText(t, inviteResult.errorCode, { email: emailValue, circle: props.circleName || t('circles.thisCircle') }) ??\n          (inviteResult.error || t('circles.inviteFailed')),",
    );
  });
});

describe('an address that can\'t be checked waits', () => {
  it('a 503 on the dialog\'s Invite: kept with its own line, nothing signed or sent; when the check answers, sent once, to the account with its keys', async () => {
    h.lookup.mode = 'unavailable';
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(res).toMatchObject({ success: false, kept: true, waitsForCheck: true });
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'invite', state: 'waiting', inputs: { email: EMAIL, waitsFor: 'check', decidedAtVersion: 3 } });
    expect(waitingLine(c).key).toBe('pending.waiting.inviteCheck');
    // Still no answer: it waits (the queue's backoff), and signs nothing.
    later();
    await run();
    expect((await kept())[0].state).toBe('waiting');
    expect(h.signed).toEqual([]);
    h.lookup.mode = 'answer';
    later();
    await run();
    later();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 1, subjectUserId: RECIP, subjectSharingKeyHex: KEYS_A.sharingKeyHex, subjectSigningKeyHex: KEYS_A.signingKeyHex });
    expect(await kept()).toEqual([]);
  });

  it('offline: kept the same way', async () => {
    h.lookup.mode = 'offline';
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(res).toMatchObject({ kept: true, waitsForCheck: true });
    expect(h.invitePost).not.toHaveBeenCalled();
  });

  it('a 429 or a 408 on the lookup is no answer too: kept the same way, nothing signed or sent — never "no account"', async () => {
    for (const mode of ['rateLimited', 'timeout'] as const) {
      h.lookup.mode = mode;
      const res = await circlesStore.createInvite(CIRCLE, `${mode}@example.com`, 'Friends');
      expect(res).toMatchObject({ success: false, kept: true, waitsForCheck: true });
    }
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    expect((await kept()).map((c) => c.inputs.waitsFor)).toEqual(['check', 'check']);
  });

  it('a check that never answers: at its 7-day limit, the "too long" line — never by address, never unsigned', async () => {
    h.lookup.mode = 'unavailable';
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    for (let day = 0; day < 8; day++) {
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      await run();
    }
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.tooOld']);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
  });

  it('a real "no account": today\'s address invitation at once — and a kept one whose check answers "no account" goes by address then', async () => {
    directory(null);
    expect(await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).toMatchObject({ success: true });
    expect(statementOf(h.invitePost.mock.calls[0][0])).toMatchObject({ kind: 2 });
    const other = 'someone-else@example.com';
    h.lookup.mode = 'unavailable';
    expect(await circlesStore.createInvite(CIRCLE, other, 'Friends')).toMatchObject({ kept: true, waitsForCheck: true });
    h.lookup.mode = 'answer';
    later();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(2);
    expect(statementOf(h.invitePost.mock.calls[1][0])).toMatchObject({ kind: 2 });
  });

  it('another 4xx from the lookup is handled as before: never kept, never "couldn\'t check"', async () => {
    h.lookup.mode = 'refused';
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(res.kept).toBeUndefined();
    expect(res.waitsForCheck).toBeUndefined();
    expect(await kept()).toEqual([]);
  });

  it('Cancel works while it waits', async () => {
    h.lookup.mode = 'unavailable';
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    const [c] = await kept();
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelled');
    expect(await kept()).toEqual([]);
    h.lookup.mode = 'answer';
    later();
    await run();
    expect(h.invitePost).not.toHaveBeenCalled();
  });
});

describe('make a member an admin', () => {
  /** A member this browser confirms with KEYS_A (its own approval and pin). */
  const confirmedMember = async (keys = KEYS_A) => {
    updateCircleTrust(SELF, CIRCLE, (t) => recordApproval(t, MEMBER, { origin: 'own' }));
    h.pins.set(MEMBER, { sharingPubkeyHex: keys.sharingKeyHex, signingPubkeyHex: keys.signingKeyHex });
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', keys)];
    await circlesStore.fetchMembers(CIRCLE);
  };

  it('behind: kept for exactly the keys this browser confirmed them with; nothing signed, no role changed', async () => {
    await confirmedMember();
    behind();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    const res = await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    expect(res).toMatchObject({ success: true, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.rolePut).not.toHaveBeenCalled();
    expect(h.admissionPut).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'promote', inputs: { userId: MEMBER }, seen: { ...KEYS_A, receiveOnly: false } });
  });

  it('current: the admission for those keys is stored FIRST, then the role; once each', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    catchUp();
    const order: string[] = [];
    h.admissionPut.mockImplementation(async (body) => {
      order.push('admission');
      stores(body);
      return ok({});
    });
    h.rolePut.mockImplementation(async () => {
      order.push('role');
      return ok({});
    });
    await run();
    expect(order).toEqual(['admission', 'role']);
    const s = statementOf(h.admissionPut.mock.calls[0][0]);
    expect(s).toMatchObject({ kind: 3, atVersion: 4, subjectUserId: MEMBER, subjectSharingKeyHex: KEYS_A.sharingKeyHex });
    expect(await kept()).toEqual([]);
  });

  it('on a circle with records the promotion, once made, is kept for the chain owner\'s next record; while this browser can\'t keep it, it waits, nothing signed', async () => {
    h.records.kind = 'recorded';
    localStorage.removeItem(`pingolin.refresh_ledger.${SELF}`);
    expect(readLedger(SELF, CIRCLE)!.roles, 'nothing kept before').toBeUndefined();
    await confirmedMember();
    behind();
    expect(await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin')).toMatchObject({ success: true, kept: true });
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    const LEDGER = `pingolin.refresh_ledger.${SELF}`;
    localStorage.setItem(LEDGER, 'not json');
    await run();
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(h.rolePut).not.toHaveBeenCalled();
    expect(await kept(), 'it waits').toHaveLength(1);
    localStorage.removeItem(LEDGER);
    later();
    await run();
    expect(h.rolePut).toHaveBeenCalledTimes(1);
    expect(readLedger(SELF, CIRCLE)!.roles).toEqual({ [MEMBER]: 'admin' });
    expect(await kept()).toEqual([]);
  });

  it('…and a promotion cancelled after its role went out (the answer lost) is kept for the record too', async () => {
    h.records.kind = 'recorded';
    localStorage.removeItem(`pingolin.refresh_ledger.${SELF}`);
    expect(readLedger(SELF, CIRCLE)!.roles, 'nothing kept before').toBeUndefined();
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    h.rolePut.mockImplementationOnce(async () => {
      // The role changed on the server; its answer never came back.
      h.roster.value = [ME_ROW(), member(MEMBER, 'admin', KEYS_A)];
      return { success: false, error: 'Network error' };
    });
    await run();
    const [c] = await kept();
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelling');
    later();
    await run();
    await new Promise((r) => setTimeout(r, 20));
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.alreadyWentOut']);
    expect(h.rolePut, 'never sent again').toHaveBeenCalledTimes(1);
    expect(readLedger(SELF, CIRCLE)!.roles).toEqual({ [MEMBER]: 'admin' });
  });

  it('the live "Make admin" question on a circle with records: kept for the record once made; not while this browser can\'t keep it', async () => {
    h.records.kind = 'recorded';
    localStorage.removeItem(`pingolin.refresh_ledger.${SELF}`);
    expect(readLedger(SELF, CIRCLE)!.roles, 'nothing kept before').toBeUndefined();
    catchUp();
    h.server.version = 4;
    await confirmedMember();
    const q: MembershipQuestion = {
      kind: 'promote', circleId: CIRCLE, circleName: 'Friends', userId: MEMBER, name: 'Member', ...KEYS_A, receiveOnly: true, number: '12345 67890',
    };
    const LEDGER = `pingolin.refresh_ledger.${SELF}`;
    localStorage.setItem(LEDGER, 'not json');
    expect((await circlesStore.answerQuestion(q, true)).ok).toBe(false);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(h.rolePut).not.toHaveBeenCalled();
    localStorage.removeItem(LEDGER);
    expect(await circlesStore.answerQuestion(q, true)).toMatchObject({ ok: true });
    expect(h.rolePut).toHaveBeenCalledTimes(1);
    expect(readLedger(SELF, CIRCLE)!.roles).toEqual({ [MEMBER]: 'admin' });
  });

  it('the members menu while current: the admission first, and no promotion without it', async () => {
    await confirmedMember();
    h.admissionPut.mockResolvedValueOnce(fail(400, 'statement_invalid'));
    const res = await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    expect(res.success).toBe(false);
    expect(h.rolePut).not.toHaveBeenCalled();
  });

  it('the admission stored, the role\'s answer lost: the look finds the admission, only the role is sent again', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    h.rolePut.mockResolvedValueOnce(fail(503));
    await run();
    expect(h.signed).toHaveLength(1);
    later();
    await run();
    expect(h.signed).toHaveLength(1);
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(h.rolePut).toHaveBeenCalledTimes(2);
    expect(await kept()).toEqual([]);
  });

  it('a role refused after its admission was stored waits (a 403 alone proves nothing); no longer the owner by the whole roster: the "not an owner or admin" line — a stored admission is not a promotion', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    h.rolePut.mockResolvedValueOnce(fail(403));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    h.roster.value = [{ ...ME_ROW(), role: 'admin' }, member(MEMBER, 'member', KEYS_A)];
    later();
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.notOwnerOrAdmin']);
    expect(h.rolePut).toHaveBeenCalledTimes(1);
    // The held admission stays alive here.
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([]);
  });

  it('their keys changed: the reset question, nothing signed; "It\'s them" goes on with exactly those keys; a second change drops it', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B)];
    catchUp();
    await run();
    let [c] = await kept();
    expect(c).toMatchObject({ state: 'needsPerson', needs: 'question' });
    expect(circlesStore.keptQuestion(c)).toEqual({ userId: MEMBER, ...KEYS_B });
    expect(h.signed).toEqual([]);

    await circlesStore.answerKeptQuestion(c);
    // The live reset answer: this browser now knows these keys as theirs.
    expect(h.pins.get(MEMBER)?.sharingPubkeyHex).toBe(KEYS_B.sharingKeyHex);
    [c] = await kept();
    expect(c.seen).toMatchObject({ ...KEYS_B, asked: true });
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    await run();
    expect(statementOf(h.admissionPut.mock.calls[0][0])).toMatchObject({ subjectSharingKeyHex: KEYS_B.sharingKeyHex, subjectSigningKeyHex: KEYS_B.signingKeyHex });
    expect(h.rolePut).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
  });

  it('confirmed now with other keys (the live reset question answered meanwhile): asked for this change, never signed unseen', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    // This browser now knows them with KEYS_B (its own "It's them" to the reset question).
    h.pins.set(MEMBER, { sharingPubkeyHex: KEYS_B.sharingKeyHex, signingPubkeyHex: KEYS_B.signingKeyHex });
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B)];
    catchUp();
    await run();
    const [c] = await kept();
    expect(c).toMatchObject({ state: 'needsPerson', needs: 'question' });
    expect(circlesStore.keptQuestion(c)).toEqual({ userId: MEMBER, ...KEYS_B });
    expect(h.signed).toEqual([]);
    expect(h.rolePut).not.toHaveBeenCalled();
  });

  it('…changed again after that answer: dropped with the "keeps changing" line, not asked twice', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B)];
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_C)];
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.keepsChanging.promote']);
    expect(h.signed).toEqual([]);
  });

  it('the member left: the "no longer in the circle" line', async () => {
    await confirmedMember();
    behind();
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    h.roster.value = [ME_ROW()];
    catchUp();
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);
    expect(h.signed).toEqual([]);
  });
});

describe('"Let them in"', () => {
  const question = (keys = KEYS_A): MembershipQuestion => ({
    kind: 'let-in',
    reason: 'unconfirmed-inviter',
    circleId: CIRCLE,
    circleName: 'Friends',
    userId: MEMBER,
    name: 'Sam',
    ...keys,
    number: '12345 67890',
  });

  it('behind: the "yes" is kept for exactly the question\'s keys; nothing signed, approved or pinned', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    const res = await circlesStore.answerQuestion(question(), true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(h.pins.has(MEMBER)).toBe(false);
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'letIn', inputs: { userId: MEMBER }, seen: { ...KEYS_A } });
  });

  it('current: the admission for exactly those keys, and only now the approval', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    await run();
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(statementOf(h.admissionPut.mock.calls[0][0])).toMatchObject({ kind: 3, atVersion: 4, subjectUserId: MEMBER, subjectSharingKeyHex: KEYS_A.sharingKeyHex });
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeDefined();
    expect(await kept()).toEqual([]);
  });

  it('letting in someone this person removed before takes the removal back', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    noteRemoval(SELF, CIRCLE, MEMBER, 1000);
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    await circlesStore.answerQuestion(question(), true);
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(readLedger(SELF, CIRCLE)!.removals).toEqual([]);
  });

  it('let in by someone else meanwhile: the "already" line ("{name} was already let in."), nothing signed', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    // Another owner's device let them in: this browser confirms them now.
    updateCircleTrust(SELF, CIRCLE, (t) => recordApproval(t, MEMBER, { origin: 'own' }));
    await run();
    expect(await notices()).toEqual(['pending.alreadyLetIn']);
    expect(h.signed).toEqual([]);
  });

  it('keys changed since the question: asked once more, nothing signed; the answer continues; a second change drops it', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B)];
    catchUp();
    await run();
    const [c] = await kept();
    expect(c).toMatchObject({ state: 'needsPerson', needs: 'question' });
    expect(circlesStore.keptQuestion(c)).toEqual({ userId: MEMBER, ...KEYS_B });
    expect(h.signed).toEqual([]);
    await circlesStore.answerKeptQuestion(c);
    // The answer itself approves and pins nothing; the run does.
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_C)];
    await run();
    expect(await notices()).toEqual(['pending.keepsChanging.letIn']);
    expect(h.signed).toEqual([]);
  });

  it('…and a steady answer is signed for exactly the keys it was about', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B)];
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    await run();
    expect(statementOf(h.admissionPut.mock.calls[0][0])).toMatchObject({ subjectSharingKeyHex: KEYS_B.sharingKeyHex, subjectSigningKeyHex: KEYS_B.signingKeyHex });
  });

  it('no longer an owner or admin: the "not an owner or admin" line, nothing signed', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    h.roster.value = [{ ...ME_ROW(), role: 'member' }, member(MEMBER, 'member', KEYS_A)];
    catchUp();
    await run();
    expect(await notices()).toEqual(['pending.notOwnerOrAdmin']);
    expect(h.signed).toEqual([]);
  });

  /** A member who holds no key yet: owed one once this browser confirms them. */
  const KEYLESS = { encrypted_circle_key: undefined, ephemeral_public_key: undefined, key_version: undefined };

  // A live "Let them in" keeps the kept change's order: the choice only once
  // this browser's own admission is held, then delivery. A refusal leaves no
  // choice and no delivery and is told in the app's words; no answer leaves no
  // choice either, and the question stays.
  it('a live "Let them in" whose admission gets a 403: no choice, no pin, no delivery; told in the app\'s words, never the server\'s', async () => {
    const delivered = trackDeliveries();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    h.admissionPut.mockResolvedValue(fail(403));
    const res = await circlesStore.answerQuestion(question(), true);
    await flush();
    expect(res).toEqual({ ok: false, refused: 'notOwnerOrAdmin' });
    expect(h.signed).toHaveLength(1);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(delivered).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it('…any other refusal: "wasn\'t done", nothing chosen or delivered', async () => {
    const delivered = trackDeliveries();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    h.admissionPut.mockResolvedValue(fail(400, 'invite_invalid_statement'));
    const res = await circlesStore.answerQuestion(question(), true);
    await flush();
    expect(res).toEqual({ ok: false, refused: 'notDone' });
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(delivered).toEqual([]);
  });

  it('a live "Let them in" with no answer: no choice, no pin, no delivery; not ok, so nothing closes the question (the dialog says it couldn\'t reach the server)', async () => {
    const delivered = trackDeliveries();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    h.admissionPut.mockResolvedValue(fail(503));
    const res = await circlesStore.answerQuestion(question(), true);
    await flush();
    expect(res).toEqual({ ok: false });
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(delivered).toEqual([]);
  });

  it('the question dialog tells a refusal in the app\'s words, and nothing but a success closes it', () => {
    const modal = readCode(resolve(__dirname, '../components/MembershipQuestionModal.tsx'));
    expect(modal).toContain("? refusedLine(f().refused!)");
    expect(modal).toContain("t('pending.notOwnerOrAdmin', { what, circle: circle() })");
    expect(modal).toContain("t('pending.memberLeft', { what, name: q().name, circle: circle() })");
    expect(modal).toContain("t('pending.notDone', { what })");
    const store = readCode(resolve(__dirname, './circles.ts'));
    expect(store).not.toContain("res.error || 'Could not let them in'");
    expect(store).not.toContain("role.error || 'Could not change that role'");
  });
  /** Key deliveries (`PUT …/members/{id}/access`), as the server gets them. */
  const trackDeliveries = () => {
    const delivered: Array<{ url: string; body: Record<string, unknown> }> = [];
    const base = h.apiPut.getMockImplementation()!;
    h.apiPut.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (/\/members\/[^/]+\/access$/.test(url)) {
        delivered.push({ url, body });
        return ok({});
      }
      return base(url, body);
    });
    return delivered;
  };
  /** Let a fire-and-forget delivery pass finish. */
  const flush = () => new Promise((r) => setTimeout(r, 20));
  /**
   * The stop: "Let them in" kept while behind, run once current; the server
   * stores the admission and its answer is lost (as when the tab closed before
   * it came back). Then the roster lists that admission on the member.
   */
  const stoppedAfterTheStore = async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    let body: Record<string, unknown> | null = null;
    h.admissionPut.mockImplementation(async (b) => {
      stores(b);
      body = b;
      return fail(503);
    });
    await run();
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    const vouch = { statement: body!.statement, signature: body!.statement_signature };
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, { ...KEYLESS, vouches: [vouch] })];
    return { vouch, id: statementOf(body).statementId.toLowerCase() };
  };

  it('stopped between the store and the choice: the look finds it held; the run records the choice and pins, never "already let in", signs nothing again, and delivers', async () => {
    const delivered = trackDeliveries();
    const { id } = await stoppedAfterTheStore();
    later();
    await run();
    await flush();
    expect(await notices()).toEqual([]);
    expect(h.signed).toHaveLength(1);
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(h.pins.get(MEMBER)).toEqual({ sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    expect(await kept()).toEqual([]);
    // The held admission stays alive here.
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds ?? []).not.toContain(id);
    expect(delivered.map((d) => d.url)).toEqual([`/api/v1/circles/${CIRCLE}/members/${MEMBER}/access`]);
  });

  it('…and after a rotation past that admission, with the invitation expired, this browser still hands them the key: its choice', async () => {
    const { vouch } = await stoppedAfterTheStore();
    const invitation = signInvitationToAccount({
      circleId: CIRCLE,
      signerUserId: SELF,
      atVersion: 3,
      subjectUserId: MEMBER,
      subjectSharingKeyHex: KEYS_A.sharingKeyHex,
      subjectSigningKeyHex: KEYS_A.signingKeyHex,
    });
    later();
    await run();
    await flush();
    // Nobody delivered at v4; the circle rotates to v5 and the invitation expires.
    h.server.version = 5;
    h.held.version = 5;
    vi.setSystemTime(Date.now() + 9 * 24 * 60 * 60 * 1000);
    // A second member in the same state, admitted by this account at v4 too,
    // but never chosen here: after the rotation nobody delivers to them.
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const admitted = signAdmission({
      circleId: CIRCLE,
      signerUserId: SELF,
      atVersion: 4,
      subjectUserId: OTHER,
      subjectSharingKeyHex: KEYS_B.sharingKeyHex,
      subjectSigningKeyHex: KEYS_B.signingKeyHex,
    });
    const otherAdmission = { statement: admitted.statementHex, signature: admitted.signatureHex };
    h.roster.value = [
      ME_ROW(),
      member(MEMBER, 'member', KEYS_A, { ...KEYLESS, vouches: [vouch], invitation: { statement: invitation.statementHex, signature: invitation.signatureHex } }),
      member(OTHER, 'member', KEYS_B, { ...KEYLESS, vouches: [otherAdmission] }),
    ];
    const delivered = trackDeliveries();
    expect(await circlesStore.deliverNow(CIRCLE)).toBe(1);
    expect(delivered.map((d) => d.url)).toEqual([`/api/v1/circles/${CIRCLE}/members/${MEMBER}/access`]);
    expect(delivered[0].body).toMatchObject({ key_version: 5 });
    // The other one was confirmed and owed all along: only the choice was missing.
    updateCircleTrust(SELF, CIRCLE, (t) => recordApproval(t, OTHER, { origin: 'own' }));
    await circlesStore.deliverNow(CIRCLE);
    expect(delivered.map((d) => d.url)).toContain(`/api/v1/circles/${CIRCLE}/members/${OTHER}/access`);
  });

  it('…their keys changed after it was stored: the choice is recorded for the keys it names (what the person said yes to); nothing signed again, and no question from this change', async () => {
    const { vouch } = await stoppedAfterTheStore();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B, { ...KEYLESS, vouches: [vouch] })];
    later();
    await run();
    expect(h.signed).toHaveLength(1);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(h.pins.get(MEMBER)).toEqual({ sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    expect(await notices()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it('…no longer an owner or admin: it still runs — the choice, then the delivery; that role gates signing only', async () => {
    const delivered = trackDeliveries();
    const { vouch } = await stoppedAfterTheStore();
    h.roster.value = [{ ...ME_ROW(), role: 'member' }, member(MEMBER, 'member', KEYS_A, { ...KEYLESS, vouches: [vouch] })];
    later();
    await run();
    await flush();
    expect(h.signed).toHaveLength(1);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(await notices()).toEqual([]);
    expect(delivered.map((d) => d.url)).toEqual([`/api/v1/circles/${CIRCLE}/members/${MEMBER}/access`]);
  });

  it('…a choice that does not hold (a full quota) is not the end: the change waits and runs again, and ends once it reads back', async () => {
    await stoppedAfterTheStore();
    later();
    // The write that records the choice fails.
    quota.next = 1;
    quota.when = (v) => v.includes(MEMBER) && v.includes('"origin":"own"');
    await run();
    const [c] = await kept();
    expect(c.state).toBe('waiting');
    expect(h.signed).toHaveLength(1);
    later();
    await run();
    expect(await kept()).toEqual([]);
    expect(h.signed).toHaveLength(1);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(await notices()).toEqual([]);
  });

  it('a fresh admission whose choice doesn\'t hold (a full quota) isn\'t done either: it waits; its look finds the admission, and the choice is recorded then', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    let body: Record<string, unknown> | null = null;
    h.admissionPut.mockImplementation(async (b) => {
      stores(b);
      body = b;
      return ok({});
    });
    quota.next = 1;
    quota.when = (v) => v.includes(MEMBER) && v.includes('"origin":"own"');
    await run();
    expect((await kept())[0].state).toBe('waiting');
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, { ...KEYLESS, vouches: [{ statement: body!.statement, signature: body!.statement_signature }] })];
    later();
    await run();
    expect(await kept()).toEqual([]);
    expect(h.signed).toHaveLength(1);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(await notices()).toEqual([]);
  });

  /**
   * The order of a waiting "Let them in", the same on all three clients: the
   * admission, then the choice, then delivery. One that ends with its
   * admission not held leaves no choice behind, or this browser's own choice
   * would hand them the key after all.
   */
  const sentButNotStored = async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    // The admission goes out, and the server never stores it.
    h.admissionPut.mockResolvedValue(fail(503));
    await run();
    const [c] = await kept();
    expect(c.state).toBe('waiting');
    expect(h.signed).toHaveLength(1);
    return c;
  };

  it('…a Cancel whose settle finds NO admission held: no choice, and nobody is handed the key', async () => {
    const delivered = trackDeliveries();
    const c = await sentButNotStored();
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelling');
    later();
    await run();
    await flush();
    expect(await kept()).toEqual([]);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(delivered).toEqual([]);
  });

  it('…too old with NO admission held: the "too long" line, no choice, and nobody is handed the key', async () => {
    const delivered = trackDeliveries();
    await sentButNotStored();
    for (let day = 0; day < 8; day++) {
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      await run();
    }
    await flush();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.tooOld']);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(delivered).toEqual([]);
  });

  it('…a Cancel whose settle finds its admission held records the choice and keeps the "had already gone out" line', async () => {
    await stoppedAfterTheStore();
    const [c] = await kept();
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelling');
    later();
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.alreadyWentOut']);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(h.signed).toHaveLength(1);
  });

  // An end that finds its own admission held records the choice only while the
  // circle's complete roster lists the member: not listed, none; no complete
  // roster yet, it waits.
  it('…a Cancel whose settle finds its admission held, the member no longer listed: it ends with no choice, and nobody is handed the key', async () => {
    const delivered = trackDeliveries();
    await stoppedAfterTheStore();
    h.roster.value = [ME_ROW()];
    const [c] = await kept();
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelling');
    later();
    await run();
    await flush();
    expect(await kept()).toEqual([]);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    expect(h.pins.has(MEMBER)).toBe(false);
    expect(delivered).toEqual([]);
    expect(h.signed).toHaveLength(1);
  });

  it('…a Cancel whose settle finds its admission held, no complete roster: it waits with no choice; once the roster lists them, the choice and the "had already gone out" line', async () => {
    await stoppedAfterTheStore();
    const base = h.apiGet.getMockImplementation()!;
    let rosterDown = true;
    h.apiGet.mockImplementation(async (url: string) =>
      rosterDown && url.startsWith(`/api/v1/circles/${CIRCLE}/members`) ? fail(503) : base(url));
    const [c] = await kept();
    expect(await pendingChangesStore.cancel(c.id)).toBe('cancelling');
    later();
    await run();
    await flush();
    expect((await kept()).map((k) => k.id)).toEqual([c.id]);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toBeUndefined();
    rosterDown = false;
    later();
    await run();
    await flush();
    expect(await kept()).toEqual([]);
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(await notices()).toEqual(['pending.alreadyWentOut']);
    expect(h.signed).toHaveLength(1);
  });

  it('…stored late, after they changed and the person answered again: the admission for the keys of the last answer, and the late one dies here', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, KEYLESS)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    // Its first admission gets no answer and (for now) isn't stored.
    let late: Record<string, unknown> | null = null;
    h.admissionPut.mockImplementationOnce(async (b) => {
      late = b;
      return fail(503);
    });
    await run();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B, KEYLESS)];
    later();
    await run();
    const [c] = await kept();
    expect(c).toMatchObject({ state: 'needsPerson', needs: 'question' });
    await circlesStore.answerKeptQuestion(c);
    // Now the first one turns out stored after all.
    stores(late!);
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B, { ...KEYLESS, vouches: [{ statement: late!.statement, signature: late!.statement_signature }] })];
    h.admissionPut.mockImplementation(async (b) => {
      stores(b);
      return ok({});
    });
    later();
    await run();
    expect(h.signed).toHaveLength(2);
    expect(statementOf(h.admissionPut.mock.calls.at(-1)![0])).toMatchObject({ kind: 3, subjectSharingKeyHex: KEYS_B.sharingKeyHex, subjectSigningKeyHex: KEYS_B.signingKeyHex });
    expect(readCircleTrust(SELF, CIRCLE).approvals[MEMBER]).toMatchObject({ origin: 'own' });
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([statementOf(late).statementId.toLowerCase()]);
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('a let-in\'s admission lost twice, then stored: one id alive (the stored one), the spare dead', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(question(), true);
    catchUp();
    h.admissionPut.mockResolvedValueOnce(fail(503)).mockImplementationOnce(async (body) => {
      stores(body);
      return ok({});
    });
    await run();
    later();
    await run();
    const ids = h.admissionPut.mock.calls.map(([body]) => statementOf(body).statementId.toLowerCase());
    expect(ids).toHaveLength(2);
    expect(readCircleTrust(SELF, CIRCLE).deadStatementIds).toEqual([ids[0]]);
    expect(await kept()).toEqual([]);
  });
});

describe('renew an invitation ("It\'s them" about an invitee)', () => {
  /** Our invitation to RECIP with KEYS_A, recorded here, listed pending by the server. */
  const ourInvitation = () => {
    const original = signInvitationToAccount({
      circleId: CIRCLE, signerUserId: SELF, atVersion: 3, subjectUserId: RECIP,
      subjectSharingKeyHex: KEYS_A.sharingKeyHex, subjectSigningKeyHex: KEYS_A.signingKeyHex,
    });
    updateCircleTrust(SELF, CIRCLE, (t) => recordInvitee(t, original.statement.statementId, RECIP, original.statement.expiresAt * 1000));
    h.invites.value = [{
      id: 'inv-1', invite_type: 'email', target_email: EMAIL, status: 'pending', created_day_bucket: 0, expires_day_bucket: 0,
      has_encrypted_key: true, statement: original.statementHex, statement_signature: original.signatureHex, renewal_requested: true,
    }];
    h.signed.length = 0;
    return original;
  };
  const question = (original: ReturnType<typeof ourInvitation>, keys = KEYS_B): MembershipQuestion => ({
    kind: 'renew',
    circleId: CIRCLE,
    circleName: 'Friends',
    userId: RECIP,
    name: EMAIL,
    email: EMAIL,
    ...keys,
    number: '12345 67890',
    renewInviteId: 'inv-1',
    renewStatementHex: original.statementHex,
    renewSignatureHex: original.signatureHex,
  });

  it('live, refused for good (invite_invalid_statement): the dialog\'s own line, never the server\'s words', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    h.renewPut.mockResolvedValueOnce(fail(400, 'invite_invalid_statement'));
    const res = await circlesStore.answerQuestion(question(original), true);
    expect(res).toEqual({ ok: false, refused: 'notDone' });
    expect(JSON.stringify(res)).not.toContain('server words');
  });

  it('live, no answer (a 503): "couldn\'t reach the server" in the dialog, no refusal claimed', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    h.renewPut.mockResolvedValueOnce(fail(503));
    expect(await circlesStore.answerQuestion(question(original), true)).toEqual({ ok: false });
  });

  it('behind: kept with the invitation and its statement id, for exactly the keys shown; nothing signed', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    const res = await circlesStore.answerQuestion(question(original), true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({
      kind: 'renew',
      inputs: { inviteId: 'inv-1', statementId: original.statement.statementId.toLowerCase(), userId: RECIP, email: EMAIL },
      seen: { ...KEYS_B },
      expiresAt: original.statement.expiresAt * 1000,
    });
  });

  it('current: the original fetched and checked NOW, renewed for the keys shown under the SAME id, once', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion(question(original), true);
    catchUp();
    await run();
    expect(h.renewPut).toHaveBeenCalledTimes(1);
    const s = statementOf(h.renewPut.mock.calls[0][0]);
    expect(s).toMatchObject({ statementId: original.statement.statementId, atVersion: 4, subjectSharingKeyHex: KEYS_B.sharingKeyHex });
    expect(await kept()).toEqual([]);
  });

  it('a lookup with no answer is not "the account changed": the kept renewal waits, nothing signed; once it answers, it renews', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion(question(original), true);
    catchUp();
    for (const mode of ['unavailable', 'offline'] as const) {
      h.lookup.mode = mode;
      await run();
      expect((await kept())[0].state).toBe('waiting');
      expect(await notices()).toEqual([]);
      expect(h.signed).toEqual([]);
      expect(h.renewPut).not.toHaveBeenCalled();
      later();
    }
    h.lookup.mode = 'answer';
    await run();
    expect(h.renewPut).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
  });

  it('…and the re-read after the server\'s invite_lookup_changed: no answer waits too, never dropped', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion(question(original), true);
    catchUp();
    h.renewPut.mockImplementationOnce(async () => {
      h.lookup.mode = 'unavailable';
      return fail(409, 'invite_lookup_changed');
    });
    await run();
    expect((await kept())[0].state).toBe('waiting');
    expect(await notices()).toEqual([]);
    h.lookup.mode = 'answer';
    later();
    await run();
    expect(h.renewPut).toHaveBeenCalledTimes(2);
    expect(await kept()).toEqual([]);
  });

  it('…and answered live with no answer: kept for exactly the keys shown, with the renewal line; the question closes; the check answering renews it', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    h.lookup.mode = 'unavailable';
    const res = await circlesStore.answerQuestion(question(original), true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'renew', inputs: { inviteId: 'inv-1', waitsFor: 'check', decidedAtVersion: 3 }, seen: { ...KEYS_B } });
    expect(waitingLine(c).key).toBe('pending.waiting.renewCheck');
    h.lookup.mode = 'answer';
    later();
    await run();
    expect(h.renewPut).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
  });

  it('…a 429 is no answer: kept for the keys shown, nothing signed', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    h.lookup.mode = 'rateLimited';
    const res = await circlesStore.answerQuestion(question(original), true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
    expect((await kept())[0]).toMatchObject({ kind: 'renew', inputs: { waitsFor: 'check' } });
  });

  it('…another 4xx from the lookup is not "couldn\'t check": nothing is kept', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    h.lookup.mode = 'refused';
    const res = await circlesStore.answerQuestion(question(original), true);
    expect(res).toMatchObject({ ok: false });
    expect(await kept()).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
  });

  it('the invitation was withdrawn meanwhile: the "withdrawn or ran out" line, nothing signed', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion(question(original), true);
    h.invites.value = [];
    catchUp();
    await run();
    expect(await notices()).toEqual(['pending.invitationEnded']);
    expect(h.signed).toEqual([]);
  });

  it('the directory moved again: asked once more; the answer renews for exactly those keys; a third set drops it', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion(question(original), true);
    directory(RECIP, KEYS_C);
    catchUp();
    await run();
    const [c] = await kept();
    expect(c).toMatchObject({ state: 'needsPerson', needs: 'question' });
    expect(circlesStore.keptQuestion(c)).toEqual({ userId: RECIP, ...KEYS_C });
    expect(h.signed).toEqual([]);
    await circlesStore.answerKeptQuestion(c);
    directory(RECIP, { sharingKeyHex: 'c4'.repeat(32), signingKeyHex: 'd4'.repeat(32) });
    await run();
    expect(await notices()).toEqual(['pending.keepsChanging.renew']);
    expect(h.signed).toEqual([]);
  });

  it('…a steady answer renews for exactly the keys it was about', async () => {
    const original = ourInvitation();
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion(question(original), true);
    directory(RECIP, KEYS_C);
    catchUp();
    await run();
    await circlesStore.answerKeptQuestion((await kept())[0]);
    await run();
    expect(statementOf(h.renewPut.mock.calls[0][0])).toMatchObject({ subjectSharingKeyHex: KEYS_C.sharingKeyHex, subjectSigningKeyHex: KEYS_C.signingKeyHex });
  });
});

describe('a waiting change that signs for someone the chain removed after the person decided ends with the "no longer in the circle" line', () => {
  /** A member this browser confirms with KEYS_A (its own approval and pin). */
  const confirmedMember = async () => {
    updateCircleTrust(SELF, CIRCLE, (t) => recordApproval(t, MEMBER, { origin: 'own' }));
    h.pins.set(MEMBER, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    await circlesStore.fetchMembers(CIRCLE);
  };
  const letIn = (): MembershipQuestion => ({
    kind: 'let-in', reason: 'unconfirmed-inviter', circleId: CIRCLE, circleName: 'Friends',
    userId: MEMBER, name: 'Sam', ...KEYS_A, number: '12345 67890',
  });

  it('a let-in: kept at v3 (the version decided at); the chain names them removed at v4: the "no longer in the circle" line, nothing signed', async () => {
    h.records.kind = 'recorded';
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(letIn(), true);
    expect((await kept())[0].inputs).toMatchObject({ userId: MEMBER, decidedAtVersion: 3 });
    catchUp();
    h.records.removed.set(MEMBER, 4);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
  });

  it('a let-in: a removal the person had seen (at or below the version decided at) doesn\'t stop it; a load that can\'t tell yet waits', async () => {
    h.records.kind = 'recorded';
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(letIn(), true);
    catchUp();
    h.records.removed.set(MEMBER, null);
    await run();
    expect(h.signed).toEqual([]);
    expect((await kept())[0].state).toBe('waiting');
    h.records.removed.set(MEMBER, 3);
    later();
    await run();
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(await notices()).toEqual([]);
  });

  it('a promotion: kept at v3; removed at v4: the "no longer in the circle" line, no admission, no role', async () => {
    h.records.kind = 'recorded';
    await confirmedMember();
    behind();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    expect((await kept())[0].inputs).toMatchObject({ userId: MEMBER, decidedAtVersion: 3 });
    catchUp();
    h.records.removed.set(MEMBER, 4);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(h.rolePut).not.toHaveBeenCalled();
  });

  it('an invitation kept at v3 for an address whose account the chain removed at v4: the "no longer in the circle" line, nothing signed or sent', async () => {
    h.records.kind = 'recorded';
    directory(RECIP);
    behind();
    const res = await circlesStore.createInvite(CIRCLE, EMAIL);
    expect(res).toMatchObject({ kept: true });
    expect((await kept())[0].inputs).toMatchObject({ email: EMAIL, decidedAtVersion: 3 });
    catchUp();
    h.records.removed.set(RECIP, 4);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
  });

  it('an invitation on a circle without records: the address isn\'t looked up for this, and it goes as before', async () => {
    directory(RECIP);
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL);
    catchUp();
    h.records.removed.set(RECIP, 4);
    const lookups = () => h.apiGet.mock.calls.filter(([url]) => String(url).startsWith('/api/v1/users/public-key')).length;
    const before = lookups();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    expect(await notices()).toEqual([]);
    expect(lookups() - before, 'the run\'s own lookup only').toBe(1);
  });

  it('a renewal kept at v3 for an invitee the chain removed at v4: the "no longer in the circle" line, nothing signed', async () => {
    h.records.kind = 'recorded';
    const original = signInvitationToAccount({
      circleId: CIRCLE, signerUserId: SELF, atVersion: 3, subjectUserId: RECIP,
      subjectSharingKeyHex: KEYS_A.sharingKeyHex, subjectSigningKeyHex: KEYS_A.signingKeyHex,
    });
    updateCircleTrust(SELF, CIRCLE, (t) => recordInvitee(t, original.statement.statementId, RECIP, original.statement.expiresAt * 1000));
    h.invites.value = [{
      id: 'inv-1', invite_type: 'email', target_email: EMAIL, status: 'pending', created_day_bucket: 0, expires_day_bucket: 0,
      has_encrypted_key: true, statement: original.statementHex, statement_signature: original.signatureHex, renewal_requested: true,
    }];
    h.signed.length = 0;
    directory(RECIP, KEYS_B);
    behind();
    await circlesStore.answerQuestion({
      kind: 'renew', circleId: CIRCLE, circleName: 'Friends', userId: RECIP, name: EMAIL, email: EMAIL, ...KEYS_B,
      number: '12345 67890', renewInviteId: 'inv-1', renewStatementHex: original.statementHex, renewSignatureHex: original.signatureHex,
    }, true);
    expect((await kept())[0].inputs).toMatchObject({ userId: RECIP, decidedAtVersion: 3 });
    catchUp();
    h.records.removed.set(RECIP, 4);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
  });

  // ---- The removal is read right before the signature, after the version it
  // signs at: the re-check runs first, and an eject this load accepts while
  // the run reads the circle's version is signed over otherwise, at that
  // eject's own version. ----

  /**
   * The records import that accepts an eject of `userId` finishes while the
   * circle's version is read: by the run (after its re-check, the change marked
   * running), or `live`, by a live answer's first read. The circle then stands
   * at `server`, this browser holding `held`.
   */
  const ejectWhileTheVersionIsRead = (userId: string, o: { live?: boolean; removedAt?: number | null; server?: number; held?: number } = {}) => {
    const base = h.apiGet.getMockImplementation()!;
    const state = { landed: false };
    h.apiGet.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url === '/api/v1/circles' && !state.landed && (o.live || (await kept())[0]?.state === 'running')) {
        state.landed = true;
        const at = o.removedAt === undefined ? 5 : o.removedAt;
        h.records.removed.set(userId, at);
        h.server.version = o.server ?? at ?? 5;
        h.held.version = o.held ?? at ?? 5;
      }
      return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    });
    return state;
  };
  const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params);

  it('a let-in: kept at v3; the re-check sees nothing; the eject at v5 is accepted while the run reads the version: the "no longer in the circle" line, nothing signed', async () => {
    h.records.kind = 'recorded';
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(letIn(), true);
    catchUp();
    const eject = ejectWhileTheVersionIsRead(MEMBER);
    await run();
    expect(eject.landed).toBe(true);
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.memberLeft']);
    expect(await kept()).toEqual([]);
  });

  it('a let-in: …a load that can\'t tell by then signs nothing and waits', async () => {
    h.records.kind = 'recorded';
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(letIn(), true);
    catchUp();
    const eject = ejectWhileTheVersionIsRead(MEMBER, { removedAt: null, server: 4, held: 4 });
    await run();
    expect(eject.landed).toBe(true);
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect((await kept())[0].state).toBe('waiting');
    expect(await notices()).toEqual([]);
  });

  it('a promotion: the same window: no admission and no role', async () => {
    h.records.kind = 'recorded';
    await confirmedMember();
    behind();
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
    catchUp();
    const eject = ejectWhileTheVersionIsRead(MEMBER);
    await run();
    expect(eject.landed).toBe(true);
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(h.rolePut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.memberLeft']);
  });

  it('an invitation: the same window, the removal read after its lookup: the "no longer in the circle" line with the address as {name}, nothing signed or sent', async () => {
    h.records.kind = 'recorded';
    directory(RECIP);
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    const eject = ejectWhileTheVersionIsRead(RECIP);
    await run();
    expect(eject.landed).toBe(true);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    const [n] = await pendingChangesStore.__engine.notices(SELF);
    expect(renderLine(t, n.line)).toBe(`${EMAIL}'s invitation wasn't done: ${EMAIL} is no longer in Friends.`);
  });

  it('a renewal: the same window: the "no longer in the circle" line, nothing signed', async () => {
    h.records.kind = 'recorded';
    const q = renewQuestion();
    behind();
    await circlesStore.answerQuestion(q, true);
    catchUp();
    const eject = ejectWhileTheVersionIsRead(RECIP);
    await run();
    expect(eject.landed).toBe(true);
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.memberLeft']);
  });

  /**
   * The eject at v5 is accepted while the engine marks the change running:
   * after the re-check, before the run reads anything. This browser then
   * holds v5 itself: only the kept version (v3) says the eject came after the
   * decision.
   */
  const ejectWhileMarkedRunning = (userId: string) => {
    const update = storage.update.bind(storage);
    const state = { landed: false };
    storage.update = async (...args: Parameters<typeof storage.update>) => {
      const saved = await update(...args);
      if (!state.landed && saved?.state === 'running') {
        state.landed = true;
        h.records.removed.set(userId, 5);
        h.server.version = 5;
        h.held.version = 5;
      }
      return saved;
    };
    return state;
  };

  it('an eject accepted between the re-check and the run is judged against the version KEPT with the change, not the one held then', async () => {
    h.records.kind = 'recorded';
    const tries: Array<[string, string, () => Promise<unknown>, () => unknown[]]> = [
      ['K3', MEMBER, async () => {
        h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
        await circlesStore.answerQuestion(letIn(), true);
      }, () => h.admissionPut.mock.calls],
      ['K2', MEMBER, async () => {
        await confirmedMember();
        behind();
        h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
        await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin');
      }, () => [...h.admissionPut.mock.calls, ...h.rolePut.mock.calls]],
      ['K1', RECIP, async () => {
        directory(RECIP);
        await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
      }, () => h.invitePost.mock.calls],
      ['K4', RECIP, async () => {
        await circlesStore.answerQuestion(renewQuestion(), true);
      }, () => h.renewPut.mock.calls],
    ];
    for (const [kind, who, keep, sent] of tries) {
      storage = new MemoryPendingStorage();
      pendingChangesStore.__setStorageForTests(storage, plainSealer);
      h.records.removed = new Map();
      forgetDeliveryApprovals(SELF, CIRCLE);
      h.roster.value = [ME_ROW()];
      behind();
      await keep();
      expect((await kept())[0]?.inputs, kind).toMatchObject({ decidedAtVersion: 3 });
      catchUp();
      h.signed.length = 0;
      const eject = ejectWhileMarkedRunning(who);
      await run();
      expect(eject.landed, kind).toBe(true);
      expect(h.signed, kind).toEqual([]);
      expect(sent(), kind).toEqual([]);
      expect(await notices(), kind).toEqual(['pending.memberLeft']);
    }
  });

  it('a live "Let them in", current when tapped: the eject accepted while it reads the version: refused as no longer in, nothing signed or kept', async () => {
    h.records.kind = 'recorded';
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    const eject = ejectWhileTheVersionIsRead(MEMBER, { live: true, removedAt: 4 });
    const res = await circlesStore.answerQuestion(letIn(), true);
    expect(eject.landed).toBe(true);
    expect(res).toMatchObject({ ok: false, refused: 'memberLeft' });
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
  });

  it('a live answer kept after the catch-up keeps the version of the TAP: an eject accepted during the wait still ends it with the "no longer in the circle" line', async () => {
    h.records.kind = 'recorded';
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    h.server.version = 5;
    // Tapped at v3; v4 (the eject) is accepted while the version is read, v5 not yet here.
    const eject = ejectWhileTheVersionIsRead(MEMBER, { live: true, removedAt: 4, server: 5, held: 4 });
    const res = await circlesStore.answerQuestion(letIn(), true);
    expect(eject.landed).toBe(true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect((await kept())[0].inputs).toMatchObject({ userId: MEMBER, decidedAtVersion: 3 });
    h.held.version = 5;
    await run();
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.memberLeft']);
  });

  it('…the same for an invitation kept after the catch-up: the version of the tap', async () => {
    h.records.kind = 'recorded';
    directory(RECIP);
    h.server.version = 5;
    ejectWhileTheVersionIsRead(RECIP, { live: true, removedAt: 4, server: 5, held: 4 });
    expect(await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).toMatchObject({ kept: true });
    expect((await kept())[0].inputs).toMatchObject({ email: EMAIL, decidedAtVersion: 3 });
    h.held.version = 5;
    await run();
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.memberLeft']);
  });

  it('…and for a renewal kept after the catch-up', async () => {
    h.records.kind = 'recorded';
    const q = renewQuestion();
    h.server.version = 5;
    ejectWhileTheVersionIsRead(RECIP, { live: true, removedAt: 4, server: 5, held: 4 });
    expect(await circlesStore.answerQuestion(q, true)).toMatchObject({ kept: true });
    expect((await kept())[0].inputs).toMatchObject({ userId: RECIP, decidedAtVersion: 3 });
    h.held.version = 5;
    await run();
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.memberLeft']);
  });

  it('a live invitation, current when tapped: the eject accepted while it reads the version: not sent, told with the "no longer in the circle" line', async () => {
    h.records.kind = 'recorded';
    directory(RECIP);
    const eject = ejectWhileTheVersionIsRead(RECIP, { live: true, removedAt: 4 });
    const res = await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(eject.landed).toBe(true);
    expect(res).toMatchObject({ success: false, error: `${EMAIL}'s invitation wasn't done: ${EMAIL} is no longer in Friends.` });
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
  });

  it('a live renewal, current when tapped: the eject accepted while it reads the version: nothing left to renew, nothing signed', async () => {
    h.records.kind = 'recorded';
    const q = renewQuestion();
    const eject = ejectWhileTheVersionIsRead(RECIP, { live: true, removedAt: 4 });
    const res = await circlesStore.answerQuestion(q, true);
    expect(eject.landed).toBe(true);
    expect(res).toEqual({ ok: true });
    expect(h.signed).toEqual([]);
    expect(h.renewPut).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
  });

  it('no records engine (nobody signed in): a kept "Let them in" waits; nothing signed (fail closed)', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(letIn(), true);
    catchUp();
    h.records.kind = 'none';
    await run();
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect((await kept())[0].state).toBe('waiting');
  });

  it('no records engine (nobody signed in): a kept invitation waits; nothing is looked up, signed or sent (fail closed)', async () => {
    directory(RECIP);
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    h.records.kind = 'none';
    const lookups = () => h.apiGet.mock.calls.filter(([url]) => String(url).startsWith('/api/v1/users/public-key')).length;
    const before = lookups();
    await run();
    expect(lookups()).toBe(before);
    expect(h.signed).toEqual([]);
    expect(h.invitePost).not.toHaveBeenCalled();
    expect((await kept())[0].state).toBe('waiting');
  });
});

describe('the invitation\'s key is a delivery', () => {
  const bodyOf = (m: typeof h.invitePost) => m.mock.calls[m.mock.calls.length - 1]?.[0] as Record<string, unknown> | undefined;
  const carriesNoKey = (body: Record<string, unknown> | undefined) => {
    expect(body).toBeDefined();
    expect(body!.encrypted_circle_key).toBeUndefined();
    expect(body!.ephemeral_public_key).toBeUndefined();
    expect(body!.wrap_signature).toBeUndefined();
  };

  it('a circle with records, this account an owner or admin in the chain: the invitation carries the key', async () => {
    h.records.kind = 'recorded';
    for (const role of ['owner', 'admin'] as const) {
      h.wraps.length = 0;
      h.records.roles.set(SELF, role);
      expect((await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).success, role).toBe(true);
      expect(bodyOf(h.invitePost)?.encrypted_circle_key, role).toEqual({ nonce: 'wn', ciphertext: 'wc' });
      expect(h.wraps, role).toEqual([KEYS_A.sharingKeyHex]);
    }
  });

  it('a server-only admin (owner on the server, a member or nobody in the chain): the invitation goes, signed, without a key; the invitee waits', async () => {
    h.records.kind = 'recorded';
    for (const role of ['member', undefined] as const) {
      h.wraps.length = 0;
      h.records.roles.set(SELF, role);
      expect((await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).success, String(role)).toBe(true);
      expect(statementOf(bodyOf(h.invitePost)), String(role)).toMatchObject({ kind: 1, subjectUserId: RECIP, atVersion: 3 });
      carriesNoKey(bodyOf(h.invitePost));
      expect(h.wraps, String(role)).toEqual([]);
    }
  });

  it('…the same for an invitation kept while behind and sent by the runner', async () => {
    h.records.kind = 'recorded';
    h.records.roles.set(SELF, 'member');
    behind();
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    catchUp();
    await run();
    expect(h.invitePost).toHaveBeenCalledTimes(1);
    carriesNoKey(bodyOf(h.invitePost));
    expect(h.wraps).toEqual([]);
  });

  it('the version it signs at is no longer the one in use here when it would wrap (it moved during the lookup): no key', async () => {
    h.records.kind = 'recorded';
    const base = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url.startsWith('/api/v1/users/public-key')) h.held.version = 4;
      return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    });
    expect((await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).success).toBe(true);
    expect(statementOf(bodyOf(h.invitePost))).toMatchObject({ atVersion: 3 });
    carriesNoKey(bodyOf(h.invitePost));
  });

  it('…on a circle without records too: the key in use moved during the lookup, so none goes (not v4 labelled v3)', async () => {
    const base = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url.startsWith('/api/v1/users/public-key')) h.held.version = 4;
      return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    });
    expect((await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).success).toBe(true);
    expect(statementOf(bodyOf(h.invitePost))).toMatchObject({ atVersion: 3 });
    carriesNoKey(bodyOf(h.invitePost));
    expect(h.wraps).toEqual([]);
  });

  it('a circle without records: the key goes as before, whatever any chain would say', async () => {
    h.records.roles.set(SELF, 'member');
    await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
    expect(bodyOf(h.invitePost)?.encrypted_circle_key).toEqual({ nonce: 'wn', ciphertext: 'wc' });
  });

  it('a renewal: an owner in the chain renews with the key for the new keys; a server-only admin without one', async () => {
    h.records.kind = 'recorded';
    await circlesStore.answerQuestion(renewQuestion(), true);
    expect(h.renewPut).toHaveBeenCalledTimes(1);
    expect(bodyOf(h.renewPut)?.encrypted_circle_key).toEqual({ nonce: 'wn', ciphertext: 'wc' });
    expect(h.wraps).toEqual([KEYS_B.sharingKeyHex]);

    h.wraps.length = 0;
    h.records.roles.set(SELF, 'member');
    await circlesStore.answerQuestion(renewQuestion(), true);
    expect(h.renewPut).toHaveBeenCalledTimes(2);
    expect(parseStatementHex(String(bodyOf(h.renewPut)!.statement))).toMatchObject({ subjectUserId: RECIP, subjectSharingKeyHex: KEYS_B.sharingKeyHex });
    carriesNoKey(bodyOf(h.renewPut));
    expect(h.wraps).toEqual([]);
  });

  it('…and a renewal kept while behind, renewed by the runner: no key from a server-only admin', async () => {
    h.records.kind = 'recorded';
    h.records.roles.set(SELF, undefined);
    const q = renewQuestion();
    behind();
    await circlesStore.answerQuestion(q, true);
    catchUp();
    await run();
    expect(h.renewPut).toHaveBeenCalledTimes(1);
    carriesNoKey(bodyOf(h.renewPut));
    expect(h.wraps).toEqual([]);
  });
});

describe('trust records that can\'t be read or kept here: a choice isn\'t made, it says so; kept changes wait', () => {
  const KEY = `pingolin.circle_delivery_approvals.${SELF}`;
  const letIn = (): MembershipQuestion => ({
    kind: 'let-in', reason: 'unconfirmed-inviter', circleId: CIRCLE, circleName: 'Friends',
    userId: MEMBER, name: 'Sam', ...KEYS_A, number: '12345 67890',
  });
  const SYNC_ERROR = 'Sync error. Please sign in again.';

  it('text that can\'t be read: a live "Let them in", an invitation and a renewal each say so, sign nothing and keep nothing; the text stays', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    const q = renewQuestion();
    localStorage.setItem(KEY, '{"c1c1c1c1');
    expect(await circlesStore.answerQuestion(letIn(), true)).toEqual({ ok: false, error: SYNC_ERROR });
    expect(await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends')).toEqual({ success: false, error: SYNC_ERROR });
    expect(await circlesStore.answerQuestion(q, true)).toEqual({ ok: false, error: SYNC_ERROR });
    expect(await circlesStore.updateMemberRole(CIRCLE, MEMBER, 'admin')).toEqual({ success: false, error: SYNC_ERROR });
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect(h.rolePut).not.toHaveBeenCalled();
    expect(h.invitePost).not.toHaveBeenCalled();
    expect(h.renewPut).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
    expect(localStorage.getItem(KEY)).toBe('{"c1c1c1c1');
    localStorage.removeItem(KEY);
  });

  it('a kept "Let them in" waits while the circle\'s record holds a malformed entry: nothing signed, nothing dropped; it runs once the record reads in full', async () => {
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A)];
    behind();
    await circlesStore.answerQuestion(letIn(), true);
    catchUp();
    const blob = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    const good = blob[CIRCLE] ?? { v: 2 };
    blob[CIRCLE] = { ...good, deadStatementIds: [42] };
    localStorage.setItem(KEY, JSON.stringify(blob));
    await run();
    expect(h.signed).toEqual([]);
    expect((await kept())[0].state).toBe('waiting');
    expect(await notices()).toEqual([]);
    blob[CIRCLE] = good;
    localStorage.setItem(KEY, JSON.stringify(blob));
    later();
    await run();
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
  });
});

describe('a kept yes about a late joiner, or the admission of a member\'s changed keys, re-checks as the live question would', () => {
  const CURRENT = 'bb'.repeat(32);
  const PREV = 'ee'.repeat(32);
  const INVITE_ID = '0b0b0b0b-1111-4111-8111-111111111111';
  /** This account's invitation of MEMBER (KEYS_A), signed with `signerKey`: a signature here is its key twice. */
  const invitationBy = (signerKey: string) => {
    const issuedAt = Math.floor(Date.now() / 1000) - 60;
    const bytes = encodeStatement({
      kind: 1, circleId: CIRCLE, statementId: INVITE_ID, signerUserId: SELF, issuedAt, expiresAt: issuedAt + INVITATION_LIFETIME_SECS, atVersion: 1,
      subjectUserId: MEMBER, subjectSharingKeyHex: KEYS_A.sharingKeyHex, subjectSigningKeyHex: KEYS_A.signingKeyHex,
    });
    return { statement: Buffer.from(bytes).toString('hex'), signature: signerKey + signerKey };
  };
  /** MEMBER joined on our invitation from before our reset; we reset and restored; the chain doesn't count them. */
  const lateJoiner = () => {
    h.records.kind = 'recorded';
    h.verifyWith.fn = (sig, pub) => sig === pub + pub;
    h.previousSigning.keys = [PREV];
    h.records.eligibility = new Map([[MEMBER, { eligible: false }]]);
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_A, { invitation: invitationBy(PREV) })];
  };
  const ownPreReset = (): MembershipQuestion => ({
    kind: 'let-in', reason: 'own-pre-reset', circleId: CIRCLE, circleName: 'Friends', userId: MEMBER, name: 'Sam', ...KEYS_A, number: '12345 67890',
  });

  it('behind, the yes is kept with its reason and nothing is signed; caught up, still stuck → it runs: one admission of exactly those keys', async () => {
    lateJoiner();
    behind();
    const res = await circlesStore.answerQuestion(ownPreReset(), true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
    expect((await kept())[0]).toMatchObject({ kind: 'letIn', inputs: { userId: MEMBER, reason: 'own-pre-reset' }, seen: { ...KEYS_A } });
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    await run();
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(statementOf(h.admissionPut.mock.calls[0][0])).toMatchObject({ kind: 3, atVersion: 4, signerUserId: SELF, subjectUserId: MEMBER, subjectSharingKeyHex: KEYS_A.sharingKeyHex });
    expect(await kept()).toEqual([]);
  });

  it('let in by another device meanwhile (they are eligible) → "already let in", nothing signed; removed meanwhile → dropped, nothing signed', async () => {
    lateJoiner();
    behind();
    await circlesStore.answerQuestion(ownPreReset(), true);
    catchUp();
    h.records.eligibility = new Map([[MEMBER, { eligible: true }]]);
    await run();
    expect(await notices()).toEqual(['pending.alreadyLetIn']);
    expect(h.signed).toEqual([]);

    lateJoiner();
    behind();
    await circlesStore.answerQuestion(ownPreReset(), true);
    catchUp();
    h.records.eligibility = new Map([[MEMBER, { eligible: false, removedByOwnerOrAdmin: true }]]);
    await run();
    expect((await notices()).at(-1)).toBe('pending.notDone');
    expect(h.signed).toEqual([]);
  });

  /** MEMBER reset: listed with KEYS_B, pinned here with KEYS_A; the chain doesn't count them. */
  const resetMember = () => {
    h.records.kind = 'recorded';
    h.records.eligibility = new Map([[MEMBER, { eligible: false }]]);
    h.records.roles.set(MEMBER, undefined);
    h.pins.set(MEMBER, { sharingPubkeyHex: KEYS_A.sharingKeyHex, signingPubkeyHex: KEYS_A.signingKeyHex });
    h.roster.value = [ME_ROW(), member(MEMBER, 'member', KEYS_B)];
  };
  const itsThem = (): MembershipQuestion => ({
    kind: 'reset', circleId: CIRCLE, circleName: 'Friends', userId: MEMBER, name: 'Sam', ...KEYS_B, number: '12345 67890',
  });

  it('behind, "It\'s them" re-pins and keeps the admission with its reason, nothing signed; caught up, still stuck → one admission of the NEW keys', async () => {
    resetMember();
    behind();
    const res = await circlesStore.answerQuestion(itsThem(), true);
    expect(res).toMatchObject({ ok: true, kept: true });
    expect(h.pins.get(MEMBER)).toEqual({ sharingPubkeyHex: KEYS_B.sharingKeyHex, signingPubkeyHex: KEYS_B.signingKeyHex });
    expect(h.signed).toEqual([]);
    expect((await kept())[0]).toMatchObject({ kind: 'letIn', inputs: { userId: MEMBER, reason: 'reset-admit' }, seen: { ...KEYS_B } });
    catchUp();
    h.admissionPut.mockImplementation(async (body) => {
      stores(body);
      return ok({});
    });
    await run();
    expect(h.admissionPut).toHaveBeenCalledTimes(1);
    expect(statementOf(h.admissionPut.mock.calls[0][0])).toMatchObject({ kind: 3, subjectUserId: MEMBER, subjectSharingKeyHex: KEYS_B.sharingKeyHex, subjectSigningKeyHex: KEYS_B.signingKeyHex });
  });

  it('the chain counts them by the run (the yes itself makes them eligible) → dropped, nothing signed', async () => {
    resetMember();
    behind();
    await circlesStore.answerQuestion(itsThem(), true);
    catchUp();
    h.records.roles.set(MEMBER, 'member');
    await run();
    expect((await notices()).at(-1)).toBe('pending.notDone');
    expect(h.signed).toEqual([]);
    expect(h.admissionPut).not.toHaveBeenCalled();
  });
});

describe('a run never touches the circles store\'s error: one from before stays', () => {
  // A background run (the runner's) must not clear a failure the person is reading in an open
  // dialog, nor put the server's words there. Kept while behind; then the store's error from before
  // (a failed list read, the person's own); then its run meets a lost answer or a refusal. The
  // store must hold exactly what it held.
  const failCirclesOnce = () => {
    const base = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url === '/api/v1/circles') {
        h.apiGet.mockImplementation(base);
        return { success: false, error: 'the list failed before', status: 500 };
      }
      return base(url, ...rest);
    });
  };

  for (const [what, answer] of [['a lost answer', fail(503)], ['a refusal', fail(422)]] as const) {
    it(`createInvite, ${what}: the store's error as it was`, async () => {
      behind();
      await circlesStore.createInvite(CIRCLE, EMAIL, 'Friends');
      expect(await kept()).toHaveLength(1);
      failCirclesOnce();
      await circlesStore.fetchCircles();
      const before = circlesStore.error();
      expect(before).toContain('the list failed before');
      catchUp();
      h.invitePost.mockResolvedValueOnce(answer);
      await run();
      expect(h.invitePost).toHaveBeenCalledTimes(1);
      expect(circlesStore.error()).toBe(before);
    });
  }
});
