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
import { circleListReads, circleOpenedAcross, listedCircle, openCircleAfterList } from './openCircle';

/**
 * A circle its owner deleted, or one this person was removed from, must not
 * stay open on the page until a reload.
 */

const A = '80f0406b-78ad-4c70-9ffc-4ed597efde9d';
const B = 'beb94184-0000-4000-8000-000000000001';

describe('which circle stays open once a circle list arrives', () => {
  it('a circle still in the list stays open, however its id is written', () => {
    expect(openCircleAfterList(A, [B, A], true)).toBe(A);
    expect(openCircleAfterList(A, [A.toUpperCase()], true)).toBe(A);
    expect(openCircleAfterList(A, [A.replace(/-/g, '')], true)).toBe(A);
  });

  it('a circle the complete list no longer has is closed: deleted, or this person was removed', () => {
    expect(openCircleAfterList(A, [B], true)).toBeNull();
    expect(openCircleAfterList(A, [], true)).toBeNull();
  });

  it('a partial list (more pages) never closes the open circle', () => {
    expect(openCircleAfterList(A, [B], false)).toBe(A);
    expect(openCircleAfterList(A, [], false)).toBe(A);
  });

  it('nothing open stays nothing open (the page then opens the first one listed)', () => {
    expect(openCircleAfterList(null, [A, B], true)).toBeNull();
    expect(openCircleAfterList(null, [], true)).toBeNull();
  });
});

describe('the circle a bell row may open', () => {
  it('a circle in the current list opens, under its listed id', () => {
    expect(listedCircle(A, [B, A])).toBe(A);
    expect(listedCircle(A.toUpperCase(), [B, A])).toBe(A);
    expect(listedCircle(A.replace(/-/g, ''), [A])).toBe(A);
  });

  it('a circle deleted since, or one this person was removed from, opens none', () => {
    expect(listedCircle(A, [B])).toBeNull();
    expect(listedCircle(A, [])).toBeNull();
  });

  it('a row that names no circle opens none', () => {
    expect(listedCircle(undefined, [A])).toBeNull();
    expect(listedCircle(null, [A])).toBeNull();
    expect(listedCircle('', [A])).toBeNull();
  });
});

describe('only the newest read of the list, asked for after the latest create or join, may close the open circle', () => {
  const NEW = 'c0ffee00-0000-4000-8000-000000000002';

  const race = () => {
    const reads = circleListReads();
    let open: string | null = A;
    const answer = (read: number, listed: string[]) => {
      if (reads.mayClose(read)) open = openCircleAfterList(open, listed, true);
    };
    return { reads, answer, get open() { return open; }, set open(v: string | null) { open = v; } };
  };

  it("the race: a read in flight when a circle is created arrives without it, before the page's own read is even asked for, and closes nothing", () => {
    const r = race();
    const poll = r.reads.ask(); // the circle poll asks; its answer is still on the way
    r.reads.joined(); // the person creates a circle; the page reads the list again, but asks only once the keys are loaded…
    r.open = NEW; // …and opens the new circle at once
    r.answer(poll, [A]); // the old list, without the new circle, arrives first
    expect(r.open).toBe(NEW);
    const own = r.reads.ask();
    r.answer(own, [A, NEW]);
    expect(r.open).toBe(NEW);
  });

  it('the same race when the old list arrives after the new read was asked for', () => {
    const r = race();
    const poll = r.reads.ask();
    r.reads.joined();
    const own = r.reads.ask();
    r.open = NEW;
    r.answer(poll, [A]);
    expect(r.open).toBe(NEW);
    r.answer(own, [A, NEW]);
    expect(r.open).toBe(NEW);
  });

  it('the newest read asked for after the join still closes a circle that left the list', () => {
    const reads = circleListReads();
    reads.ask();
    reads.joined();
    const later = reads.ask();
    expect(reads.mayClose(later)).toBe(true);
    expect(openCircleAfterList(B, [A], true)).toBeNull();
  });

  it('an older read answering after a newer one was asked for closes nothing, join or not', () => {
    const reads = circleListReads();
    const first = reads.ask();
    const second = reads.ask();
    expect(reads.mayClose(first)).toBe(false);
    expect(reads.mayClose(second)).toBe(true);
  });

  it('with nothing in flight, the read after a join may close as usual; before any join, every newest read may', () => {
    const reads = circleListReads();
    expect(reads.mayClose(reads.ask())).toBe(true);
    reads.joined();
    expect(reads.mayClose(reads.ask())).toBe(true);
  });
});

describe('a circle opened across one read of the list: its members are read again', () => {
  const locked = { locked: true };
  const open = { locked: false };

  it('locked in the list the page had, readable in the one just read: opened', () => {
    expect(circleOpenedAcross(locked, open)).toBe(true);
  });

  it('still locked, or open before already: not opened here', () => {
    expect(circleOpenedAcross(locked, locked)).toBe(false);
    expect(circleOpenedAcross(open, open)).toBe(false);
    expect(circleOpenedAcross(open, locked)).toBe(false);
  });

  it('new to the list, or gone from it: not opened here (a new circle is read when it is opened)', () => {
    expect(circleOpenedAcross(undefined, open)).toBe(false);
    expect(circleOpenedAcross(locked, undefined)).toBe(false);
    expect(circleOpenedAcross(undefined, undefined)).toBe(false);
  });
});
