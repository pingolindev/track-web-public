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

import { describe, it, expect, beforeEach } from 'vitest';
import {
  clearRemoval,
  emptyLedger,
  forgetLedger,
  noteHandOver,
  noteRemoval,
  noteRoleChange,
  readLedger,
  updateLedger,
  type LedgerCircle,
} from './refreshLedger';

/**
 * The refresh ledger is kept by canonical ids. A circle kept under two
 * spellings folds at the read: a removal stands, one pending under any
 * spelling stays pending whatever another cleared, and folding again changes
 * nothing. A removal's subject that names no account is refused, never kept
 * as a string that matches nobody.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const CIRCLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BARE = CIRCLE.replace(/-/g, '');
const UPPER = CIRCLE.toUpperCase();
const M = '22222222-2222-4222-8222-222222222222';
const N = '33333333-3333-4333-8333-333333333333';
const S1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const KEY = `pingolin.refresh_ledger.${ME}`;

let backing: Map<string, string>;
let refuse = false;
beforeEach(() => {
  refuse = false;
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
});

const entry = (over: Partial<LedgerCircle> = {}): LedgerCircle => ({ ...emptyLedger(), ...over });
const keep = (blob: Record<string, unknown>) => backing.set(KEY, JSON.stringify(blob));
const kept = () => JSON.parse(backing.get(KEY)!) as Record<string, LedgerCircle>;

describe('one ledger entry per circle, whatever spelling kept it', () => {
  it('removals: every member\'s, the later time; a removal pending under one spelling stays pending although another cleared it', () => {
    keep({
      [CIRCLE]: entry({ removals: [{ userId: M, at: 10 }] }),
      [BARE]: entry({
        removals: [{ userId: M.toUpperCase(), at: 20 }],
        cleared: { [S1]: { removal: { userId: N, at: 5 }, expiresAt: 99 } },
      }),
      [UPPER]: entry({ removals: [{ userId: N, at: 7 }] }),
    });
    const c = readLedger(ME, CIRCLE)!;
    expect(c.removals).toEqual(expect.arrayContaining([{ userId: M, at: 20 }, { userId: N, at: 7 }]));
    expect(c.removals).toHaveLength(2);
    expect(c.cleared?.[S1], 'kept, and N\'s removal still pending').toEqual({ removal: { userId: N, at: 5 }, expiresAt: 99 });
  });

  it('rejected-seen and repaired versions: every one; the last repair the latest; repairs the canonical spelling\'s on a clash', () => {
    keep({
      [CIRCLE]: entry({ rejectedSeen: [3], repaired: [2], lastRepairAt: 100, repairs: { '4': [M] } }),
      [BARE]: entry({ rejectedSeen: [5], repaired: [4], lastRepairAt: 300, repairs: { '4': [N], '6': [N] } }),
    });
    const c = readLedger(ME, CIRCLE)!;
    expect(c.rejectedSeen).toEqual([3, 5]);
    expect(c.repaired).toEqual([2, 4]);
    expect(c.lastRepairAt).toBe(300);
    expect(c.repairs).toEqual({ '4': [M], '6': [N] });
  });

  it('two spellings giving a member different roles, or different hand-overs: the circle can\'t be read, and nothing is written', () => {
    keep({ [CIRCLE]: entry({ roles: { [M]: 'admin' } }), [BARE]: entry({ roles: { [M]: 'member' } }) });
    const before = backing.get(KEY);
    expect(readLedger(ME, CIRCLE)).toBeNull();
    expect(updateLedger(ME, CIRCLE, (c) => { c.rejectedSeen.push(9); })).toBe(false);
    expect(backing.get(KEY)).toBe(before);
    keep({ [CIRCLE]: entry({ handOver: { target: M, version: 3 } }), [UPPER]: entry({ handOver: { target: N, version: 3 } }) });
    expect(readLedger(ME, CIRCLE)).toBeNull();
    keep({ [CIRCLE]: entry({ roles: { [M]: 'admin' } }), [BARE]: entry({ roles: { [M.toUpperCase()]: 'admin' }, handOver: { target: M, version: 3 } }) });
    expect(readLedger(ME, CIRCLE), 'agreeing ones fold').toMatchObject({ roles: { [M]: 'admin' }, handOver: { target: M, version: 3 } });
  });

  it('the fold is written under the canonical key and the other spellings go; a write that doesn\'t hold removes nothing', () => {
    keep({ [UPPER]: entry({ removals: [{ userId: M, at: 1 }] }), [BARE]: entry({ removals: [{ userId: N, at: 2 }] }) });
    const before = backing.get(KEY);
    refuse = true;
    expect(readLedger(ME, CIRCLE)!.removals).toHaveLength(2);
    expect(backing.get(KEY)).toBe(before);
    refuse = false;
    expect(readLedger(ME, CIRCLE)!.removals).toHaveLength(2);
    expect(Object.keys(kept())).toEqual([CIRCLE]);
  });

  it('folding again changes nothing', () => {
    keep({
      [UPPER]: entry({ removals: [{ userId: M, at: 1 }], rejectedSeen: [2] }),
      [BARE]: entry({ removals: [{ userId: M, at: 4 }], repaired: [3] }),
    });
    const once = readLedger(ME, CIRCLE);
    expect(readLedger(ME, CIRCLE)).toEqual(once);
    keep({ ...kept(), [BARE]: entry({ removals: [{ userId: M, at: 4 }], repaired: [3] }) });
    expect(readLedger(ME, CIRCLE)).toEqual(once);
  });

  it('every change reaches the one entry in any spelling, by canonical ids', () => {
    expect(noteRemoval(ME, BARE, M.toUpperCase(), 10)).toBe(true);
    expect(noteRoleChange(ME, UPPER, N.toUpperCase(), 'admin')).toBe(true);
    expect(noteHandOver(ME, BARE, M.toUpperCase(), 5)).toBe(true);
    expect(Object.keys(kept())).toEqual([CIRCLE]);
    expect(readLedger(ME, UPPER)).toMatchObject({ removals: [{ userId: M, at: 10 }], roles: { [N]: 'admin' }, handOver: { target: M, version: 5 } });
    expect(forgetLedger(ME, UPPER)).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
  });

  it('a removal\'s subject that names no account is refused; taking one back needs an account that is surely theirs', () => {
    expect(noteRemoval(ME, CIRCLE, 'someone', 10)).toBe(false);
    expect(noteRoleChange(ME, CIRCLE, 'someone', 'admin')).toBe(false);
    expect(noteRemoval(ME, CIRCLE, M, 10)).toBe(true);
    expect(clearRemoval(ME, CIRCLE, 'not-an-id', 20)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals, 'still pending').toEqual([{ userId: M, at: 10 }]);
    expect(clearRemoval(ME, CIRCLE, M.toUpperCase(), 20)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([]);
  });
});
