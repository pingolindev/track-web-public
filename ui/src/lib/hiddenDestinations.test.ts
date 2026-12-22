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

// Locally hidden destinations. The destination list is circle-scoped, not
// user-scoped, so most rows belong to other members and cannot be cancelled:
// hiding is the only way to clear one. The property that matters is that the
// prune cannot delete a hide it wasn't given evidence about: the web only ever
// fetches one circle at a time, so a naive global prune would wipe every other
// circle's hides on the first fetch.

const store = new Map<string, string>();

beforeEach(async () => {
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.resetModules();
});

async function load() {
  return await import('./hiddenDestinations');
}

const A = 'circle-a';
const B = 'circle-b';

describe('hideDestination / unhideDestination', () => {
  it('hides and reports hidden', async () => {
    const m = await load();
    expect(m.isDestinationHidden('d1')).toBe(false);
    m.hideDestination('d1', A);
    expect(m.isDestinationHidden('d1')).toBe(true);
    m.unhideDestination('d1');
    expect(m.isDestinationHidden('d1')).toBe(false);
  });

  it('survives a reload — it is a preference, not session state', async () => {
    const first = await load();
    first.hideDestination('d1', A);

    vi.resetModules();
    const second = await load();
    expect(second.isDestinationHidden('d1')).toBe(true);
  });

  it('ignores a repeated hide rather than duplicating it', async () => {
    const m = await load();
    m.hideDestination('d1', A);
    m.hideDestination('d1', A);
    expect(m.hiddenDestinationIds()).toEqual(['d1']);
  });
});

describe('pruneHiddenDestinations', () => {
  it('drops a hide for a destination the circle no longer has', async () => {
    const m = await load();
    m.hideDestination('gone', A);
    m.hideDestination('still', A);

    m.pruneHiddenDestinations(A, ['still']);

    expect(m.isDestinationHidden('gone')).toBe(false);
    expect(m.isDestinationHidden('still')).toBe(true);
  });

  it('leaves other circles alone', async () => {
    const m = await load();
    m.hideDestination('inA', A);
    m.hideDestination('inB', B);

    // Circle A's fetch says nothing about circle B's rows.
    m.pruneHiddenDestinations(A, []);

    expect(m.isDestinationHidden('inA')).toBe(false);
    expect(m.isDestinationHidden('inB')).toBe(true);
  });

  it('keeps a hide whose circle is unknown instead of guessing', async () => {
    const m = await load();
    m.hideDestination('legacy'); // no circle, as an older build would have left it
    m.pruneHiddenDestinations(A, []);
    expect(m.isDestinationHidden('legacy')).toBe(true);
  });

  it('does nothing without a circle id', async () => {
    const m = await load();
    m.hideDestination('d1', A);
    m.pruneHiddenDestinations('', []);
    expect(m.isDestinationHidden('d1')).toBe(true);
  });
});

describe('clearHiddenDestinations', () => {
  it('leaves nothing for the next account to inherit', async () => {
    const m = await load();
    m.hideDestination('d1', A);
    m.hideDestination('d2', B);
    m.clearHiddenDestinations();
    expect(m.hiddenDestinationIds()).toEqual([]);
  });
});

describe('storage failure', () => {
  it('shows every destination rather than losing the map', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('SecurityError: private mode'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => {},
    });
    vi.resetModules();
    const m = await load();

    expect(m.hiddenDestinationIds()).toEqual([]);
    // The hide still applies for this session even though it cannot persist.
    expect(() => m.hideDestination('d1', A)).not.toThrow();
    expect(m.isDestinationHidden('d1')).toBe(true);
  });
});
