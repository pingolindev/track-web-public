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

import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'path';
import { deleteAccountWhenIdle, pendingLockName, webLocks } from './lock';
import { MemoryPendingStorage, type StoredChange } from './storage';
import { readCode } from '../readCode.fixture';

/**
 * A delete of an account's waiting changes waits for a pass over them to
 * end, in whichever tab it runs, so the pass can't put one back after they
 * go. One lock for both, by one name (the forget route's delete:
 * lib/forgetAccount.test.ts).
 */

const A = '11111111-1111-4111-8111-111111111111';
const change = (account: string, id: string): StoredChange =>
  ({ key: `${account}:${id}`, account, id } as unknown as StoredChange);

describe('the runner\'s lock', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is this browser\'s Web Locks when it has them, and none without', () => {
    const locks = { request: async () => {} };
    vi.stubGlobal('navigator', { locks });
    expect(webLocks()).toBe(locks);
    vi.stubGlobal('navigator', {});
    expect(webLocks()).toBeNull();
  });

  it('without Web Locks, the delete happens at once', async () => {
    const store = new MemoryPendingStorage();
    await store.update(A, 'c1', () => ({ put: change(A, 'c1') }));
    await deleteAccountWhenIdle(store, A, null);
    expect([...store.changes.keys()]).toEqual([]);
  });

  it('a pass takes the same lock, by the same name (source)', () => {
    expect(pendingLockName(A)).toBe(`pingolin.pending.${A}`);
    const runner = readCode(join(__dirname, '..', '..', 'stores', 'pendingChanges.ts'));
    const withLock = runner.slice(runner.indexOf('const withLock = async'), runner.indexOf('const runNow = async'));
    expect(withLock).toContain('const locks = webLocks();');
    expect(withLock).toContain('await locks.request(pendingLockName(account), fn);');
  });
});
