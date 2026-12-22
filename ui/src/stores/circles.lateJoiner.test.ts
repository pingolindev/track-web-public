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
 * A member the chain can't count, confirmed here only by this account's own
 * statement from before its password reset, gets the existing "Let {name} into
 * {circle}?"; its yes signs their admission with the key in use. And "It's
 * them" about a key-changed member the chain doesn't count also admits the
 * keys shown, in the stuck state only. The real store, with crypto, the API
 * and the records engine scripted. A signature here is the signing key's hex
 * twice, so which key made one can be told: this account's current key, or a
 * restored one.
 */

const h = vi.hoisted(() => ({
  SELF: '11111111-1111-4111-8111-111111111111',
  B: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  M: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  CIRCLE: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  CURRENT: '12'.repeat(32),
  PREV: '34'.repeat(32),
  apiGet: vi.fn(),
  apiPut: vi.fn(),
  myRole: { role: 'owner' as 'owner' | 'admin' | 'member' },
  held: { active: 3 },
  /** The restored identity's signing key (empty: no restore). */
  previous: { keys: [] as string[] },
  /** This browser's pins, by user id. */
  pins: new Map<string, { sharingPubkeyHex: string; signingPubkeyHex: string }>(),
  /** The roster's rows other than this account's. */
  rows: [] as Array<Record<string, unknown>>,
  engine: {
    imported: true,
    forked: false,
    /** Whether the records let each member be included and be handed the key: eligible, or the flags it sets. */
    e: new Map<string, Record<string, boolean>>(),
    /** The chain's role per member (undefined: not counted). */
    roles: new Map<string, 'owner' | 'admin' | 'member'>(),
  },
}));

