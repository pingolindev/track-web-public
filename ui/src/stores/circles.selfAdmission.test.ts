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
 * After this account's password reset its records name it with other keys, so
 * they don't count its own row and its builder refuses every key change. As an
 * owner or admin the page signs an admission of its current keys and stores
 * it, only when due, at most once per circle per key version; its own row
 * carries it only once a member read serves it. The real store, with crypto,
 * the API and the records engine scripted.
 */

const {
  apiGetMock, apiPutMock, engine, myRole, held, signing, viaPrevious,
  SELF_ID, BOB, CIRCLE_ID,
} = vi.hoisted(() => ({
  SELF_ID: '11111111-1111-4111-8111-111111111111',
  BOB: '22222222-2222-4222-8222-222222222222',
  CIRCLE_ID: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  myRole: { role: 'owner' as 'owner' | 'admin' | 'member' },
  held: { active: 4 as number | null },
  signing: { real: true },
  engine: { kind: 'recorded' as 'recorded' | 'legacy', eligible: new Set<string>(), unknown: false, imported: true, throws: false },
  /** lib/crypto's: the key in use came only through an identity from before a reset (a re-key is due). */
  viaPrevious: { on: false },
}));

vi.mock('../lib/refreshRecords', () => {
  const refreshEligibilityAnswer = (listed: Array<{ userId: string }>) => (engine.unknown
    ? { ok: false, reason: 'notImported' }
    : { ok: true, members: listed.map((m) => ({ userId: m.userId, eligible: engine.eligible.has(m.userId.toLowerCase()) })) });
  const records = {
    sealingDecision: () => (engine.kind === 'recorded' ? { kind: 'recorded', version: 4 } : { kind: 'legacy' }),
    sealingVersion: () => 4,
    removedAbove: () => false,
    fromBelowAllowed: () => false,
    chainRole: () => undefined,
    circleHasRefreshRecords: () => engine.kind === 'recorded',
    importedHere: () => engine.imported,
    refreshEligibility: (_c: string, listed: Array<{ userId: string }>, purpose?: string) => {
      // Self-admission asks who may be included; deliveries ask who may
      // be handed the key.
      if (engine.throws && purpose === 'include') throw new Error('the records aren\'t read yet');
      return refreshEligibilityAnswer(listed);
    },
    namedByTip: () => [],
    tipNames: () => [],
  };
  return {
    anyUndecided: () => false,
    importAfterRosterPass: () => {},
    importRefreshRecords: vi.fn(async () => null),
    noteCircleCreatedWithoutRecords: () => {},
    noteOwnLink: () => {},
    refreshRecords: () => records,
  };
});

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  getMyPublicKeyHex: () => '11'.repeat(32),
  getSigningPublicKeyHex: () => '12'.repeat(32),
  pinMemberKeys: () => ({ state: 'Matched' }),
  checkMemberKeys: () => ({ state: 'Matched', previousPinnedAt: 1 }),
  approveMemberKeyChange: () => {},
  getPinnedKeys: () => null,
  getPinnedKeysOrIdentity: () => null,
  getIdentityPin: () => null,
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => [],
  signMembershipStatement: () => 'ab'.repeat(64),
  verifyMembershipStatementSignature: () => false,
  membershipStatementMldsaHalfStands: () => true,
  retainMemberPins: () => 0,
  forgetCircle: () => {},
  getActiveKeyVersion: () => held.active,
  activeKeyCameViaPreviousIdentity: () => viaPrevious.on,
  noteCircleKeyVersion: () => {},
  hasAuthoritativeSigningKey: () => signing.real,
  initCrypto: async () => {},
  hasUserKeys: () => true,
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  apiPut: apiPutMock,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e instanceof Error ? e.message : e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: (r: { status?: number }) => (r?.status ?? 0) >= 500,
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => ({ id: SELF_ID, email: 'me@example.com' }),
    keysLoaded: () => true,
    currentSigningPublicKeyHex: vi.fn(async () => null),
    takeCurrentSigningKey: vi.fn(async () => false),
  },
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

import { circlesStore } from './circles';
import { recordApproval, updateCircleTrust, forgetDeliveryApprovals } from '../lib/deliveryApprovals';
import { parseStatementHex } from '../lib/membershipStatement';
import { statusOf } from '../lib/refreshRules';
import type { RefreshRecordsReport } from '../lib/refreshImport';

const keysOf = (id: string) => ({ sharing_public_key: id.slice(0, 2).repeat(32), signing_public_key: id.slice(2, 4).repeat(32) });

