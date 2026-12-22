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
import { keptKey } from './pqOnlyKept';
import { join } from 'path';
import { accountOfKey, forgetAccountData, type ForgetDeps } from './forgetAccount';
import { pendingLockName, type PendingLocks } from './pending/lock';
import { LEGACY, OWNERLESS, PER_ACCOUNT_PREFIXES, PER_BROWSER, TAB_STATE } from './localState';
import { MemoryPendingStorage, type StoredChange, type StoredNotice } from './pending/storage';
import { TAB_KEY_STORAGE } from './crypto';
import { readCode } from './readCode.fixture';

/**
 * What the forget route deletes for an erased account: all of that account's,
 * in any spelling, with the .premerge copies, its waiting changes and notices,
 * its ticks and device id; the unnamed legacy and per-browser things only when
 * the browser's recorded owner is that account; the tab's state only when the
 * tab is that account's (or keeps state with no account and the owner is it);
 * nothing of anyone else's, and no ownerless setting.
 */

const SUB = '3f2c9c8e-5a1b-4d7e-9c3a-1b2d3e4f5a6b';
const OTHER = 'bbbbbbbb-1111-4222-8333-444444444444';

function memoryStorage(): Storage & { dump(): Record<string, string> } {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
    dump: () => Object.fromEntries(m),
  };
}

/** Web Locks as the browser's: one holder of a name at a time, in the order asked. */
class FakeLocks implements PendingLocks {
  asked: string[] = [];
  private last = new Map<string, Promise<void>>();
  request(name: string, fn: () => Promise<void>): Promise<void> {
    this.asked.push(name);
    const run = (this.last.get(name) ?? Promise.resolve()).then(fn);
    this.last.set(name, run.catch(() => {}));
    return run;
  }
}

const change = (account: string, id: string): StoredChange =>
  ({ key: `${account}:${id}`, account, id } as unknown as StoredChange);
const notice = (account: string, id: string): StoredNotice =>
  ({ key: `${account}:${id}`, account, id } as unknown as StoredNotice);