vi.mock('../lib/refreshRecords', () => {
  const records = {
    sealingDecision: () => ({ kind: 'recorded', version: h.held.active }),
    sealingVersion: () => h.held.active,
    removedAbove: () => false,
    fromBelowAllowed: () => false,
    chainRole: (_c: string, uid: string) => h.engine.roles.get(uid.toLowerCase()),
    circleHasRefreshRecords: () => true,
    importedHere: () => h.engine.imported,
    refreshEligibility: (_c: string, listed: Array<{ userId: string }>) => ({
      ok: true,
      ...(h.engine.forked ? { forked: true } : {}),
      members: listed.map((m) => {
        const e = h.engine.forked ? {} : h.engine.e.get(m.userId.toLowerCase()) ?? { eligible: true };
        return {
          userId: m.userId,
          eligible: !!e.eligible,
          invitationExpired: !!e.invitationExpired,
          invitationSignerNotChainAdmin: !!e.invitationSignerNotChainAdmin,
          removedByOwnerOrAdmin: !!e.removedByOwnerOrAdmin,
          emailInvitationWithoutSignedId: !!e.emailInvitationWithoutSignedId,
        };
      }),
    }),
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
  getSigningPublicKeyHex: () => h.CURRENT,
  // The pins this browser holds; "It's them" re-pins.
  getPinnedKeys: (_c: string, uid: string) => h.pins.get(uid.toLowerCase()) ?? null,
  getPinnedKeysOrIdentity: (_c: string, uid: string) => h.pins.get(uid.toLowerCase()) ?? null,
  checkMemberKeys: (_c: string, uid: string, s: string, g: string) => {
    const p = h.pins.get(uid.toLowerCase());
    if (!p) return { state: 'NewPinning' };
    return p.sharingPubkeyHex === s && p.signingPubkeyHex === g ? { state: 'Matched', previousPinnedAt: 1 } : { state: 'Changed' };
  },
  pinMemberKeys: (_c: string, uid: string, s: string, g: string) => {
    h.pins.set(uid.toLowerCase(), { sharingPubkeyHex: s, signingPubkeyHex: g });
    return { state: 'Matched' };
  },
  approveMemberKeyChange: (_c: string, uid: string, s: string, g: string) => {
    h.pins.set(uid.toLowerCase(), { sharingPubkeyHex: s, signingPubkeyHex: g });
  },
  getIdentityPin: () => null,
  getPreviousSharingPublicKeysHex: () => [],
  getPreviousSigningPublicKeysHex: () => h.previous.keys,
  // A signature is its key twice: this account signs with its current key only.
  signMembershipStatement: () => h.CURRENT + h.CURRENT,
  verifyMembershipStatementSignature: (_bytes: Uint8Array, sig: string, pub: string) => sig === pub + pub,
  membershipStatementMldsaHalfStands: () => true,
  retainMemberPins: () => 0,
  forgetCircle: () => {},
  getActiveKeyVersion: () => h.held.active,
  activeKeyCameViaPreviousIdentity: () => false,
  noteCircleKeyVersion: () => {},
  hasAuthoritativeSigningKey: () => true,
  initCrypto: async () => {},
  hasUserKeys: () => true,
  DOMAIN_ROTATION_MEMBER_WRAP: 'pingolin.sig.v1.rotation_member_wrap',
  DOMAIN_CIRCLE_MEMBER_WRAP: 'pingolin.sig.v1.circle_member_wrap',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: vi.fn(),
  apiPut: h.apiPut,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e instanceof Error ? e.message : e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: (r: { status?: number }) => (r?.status ?? 0) >= 500,
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => ({ id: h.SELF, email: 'me@example.com' }),
    keysLoaded: () => true,
    upgradeSigningKey: vi.fn(async () => false),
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
import { forgetDeliveryApprovals, readCircleTrust, recordApproval, updateCircleTrust } from '../lib/deliveryApprovals';
import { encodeStatement, INVITATION_LIFETIME_SECS, parseStatementHex, type MembershipStatement } from '../lib/membershipStatement';

const { SELF, B, M, CIRCLE, CURRENT, PREV } = h;
const B_KEYS = { sharing: 'b1'.repeat(32), signing: 'b2'.repeat(32) };
const M_OLD = { sharing: 'd1'.repeat(32), signing: 'd2'.repeat(32) };
const M_NEW = { sharing: 'd3'.repeat(32), signing: 'd4'.repeat(32) };

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
/** This account's invitation of `subject` with `keys`, signed with `signerKey` (the current key, or the previous key before the reset). */
function invitation(subject: string, keys: { sharing: string; signing: string }, signerKey: string, id: string) {
  const s: MembershipStatement = {
    kind: 1,
    circleId: CIRCLE,
    statementId: id,
    signerUserId: SELF,
    issuedAt: Math.floor(Date.now() / 1000) - 60,
    expiresAt: Math.floor(Date.now() / 1000) - 60 + INVITATION_LIFETIME_SECS,
    atVersion: 1,
    subjectUserId: subject,
    subjectSharingKeyHex: keys.sharing,
    subjectSigningKeyHex: keys.signing,
  };
  return { statement: toHex(encodeStatement(s)), signature: signerKey + signerKey };
}
const row = (id: string, keys: { sharing: string; signing: string }, inv?: ReturnType<typeof invitation>) => ({
  user_id: id,
  role: 'member',
  display_name: `n-${id.slice(0, 4)}`,
  sharing_public_key: keys.sharing,
  signing_public_key: keys.signing,
  key_version: h.held.active,
  ...(inv ? { invitation: inv } : {}),
});

/** The server: the circle at the version held, this account as `myRole`, and `h.rows`. */
function server() {
  h.apiGet.mockImplementation((url: string) => {
    if (url.includes('/members')) {
      return Promise.resolve({
        success: true,
        data: {
          items: [
            { user_id: SELF, role: h.myRole.role, display_name: 'me', sharing_public_key: '11'.repeat(32), signing_public_key: CURRENT, key_version: h.held.active },
            ...h.rows,
          ],
          has_more: false,
        },
      });
    }
    if (url.endsWith('/api/v1/circles')) return Promise.resolve({ success: true, data: { items: [{ id: CIRCLE, key_version: h.held.active, member_count: 1 + h.rows.length }] } });
    return Promise.resolve({ success: true, data: [] });
  });
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const pass = async () => {
  server();
  await circlesStore.confirmCircleRoster(CIRCLE);
  await flush();
};
const questionsAbout = (uid: string) => circlesStore.questions().filter((q) => q.circleId === CIRCLE && q.userId === uid);
const statementPuts = (uid: string) => h.apiPut.mock.calls.filter((c) => String(c[0]) === `/api/v1/circles/${CIRCLE}/members/${uid}/statement`);
const accessPuts = () => h.apiPut.mock.calls.filter((c) => String(c[0]).endsWith('/access'));
const putStatement = (call: unknown[]) => {
  const body = call[1] as { statement: string; statement_signature: string };
  return { st: parseStatementHex(body.statement)!, sig: body.statement_signature };
};

const B_INVITE = '0b0b0b0b-1111-4111-8111-111111111111';
const M_INVITE = '0e0e0e0e-1111-4111-8111-111111111111';

beforeEach(async () => {
  // What an earlier test left asked: put off ("Not now"), its trace forgotten below.
  for (const q of circlesStore.questions()) await circlesStore.answerQuestion(q, false);
  vi.clearAllMocks();
  h.apiPut.mockResolvedValue({ success: true, data: {} });
  h.myRole.role = 'owner';
  h.held.active = 3;
  h.previous.keys = [];
  h.pins.clear();
  h.rows = [];
  h.engine.imported = true;
  h.engine.forked = false;
  h.engine.e = new Map([[SELF, { eligible: true }]]);
  h.engine.roles = new Map([[SELF, 'owner']]);
  forgetDeliveryApprovals(SELF, CIRCLE);
});

describe('"Let {name} into {circle}?" about a late joiner after this account\'s reset and restore', () => {
  /** B joined after the last key change on our pre-reset invitation; we reset and restored (the old signing key is back). */
  const lateJoiner = () => {
    h.previous.keys = [PREV];
    h.rows = [row(B, B_KEYS, invitation(B, B_KEYS, PREV, B_INVITE))];
    h.engine.e.set(B, { eligible: false });
  };

  it('the pass asks it once, as the existing let-in with reason own-pre-reset, and sends nothing (no admission, no key) without the yes', async () => {
    lateJoiner();
    await pass();
    const qs = questionsAbout(B);
    expect(qs).toHaveLength(1);
    expect(qs[0]).toMatchObject({ kind: 'let-in', reason: 'own-pre-reset', sharingKeyHex: B_KEYS.sharing, signingKeyHex: B_KEYS.signing });
    expect(statementPuts(B)).toHaveLength(0);
    expect(accessPuts()).toHaveLength(0);
  });

  it('asked for a member the chain counts only as pending, too (not eligible with these keys)', async () => {
    lateJoiner();
    h.engine.roles.set(B, 'member');
    await pass();
    expect(questionsAbout(B).map((q) => q.reason)).toEqual(['own-pre-reset']);
  });

  it('the yes signs ONE admission of exactly the keys shown, at the version current now, with the CURRENT key (never the restored one); the approval names it', async () => {
    lateJoiner();
    await pass();
    const [q] = questionsAbout(B);
    expect((await circlesStore.answerQuestion(q, true)).ok).toBe(true);
    await flush();
    expect(statementPuts(B)).toHaveLength(1);
    const { st, sig } = putStatement(statementPuts(B)[0]);
    expect(st).toMatchObject({ kind: 3, signerUserId: SELF, subjectUserId: B, subjectSharingKeyHex: B_KEYS.sharing, subjectSigningKeyHex: B_KEYS.signing, atVersion: 3 });
    expect(sig, 'made with the key in use').toBe(CURRENT + CURRENT);
    expect(sig, 'never the restored one').not.toBe(PREV + PREV);
    expect(readCircleTrust(SELF, CIRCLE).approvals[B]).toMatchObject({ origin: 'own', statementIds: [st.statementId] });
  });

  it('the keys listed for them changed before the yes: nothing is signed, the question goes', async () => {
    lateJoiner();
    await pass();
    const [q] = questionsAbout(B);
    h.rows = [row(B, { sharing: 'b5'.repeat(32), signing: 'b6'.repeat(32) }, invitation(B, B_KEYS, PREV, B_INVITE))];
    const answer = await circlesStore.answerQuestion(q, true);
    await flush();
    expect(answer.ok).toBe(false);
    expect(statementPuts(B)).toHaveLength(0);
    expect(questionsAbout(B).filter((x) => x.reason === 'own-pre-reset')).toHaveLength(0);
  });

  it('an admission from another device (they are eligible at the next pass) drops the queued question', async () => {
    lateJoiner();
    await pass();
    expect(questionsAbout(B)).toHaveLength(1);
    h.engine.e.set(B, { eligible: true });
    await pass();
    expect(questionsAbout(B)).toHaveLength(0);
  });

  it('not asked while eligibility isn\'t known: not imported in this load, or the chain forked', async () => {
    lateJoiner();
    h.engine.imported = false;
    await pass();
    expect(questionsAbout(B)).toHaveLength(0);
    h.engine.imported = true;
    h.engine.forked = true;
    await pass();
    expect(questionsAbout(B)).toHaveLength(0);
  });

  it('not asked on a plain member\'s browser, nor when the chain doesn\'t count this account owner or admin', async () => {
    lateJoiner();
    h.myRole.role = 'member';
    await pass();
    expect(questionsAbout(B)).toHaveLength(0);
    h.myRole.role = 'owner';
    h.engine.roles.set(SELF, 'member');
    await pass();
    expect(questionsAbout(B)).toHaveLength(0);
  });

  it('no restore (the old signing key not back): B isn\'t confirmed here at all, and nothing about our statement is asked', async () => {
    h.rows = [row(B, B_KEYS, invitation(B, B_KEYS, PREV, B_INVITE))];
    h.engine.e.set(B, { eligible: false });
    await pass();
    expect(questionsAbout(B).filter((q) => q.reason === 'own-pre-reset')).toHaveLength(0);
  });
});

describe('"It\'s them" about a key-changed member the chain doesn\'t count also admits the keys shown', () => {
  /** M joined on our invitation of its old keys; it reset (new keys listed); we pinned the old ones. */
  const resetMember = () => {
    h.rows = [row(M, M_NEW, invitation(M, M_OLD, CURRENT, M_INVITE))];
    h.pins.set(M, { sharingPubkeyHex: M_OLD.sharing, signingPubkeyHex: M_OLD.signing });
    h.engine.e.set(M, { eligible: false });
  };
  const resetQuestion = async () => {
    await pass();
    const q = questionsAbout(M).find((x) => x.kind === 'reset');
    expect(q, 'the reset question').toBeDefined();
    return q!;
  };

  it('on an owner\'s browser, M not counted, the yes signs one admission of exactly the shown (new) keys, with the CURRENT key, at the version now', async () => {
    resetMember();
    const q = await resetQuestion();
    expect((await circlesStore.answerQuestion(q, true)).ok).toBe(true);
    await flush();
    expect(statementPuts(M)).toHaveLength(1);
    const { st, sig } = putStatement(statementPuts(M)[0]);
    expect(st).toMatchObject({ kind: 3, signerUserId: SELF, subjectUserId: M, subjectSharingKeyHex: M_NEW.sharing, subjectSigningKeyHex: M_NEW.signing, atVersion: 3 });
    expect(sig).toBe(CURRENT + CURRENT);
  });

  it('"Not now" admits nothing', async () => {
    resetMember();
    const q = await resetQuestion();
    await circlesStore.answerQuestion(q, false);
    await flush();
    expect(statementPuts(M)).toHaveLength(0);
  });

  it('M counted by the chain: the yes re-pins and signs nothing (the yes itself makes M eligible for the key)', async () => {
    resetMember();
    h.engine.roles.set(M, 'member');
    const q = await resetQuestion();
    expect((await circlesStore.answerQuestion(q, true)).ok).toBe(true);
    await flush();
    expect(statementPuts(M)).toHaveLength(0);
    expect(h.pins.get(M)).toEqual({ sharingPubkeyHex: M_NEW.sharing, signingPubkeyHex: M_NEW.signing });
  });

  it('on a plain member\'s browser the yes signs nothing', async () => {
    resetMember();
    h.myRole.role = 'member';
    const q = await resetQuestion();
    expect((await circlesStore.answerQuestion(q, true)).ok).toBe(true);
    await flush();
    expect(statementPuts(M)).toHaveLength(0);
  });

  it('M\'s keys changed again before the yes: nothing is signed for the keys shown', async () => {
    resetMember();
    const q = await resetQuestion();
    h.rows = [row(M, { sharing: 'd5'.repeat(32), signing: 'd6'.repeat(32) }, invitation(M, M_OLD, CURRENT, M_INVITE))];
    await circlesStore.answerQuestion(q, true);
    await flush();
    expect(statementPuts(M)).toHaveLength(0);
  });

  it('M eligible with the shown keys → nothing; any of the three flags → nothing; removed → nothing; not known → nothing', async () => {
    const answers: Array<Record<string, boolean>> = [{ eligible: true }, { invitationExpired: true }, { invitationSignerNotChainAdmin: true }, { emailInvitationWithoutSignedId: true }, { removedByOwnerOrAdmin: true }];
    for (const e of answers) {
      vi.clearAllMocks();
      h.apiPut.mockResolvedValue({ success: true, data: {} });
      forgetDeliveryApprovals(SELF, CIRCLE);
      resetMember();
      h.engine.e.set(M, e);
      const q = await resetQuestion();
      await circlesStore.answerQuestion(q, true);
      await flush();
      expect(statementPuts(M), JSON.stringify(e)).toHaveLength(0);
    }
    vi.clearAllMocks();
    h.apiPut.mockResolvedValue({ success: true, data: {} });
    forgetDeliveryApprovals(SELF, CIRCLE);
    resetMember();
    const q = await resetQuestion();
    h.engine.forked = true;
    await circlesStore.answerQuestion(q, true);
    await flush();
    expect(statementPuts(M), 'forked: not known').toHaveLength(0);
  });

  it('a receive-only member\'s "It\'s them" admits nobody', async () => {
    h.rows = [row(M, M_NEW)];
    h.engine.e.set(M, { eligible: false });
    updateCircleTrust(SELF, CIRCLE, (t) => recordApproval(t, M, { origin: 'statement', receiveOnly: true, sharingKeyHex: M_OLD.sharing, signingKeyHex: M_OLD.signing }));
    const q = await resetQuestion();
    expect(q.receiveOnly).toBe(true);
    await circlesStore.answerQuestion(q, true);
    await flush();
    expect(statementPuts(M)).toHaveLength(0);
  });
});