/** The server: the circle at `version`, its roster with this account as `myRole`. */
function server(version = 4) {
  apiGetMock.mockImplementation((url: string) => {
    if (url.includes('/members')) {
      return Promise.resolve({
        success: true,
        data: {
          items: [SELF_ID, BOB].map((id) => ({ user_id: id, role: id === SELF_ID ? myRole.role : 'member', display_name: `n-${id.slice(0, 4)}`, ...keysOf(id), key_version: version })),
          has_more: false,
        },
      });
    }
    if (url.endsWith('/api/v1/circles')) {
      return Promise.resolve({ success: true, data: { items: [{ id: CIRCLE_ID, key_version: version, member_count: 2 }] } });
    }
    return Promise.resolve({ success: true, data: [] });
  });
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const report: RefreshRecordsReport = { versions: [statusOf(4, 'accepted', 'none')], sealingVersion: 4, askForFreshCopy: false, forked: false, headConfirmedMembers: [] };
const uploads = () => apiPutMock.mock.calls.filter((c) => String(c[0]) === `/api/v1/circles/${CIRCLE_ID}/members/${SELF_ID}/statement`);
const memberReads = () => apiGetMock.mock.calls.filter((c) => String(c[0]).includes('/members')).length;

/** A roster pass at `version`, then a records import: what the store does after it. */
async function importAt(version = 4, forked = false) {
  server(version);
  await circlesStore.confirmCircleRoster(CIRCLE_ID);
  circlesStore.noteRecordsImported(new Map([[CIRCLE_ID, { ...report, forked }]]));
  await flush();
  await flush();
}

/** The clock the store reads (Date.now), moved on. */
let clock = 1_790_000_000_000;
const later = (ms: number) => { clock += ms; };

describe('the page\'s own admission of its current keys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    engine.kind = 'recorded';
    engine.eligible = new Set([BOB]);
    engine.unknown = false;
    engine.imported = true;
    engine.throws = false;
    viaPrevious.on = false;
    clock += 3_600_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    myRole.role = 'owner';
    held.active = 4;
    signing.real = true;
    localStorage.removeItem(`pingolin.self_admission_sent.${SELF_ID}`);
    forgetDeliveryApprovals(SELF_ID, CIRCLE_ID);
    updateCircleTrust(SELF_ID, CIRCLE_ID, (t) => recordApproval(t, BOB, { origin: 'pre-round-2' }));
    apiPutMock.mockResolvedValue({ success: true, data: {} });
  });

  it('due (the own row isn\'t eligible; the list says owner): one upload, an admission by this account of its CURRENT keys at the circle\'s version; then a member read', async () => {
    await importAt(4);
    expect(uploads()).toHaveLength(1);
    const body = uploads()[0][1] as { statement: string; statement_signature: string };
    const st = parseStatementHex(body.statement)!;
    expect(st).toMatchObject({ kind: 3, circleId: CIRCLE_ID, signerUserId: SELF_ID, subjectUserId: SELF_ID, atVersion: 4, subjectSharingKeyHex: '11'.repeat(32), subjectSigningKeyHex: '12'.repeat(32) });
    expect(body.statement_signature).toBe('ab'.repeat(64));
    expect(memberReads(), 'the roster read after the 200: the own row carries it only as served').toBe(2);
  });

  it('not due when the own row is eligible', async () => {
    engine.eligible.add(SELF_ID);
    await importAt(4);
    expect(uploads()).toHaveLength(0);
  });

  it('a 400 is tried again, at most once per 10 minutes; then a 200 is done, and a member read brings it', async () => {
    apiPutMock.mockResolvedValueOnce({ success: false, status: 400, errorCode: 'invalid_statement' });
    await importAt(4);
    expect(uploads()).toHaveLength(1);
    expect(memberReads(), 'no member read follows a refusal').toBe(1);
    later(9 * 60_000);
    await importAt(4);
    expect(uploads(), 'inside the 10 minutes: not again').toHaveLength(1);
    later(60_000);
    await importAt(4);
    expect(uploads(), '10 minutes on: tried again').toHaveLength(2);
    expect(memberReads(), 'the 200, then the member read').toBe(4);
    later(60 * 60_000);
    await importAt(4);
    expect(uploads(), 'done at v4').toHaveLength(2);
  });

  it('a 403 (not owner or admin on the server) is never tried again at that version and role; it is at a new version', async () => {
    apiPutMock.mockResolvedValueOnce({ success: false, status: 403, errorCode: 'forbidden' });
    await importAt(4);
    later(60 * 60_000);
    await importAt(4);
    expect(uploads()).toHaveLength(1);
    held.active = 5;
    await importAt(5);
    expect(uploads(), 'a new version').toHaveLength(2);
  });

  it('the gate is only eligibility, the role and the key in use: with the key in use reached only through the old identity, it is signed and uploaded', async () => {
    viaPrevious.on = true;
    await importAt(4);
    expect(uploads()).toHaveLength(1);
  });

  it('not before this page load\'s records import (a chain kept from before answers nothing yet); after it, one upload', async () => {
    engine.imported = false;
    await importAt(4);
    expect(uploads(), 'not imported in this load').toHaveLength(0);
    engine.imported = true;
    await importAt(4);
    expect(uploads()).toHaveLength(1);
  });

  it('a failing eligibility read is not known: nothing sent, no retry clock; once it reads, one upload at once', async () => {
    engine.throws = true;
    await importAt(4);
    expect(uploads(), 'nothing on an error').toHaveLength(0);
    engine.throws = false;
    await importAt(4);
    expect(uploads(), 'no back-off was started by the error').toHaveLength(1);
  });

  it('not known yet is never due: no eligibility to read (no import, no secret before a restore), or the chain forked', async () => {
    engine.unknown = true;
    await importAt(4);
    expect(uploads(), 'E not known').toHaveLength(0);
    engine.unknown = false;
    await importAt(4, true);
    expect(uploads(), 'forked').toHaveLength(0);
  });

  it('a plain member: never', async () => {
    myRole.role = 'member';
    await importAt(4);
    expect(uploads()).toHaveLength(0);
  });

  it('at most once per circle per key version; again at a new version', async () => {
    await importAt(4);
    await importAt(4);
    expect(uploads()).toHaveLength(1);
    held.active = 5;
    await importAt(5);
    expect(uploads()).toHaveLength(2);
    expect(parseStatementHex((uploads()[1][1] as { statement: string }).statement)!.atVersion).toBe(5);
  });

  it('never while behind (the server takes only the circle\'s version), nor with only the stand-in signing key, nor on a circle without records', async () => {
    held.active = 3;
    await importAt(4);
    expect(uploads(), 'behind').toHaveLength(0);
    held.active = 4;
    signing.real = false;
    await importAt(4);
    expect(uploads(), 'the stand-in key').toHaveLength(0);
    signing.real = true;
    engine.kind = 'legacy';
    await importAt(4);
    expect(uploads(), 'no records').toHaveLength(0);
  });
});
