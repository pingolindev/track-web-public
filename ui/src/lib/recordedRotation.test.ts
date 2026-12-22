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

import { describe, it, expect } from 'vitest';
import { claimsOwner, repairable, rotationPlan, transitionPlan, type ListedForPlan } from './recordedRotation';
import type { ChainRole, EntryState } from './refreshRecord';
import type { PlannedEntry } from './refreshBuild';
import { statusOf, type RecordProblem, type RecordVersionState } from './refreshRules';

/**
 * Who a recorded rotation, a repair and a transition name, and how
 * (track-ios's RecordedRotationTests, rule for rule). The builder checks the
 * record; these pin what the web asks it for.
 */

const me = '0F0F0F0F-1111-2222-3333-444455556666';
const owner = 'a0a0a0a0-0000-0000-0000-000000000001';
const admin = 'a0a0a0a0-0000-0000-0000-000000000002';
const plain = 'a0a0a0a0-0000-0000-0000-000000000003';
const newcomer = 'a0a0a0a0-0000-0000-0000-000000000004';
const keyless = 'a0a0a0a0-0000-0000-0000-000000000005';

const listed = (userId: string, role: ChainRole = 'member', hasKeys = true): ListedForPlan => ({ userId, role, hasKeys });
const counted = (entries: Array<[string, ChainRole]>) => new Map(entries);
const entries = (plan: PlannedEntry[]) => new Map<string, [EntryState, ChainRole | undefined]>(plan.map((e) => [e.userId.toLowerCase(), [e.state, e.role]]));

