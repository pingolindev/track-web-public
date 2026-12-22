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
  clearHandOver,
  clearRemoval,
  noteHandOver,
  noteRemovalAgain,
  rejectedFor,
  settleRunOut,
  emptyLedger,
  forgetLedger,
  ledgerReadable,
  mayRepair,
  noteRemoval,
  noteRoleChange,
  readLedger,
  rejectedSeenAfter,
  removalsStanding,
  resetUnreadableLedger,
  settleRoleChanges,
  updateLedger,
  REPAIR_SPACING_SECS,
  type LedgerCircle,
} from './refreshLedger';
import { encodeStatement, type MembershipStatement } from './membershipStatement';
import { storeUnreadable } from './storeHealth';
import { statusOf } from './refreshRules';

/**
 * Removals made while behind and the repair budget, as the web keeps them
 * (the iOS app's RefreshLedger, rule for rule), and the kept text as strict
 * as the record state's.
 */

const ME = '1a1a1a1a-0000-4000-8000-00000000001a';
const OTHER_ADMIN = '2b2b2b2b-0000-4000-8000-00000000002b';
const THEM = '3c3c3c3c-0000-4000-8000-00000000003c';
const CIRCLE = 'c0c0c0c0-1111-4222-8333-444455556666';
const ANOTHER = 'd0d0d0d0-1111-4222-8333-444455556666';
const KEY = `pingolin.refresh_ledger.${ME}`;

const backing = new Map<string, string>();
const storage = { throws: false };
beforeEach(() => {
  backing.clear();
  storage.throws = false;
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => {
      if (storage.throws) throw new Error('SecurityError');
      return backing.has(k) ? backing.get(k)! : null;
    },
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
});

const statementHex = (over: Partial<MembershipStatement> = {}) => {
  const fields: MembershipStatement = {
    kind: 1,
    circleId: CIRCLE,
    statementId: 'aaaaaaaa-0000-4000-8000-000000000001',
    signerUserId: ME,
    issuedAt: 2000,
    expiresAt: 2000 + 7 * 86400,
    atVersion: 3,
    subjectUserId: THEM,
    subjectSharingKeyHex: '11'.repeat(32),
    subjectSigningKeyHex: '22'.repeat(32),
    ...over,
  };
  fields.expiresAt = fields.issuedAt + 7 * 86400;
  return Array.from(encodeStatement(fields), (b) => b.toString(16).padStart(2, '0')).join('');
};

