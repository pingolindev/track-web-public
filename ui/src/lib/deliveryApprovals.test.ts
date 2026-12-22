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

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { initCrypto, clearAllKeys, loadPinnedKeysFromStorage, pinMemberKeys } from './crypto';
import {
  applyPinSeed,
  approvedInAnotherCircle,
  askedRecently,
  forgetDeliveryApprovals,
  forgetInvitee,
  readCircleTrust,
  recordApproval,
  recordAsked,
  recordCircleCreated,
  recordInvitee,
  resetUnreadableTrust,
  seedPreRound2Approvals,
  trustPersisted,
  trustStrict,
  updateCircleTrust,
  MAX_BACKFILL_IDS,
} from './deliveryApprovals';

/**
 * The approval set: approvals with their origin, tombstones, retired statement
 * ids, own invitations and backfill marks, kept per user like the pins. The
 * records an earlier version seeded read as pre-round-2 approvals; nothing is
 * seeded from a roster any more.
 */

const ME = '11111111-1111-1111-1111-111111111111';
const OTHER_USER = '44444444-4444-4444-4444-444444444444';
const BOB = '22222222-2222-2222-2222-222222222222';
const CAROL = '55555555-5555-5555-5555-555555555555';
const DAVE = '66666666-6666-6666-6666-666666666666';
const CIRCLE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function installStorage(opts: { refuseWrites?: boolean } = {}): Map<string, string> {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => {
      if (opts.refuseWrites) throw new Error('QuotaExceededError');
      backing.set(k, String(v));
    },
  };
  (globalThis as { sessionStorage?: Storage }).sessionStorage = {
    length: 0,
    clear: () => {},
    getItem: () => null,
    key: () => null,
    removeItem: () => {},
    setItem: () => {},
  };
  return backing;
}