describe('a recorded rotation\'s plan', () => {
  it('names this account, whoever the person\'s yes makes eligible, the chain\'s other members pending, and nobody else; roles carried', () => {
    const keylessNewcomer = 'a0a0a0a0-0000-0000-0000-000000000006';
    const plan = rotationPlan({
      me,
      roster: [listed(me, 'admin'), listed(owner, 'owner'), listed(plain), listed(newcomer), listed(keyless, 'member', false), listed(keylessNewcomer, 'member', false), listed(admin, 'admin')],
      includable: [owner, plain, keyless, keylessNewcomer],
      counted: counted([[me, 'admin'], [owner, 'owner'], [plain, 'member'], [admin, 'admin'], [keyless, 'member']]),
      removing: [],
    });
    const got = entries(plan);
    expect(plan[0].userId, 'this account first, as the caller\'s id').toBe(me);
    expect(got.get(me.toLowerCase())?.[0]).toBe('included');
    expect(got.get(owner)?.[0]).toBe('included');
    expect(got.get(plain)?.[0]).toBe('included');
    expect(got.get(admin)?.[0], 'counted, but E doesn\'t allow them here (a key change not confirmed): pending').toBe('pending');
    expect(got.has(newcomer), 'not in the chain and not allowed in: never named').toBe(false);
    expect(got.get(keyless)?.[0], 'no keys: carried with the chain\'s commitment, never included').toBe('pending');
    expect(got.has(keylessNewcomer), 'no keys and not in the chain: never named').toBe(false);
    expect(plan.length).toBe(5);
    expect(plan.every((e) => e.role === undefined), 'roles are carried by the chain').toBe(true);
  });

  it('a member the chain counts but who isn\'t eligible here is carried pending, never dropped', () => {
    const plan = rotationPlan({ me, roster: [listed(me), listed(plain)], includable: [], counted: counted([[me, 'member'], [plain, 'member']]), removing: [] });
    expect(entries(plan).get(plain)?.[0]).toBe('pending');
  });

  it('own removals are "removed", once, and only for someone the chain counts, listed or not', () => {
    const plan = rotationPlan({
      me,
      roster: [listed(me, 'owner'), listed(plain), listed(admin, 'admin')],
      includable: [plain, admin],
      counted: counted([[me, 'owner'], [plain, 'member'], [admin, 'admin'], [newcomer, 'member']]),
      removing: [plain.toUpperCase(), newcomer, keyless],
    });
    const got = entries(plan);
    expect(got.get(plain)?.[0], 'listed, but this person removed them').toBe('removed');
    expect(got.get(newcomer)?.[0], 'off the list already (a revoke)').toBe('removed');
    expect(got.has(keyless), 'the chain never counted them: nothing to remove').toBe(false);
    expect(got.get(admin)?.[0]).toBe('included');
    expect(plan.filter((e) => e.userId.toLowerCase() === plain).length).toBe(1);
  });

  it('someone this person removes is never included, even one the chain never counted', () => {
    const plan = rotationPlan({
      me,
      roster: [listed(me, 'owner'), listed(newcomer), listed(plain)],
      includable: [newcomer, plain],
      counted: counted([[me, 'owner'], [plain, 'member']]),
      removing: [newcomer.toUpperCase()],
    });
    expect(entries(plan).has(newcomer)).toBe(false);
    expect(entries(plan).get(plain)?.[0]).toBe('included');
  });

  it('an own removal of someone the chain doesn\'t count but the record it goes on names is "removed" too, never left to the fill (the eject hardening)', () => {
    const base = {
      me,
      roster: [listed(me, 'owner'), listed(plain)],
      includable: [plain],
      counted: counted([[me, 'owner'], [plain, 'member']]),
      removing: [newcomer.toUpperCase()],
    };
    expect(entries(rotationPlan(base)).has(newcomer), 'named nowhere: nothing to remove').toBe(false);
    expect(entries(rotationPlan({ ...base, tipNamed: [newcomer.toUpperCase()] })).get(newcomer)?.[0]).toBe('removed');
  });

  it('only this person\'s own role changes are written; the list\'s word is never copied', () => {
    const plan = rotationPlan({
      me,
      roster: [listed(me, 'owner'), listed(plain, 'admin'), listed(admin, 'admin')],
      includable: [plain, admin],
      counted: counted([[me, 'owner'], [plain, 'member'], [admin, 'admin']]),
      removing: [],
      roleChanges: new Map([[plain, 'admin']]),
    });
    const got = entries(plan);
    expect(got.get(plain)?.[1]).toBe('admin');
    expect(got.get(admin)?.[1]).toBeUndefined();
    expect(got.get(me.toLowerCase())?.[1]).toBeUndefined();
  });

  it('the owner\'s hand-over: that member named owner, this account member, from the tap alone; nobody else\'s role moves', () => {
    const plan = rotationPlan({
      me,
      roster: [listed(me, 'owner'), listed(plain, 'member'), listed(admin, 'admin')],
      includable: [plain, admin],
      counted: counted([[me, 'owner'], [plain, 'member'], [admin, 'admin']]),
      removing: [],
      roleChanges: new Map([[plain, 'admin']]),
      handOverTo: plain.toUpperCase(),
    });
    const got = entries(plan);
    expect(got.get(plain)).toEqual(['included', 'owner']);
    expect(got.get(me.toLowerCase())).toEqual(['included', 'member']);
    expect(got.get(admin)?.[1]).toBeUndefined();
    // Not included (not eligible): named pending, never owner-included.
    const notYet = entries(rotationPlan({
      me,
      roster: [listed(me, 'owner'), listed(plain, 'member')],
      includable: [],
      counted: counted([[me, 'owner'], [plain, 'member']]),
      removing: [],
      handOverTo: plain,
    }));
    expect(notYet.get(plain)).toEqual(['pending', 'owner']);
  });

  it('a record on a rejected tip carries the listed members that record names pending, never included', () => {
    const plan = rotationPlan({
      me,
      roster: [listed(me, 'admin'), listed(newcomer)],
      includable: [],
      counted: counted([[me, 'admin']]),
      removing: [],
      rejectedIncluded: [newcomer],
    });
    expect(entries(plan).get(newcomer)?.[0]).toBe('pending');
  });
});