describe('forgetting an erased account', () => {
  let local: ReturnType<typeof memoryStorage>;
  let session: ReturnType<typeof memoryStorage>;
  let pending: MemoryPendingStorage;
  let dropped: string[];
  let deps: ForgetDeps;

  beforeEach(() => {
    local = memoryStorage();
    session = memoryStorage();
    pending = new MemoryPendingStorage();
    dropped = [];
    deps = {
      local,
      session,
      pending: async () => pending,
      dropDatabase: (name) => { dropped.push(name); },
      dropTileCache: async () => { dropped.push('pmtiles'); },
    };
  });

  /** Every per-account store for `id` spelt as given, and a .premerge copy of one. */
  const keepFor = (id: string) => {
    for (const prefix of PER_ACCOUNT_PREFIXES) local.setItem(`${prefix}.${id}`, `${prefix} of ${id}`);
    local.setItem(`pingolin.pinned_keys.${id}.premerge`, 'premerge copy');
  };
  const keepEverythingElse = () => {
    for (const key of [...LEGACY, ...PER_BROWSER, 'pingolin.member_verified.c.m']) local.setItem(key, 'legacy or per-browser');
    for (const key of OWNERLESS) local.setItem(key, 'ownerless');
    for (const key of TAB_STATE) session.setItem(key, 'tab');
  };

  it('this browser\'s open Track tabs are told first, with the canonical account; a non-canonical id tells nobody', async () => {
    const told: string[] = [];
    await forgetAccountData(SUB, { ...deps, announce: (a) => told.push(a) });
    expect(told).toEqual([SUB]);
    await forgetAccountData(SUB.toUpperCase(), { ...deps, announce: (a) => told.push(a) });
    expect(told).toEqual([SUB]);
    // A channel that throws keeps nothing back.
    keepFor(SUB);
    await forgetAccountData(SUB, { ...deps, announce: () => { throw new Error('no channel'); } });
    expect(PER_ACCOUNT_PREFIXES.some((p) => local.getItem(`${p}.${SUB}`) !== null)).toBe(false);
  });

  it('every store of the account, in any spelling, and its .premerge copies go; another account\'s stay byte for byte', async () => {
    keepFor(SUB);
    keepFor(SUB.toUpperCase());
    keepFor(SUB.replace(/-/g, ''));
    keepFor(OTHER);
    const others = Object.fromEntries(Object.entries(local.dump()).filter(([k]) => k.includes(OTHER)));
    await forgetAccountData(SUB, deps);
    expect(local.dump()).toEqual(others);
  });

  it('what the account kept about others\' post-quantum-only statements goes with it, entry by entry; another account\'s stays', async () => {
    const member = 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddd';
    const mine = [keptKey(SUB, member, 'ab'.repeat(32))!, keptKey(SUB, SUB, 'cd'.repeat(32))!];
    const theirs = keptKey(OTHER, member, 'ab'.repeat(32))!;
    for (const key of [...mine, theirs]) local.setItem(key, '{"kept":"entry"}');
    // Named like an entry, but not one: left alone.
    const lookalikes = [`pingolin.pq_only.v1.track.${SUB}`, `pingolin.pq_only.v1.track.${SUB}.${member}`, `pingolin.pq_only.v2.track.${SUB}.${member}.${'ab'.repeat(32)}`];
    for (const key of lookalikes) local.setItem(key, 'x');
    await forgetAccountData(SUB, deps);
    for (const key of mine) expect(local.getItem(key), key).toBeNull();
    expect(local.getItem(theirs)).toBe('{"kept":"entry"}');
    for (const key of lookalikes) expect(local.getItem(key), key).toBe('x');
    expect(accountOfKey(mine[0])).toBe(SUB);
    expect(accountOfKey(theirs)).toBe(OTHER);
  });

  it('its waiting changes and notices go, in any spelling; another account\'s stay', async () => {
    await pending.update(SUB, 'c1', () => ({ put: change(SUB, 'c1') }));
    await pending.update(SUB.toUpperCase(), 'c2', () => ({ put: change(SUB.toUpperCase(), 'c2') }));
    await pending.putNotice(notice(SUB, 'n1'));
    await pending.update(OTHER, 'c3', () => ({ put: change(OTHER, 'c3') }));
    await pending.putNotice(notice(OTHER, 'n2'));
    await forgetAccountData(SUB, deps);
    expect([...pending.changes.keys()]).toEqual([`${OTHER}:c3`]);
    expect([...pending.notices.keys()]).toEqual([`${OTHER}:n2`]);
  });

  it('its waiting changes go only once no pass over them is running, in any tab: the runner\'s lock, by its name', async () => {
    await pending.update(SUB, 'c1', () => ({ put: change(SUB, 'c1') }));
    const locks = new FakeLocks();
    let endPass!: () => void;
    // A pass in another tab holds the account's lock.
    void locks.request(pendingLockName(SUB), () => new Promise<void>((r) => { endPass = r; }));
    const forgetting = forgetAccountData(SUB, { ...deps, locks: () => locks });
    await new Promise((r) => setTimeout(r, 0));
    expect([...pending.changes.keys()]).toEqual([`${SUB}:c1`]);
    endPass();
    await forgetting;
    expect([...pending.changes.keys()]).toEqual([]);
    expect(locks.asked).toEqual([`pingolin.pending.${SUB}`, `pingolin.pending.${SUB}`]);
  });

  it('the route and an open tab that hears the account was erased (no deps) take this browser\'s Web Locks; the tab opens only a kept store', () => {
    const src = readCode(join(__dirname, 'forgetAccount.ts'));
    const route = src.slice(src.indexOf('export const browserDeps = (): ForgetDeps => ({'), src.indexOf('export async function forgetWaitingChanges('));
    expect(route).toMatch(/^ {2}locks: webLocks,$/m);
    expect(src).toContain("deps: Pick<ForgetDeps, 'pending' | 'locks'> = { pending: pendingIfKept, locks: webLocks },");
    expect(src).toContain('const waits: Array<Promise<void>> = [forgetWaitingChanges(account, deps)];');
  });

  it('the unnamed legacy and per-browser things go when the recorded owner is the account, with the owner mark; ownerless settings stay', async () => {
    keepEverythingElse();
    local.setItem('pingolin.last_account', SUB);
    await forgetAccountData(SUB, deps);
    expect(Object.keys(local.dump()).sort()).toEqual([...OWNERLESS].sort());
    expect(dropped.sort()).toEqual(['geocoding-regions', 'geocoding-tiles', 'pmtiles', 'track-notification-sounds']);
  });

  it('owned by another account, or by nobody: the unnamed things stay', async () => {
    for (const owner of [OTHER, null, 'not-a-uuid']) {
      local.clear();
      dropped = [];
      keepEverythingElse();
      if (owner) local.setItem('pingolin.last_account', owner);
      const before = local.dump();
      await forgetAccountData(SUB, deps);
      expect(local.dump(), String(owner)).toEqual(before);
      expect(dropped, String(owner)).toEqual([]);
    }
  });

  it('the tab\'s state goes when the tab is the account\'s, or keeps state with no account and the owner is the account: another\'s tab stays', async () => {
    const tab = (account: string | null) => {
      session.clear();
      for (const key of TAB_STATE) session.setItem(key, 'tab');
      session.setItem('pingolin.pinned_keys.client_key', 'legacy');
      if (account) session.setItem('pingolin_tab_account', account);
    };
    tab(SUB);
    await forgetAccountData(SUB, deps);
    expect(session.dump()).toEqual({});

    tab(null);
    local.setItem('pingolin.last_account', SUB);
    await forgetAccountData(SUB, deps);
    expect(session.dump(), 'id-less, owner the account').toEqual({});

    tab(null);
    local.setItem('pingolin.last_account', OTHER);
    await forgetAccountData(SUB, deps);
    expect(Object.keys(session.dump()).length, 'id-less, owner another').toBe(TAB_STATE.length + 1);

    tab(OTHER);
    local.setItem('pingolin.last_account', SUB);
    await forgetAccountData(SUB, deps);
    expect(session.dump()['pingolin_tab_account'], 'another account\'s tab').toBe(OTHER);
    expect(Object.keys(session.dump()).length).toBe(TAB_STATE.length + 2);
  });

  it('every synchronous delete is done before the first wait: a waiting-changes store or a tile cache that never answers keeps none of them back', () => {
    keepFor(SUB);
    keepFor(OTHER);
    keepEverythingElse();
    session.setItem('pingolin_tab_account', SUB);
    local.setItem('pingolin.last_account', SUB);
    const others = Object.fromEntries(Object.entries(local.dump()).filter(([k]) => k.includes(OTHER) || OWNERLESS.includes(k)));
    const never = new Promise<never>(() => {});
    const stuck: ForgetDeps = { ...deps, pending: () => never, dropTileCache: () => never };
    // Not awaited: what goes, goes at once.
    void forgetAccountData(SUB, stuck);
    expect(local.dump()).toEqual(others);
    expect(session.dump()).toEqual({});
    expect(dropped.sort()).toEqual(['geocoding-regions', 'geocoding-tiles', 'track-notification-sounds']);
  });

  it('only a canonical id is acted on, as the receipt names it', async () => {
    keepFor(SUB);
    const before = local.dump();
    await forgetAccountData(SUB.toUpperCase(), deps);
    await forgetAccountData('not-a-uuid', deps);
    expect(local.dump()).toEqual(before);
  });

  it('the key lists: a per-account key is read by its prefix and id; the tab list holds every key lib/crypto keeps for a tab', () => {
    expect(accountOfKey(`pingolin.refresh_ledger.${SUB.toUpperCase()}`)).toBe(SUB);
    expect(accountOfKey(`pingolin.pinned_keys.${SUB}.premerge`)).toBe(SUB);
    expect(accountOfKey('pingolin.pinned_keys.nonce')).toBeNull();
    expect(accountOfKey('pingolin.invite_renewal_waits.anon')).toBeNull();
    expect(accountOfKey(`pingolin.member_verified.${SUB}.${OTHER}`)).toBeNull();
    for (const key of TAB_KEY_STORAGE) expect(TAB_STATE, key).toContain(key);
  });
});
