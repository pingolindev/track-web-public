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
import { earlyCircleList } from './circleListLoad';
import { circleListReads, openCircleAfterList } from './openCircle';

/**
 * The page's first circle list is asked for while the keys import and only
 * shown; the read after the import is the one that acts, with its own token.
 * The page's use of it is pinned in pages/MapView.earlyCircleList.test.ts.
 */

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

describe('the early circle list', () => {
  it('is asked for at once on the first load, and shown only when asked to, after the import', async () => {
    const answer = deferred<string[] | null>();
    let reads = 0;
    const early = earlyCircleList(true, () => (reads++, answer.promise));
    expect(reads).toBe(1);
    const shown: string[][] = [];
    answer.resolve(['X', 'Y']);
    await Promise.resolve();
    expect(shown).toEqual([]);
    await early.show((list) => void shown.push(list));
    expect(shown).toEqual([['X', 'Y']]);
  });

  it('later loads ask for nothing early, and show nothing', async () => {
    let reads = 0;
    const early = earlyCircleList(false, async () => (reads++, ['X']));
    const shown: string[][] = [];
    await early.show((list) => void shown.push(list));
    expect(reads).toBe(0);
    expect(shown).toEqual([]);
  });

  it('a failed early read shows nothing', async () => {
    const early = earlyCircleList(true, async () => null);
    let shown = 0;
    await early.show(() => void (shown += 1));
    expect(shown).toBe(0);
  });
});

/**
 * The load as the page runs it, with the page's own rules for closing a circle
 * (lib/openCircle) and a stand-in for pending changes' list: circle X is in
 * the early list and gone from the one after the import.
 */
describe('a circle in the early list and gone after the import', () => {
  async function load() {
    const reads = circleListReads();
    const shown: string[][] = [];
    let open: string | null = null;
    let listedForPending: string[] | null = null;
    const closes: number[] = [];
    const answers = [['X', 'Y'], ['Y']];
    const read = async () => answers.shift() ?? null;

    const early = earlyCircleList(true, read);
    // the key import happens here
    await early.show((list) => {
      shown.push(list);
      if (!open) open = list[0];
    });
    const token = reads.ask();
    const list = await read();
    if (list) {
      shown.push(list);
      listedForPending = list;
      let closedHere: string | null = null;
      if (reads.mayClose(token)) {
        closes.push(token);
        const before = open;
        open = openCircleAfterList(open, list, true);
        if (before && !open) closedHere = before;
      }
      // As the page does next: no circle open, the first one opens.
      if (!open && list[0]) open = list[0];
      return { shown, open, listedForPending, closes, token, closedHere };
    }
    return { shown, open, listedForPending, closes, token, closedHere: null };
  }

  it('X shows first, then goes from what is shown', async () => {
    const { shown } = await load();
    expect(shown).toEqual([['X', 'Y'], ['Y']]);
  });

  it('X, opened from the early list, closes only through the read after the import, by its token', async () => {
    const { open, closes, token, closedHere } = await load();
    expect(closes).toEqual([token]);
    expect(closedHere).toBe('X');
    expect(open).toBe('Y');
  });

  it("pending changes learn the list only from the read after the import: X's changes are not judged on the early one", async () => {
    const { listedForPending } = await load();
    expect(listedForPending).toEqual(['Y']);
  });
});
