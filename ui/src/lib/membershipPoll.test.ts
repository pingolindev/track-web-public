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
import {
  LOCKED_IMPORT_MAX_GAP_MS,
  LockedKeyImports,
  MEMBERSHIP_POLL,
  MEMBERSHIP_POLL_HIDDEN_MS,
  MEMBERSHIP_POLL_MS,
} from './membershipPoll';
import { refreshWhileVisible, type VisibilitySource } from './visibleRefresh';

/**
 * The circle list poll is how a web-only owner hands a newcomer the key, so
 * while the tab is hidden it slows to every 2 minutes and never stops; shown
 * again, it ticks at once.
 */

class FakeDocument implements VisibilitySource {
  visibilityState = 'visible';
  private listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', listener: () => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'visibilitychange', listener: () => void) {
    this.listeners.delete(listener);
  }
  become(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  }
}

describe('the membership poll\'s rhythm', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('is 20 s visible and 2 min hidden', () => {
    expect(MEMBERSHIP_POLL_MS).toBe(20_000);
    expect(MEMBERSHIP_POLL_HIDDEN_MS).toBe(120_000);
  });

  it('visible: the first tick 20 s after the page read the list, then every 20 s', () => {
    const doc = new FakeDocument();
    const tick = vi.fn();
    const stop = refreshWhileVisible(tick, { ...MEMBERSHIP_POLL, doc });
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(tick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(40_000);
    expect(tick).toHaveBeenCalledTimes(3);
    stop();
  });

  it('hidden: every 2 min, never stopped; shown again: at once, then every 20 s', () => {
    const doc = new FakeDocument();
    const tick = vi.fn();
    const stop = refreshWhileVisible(tick, { ...MEMBERSHIP_POLL, doc });
    doc.become('hidden');
    vi.advanceTimersByTime(30 * 60_000);
    expect(tick).toHaveBeenCalledTimes(15);
    doc.become('visible');
    expect(tick).toHaveBeenCalledTimes(16);
    vi.advanceTimersByTime(20_000);
    expect(tick).toHaveBeenCalledTimes(17);
    stop();
  });
});

describe('when the poll asks for the keys of circles it cannot open', () => {
  const T0 = 1_760_000_000_000;
  const waiting = { id: 'c1', member_key_version: null, encrypted_circle_key: null };
  const handedOver = { id: 'c1', member_key_version: 3, encrypted_circle_key: 'ab01' };

  it('nothing locked: never', () => {
    expect(new LockedKeyImports().due([], T0)).toBe(false);
  });

  it('the first time a circle is locked: at once', () => {
    expect(new LockedKeyImports().due([waiting], T0)).toBe(true);
  });

  it('the same rows again: not before 5 min, and at 5 min', () => {
    const imports = new LockedKeyImports();
    imports.imported([waiting], T0);
    expect(imports.due([waiting], T0 + MEMBERSHIP_POLL_MS)).toBe(false);
    expect(imports.due([waiting], T0 + LOCKED_IMPORT_MAX_GAP_MS - 1)).toBe(false);
    expect(imports.due([waiting], T0 + LOCKED_IMPORT_MAX_GAP_MS)).toBe(true);
    expect(LOCKED_IMPORT_MAX_GAP_MS).toBe(5 * 60_000);
  });

  it('a key handed over (the row now carries a wrap): at once', () => {
    const imports = new LockedKeyImports();
    imports.imported([waiting], T0);
    expect(imports.due([handedOver], T0 + MEMBERSHIP_POLL_MS)).toBe(true);
  });

  it('a wrap replaced (another version, or other bytes): at once', () => {
    const imports = new LockedKeyImports();
    imports.imported([handedOver], T0);
    expect(imports.due([{ ...handedOver, member_key_version: 4 }], T0 + MEMBERSHIP_POLL_MS)).toBe(true);
    expect(imports.due([{ ...handedOver, encrypted_circle_key: 'ab02' }], T0 + MEMBERSHIP_POLL_MS)).toBe(true);
  });

  it('another circle locked: at once; one of them opened: no reason to ask', () => {
    const imports = new LockedKeyImports();
    const other = { id: 'c2', member_key_version: 1, encrypted_circle_key: 'cd01' };
    imports.imported([waiting], T0);
    expect(imports.due([waiting, other], T0 + MEMBERSHIP_POLL_MS)).toBe(true);
    imports.imported([waiting, other], T0 + MEMBERSHIP_POLL_MS);
    expect(imports.due([other], T0 + 2 * MEMBERSHIP_POLL_MS)).toBe(false);
  });

  it('an import whose lookup did not answer counts for nothing: the next tick asks again', () => {
    const imports = new LockedKeyImports();
    expect(imports.due([waiting], T0)).toBe(true);
    // not recorded: GET /circles/keys failed
    expect(imports.due([waiting], T0 + MEMBERSHIP_POLL_MS)).toBe(true);
  });

  it('half an hour of 20 s ticks with one circle waiting: 7 imports, not 90', () => {
    const imports = new LockedKeyImports();
    let asked = 0;
    for (let t = 0; t <= 30 * 60_000; t += MEMBERSHIP_POLL_MS) {
      if (imports.due([waiting], T0 + t)) {
        asked += 1;
        imports.imported([waiting], T0 + t);
      }
    }
    expect(asked).toBe(7);
  });
});