describe('the approval set', () => {
  beforeAll(async () => {
    await initCrypto();
  });

  beforeEach(() => {
    installStorage();
  });

  it('reads an older record as pre-round-2 approvals (those seeds stay)', () => {
    const storage = installStorage();
    storage.set(`pingolin.circle_delivery_approvals.${ME}`, JSON.stringify({ [CIRCLE]: { seeded: true, approved: [ME, BOB.toUpperCase()] } }));
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.approvals[BOB]).toEqual({ origin: 'pre-round-2', at: 0 });
    expect(t.approvals[ME]?.origin).toBe('pre-round-2');
    // Written back in the new shape, still pre-round-2.
    updateCircleTrust(ME, CIRCLE, () => {});
    const stored = JSON.parse(storage.get(`pingolin.circle_delivery_approvals.${ME}`)!);
    expect(stored[CIRCLE].v).toBe(2);
    expect(readCircleTrust(ME, CIRCLE).approvals[BOB].origin).toBe('pre-round-2');
  });

  it('nothing is ever seeded: a circle created here approves nobody', () => {
    recordCircleCreated(ME, CIRCLE);
    expect(readCircleTrust(ME, CIRCLE).approvals).toEqual({});
  });

  it('a circle created here is remembered as such, across a reload; nothing else sets it', () => {
    const storage = installStorage();
    expect(readCircleTrust(ME, CIRCLE).createdHere).toBeUndefined();
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }, 1));
    expect(readCircleTrust(ME, CIRCLE).createdHere).toBeUndefined();

    recordCircleCreated(ME, CIRCLE);
    const stored = JSON.parse(storage.get(`pingolin.circle_delivery_approvals.${ME}`)!);
    expect(stored[CIRCLE].createdHere).toBe(true);
    expect(readCircleTrust(ME, CIRCLE).createdHere).toBe(true);

    // Only `true` counts, whatever else a stored blob says.
    stored[CIRCLE].createdHere = 'yes';
    storage.set(`pingolin.circle_delivery_approvals.${ME}`, JSON.stringify(stored));
    expect(readCircleTrust(ME, CIRCLE).createdHere).toBeUndefined();
  });

  it('origins: the stronger one stays; receive-only is lifted by a full approval, never the reverse', () => {
    updateCircleTrust(ME, CIRCLE, (t) => {
      recordApproval(t, BOB, { origin: 'own' }, 1);
      recordApproval(t, BOB, { origin: 'statement' }, 2); // weaker: kept own
      recordApproval(t, CAROL, { origin: 'statement', receiveOnly: true, sharingKeyHex: 'aa'.repeat(32), signingKeyHex: 'bb'.repeat(32) }, 3);
      recordApproval(t, DAVE, { origin: 'pre-round-2' }, 4);
      recordApproval(t, DAVE, { origin: 'statement', receiveOnly: true }, 5); // never a downgrade
    });
    let t = readCircleTrust(ME, CIRCLE);
    expect(t.approvals[BOB]).toEqual({ origin: 'own', at: 2 });
    expect(t.approvals[CAROL]).toEqual({ origin: 'statement', receiveOnly: true, sharingKeyHex: 'aa'.repeat(32), signingKeyHex: 'bb'.repeat(32), at: 3 });
    expect(t.approvals[DAVE]).toEqual({ origin: 'pre-round-2', at: 4 });

    // "It's them" for a receive-only member keeps them receive-only with the new keys…
    updateCircleTrust(ME, CIRCLE, (tr) => recordApproval(tr, CAROL, { origin: 'own', receiveOnly: true, sharingKeyHex: 'cc'.repeat(32), signingKeyHex: 'dd'.repeat(32) }, 6));
    t = readCircleTrust(ME, CIRCLE);
    expect(t.approvals[CAROL]).toMatchObject({ origin: 'own', receiveOnly: true, sharingKeyHex: 'cc'.repeat(32) });
    // …and a promotion's admission lifts it.
    updateCircleTrust(ME, CIRCLE, (tr) => recordApproval(tr, CAROL, { origin: 'statement' }, 7));
    expect(readCircleTrust(ME, CIRCLE).approvals[CAROL]).toEqual({ origin: 'statement', at: 7 });
  });

  it('tombstones, retired ids, invitees, the pending seed and backfill marks round-trip', () => {
    updateCircleTrust(ME, CIRCLE, (t) => {
      t.tombstones[BOB] = { statementIds: ['0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd'], version: 4, at: 9 };
      t.deadStatementIds.push('0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd');
      t.seenStatementIds[CAROL] = ['0b0b0b0b-aaaa-4bbb-8ccc-dddddddddddd'];
      recordInvitee(t, '0C0C0C0C-aaaa-4bbb-8ccc-dddddddddddd', DAVE.toUpperCase(), 5000);
      recordInvitee(t, '0d0d0d0d-aaaa-4bbb-8ccc-dddddddddddd', null, 6000);
      t.seedPending = [CAROL];
      t.backfilled.push(DAVE);
    });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.tombstones[BOB]).toEqual({ statementIds: ['0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd'], version: 4, at: 9 });
    expect(t.deadStatementIds).toEqual(['0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd']);
    expect(t.seenStatementIds[CAROL]).toEqual(['0b0b0b0b-aaaa-4bbb-8ccc-dddddddddddd']);
    expect(t.invitees).toEqual({
      '0c0c0c0c-aaaa-4bbb-8ccc-dddddddddddd': { userId: DAVE, expiresAt: 5000 },
      '0d0d0d0d-aaaa-4bbb-8ccc-dddddddddddd': { userId: null, expiresAt: 6000 },
    });
    expect(t.seedPending).toEqual([CAROL]);
    expect(t.backfilled).toEqual([DAVE]);
  });

  it('a withdrawn or refused invitation: its id is dead and its invitee record gone, nothing left behind', () => {
    updateCircleTrust(ME, CIRCLE, (t) => recordInvitee(t, '0c0c0c0c-aaaa-4bbb-8ccc-dddddddddddd', DAVE, 5000));
    updateCircleTrust(ME, CIRCLE, (t) => forgetInvitee(t, '0C0C0C0C-AAAA-4BBB-8CCC-DDDDDDDDDDDD'));
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.invitees).toEqual({});
    expect(t.deadStatementIds).toEqual(['0c0c0c0c-aaaa-4bbb-8ccc-dddddddddddd']);
    expect(t.tombstones).toEqual({});
    expect(t.approvals).toEqual({});
  });

  it('what an earlier build wrote is not read: a never-listed tombstone recorded no removal, and own invitation ids choose nobody', () => {
    const storage = installStorage();
    storage.set(`pingolin.circle_delivery_approvals.${ME}`, JSON.stringify({
      [CIRCLE]: {
        v: 2,
        tombstones: {
          [BOB]: { statementIds: ['0a0a0a0a-aaaa-4bbb-8ccc-dddddddddddd'], version: 4, at: 9 },
          [DAVE]: { statementIds: [], version: 2, at: 8, neverListed: true },
        },
        ownStatementIds: ['0c0c0c0c-aaaa-4bbb-8ccc-dddddddddddd'],
      },
    }));
    const t = readCircleTrust(ME, CIRCLE);
    expect(Object.keys(t.tombstones)).toEqual([BOB]);
    expect(t).not.toHaveProperty('ownStatementIds');
    expect(t.invitees).toEqual({});
  });

  it('a question is asked at most once per member per day', () => {
    const day = 24 * 60 * 60 * 1000;
    updateCircleTrust(ME, CIRCLE, (t) => recordAsked(t, 'reset', BOB, 1_000));
    const t = readCircleTrust(ME, CIRCLE);
    expect(askedRecently(t, 'reset', BOB, day, 1_000 + day - 1)).toBe(true);
    expect(askedRecently(t, 'reset', BOB, day, 1_000 + day)).toBe(false);
    expect(askedRecently(t, 'let-in', BOB, day, 2_000)).toBe(false);
  });

  it('an identity pin counts as an anchor only when backed by a full approval in ANOTHER circle', () => {
    const OTHER = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    updateCircleTrust(ME, OTHER, (t) => {
      recordApproval(t, BOB, { origin: 'pre-round-2' });
      recordApproval(t, CAROL, { origin: 'statement', receiveOnly: true });
    });
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, DAVE, { origin: 'own' }));
    expect(approvedInAnotherCircle(ME, BOB, CIRCLE)).toBe(true);
    expect(approvedInAnotherCircle(ME, CAROL, CIRCLE)).toBe(false); // receive-only
    expect(approvedInAnotherCircle(ME, DAVE, CIRCLE)).toBe(false); // only in this circle
  });

  it('leaving or deleting the circle forgets it', () => {
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }));
    forgetDeliveryApprovals(ME, CIRCLE);
    expect(readCircleTrust(ME, CIRCLE).approvals).toEqual({});
  });

  it('survives a same-user sign-out, and another account on the browser does not inherit it', () => {
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }));
    clearAllKeys(); // what sign-out does to key material and pins in memory
    expect(readCircleTrust(ME, CIRCLE).approvals[BOB]?.origin).toBe('own');
    expect(readCircleTrust(OTHER_USER, CIRCLE).approvals).toEqual({});
  });

  it('reads through storage, so a second tab sees what the first one recorded', () => {
    const storage = installStorage();
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }));
    const key = Array.from(storage.keys()).find((k) => k.startsWith('pingolin.circle_delivery_approvals.'))!;
    const blob = JSON.parse(storage.get(key)!);
    blob[CIRCLE].approvals[CAROL] = { origin: 'statement', at: 5 };
    storage.set(key, JSON.stringify(blob));
    expect(readCircleTrust(ME, CIRCLE).approvals[CAROL]).toEqual({ origin: 'statement', at: 5 });
  });

  it('ignores what it cannot read: an unknown origin, a malformed key, a corrupt blob', () => {
    const storage = installStorage();
    storage.set(`pingolin.circle_delivery_approvals.${ME}`, JSON.stringify({
      [CIRCLE]: {
        v: 2,
        approvals: { [BOB]: { origin: 'server-said-so' }, [CAROL]: { origin: 'statement', receiveOnly: true, sharingKeyHex: 'zz' } },
        tombstones: { [DAVE]: { statementIds: [], version: 3, at: 1, neverListed: 'yes' } },
        invitees: { '0c0c0c0c-aaaa-4bbb-8ccc-dddddddddddd': { userId: BOB }, x: 'nope' },
      },
    }));
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.approvals[BOB]).toBeUndefined();
    expect(t.approvals[CAROL]).toEqual({ origin: 'statement', receiveOnly: true, at: 0 });
    // Only `neverListed: true` (written by an earlier version) is dropped; anything else is
    // a removal.
    expect(t.tombstones[DAVE]).toEqual({ statementIds: [], version: 3, at: 1 });
    // An invitee record without an expiry is no record.
    expect(t.invitees).toEqual({});
    storage.set(`pingolin.circle_delivery_approvals.${ME}`, '{not json');
    expect(readCircleTrust(ME, CIRCLE).approvals).toEqual({});
  });

  it('compares ids case-insensitively', () => {
    updateCircleTrust(ME.toUpperCase(), CIRCLE.toUpperCase(), (t) => recordApproval(t, BOB.toUpperCase(), { origin: 'own' }));
    expect(readCircleTrust(ME, CIRCLE).approvals[BOB]?.origin).toBe('own');
  });

  it('with storage refusing writes it still holds for this page load', () => {
    installStorage({ refuseWrites: true });
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }));
    expect(readCircleTrust(ME, CIRCLE).approvals[BOB]?.origin).toBe('own');

    // Storage recovers: the next write lands, and the page-load copy is gone.
    const storage = installStorage();
    forgetDeliveryApprovals(ME, CIRCLE);
    expect(readCircleTrust(ME, CIRCLE).approvals).toEqual({});
    expect(storage.size).toBe(1);
  });

  it('nothing is recorded without a signed-in user', () => {
    updateCircleTrust(undefined, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }));
    expect(readCircleTrust(undefined, CIRCLE).approvals).toEqual({});
    expect(approvedInAnotherCircle(undefined, BOB, CIRCLE)).toBe(false);
  });
});

