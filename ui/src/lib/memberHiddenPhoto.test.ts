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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * "Hide photo": this account's own choice on this browser, per member, in every
 * circle. Like the safety-number ticks: per viewing account, canonical ids,
 * kept across a sign-out, gone with the account's erasure (lib/localState
 * names its prefix; lib/forgetAccount deletes by it).
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';
const MEMBER = 'deadbeef-0000-4000-8000-000000000002';
const OTHER = 'deadbeef-0000-4000-8000-000000000003';
const KEY_A = `pingolin.member_hidden_photo.${A}`;

function storage(): { backing: Map<string, string>; stub: Storage } {
  const backing = new Map<string, string>();
  return {
    backing,
    stub: {
      get length() { return backing.size; },
      clear: () => backing.clear(),
      getItem: (k: string) => backing.get(k) ?? null,
      key: (i: number) => Array.from(backing.keys())[i] ?? null,
      removeItem: (k: string) => { backing.delete(k); },
      setItem: (k: string, v: string) => { backing.set(k, String(v)); },
    },
  };
}

describe('hidden photos', () => {
  let kept: Map<string, string>;
  let hidden: typeof import('./memberHiddenPhoto');

  beforeEach(async () => {
    const s = storage();
    kept = s.backing;
    vi.stubGlobal('localStorage', s.stub);
    vi.resetModules();
    hidden = await import('./memberHiddenPhoto');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('hidden and shown again, in epoch seconds; the last one leaves no entry', () => {
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(false);
    hidden.setPhotoHidden(A, MEMBER, true);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(true);
    expect(hidden.isPhotoHidden(A, OTHER)).toBe(false);
    const at = JSON.parse(kept.get(KEY_A)!)[MEMBER];
    expect(at).toBeGreaterThan(1_700_000_000);
    expect(at).toBeLessThan(Date.now());
    hidden.setPhotoHidden(A, MEMBER, false);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(false);
    expect(kept.has(KEY_A)).toBe(false);
  });

  it('is the viewing account\'s: what A hid, B sees', () => {
    hidden.setPhotoHidden(A, MEMBER, true);
    expect(hidden.isPhotoHidden(B, MEMBER)).toBe(false);
    hidden.setPhotoHidden(B, MEMBER, false);
    expect(hidden.isPhotoHidden(A, MEMBER), 'B showing them changes nothing of A\'s').toBe(true);
    expect(hidden.isPhotoHidden(null, MEMBER)).toBe(false);
    expect(hidden.isPhotoHidden(undefined, MEMBER)).toBe(false);
  });

  it('outlives a reload', async () => {
    hidden.setPhotoHidden(A, MEMBER, true);
    vi.resetModules();
    const again = await import('./memberHiddenPhoto');
    expect(again.isPhotoHidden(A, MEMBER)).toBe(true);
  });

  it('every id in any spelling is the same one; an id that isn\'t a UUID hides nothing and writes nothing', () => {
    hidden.setPhotoHidden(A.toUpperCase(), MEMBER.replace(/-/g, ''), true);
    expect(hidden.isPhotoHidden(A, MEMBER.toUpperCase())).toBe(true);
    expect([...kept.keys()]).toEqual([KEY_A]);
    for (const [viewer, member] of [['not-a-uuid', MEMBER], [A, 'bob'], ['', ''], [A, '']]) {
      hidden.setPhotoHidden(viewer, member, true);
      expect(hidden.isPhotoHidden(viewer, member), `${viewer} ${member}`).toBe(false);
    }
    expect([...kept.keys()]).toEqual([KEY_A]);
  });

  it('what doesn\'t read as hidden members hides nobody, and is started over by the next choice', () => {
    for (const bad of ['{not json', '[]', '"x"', 'null', JSON.stringify({ [MEMBER]: 'yes' }), JSON.stringify({ [MEMBER]: 0 }), JSON.stringify({ bob: 1790000000 })]) {
      kept.set(KEY_A, bad);
      expect(hidden.isPhotoHidden(A, MEMBER), bad).toBe(false);
      hidden.setPhotoHidden(A, OTHER, true);
      expect(hidden.isPhotoHidden(A, OTHER), bad).toBe(true);
      expect(Object.keys(JSON.parse(kept.get(KEY_A)!)), bad).toEqual([OTHER]);
    }
  });

  it('storage that can\'t be written: the choice holds until the page is left', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); },
      key: () => null,
      length: 0,
      clear: () => {},
    });
    hidden.setPhotoHidden(A, MEMBER, true);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(true);
    expect(hidden.isPhotoHidden(B, MEMBER)).toBe(false);
    hidden.setPhotoHidden(A, MEMBER, false);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(false);
  });

  it('once it can be written again, what is kept is what counts', () => {
    const working = storage();
    vi.stubGlobal('localStorage', { ...working.stub, setItem: () => { throw new Error('QuotaExceededError'); } });
    hidden.setPhotoHidden(A, MEMBER, true);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(true);
    vi.stubGlobal('localStorage', working.stub);
    hidden.setPhotoHidden(A, MEMBER, true);
    expect(Object.keys(JSON.parse(working.backing.get(KEY_A)!))).toEqual([MEMBER]);
    // Shown again in another tab.
    working.backing.delete(KEY_A);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(false);
  });

  it('no storage at all takes nothing down', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(false);
    expect(() => hidden.setPhotoHidden(A, MEMBER, true)).not.toThrow();
    expect(hidden.isPhotoHidden(A, MEMBER)).toBe(true);
  });
});

describe('where they are kept', () => {
  it('the prefix is among the per-account stores, so the account\'s erasure takes them', async () => {
    const { PER_ACCOUNT_PREFIXES } = await import('./localState');
    const { HIDDEN_PHOTO_PREFIX } = await import('./memberHiddenPhoto');
    expect(PER_ACCOUNT_PREFIXES).toContain(HIDDEN_PHOTO_PREFIX);
  });

  it('forgetting an erased account takes its hidden photos, and nobody else\'s', async () => {
    const { forgetAccountData } = await import('./forgetAccount');
    const local = storage();
    const session = storage();
    local.backing.set(KEY_A, JSON.stringify({ [MEMBER]: 1790000000 }));
    const keyB = `pingolin.member_hidden_photo.${B}`;
    local.backing.set(keyB, JSON.stringify({ [MEMBER]: 1790000000 }));
    await forgetAccountData(A, { local: local.stub, session: session.stub, pending: async () => null, dropDatabase: () => {}, dropTileCache: async () => {} });
    expect([...local.backing.keys()]).toEqual([keyB]);
  });
});
