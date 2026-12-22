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
import { boundedReread, heldOrAfterReread } from './boundedReread';

// A list read again on a miss, at most once per gap (the places a notification
// names: stores/namedNotifications.ts).

const GAP = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('boundedReread', () => {
  it('reads at most once per gap: a call within it is answered by the last read', async () => {
    const read = vi.fn(async () => {});
    const reread = boundedReread(read, GAP);

    await reread();
    await reread();
    expect(read).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(GAP - 1);
    await reread();
    expect(read).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await reread();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a call while the read is out waits for it, without a second read', async () => {
    let finish!: () => void;
    const read = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const reread = boundedReread(read, GAP);
    let answered = 0;

    const calls = [reread(), reread()].map((p) => p.then(() => { answered++; }));
    await Promise.resolve();
    expect(answered).toBe(0);

    finish();
    await Promise.all(calls);
    expect(answered).toBe(2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('while it may not read, it answers at once and spends nothing: the first call that may, reads', async () => {
    let may = false;
    const read = vi.fn(async () => {});
    const reread = boundedReread(read, GAP, () => may);

    await reread();
    expect(read).not.toHaveBeenCalled();

    may = true;
    await reread();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failed read answers like a finished one, and counts as the gap\'s read', async () => {
    const read = vi.fn(async () => { throw new Error('offline'); });
    const reread = boundedReread(read, GAP);

    await expect(reread()).resolves.toBeUndefined();
    await reread();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('heldOrAfterReread', () => {
  it('what is held is answered without a read', async () => {
    const reread = vi.fn(async () => {});
    expect(await heldOrAfterReread(() => 'Home', reread)).toBe('Home');
    expect(reread).not.toHaveBeenCalled();
  });

  it('a miss is looked up again after one read, and stays a miss when the read did not bring it', async () => {
    let held: string | null = null;
    const reread = vi.fn(async () => { held = 'Home'; });

    expect(await heldOrAfterReread(() => held, reread)).toBe('Home');
    expect(await heldOrAfterReread(() => null, reread)).toBeNull();
    expect(reread).toHaveBeenCalledTimes(2);
  });
});