/**
 * A browser with pins but no approval records (it last ran a version from
 * before approvals). Once, the circle pins it held before this version ran
 * are remembered for every circle without a record, and that circle's first
 * complete roster makes the ones it lists `pre-round-2` approvals. A pinned
 * user it does not list gets nothing: the earlier version pinned invitees and
 * never retired a departed member's pin.
 */
describe('the one-time seed from the pins held before approvals were kept', () => {
  const CIRCLE_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const CIRCLE_C = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const KEY = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
  const pin = (n: number) => ({ sharingPubkeyHex: KEY(n), signingPubkeyHex: KEY(n + 1), firstPinnedAt: 1, lastVerifiedAt: 1 });

  beforeAll(async () => {
    await initCrypto();
  });

  beforeEach(() => {
    clearAllKeys();
    installStorage();
  });

  it('seeds every circle without a record from its circle pins, exactly once', () => {
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, DAVE, { origin: 'own' })); // has a record
    const keys = [`${CIRCLE}:${BOB}`, `${CIRCLE_B}:${BOB}`, `${CIRCLE_B}:${CAROL}`, `${CIRCLE_B}:${ME}`, `*:${DAVE}`];

    expect(seedPreRound2Approvals(ME, keys, 7)).toBe(2);
    // Nothing is approved before a complete roster says who is listed.
    expect(readCircleTrust(ME, CIRCLE_B).approvals).toEqual({});
    expect(readCircleTrust(ME, CIRCLE_B).seedPending?.sort()).toEqual([BOB, CAROL].sort());
    // A circle that already had a record is not this rule's business.
    expect(Object.keys(readCircleTrust(ME, CIRCLE).approvals)).toEqual([DAVE]);
    expect(readCircleTrust(ME, CIRCLE).seedPending).toBeUndefined();
    // Once: the same call again, or with pins made since, changes nothing.
    expect(seedPreRound2Approvals(ME, [...keys, `${CIRCLE_C}:${DAVE}`, `${CIRCLE_B}:${DAVE}`])).toBe(0);
    expect(readCircleTrust(ME, CIRCLE_C)).toMatchObject({ approvals: {} });
    expect(readCircleTrust(ME, CIRCLE_C).seedPending).toBeUndefined();
    expect(readCircleTrust(ME, CIRCLE_B).seedPending).not.toContain(DAVE);

    // The first complete roster lists Bob, not Carol: Bob is seeded; Carol
    // gets nothing at all: no approval, no invitee record, no tombstone.
    updateCircleTrust(ME, CIRCLE_B, (t) => expect(applyPinSeed(t, [ME, BOB.toUpperCase()], 8)).toBe(1));
    const t = readCircleTrust(ME, CIRCLE_B);
    expect(t.approvals).toEqual({ [BOB]: { origin: 'pre-round-2', at: 8 } });
    expect(t.seedPending).toBeUndefined();
    expect(t.invitees).toEqual({});
    expect(t.tombstones).toEqual({});
    // Once: a later roster listing Carol seeds nothing.
    updateCircleTrust(ME, CIRCLE_B, (u) => expect(applyPinSeed(u, [ME, BOB, CAROL], 9)).toBe(0));
    expect(readCircleTrust(ME, CIRCLE_B).approvals[CAROL]).toBeUndefined();
  });

  it('a browser with no pins is marked too, so later pins never seed', () => {
    expect(seedPreRound2Approvals(ME, [])).toBe(0);
    expect(seedPreRound2Approvals(ME, [`${CIRCLE_C}:${BOB}`])).toBe(0);
    expect(readCircleTrust(ME, CIRCLE_C).seedPending).toBeUndefined();
  });

  it('each account on the browser seeds its own pins once', () => {
    expect(seedPreRound2Approvals(ME, [`${CIRCLE_B}:${BOB}`])).toBe(1);
    expect(seedPreRound2Approvals(OTHER_USER, [`${CIRCLE_B}:${CAROL}`])).toBe(1);
    expect(readCircleTrust(OTHER_USER, CIRCLE_B).seedPending).toEqual([CAROL]);
    expect(readCircleTrust(ME, CIRCLE_B).seedPending).toEqual([BOB]);
  });

  it('does not run where it cannot remember having run', () => {
    installStorage();
    (globalThis as { localStorage: Storage }).localStorage.getItem = () => { throw new Error('SecurityError'); };
    expect(seedPreRound2Approvals(ME, [`${CIRCLE_B}:${BOB}`])).toBe(0);
  });

  it('runs from the STORED pins when this user\'s pins are first loaded; a pin made afterwards never seeds', () => {
    const storage = installStorage();
    // What the earlier version left behind: circle pins, and one identity pin.
    storage.set(`pingolin.pinned_keys.${ME}`, JSON.stringify({
      [`${CIRCLE_B}:${BOB}`]: pin(1),
      [`${CIRCLE_B}:${CAROL}`]: pin(3),
      [`*:${DAVE}`]: pin(5),
    }));
    loadPinnedKeysFromStorage(ME);
    expect(readCircleTrust(ME, CIRCLE_B).seedPending?.sort()).toEqual([BOB, CAROL].sort());

    // After the upgrade: a pin made in this page load (now only on
    // confirmation), then a fresh load of the same user's pins.
    pinMemberKeys(CIRCLE_C, DAVE, KEY(9), KEY(10));
    clearAllKeys();
    loadPinnedKeysFromStorage(ME);
    expect(readCircleTrust(ME, CIRCLE_C).seedPending).toBeUndefined();
    expect(readCircleTrust(ME, CIRCLE_B).seedPending?.sort()).toEqual([BOB, CAROL].sort());
  });
});

