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
import {
  circlesWithTrust,
  emptyTrust,
  forgetDeliveryApprovals,
  readCircleTrust,
  trustPersisted,
  trustStrict,
  updateCircleTrust,
  MAX_BACKFILL_IDS,
  type CircleTrust,
} from './deliveryApprovals';

/**
 * The trust records are kept by canonical ids, and a circle an earlier build
 * kept under two spellings is folded at load (whatever keeps someone out
 * wins), written once under its canonical key, its other spellings removed
 * only after that write reads back. Folding again changes nothing.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const CIRCLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BARE = CIRCLE.replace(/-/g, '');
const UPPER = CIRCLE.toUpperCase();
const M = '22222222-2222-4222-8222-222222222222';
const N = '33333333-3333-4333-8333-333333333333';
const S1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const S2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const KEY = `pingolin.circle_delivery_approvals.${ME}`;

let backing: Map<string, string>;
let refuse = false;
function installStorage() {
  backing = new Map();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => {
      if (refuse) throw new Error('quota');
      backing.set(k, String(v));
    },
  };
}

const record = (over: Partial<CircleTrust> = {}) => ({ v: 2, ...emptyTrust(), ...over });
const keep = (blob: Record<string, unknown>) => backing.set(KEY, JSON.stringify(blob));
const kept = () => JSON.parse(backing.get(KEY)!) as Record<string, CircleTrust>;

beforeEach(() => {
  refuse = false;
  installStorage();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('one record per circle, whatever spelling kept it', () => {
  it('a removed member\'s tombstone kept under the BARE spelling is read under the canonical one', () => {
    keep({ [BARE]: record({ tombstones: { [M]: { statementIds: [S1], version: 3, at: 10 } }, deadStatementIds: [S1] }) });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.tombstones[M]).toEqual({ statementIds: [S1], version: 3, at: 10 });
    expect(t.deadStatementIds).toContain(S1);
  });

  it('a tombstone under one spelling beats an approval under another: the removal wins', () => {
    keep({
      [CIRCLE]: record({ approvals: { [M]: { origin: 'own', at: 5 } } }),
      [BARE]: record({ tombstones: { [M]: { statementIds: [S1], version: 2, at: 7 } } }),
    });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.approvals[M]).toBeUndefined();
    expect(t.tombstones[M]).toEqual({ statementIds: [S1], version: 2, at: 7 });
  });

  it('tombstones and statement ids: every one, the higher version, the later time', () => {
    keep({
      [CIRCLE]: record({ tombstones: { [M]: { statementIds: [S1], version: 2, at: 9 } }, deadStatementIds: [S1], seenStatementIds: { [N]: [S1] } }),
      [UPPER]: record({ tombstones: { [M]: { statementIds: [S2], version: 4, at: 3 } }, deadStatementIds: [S2], seenStatementIds: { [N]: [S2] } }),
    });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.tombstones[M]).toEqual({ statementIds: [S1, S2], version: 4, at: 9 });
    expect(t.deadStatementIds.sort()).toEqual([S1, S2]);
    expect(t.seenStatementIds[N].sort()).toEqual([S1, S2]);
  });

  it('approvals that disagree: the canonical spelling\'s; with none canonical, NONE (the member is asked again); agreeing ones stay', () => {
    keep({
      [CIRCLE]: record({ approvals: { [M]: { origin: 'statement', at: 1 } } }),
      [BARE]: record({ approvals: { [M]: { origin: 'own', at: 2 }, [N]: { origin: 'own', at: 3 } } }),
      [UPPER]: record({ approvals: { [N]: { origin: 'own', at: 4 } } }),
    });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.approvals[M]).toEqual({ origin: 'statement', at: 1 });
    expect(t.approvals[N]).toEqual({ origin: 'own', at: 4 });

    installStorage();
    keep({
      [BARE]: record({ approvals: { [M]: { origin: 'own', at: 2 } } }),
      [UPPER]: record({ approvals: { [M]: { origin: 'first-key', at: 1 } } }),
    });
    expect(readCircleTrust(ME, CIRCLE).approvals[M], 'two spellings, neither canonical, disagree: strict').toBeUndefined();
  });

  it('invitees: the EARLIER expiry; one naming different accounts under the same statement goes', () => {
    keep({
      [CIRCLE]: record({ invitees: { [S1]: { userId: M, expiresAt: 500 }, [S2]: { userId: M, expiresAt: 900 } } }),
      [BARE]: record({ invitees: { [S1]: { userId: M, expiresAt: 300 }, [S2]: { userId: N, expiresAt: 900 } } }),
    });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.invitees[S1]).toEqual({ userId: M, expiresAt: 300 });
    expect(t.invitees[S2]).toBeUndefined();
  });

  it('createdHere and seedPending only when every spelling holds them; askedAt the latest; the backfill lists capped (the only caps)', () => {
    const many = (from: number) => Array.from({ length: MAX_BACKFILL_IDS }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(from + i).padStart(12, '0')}`);
    keep({
      [CIRCLE]: record({ createdHere: true, seedPending: [M, N], askedAt: { [`letIn:${M}`]: 5 }, backfilled: [M], backfillIds: { [M]: many(0) } }),
      [BARE]: record({ seedPending: [M], askedAt: { [`letIn:${M}`]: 9 }, backfilled: [N], backfillIds: { [M]: many(100) } }),
    });
    const t = readCircleTrust(ME, CIRCLE);
    expect(t.createdHere).toBeUndefined();
    expect(t.seedPending).toEqual([M]);
    expect(t.askedAt[`letIn:${M}`]).toBe(9);
    expect(t.backfilled.sort()).toEqual([M, N]);
    expect(t.backfillIds[M]).toHaveLength(MAX_BACKFILL_IDS);
  });

  it('the fold is written once under the canonical key, and the other spellings go', () => {
    keep({
      [UPPER]: record({ tombstones: { [M]: { statementIds: [S1], version: 2, at: 1 } } }),
      [BARE]: record({ approvals: { [N]: { origin: 'own', at: 2 } } }),
    });
    readCircleTrust(ME, CIRCLE);
    expect(Object.keys(kept())).toEqual([CIRCLE]);
    expect(kept()[CIRCLE].tombstones[M]).toBeDefined();
    expect(kept()[CIRCLE].approvals[N]).toBeDefined();
  });

  it('a write that doesn\'t hold removes nothing: every spelling stays kept, and the fold stands for the page', () => {
    keep({
      [UPPER]: record({ tombstones: { [M]: { statementIds: [S1], version: 2, at: 1 } } }),
      [BARE]: record({ approvals: { [M]: { origin: 'own', at: 2 } } }),
    });
    const before = backing.get(KEY);
    refuse = true;
    const t = readCircleTrust(ME, CIRCLE);
    expect(backing.get(KEY)).toBe(before);
    expect(t.tombstones[M]).toBeDefined();
    expect(t.approvals[M]).toBeUndefined();
  });

  it('folding again changes nothing: a load after the fold, and a half state (the fold plus an old spelling), read the same', () => {
    keep({
      [UPPER]: record({ tombstones: { [M]: { statementIds: [S1], version: 2, at: 1 } }, invitees: { [S2]: { userId: N, expiresAt: 400 } } }),
      [BARE]: record({ approvals: { [N]: { origin: 'own', at: 2 } }, invitees: { [S2]: { userId: N, expiresAt: 700 } } }),
    });
    const once = readCircleTrust(ME, CIRCLE);
    expect(readCircleTrust(ME, CIRCLE)).toEqual(once);
    keep({ ...kept(), [UPPER]: record({ tombstones: { [M]: { statementIds: [S1], version: 2, at: 1 } }, invitees: { [S2]: { userId: N, expiresAt: 400 } } }) });
    expect(readCircleTrust(ME, CIRCLE)).toEqual(once);
  });

  it('while one spelling doesn\'t read in full, every spelling is kept as it is and the circle is strict', () => {
    keep({
      [CIRCLE]: record({ approvals: { [M]: { origin: 'own', at: 2 } } }),
      [BARE]: { v: 2, tombstones: { [M]: { statementIds: [S1] } } },
    });
    const before = backing.get(KEY);
    expect(trustStrict(ME, UPPER)).toBe(true);
    expect(trustPersisted(ME, BARE)).toBe(false);
    updateCircleTrust(ME, CIRCLE, (t) => { t.backfilled.push(M); });
    expect(backing.get(KEY), 'kept verbatim').toBe(before);
  });

  it('every store function reaches the one record in any spelling', () => {
    updateCircleTrust(ME, BARE, (t) => { t.approvals[M] = { origin: 'own', at: 1 }; });
    expect(readCircleTrust(ME, UPPER).approvals[M]).toBeDefined();
    expect(circlesWithTrust(ME)).toEqual([CIRCLE]);
    expect(trustStrict(ME, BARE)).toBe(false);
    expect(trustPersisted(ME, UPPER)).toBe(true);
    forgetDeliveryApprovals(ME, UPPER);
    expect(circlesWithTrust(ME)).toEqual([]);
  });
});