describe('the listed owner\'s claim', () => {
  it('claims only as a chain admin listed owner, when removing the chain\'s owner or when no owner is counted', () => {
    expect(claimsOwner({ myChainRole: 'admin', myListedRole: 'owner', removing: [owner], counted: counted([[owner, 'owner']]) })).toBe(true);
    expect(claimsOwner({ myChainRole: 'admin', myListedRole: 'owner', removing: [], counted: counted([[me, 'admin'], [plain, 'member']]) }), 'no owner counted: tried, the chain decides').toBe(true);
    expect(claimsOwner({ myChainRole: 'admin', myListedRole: 'owner', removing: [plain], counted: counted([[owner, 'owner'], [plain, 'member']]) }), 'a listed old owner: only in the record that removes them').toBe(false);
    expect(claimsOwner({ myChainRole: 'member', myListedRole: 'owner', removing: [owner], counted: counted([[owner, 'owner']]) })).toBe(false);
    expect(claimsOwner({ myChainRole: 'admin', myListedRole: 'admin', removing: [owner], counted: counted([[owner, 'owner']]) })).toBe(false);
    expect(claimsOwner({ myChainRole: 'owner', myListedRole: 'owner', removing: [], counted: counted([[me, 'owner']]) }), 'already the owner').toBe(false);
    const plan = rotationPlan({ me, roster: [listed(me, 'owner')], includable: [], counted: counted([[me, 'admin'], [owner, 'owner']]), removing: [owner], claimsOwner: true });
    expect(entries(plan).get(me.toLowerCase())?.[1]).toBe('owner');
    expect(entries(plan).get(owner)?.[0]).toBe('removed');
  });
});

describe('a transition\'s plan', () => {
  it('takes every role as listed, set explicitly: confirmed included, every other listed key-holder pending, keyless members left out', () => {
    const plan = transitionPlan({
      me,
      roster: [listed(owner, 'owner'), listed(me, 'admin'), listed(admin, 'admin'), listed(plain), listed(newcomer), listed(keyless, 'member', false)],
      confirmed: [owner, admin],
    })!;
    const got = entries(plan);
    expect(plan[0].userId).toBe(me);
    expect(got.get(me.toLowerCase())).toEqual(['included', 'admin']);
    expect(got.get(owner)).toEqual(['included', 'owner']);
    expect(got.get(admin)?.[1]).toBe('admin');
    expect(got.get(plain), 'listed, not confirmed').toEqual(['pending', 'member']);
    expect(got.get(newcomer)?.[0]).toBe('pending');
    expect(got.has(keyless)).toBe(false);
    expect(plan.length).toBe(5);
  });

  it('none from a plain member, without exactly one listed owner, or while the owner has no keys', () => {
    expect(transitionPlan({ me, roster: [listed(owner, 'owner'), listed(me)], confirmed: [owner] })).toBeNull();
    expect(transitionPlan({ me, roster: [listed(owner, 'owner', false), listed(me, 'admin')], confirmed: [] })).toBeNull();
    expect(transitionPlan({ me, roster: [listed(me, 'admin'), listed(admin, 'admin')], confirmed: [admin] })).toBeNull();
    expect(transitionPlan({ me, roster: [listed(owner, 'owner'), listed(plain, 'owner'), listed(me, 'admin')], confirmed: [] })).toBeNull();
    expect(transitionPlan({ me, roster: [listed(owner, 'owner')], confirmed: [owner] }), 'this account not on the list').toBeNull();
    expect(transitionPlan({ me, roster: [listed(me, 'owner')], confirmed: [] })).not.toBeNull();
  });
});

describe('repairs', () => {
  it('only a record rejected for whom it includes, or a MISATTRIBUTED one, is repaired: a record that fails its structure, signature or chain is no record to link to', () => {
    const status = (version: number, state: RecordVersionState, problem: RecordProblem) => statusOf(version, state, problem);
    const versions = [
      status(3, 'rejected', 'r2NotAllowed'),
      status(4, 'rejected', 'r2UnmatchedEntry'),
      status(5, 'rejected', 'role'),
      status(6, 'rejected', 'removal'),
      status(7, 'rejected', 'signature'),
      status(8, 'rejected', 'structure'),
      status(9, 'waiting', 'r2NotAllowed'),
      status(10, 'accepted', 'none'),
      // Nothing is sealed under its key; only a repair brings writes back.
      status(11, 'rejected', 'misattributed'),
      status(12, 'waiting', 'signature'),
    ];
    expect(repairable(versions).map((v) => v.version)).toEqual([3, 4, 5, 6, 11]);
  });
});