describe('kept trust records are never lost to a read that failed', () => {
  const KEY = `pingolin.circle_delivery_approvals.${ME}`;
  const CIRCLE_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const UNREADABLE: Array<[string, string]> = [
    ['garbled', '{"cccccccc-cccc-cccc-cccc-cccccccccccc": {"v": 2, "tombstones": {'],
    ['empty text', ''],
    ['an array', '[]'],
    ['a string', '"records"'],
    ['a number', '7'],
    ['null', 'null'],
  ];
  const good = (over: Record<string, unknown> = {}) => ({
    v: 2,
    approvals: { [BOB]: { origin: 'own', at: 1 } },
    tombstones: { [DAVE]: { statementIds: ['ab'.repeat(16)], version: 3, at: 2 } },
    deadStatementIds: ['cd'.repeat(16)],
    seenStatementIds: { [BOB]: ['ef'.repeat(16)] },
    invitees: {},
    backfilled: [],
    backfillIds: {},
    askedAt: {},
    ...over,
  });

  it('text that can\'t be read survives every write path byte for byte; this page load keeps its changes in memory, persisted nowhere', () => {
    for (const [what, text] of UNREADABLE) {
      const storage = installStorage();
      storage.set(KEY, text);
      expect(trustStrict(ME, CIRCLE), what).toBe(true);
      updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, BOB, { origin: 'own' }));
      expect(readCircleTrust(ME, CIRCLE).approvals[BOB]?.origin, `${what}: this page's own change`).toBe('own');
      expect(trustPersisted(ME), what).toBe(false);
      expect(trustPersisted(ME, CIRCLE), what).toBe(false);
      recordCircleCreated(ME, CIRCLE_B);
      forgetDeliveryApprovals(ME, CIRCLE);
      expect(storage.get(KEY), what).toBe(text);
    }
  });

  it('a read that throws: nothing written, nothing replaced at a sign-in (only tried again); what was kept reads again once it answers', () => {
    const storage = installStorage();
    const text = JSON.stringify({ [CIRCLE]: good() });
    storage.set(KEY, text);
    const real = localStorage.getItem;
    localStorage.getItem = () => { throw new Error('SecurityError'); };
    expect(trustStrict(ME, CIRCLE)).toBe(true);
    updateCircleTrust(ME, CIRCLE, (t) => { t.tombstones = {}; });
    forgetDeliveryApprovals(ME, CIRCLE);
    expect(resetUnreadableTrust(ME)).toBe(false);
    localStorage.getItem = real;
    expect(storage.get(KEY)).toBe(text);
    expect(readCircleTrust(ME, CIRCLE).tombstones[DAVE]?.version, 'the removal is still kept').toBe(3);
    expect(trustStrict(ME, CIRCLE)).toBe(false);
  });

  it('one malformed entry: that circle\'s record is kept as it is and written back verbatim, its changes stay in memory, and it alone is strict', () => {
    const storage = installStorage();
    const bad = good({ tombstones: { [DAVE]: { statementIds: ['ab'.repeat(16)], at: 2 } } });
    storage.set(KEY, JSON.stringify({ [CIRCLE]: bad, [CIRCLE_B]: good() }));
    expect(trustStrict(ME, CIRCLE)).toBe(true);
    expect(trustStrict(ME, CIRCLE_B)).toBe(false);
    // Read as far as it reads (the skipped tombstone is gone from the view, not from storage).
    expect(readCircleTrust(ME, CIRCLE).approvals[BOB]?.origin).toBe('own');
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, CAROL, { origin: 'own' }));
    expect(readCircleTrust(ME, CIRCLE).approvals[CAROL]?.origin, 'held in this page').toBe('own');
    expect(trustPersisted(ME, CIRCLE)).toBe(false);
    expect(JSON.stringify(JSON.parse(storage.get(KEY)!)[CIRCLE])).toBe(JSON.stringify(bad));
    // Another circle's change is written, and the kept record goes back as it was.
    updateCircleTrust(ME, CIRCLE_B, (t) => recordApproval(t, CAROL, { origin: 'statement' }));
    const stored = JSON.parse(storage.get(KEY)!);
    expect(JSON.stringify(stored[CIRCLE])).toBe(JSON.stringify(bad));
    expect(stored[CIRCLE_B].approvals[CAROL].origin).toBe('statement');
    expect(trustPersisted(ME, CIRCLE_B)).toBe(true);
    expect(trustPersisted(ME)).toBe(true);
    // If the kept record changes (another page), this page's held change goes with it.
    storage.set(KEY, JSON.stringify({ [CIRCLE]: { ...bad, askedAt: { x: 1 } }, [CIRCLE_B]: stored[CIRCLE_B] }));
    expect(readCircleTrust(ME, CIRCLE).approvals[CAROL]).toBeUndefined();
    // The account's own leave removes it.
    forgetDeliveryApprovals(ME, CIRCLE);
    expect(JSON.parse(storage.get(KEY)!)[CIRCLE]).toBeUndefined();
    expect(trustStrict(ME, CIRCLE)).toBe(false);
  });

  it('what reads in full: each malformation makes its circle strict; an older record, an earlier build\'s tombstone and the retired fields do not', () => {
    const strict: Array<[string, unknown]> = [
      ['a tombstone without its version', good({ tombstones: { [DAVE]: { statementIds: [], at: 1 } } })],
      ['a tombstone that is not a record', good({ tombstones: { [DAVE]: 3 } })],
      ['a dead id that is not text', good({ deadStatementIds: ['cd'.repeat(16), 7] })],
      ['dead ids that are not a list', good({ deadStatementIds: 'cd' })],
      ['a seen id that is not text', good({ seenStatementIds: { [BOB]: [null] } })],
      ['a backfill id that is not text', good({ backfillIds: { [BOB]: [{}] } })],
      ['a backfill list past its cap', good({ backfillIds: { [BOB]: Array.from({ length: MAX_BACKFILL_IDS + 1 }, (_, i) => `${i}`) } })],
      ['an unknown origin', good({ approvals: { [BOB]: { origin: 'server-said-so', at: 1 } } })],
      ['a key that is not hex', good({ approvals: { [BOB]: { origin: 'statement', receiveOnly: true, sharingKeyHex: 'zz', at: 1 } } })],
      ['an invitee without an expiry', good({ invitees: { ['0c'.repeat(16)]: { userId: BOB } } })],
      ['a question time that is not a number', good({ askedAt: { [`let-in:${BOB}`]: 'yesterday' } })],
      ['createdHere that is not true', good({ createdHere: 'yes' })],
      ['backfilled that is not a list', good({ backfilled: BOB })],
      ['a round-1 record with a non-id', { seeded: true, approved: [BOB, 3] }],
      ['not a record', [good()]],
    ];
    for (const [what, entry] of strict) {
      const storage = installStorage();
      storage.set(KEY, JSON.stringify({ [CIRCLE]: entry }));
      expect(trustStrict(ME, CIRCLE), what).toBe(true);
    }
    const fine: Array<[string, unknown]> = [
      ['a round-1 record', { seeded: true, approved: [BOB] }],
      ['an earlier build\'s tombstone', good({ tombstones: { [DAVE]: { statementIds: [], version: 3, at: 1, neverListed: true } } })],
      ['the retired ownStatementIds', good({ ownStatementIds: ['ab'.repeat(16)] })],
      ['what this version writes', good({ backfillIds: { [BOB]: ['ab'.repeat(16)] }, createdHere: true, seedPending: [CAROL] })],
    ];
    for (const [what, entry] of fine) {
      const storage = installStorage();
      storage.set(KEY, JSON.stringify({ [CIRCLE]: entry }));
      expect(trustStrict(ME, CIRCLE), what).toBe(false);
    }
  });

  it('the first sign-in after a sign-out here: text that still doesn\'t decode is replaced (a fresh profile\'s state); in readable text only the circles that don\'t read in full go, the rest as stored', () => {
    const storage = installStorage();
    storage.set(KEY, '{not json');
    expect(resetUnreadableTrust(ME)).toBe(true);
    expect(storage.has(KEY)).toBe(false);
    expect(trustStrict(ME, CIRCLE)).toBe(false);
    // The rest as stored: a record in the older shape keeps it, fields in their
    // order.
    const rest = { [CIRCLE_B]: good(), 'DDDDDDDD-dddd-dddd-dddd-dddddddddddd': { seeded: true, approved: [BOB] } };
    storage.set(KEY, JSON.stringify({ ...rest, [CIRCLE]: good({ tombstones: { [DAVE]: { at: 1 } } }) }));
    updateCircleTrust(ME, CIRCLE, (t) => recordApproval(t, CAROL, { origin: 'own' }));
    expect(resetUnreadableTrust(ME)).toBe(true);
    expect(storage.get(KEY)).toBe(JSON.stringify(rest));
    expect(trustStrict(ME, CIRCLE)).toBe(false);
    expect(readCircleTrust(ME, CIRCLE), 'a fresh start for that circle, this page\'s held change gone too').toEqual(readCircleTrust(ME, 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'));
    expect(resetUnreadableTrust(ME), 'nothing left to replace').toBe(false);
  });
});
