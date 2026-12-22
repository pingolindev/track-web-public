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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolve } from 'path';
import { readCode } from './readCode.fixture';

/**
 * Where the safety-number ticks are read and written. Source-reading, like
 * refreshWiring.test.ts, for the dialog and the approval paths; the teardown
 * is run.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));

describe('the ticks wired into the app', () => {
  it('the member dialog shows a tick only for this account, while it matches the pinned keys and the keys on screen, and marks the keys on screen', () => {
    const modal = read('components/MemberDetailModal.tsx');
    expect(modal).toContain('const viewer = () => authStore.user()?.id;');
    expect(modal).toContain('const pin = getPinnedKeysOrIdentity(props.circleId, props.userId);');
    expect(modal).toContain('readVerified(viewer(), props.circleId, props.userId, pinnedKeys(), shownKeys()),');
    expect(modal).toContain('storeVerified(viewer(), props.circleId, props.userId, shown);');
    expect(modal).toContain('clearVerified(viewer(), props.circleId, props.userId);');
  });

  it('an approved key change takes this account\'s tick for the member', () => {
    const store = read('stores/circles.ts');
    expect(store.match(/clearVerified\(getCurrentUserId\(\), /g)).toHaveLength(3);
    expect(store).not.toMatch(/clearVerified\((?!getCurrentUserId\(\))/);
  });
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
  };
}

describe('a sign-out or a session that ended keeps the ticks, as it keeps the pins', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clearDurableArtifacts leaves every account\'s ticks', async () => {
    const A = 'aaaaaaaa-1111-4222-8333-444444444444';
    const kept = JSON.stringify({ 'c0ffee00-0000-4000-8000-000000000001:deadbeef-0000-4000-8000-000000000002': { sharing: '11'.repeat(32), signing: '22'.repeat(32), at: 1790000000 } });
    localStorage.setItem(`pingolin.member_verified_by.${A}`, kept);
    const { authStore } = await import('../stores/auth');
    authStore.clearDurableArtifacts();
    authStore.clearLocalState();
    expect(localStorage.getItem(`pingolin.member_verified_by.${A}`)).toBe(kept);
    // A cold import of the whole auth store after resetModules can take
    // longer than vitest's 5 s default on a busy machine.
  }, 30_000);
});
