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
import { resolve } from 'node:path';
import { readCode } from '../readCode.fixture';

/**
 * The waiting changes are wiped on an explicit sign-out and on an account
 * switch, and kept across a session expiry. On the web, a confirmed 401 runs
 * `clearDurableArtifacts` too (a session that expired), so the wipe belongs
 * in `logout()` alone. Pinned in the source, as keyPresenceGates.test pins
 * its gates.
 */

const auth = readCode(resolve(__dirname, '../../stores/auth.ts'));
const store = readCode(resolve(__dirname, '../../stores/pendingChanges.ts'));

function body(src: string, start: string): string {
  const i = src.indexOf(start);
  expect(i, start).toBeGreaterThan(-1);
  // Up to the next member of the same object literal.
  const rest = src.slice(i + start.length);
  const end = rest.search(/\n {2}[a-zA-Z]+: (async )?\(/);
  return end === -1 ? rest : rest.slice(0, end);
}

describe('where the waiting changes are wiped', () => {
  it('an explicit sign-out wipes them before leaving the page', () => {
    const logout = body(auth, '  logout: async () => {');
    const wipe = logout.indexOf('await wipePendingChanges()');
    expect(wipe).toBeGreaterThan(-1);
    expect(wipe).toBeLessThan(logout.indexOf('window.location.href'));
  });

  it('a session that expired keeps them: neither the durable wipe nor the 401 path touches them', () => {
    expect(body(auth, '  clearDurableArtifacts: () => {')).not.toMatch(/wipePendingChanges|pending/i);
    expect(body(auth, '  checkAuth: async (): Promise<AuthCheck> => {')).not.toMatch(/wipePendingChanges/);
    expect(body(auth, '  clearLocalState: () => {')).not.toMatch(/wipePendingChanges/);
  });

  it('an account switch deletes every other account\'s changes when the queue starts', () => {
    const start = store.slice(store.indexOf('const start = async'), store.indexOf('const queue = async'));
    expect(start).toMatch(/await storage\.deleteOtherAccounts\(account\)/);
  });
});