describe('the refresh ledger, kept', () => {
  it('nothing kept reads as an empty ledger; a removal is kept, and again with the newer time', () => {
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
    expect(noteRemoval(ME, CIRCLE, THEM, 1000)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([{ userId: THEM, at: 1000 }]);
    expect(noteRemoval(ME, CIRCLE, THEM.toUpperCase(), 1500)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([{ userId: THEM, at: 1500 }]);
    expect(readLedger(ME, ANOTHER), 'per circle').toEqual(emptyLedger());
  });

  it('this person\'s later yes clears a removal made before it; one made after stays', () => {
    noteRemoval(ME, CIRCLE, THEM, 1000);
    expect(clearRemoval(ME, CIRCLE, THEM, 900)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toHaveLength(1);
    expect(clearRemoval(ME, CIRCLE, THEM, 1100)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toHaveLength(0);
    expect(backing.get(KEY), 'an empty entry goes').toBe('{}');
  });

  it('kept text that can\'t be read decides nothing and is never written over', () => {
    for (const text of ['not json', '[1,2]', '"x"']) {
      backing.set(KEY, text);
      expect(readLedger(ME, CIRCLE)).toBeNull();
      expect(ledgerReadable(ME, CIRCLE)).toBe(false);
      expect(noteRemoval(ME, CIRCLE, THEM, 1000)).toBe(false);
      expect(forgetLedger(ME, CIRCLE)).toBe(false);
      expect(backing.get(KEY)).toBe(text);
    }
    storage.throws = true;
    expect(readLedger(ME, CIRCLE)).toBeNull();
    expect(noteRemoval(ME, CIRCLE, THEM, 1000)).toBe(false);
    expect(storeUnreadable(), 'the sync error banner shows').toBe(true);
  });

  it('a re-invite keeps what it took back; withdrawing it notes the removal again, as it was; a let-in keeps nothing', () => {
    noteRemoval(ME, CIRCLE, THEM, 1000);
    expect(clearRemoval(ME, CIRCLE, THEM, 1100, { statementId: 'AAAAAAAA-0000-4000-8000-000000000009', expiresAt: 5000 })).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([]);
    expect(noteRemovalAgain(ME, CIRCLE, 'bbbbbbbb-0000-4000-8000-000000000009'), 'another invitation: nothing').toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([]);
    expect(noteRemovalAgain(ME, CIRCLE, 'aaaaaaaa-0000-4000-8000-000000000009')).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([{ userId: THEM, at: 1000 }]);
    expect(readLedger(ME, CIRCLE)!.cleared, 'noted again once').toBeUndefined();
    // A let-in: nothing to note again.
    expect(clearRemoval(ME, CIRCLE, THEM, 1300)).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
  });

  it('a re-invite that ran out UNUSED gives its removal back at the next plan, unless the member is on the complete list', () => {
    noteRemoval(ME, CIRCLE, THEM, 2000);
    clearRemoval(ME, CIRCLE, THEM, 2100, { statementId: 'aaaaaaaa-0000-4000-8000-00000000000a', expiresAt: 2200 });
    // Not run out yet: nothing moves.
    expect(settleRunOut(ME, CIRCLE, 2150, () => false)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([]);
    // Run out, and they joined with it (on the list): never removed for it.
    expect(settleRunOut(ME, CIRCLE, 2300, (uid) => uid === THEM)).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
    // Run out unused (off the list): the removal back, as it was.
    noteRemoval(ME, CIRCLE, THEM, 3000);
    clearRemoval(ME, CIRCLE, THEM, 3100, { statementId: 'aaaaaaaa-0000-4000-8000-00000000000b', expiresAt: 3200 });
    expect(settleRunOut(ME, CIRCLE, 3300, () => false)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.removals).toEqual([{ userId: THEM, at: 3000 }]);
    expect(readLedger(ME, CIRCLE)!.cleared).toBeUndefined();
  });

  it('an entry that doesn\'t read in full: its circle decides nothing, it is written back as it was, other circles are normal', () => {
    const bad = { removals: [{ userId: 'nope', at: 1 }], rejectedSeen: [], repaired: [], repairs: {} };
    backing.set(KEY, JSON.stringify({ [CIRCLE]: bad }));
    expect(readLedger(ME, CIRCLE)).toBeNull();
    expect(noteRemoval(ME, CIRCLE, THEM, 1000)).toBe(false);
    expect(noteRemoval(ME, ANOTHER, THEM, 1000)).toBe(true);
    const kept = JSON.parse(backing.get(KEY)!);
    expect(kept[CIRCLE]).toEqual(bad);
    expect(kept[ANOTHER].removals).toEqual([{ userId: THEM, at: 1000 }]);
    for (const broken of [
      { ...emptyLedger(), rejectedSeen: [0] },
      { ...emptyLedger(), repaired: ['3'] },
      { ...emptyLedger(), lastRepairAt: 'now' },
      { ...emptyLedger(), repairs: { '03': [] } },
      { ...emptyLedger(), repairs: { 3: ['x'] } },
      { removals: [], rejectedSeen: [], repaired: [] },
      { ...emptyLedger(), cleared: [] },
      { ...emptyLedger(), cleared: { nope: { removal: { userId: THEM, at: 1 }, expiresAt: 5 } } },
      { ...emptyLedger(), cleared: { 'aaaaaaaa-0000-4000-8000-000000000001': { removal: { userId: THEM, at: 1 }, expiresAt: 'later' } } },
      { ...emptyLedger(), cleared: { 'aaaaaaaa-0000-4000-8000-000000000001': { removal: { userId: 'x', at: 1 }, expiresAt: 5 } } },
      { ...emptyLedger(), cleared: { 'aaaaaaaa-0000-4000-8000-000000000001': { removal: { userId: THEM, at: -1 }, expiresAt: 5 } } },
    ]) {
      backing.set(KEY, JSON.stringify({ [CIRCLE]: broken }));
      expect(readLedger(ME, CIRCLE), JSON.stringify(broken)).toBeNull();
    }
  });

  it('the sign-in after this browser\'s own sign-out replaces what still doesn\'t read, and nothing else', () => {
    backing.set(KEY, 'not json');
    expect(resetUnreadableLedger(ME)).toBe(true);
    expect(backing.has(KEY)).toBe(false);
    const good = { removals: [{ userId: THEM, at: 5 }], rejectedSeen: [3], repaired: [], repairs: {} };
    backing.set(KEY, JSON.stringify({ [CIRCLE]: { removals: 'x' }, [ANOTHER]: good }));
    expect(resetUnreadableLedger(ME)).toBe(true);
    expect(JSON.parse(backing.get(KEY)!)).toEqual({ [ANOTHER]: good });
    expect(resetUnreadableLedger(ME), 'nothing left to replace').toBe(false);
    storage.throws = true;
    expect(resetUnreadableLedger(ME), 'a read that throws replaces nothing').toBe(false);
  });

  it('a circle this account left: its ledger goes', () => {
    noteRemoval(ME, CIRCLE, THEM, 1000);
    noteRemoval(ME, ANOTHER, THEM, 1000);
    noteRoleChange(ME, CIRCLE, OTHER_ADMIN, 'admin');
    expect(forgetLedger(ME, CIRCLE)).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
    expect(readLedger(ME, ANOTHER)!.removals).toHaveLength(1);
  });
});

describe('the role changes this person made, kept until a record carries them', () => {
  it('the latest role per member, by lower-case id; settled ones go, by member AND role; an empty set of them goes with the entry', () => {
    expect(noteRoleChange(ME, CIRCLE, THEM.toUpperCase(), 'admin')).toBe(true);
    expect(noteRoleChange(ME, CIRCLE, OTHER_ADMIN, 'admin')).toBe(true);
    expect(noteRoleChange(ME, CIRCLE, THEM, 'member')).toBe(true);
    expect(readLedger(ME, CIRCLE)!.roles).toEqual({ [THEM]: 'member', [OTHER_ADMIN]: 'admin' });
    expect(readLedger(ME, ANOTHER)!.roles, 'per circle').toBeUndefined();
    // A record that wrote THEM's promotion settles nothing: the ledger holds the demotion made
    // since.
    expect(settleRoleChanges(ME, CIRCLE, [[THEM, 'admin']])).toBe(true);
    expect(readLedger(ME, CIRCLE)!.roles, 'the demotion stays owed').toEqual({ [THEM]: 'member', [OTHER_ADMIN]: 'admin' });
    expect(settleRoleChanges(ME, CIRCLE, [[THEM.toUpperCase(), 'member']])).toBe(true);
    expect(readLedger(ME, CIRCLE)!.roles).toEqual({ [OTHER_ADMIN]: 'admin' });
    expect(settleRoleChanges(ME, CIRCLE, [])).toBe(true);
    expect(settleRoleChanges(ME, CIRCLE, [[THEM, 'member']]), 'nothing of theirs left').toBe(true);
    expect(settleRoleChanges(ME, CIRCLE, [[OTHER_ADMIN, 'admin']])).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
    expect(backing.get(KEY), 'an empty entry goes').toBe('{}');
  });

  it('a promotion then a demotion of the same member: settling the promotion leaves the demotion owed', () => {
    expect(noteRoleChange(ME, CIRCLE, THEM, 'admin')).toBe(true);
    expect(noteRoleChange(ME, CIRCLE, THEM, 'member')).toBe(true);
    expect(settleRoleChanges(ME, CIRCLE, [[THEM, 'admin']])).toBe(true);
    expect(readLedger(ME, CIRCLE)!.roles).toEqual({ [THEM]: 'member' });
    expect(settleRoleChanges(ME, CIRCLE, [[THEM, 'member']])).toBe(true);
    expect(readLedger(ME, CIRCLE)!.roles).toBeUndefined();
  });

  it('a ledger kept before role changes existed still reads, and keeps its removals when one is added', () => {
    const old = { removals: [{ userId: THEM, at: 700 }], rejectedSeen: [4], repaired: [], repairs: {} };
    backing.set(KEY, JSON.stringify({ [CIRCLE]: old }));
    expect(readLedger(ME, CIRCLE)).toEqual(old);
    expect(noteRoleChange(ME, CIRCLE, OTHER_ADMIN, 'admin')).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual({ ...old, roles: { [OTHER_ADMIN]: 'admin' } });
  });

  it('while the ledger can\'t be read, or its role changes don\'t read in full, nothing is kept or settled, and nothing is written over', () => {
    backing.set(KEY, 'not json');
    expect(noteRoleChange(ME, CIRCLE, THEM, 'admin')).toBe(false);
    expect(settleRoleChanges(ME, CIRCLE, [[THEM, 'admin']])).toBe(false);
    expect(backing.get(KEY)).toBe('not json');
    for (const roles of [[], { nope: 'admin' }, { [THEM]: 'boss' }, { [THEM]: 3 }]) {
      const broken = { ...emptyLedger(), roles };
      backing.set(KEY, JSON.stringify({ [CIRCLE]: broken }));
      expect(readLedger(ME, CIRCLE), JSON.stringify(roles)).toBeNull();
      expect(noteRoleChange(ME, CIRCLE, THEM, 'admin')).toBe(false);
      expect(settleRoleChanges(ME, CIRCLE, [[THEM, 'admin']])).toBe(false);
      expect(JSON.parse(backing.get(KEY)!)[CIRCLE]).toEqual(broken);
    }
  });
});

describe('the owner\'s hand-over, kept from before its send until it is read back', () => {
  it('kept by lower-case id with its record\'s version, replaced when rebuilt, cleared; an entry with only it goes when cleared', () => {
    expect(noteHandOver(ME, CIRCLE, THEM.toUpperCase(), 5)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.handOver).toEqual({ target: THEM, version: 5 });
    expect(noteHandOver(ME, CIRCLE, THEM, 6)).toBe(true);
    expect(readLedger(ME, CIRCLE)!.handOver).toEqual({ target: THEM, version: 6 });
    expect(readLedger(ME, ANOTHER)!.handOver, 'per circle').toBeUndefined();
    expect(clearHandOver(ME, CIRCLE)).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual(emptyLedger());
    expect(backing.get(KEY), 'an empty entry goes').toBe('{}');
    expect(clearHandOver(ME, CIRCLE), 'nothing kept: nothing to clear').toBe(true);
  });

  it('while the ledger can\'t be read, or its hand-over doesn\'t read in full, nothing is kept or cleared, and nothing is written over', () => {
    backing.set(KEY, 'not json');
    expect(noteHandOver(ME, CIRCLE, THEM, 5)).toBe(false);
    expect(clearHandOver(ME, CIRCLE)).toBe(false);
    expect(backing.get(KEY)).toBe('not json');
    for (const handOver of [{ target: 'nope', version: 5 }, { target: THEM, version: 0 }, { target: THEM }, THEM]) {
      const broken = { ...emptyLedger(), handOver };
      backing.set(KEY, JSON.stringify({ [CIRCLE]: broken }));
      expect(readLedger(ME, CIRCLE), JSON.stringify(handOver)).toBeNull();
      expect(noteHandOver(ME, CIRCLE, THEM, 5)).toBe(false);
      expect(JSON.parse(backing.get(KEY)!)[CIRCLE]).toEqual(broken);
    }
  });
});

describe('removals that still stand', () => {
  const removal = [{ userId: THEM, at: 1500 }];
  const good = (hex: string, sig: string) => sig === 'good' && hex.length > 0;
  const standing = (statements: Array<{ statementHex: string; signatureHex: string }>, dead: string[] = []) =>
    removalsStanding(removal, ME, CIRCLE, new Map([[THEM, statements]]), dead, good);

  it('stands with nothing newer from this account', () => {
    expect(standing([])).toEqual(removal);
  });

  it('this account\'s newer statement about them in this circle, under its current key, clears it', () => {
    expect(standing([{ statementHex: statementHex(), signatureHex: 'good' }])).toEqual([]);
    expect(removalsStanding(removal, ME.toUpperCase(), CIRCLE.toUpperCase(), new Map([[THEM.toUpperCase(), [{ statementHex: statementHex(), signatureHex: 'good' }]]]), [], good)).toEqual([]);
    // Any spelling of the same ids, the bare one too.
    const bare = (id: string) => id.replace(/-/g, '');
    expect(removalsStanding(removal, bare(ME), bare(CIRCLE), new Map([[bare(THEM), [{ statementHex: statementHex(), signatureHex: 'good' }]]]), [], good)).toEqual([]);
  });

  it('never another admin\'s, another circle\'s, an older one, a dead one, or one not under the current key', () => {
    expect(standing([{ statementHex: statementHex({ signerUserId: OTHER_ADMIN }), signatureHex: 'good' }])).toEqual(removal);
    expect(standing([{ statementHex: statementHex({ circleId: ANOTHER }), signatureHex: 'good' }])).toEqual(removal);
    expect(standing([{ statementHex: statementHex({ issuedAt: 1500 }), signatureHex: 'good' }])).toEqual(removal);
    expect(standing([{ statementHex: statementHex(), signatureHex: 'good' }], ['AAAAAAAA-0000-4000-8000-000000000001'])).toEqual(removal);
    expect(standing([{ statementHex: statementHex(), signatureHex: 'old key' }])).toEqual(removal);
    expect(standing([{ statementHex: statementHex({ subjectUserId: OTHER_ADMIN }), signatureHex: 'good' }])).toEqual(removal);
    expect(standing([{ statementHex: 'zz', signatureHex: 'good' }])).toEqual(removal);
  });
});

describe('the repair budget (4.4)', () => {
  const rejected = (version: number, notAllowed: string[] = []) => ({ ...statusOf(version, 'rejected', 'r2NotAllowed'), notAllowed });
  const circle = (over: Partial<LedgerCircle>): LedgerCircle => ({ ...emptyLedger(), ...over });
  const NOW = 1_795_000_000;

  it('only a version seen rejected on an earlier pass, and each version once', () => {
    expect(mayRepair(rejected(3), circle({}), NOW), 'first seen now: waits a pass').toBe(false);
    expect(mayRepair(rejected(3), circle({ rejectedSeen: [3] }), NOW)).toBe(true);
    expect(mayRepair(rejected(3), circle({ rejectedSeen: [3], repaired: [3] }), NOW), 'repaired once').toBe(false);
  });

  it('a circle at most once an hour', () => {
    expect(mayRepair(rejected(3), circle({ rejectedSeen: [3], lastRepairAt: NOW - REPAIR_SPACING_SECS + 1 }), NOW)).toBe(false);
    expect(mayRepair(rejected(3), circle({ rejectedSeen: [3], lastRepairAt: NOW - REPAIR_SPACING_SECS }), NOW)).toBe(true);
  });

  it('never again when this browser\'s own repair is rejected for the same member (no ping-pong)', () => {
    const ledger = circle({ rejectedSeen: [5], repairs: { 4: [THEM] } });
    expect(mayRepair(rejected(5, [THEM.toUpperCase()]), ledger, NOW)).toBe(false);
    expect(mayRepair(rejected(5, [OTHER_ADMIN]), ledger, NOW), 'another member: a repair').toBe(true);
  });

  it('the ping-pong stop compares the tip\'s uncounted listed names too, those nobody here matched', () => {
    const unmatched = { ...statusOf(5, 'rejected', 'r2UnmatchedEntry'), notAllowed: [] as string[] };
    const ledger = circle({ rejectedSeen: [5], repairs: { 4: [THEM] } });
    expect(mayRepair(unmatched, ledger, NOW), 'no names: a repair').toBe(true);
    expect(mayRepair(unmatched, ledger, NOW, [THEM]), 'the same member again, unmatched: no').toBe(false);
    expect(mayRepair(unmatched, ledger, NOW, [OTHER_ADMIN])).toBe(true);
    expect(rejectedFor({ ...unmatched, notAllowed: [THEM.toUpperCase()] }, [THEM, OTHER_ADMIN])).toEqual([THEM, OTHER_ADMIN]);
  });

  it('the versions a later pass reads as seen: only those rejected for whom they include, in order', () => {
    const versions = [
      statusOf(6, 'rejected', 'role'),
      statusOf(3, 'rejected', 'r2UnmatchedEntry'),
      statusOf(4, 'rejected', 'signature'),
      statusOf(5, 'waiting', 'r2NotAllowed'),
      statusOf(7, 'accepted', 'none'),
    ];
    expect(rejectedSeenAfter(versions)).toEqual([3, 6]);
  });

  it('kept through updates', () => {
    expect(updateLedger(ME, CIRCLE, (c) => {
      c.rejectedSeen = [3];
      c.repaired.push(2);
      c.lastRepairAt = NOW;
      c.repairs['3'] = [THEM];
    })).toBe(true);
    expect(readLedger(ME, CIRCLE)).toEqual({ removals: [], rejectedSeen: [3], repaired: [2], lastRepairAt: NOW, repairs: { 3: [THEM] } });
  });
});
