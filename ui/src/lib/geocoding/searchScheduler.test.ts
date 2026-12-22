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
import { createSearchScheduler, isLongEnough, MIN_SEARCH_CHARS, placeKey, SEARCH_PAUSE_MS, searchKey } from './searchScheduler';

/**
 * The place search runs by itself after a short pause: after ~500 ms with at
 * least 3 characters it runs what Enter runs; Enter still searches at once;
 * each keystroke cancels the pending or running search and only the latest
 * query's answer is shown; the same query is never run again.
 */

interface Run { query: string; variant: string; isCancelled: () => boolean; resolve: (r: string) => void; reject: (e: unknown) => void }

let runs: Run[];
let shown: string[];
let timers: Array<{ fn: () => void; at: number; id: number }>;
let now: number;
let nextId: number;
/** Where the map is, as the caller says it. */
let place: string;

const scheduler = (remember?: (r: string) => boolean) => createSearchScheduler<string>({
  remember,
  scope: () => place,
  run: (query, isCancelled, variant) => new Promise<string>((resolve, reject) => { runs.push({ query, variant, isCancelled, resolve, reject }); }),
  started: (q, v) => { shown.push(`searching ${v}${q}`); },
  answered: (q, r, v) => { shown.push(`answer ${v}${q}: ${r}`); },
  failed: (q, _e, v) => { shown.push(`failed ${v}${q}`); },
  idle: () => { shown.push('idle'); },
  setTimer: (fn, ms) => { const id = nextId++; timers.push({ fn, at: now + ms, id }); return id; },
  clearTimer: (h) => { timers = timers.filter((t) => t.id !== h); },
});
/** Let `ms` pass: fire every timer that comes due. */
const wait = (ms: number) => {
  now += ms;
  for (const t of timers.filter((x) => x.at <= now)) {
    timers = timers.filter((x) => x !== t);
    t.fn();
  }
};
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  runs = [];
  shown = [];
  timers = [];
  now = 0;
  nextId = 1;
  place = 'berlin';
});

describe('the search runs after a typing pause', () => {
  it('only after the pause, and only once for the text the typing ended on', () => {
    const s = scheduler();
    for (const q of ['B', 'Be', 'Ber', 'Berl', 'Berli', 'Berlin']) { s.typed(q); wait(100); }
    expect(runs).toHaveLength(0);
    wait(SEARCH_PAUSE_MS - 100 - 1);
    expect(runs).toHaveLength(0);
    wait(1);
    expect(runs.map((r) => r.query)).toEqual(['Berlin']);
    expect(SEARCH_PAUSE_MS).toBe(500);
  });

  it('not for text shorter than the minimum; Enter has no minimum', () => {
    const s = scheduler();
    s.typed('Be');
    wait(SEARCH_PAUSE_MS * 2);
    expect(runs).toHaveLength(0);
    expect(shown).toEqual(['idle']);
    expect(MIN_SEARCH_CHARS).toBe(3);
    // Counted as characters, not UTF-16 units: three CJK characters are three.
    s.typed('東京都');
    wait(SEARCH_PAUSE_MS);
    expect(runs.map((r) => r.query)).toEqual(['東京都']);
    s.enter('Be');
    expect(runs.map((r) => r.query)).toEqual(['東京都', 'Be']);
  });

  it('two characters are a name in Chinese, Japanese and Korean', () => {
    const s = scheduler();
    for (const q of ['東京', '서울', 'パリ', 'とう', '北京']) {
      s.typed(q);
      wait(SEARCH_PAUSE_MS);
    }
    expect(runs.map((r) => r.query)).toEqual(['東京', '서울', 'パリ', 'とう', '北京']);
    runs.length = 0;
    // Not one, not two of another script, not one of them beside another letter.
    for (const q of ['東', 'ab', 'ул', 'מק', '東a', '東 ', ' 東', '1東']) {
      s.typed(q);
      wait(SEARCH_PAUSE_MS);
    }
    expect(runs).toEqual([]);
  });

  it('is the rule for the server too', () => {
    expect(['東京', 'pin', '東 京'].map(isLongEnough)).toEqual([true, true, true]);
    expect(['東', 'pi', 'ab', '  ab  ', '東a', ''].map(isLongEnough)).toEqual([false, false, false, false, false, false]);
  });

  it('Enter searches at once and the pause then adds nothing', () => {
    const s = scheduler();
    s.typed('Berlin');
    s.enter('Berlin');
    expect(runs.map((r) => r.query)).toEqual(['Berlin']);
    wait(SEARCH_PAUSE_MS * 2);
    expect(runs).toHaveLength(1);
  });
});

describe('only the latest query\'s answer is shown', () => {
  it('a keystroke cancels the running search; its late answer is dropped', async () => {
    const s = scheduler();
    s.typed('Berlin');
    wait(SEARCH_PAUSE_MS);
    const berlin = runs[0];
    s.typed('Berlin, Germany');
    expect(berlin.isCancelled()).toBe(true);
    berlin.resolve('stale rows');
    await settle();
    expect(shown.some((x) => x.includes('stale rows'))).toBe(false);
    wait(SEARCH_PAUSE_MS);
    runs[1].resolve('rows');
    await settle();
    expect(shown.at(-1)).toBe('answer Berlin, Germany: rows');
  });

  it('a new Enter cancels the running search too', async () => {
    const s = scheduler();
    s.enter('Paris');
    s.enter('Rome');
    expect(runs[0].isCancelled()).toBe(true);
    expect(runs[1].isCancelled()).toBe(false);
    runs[0].resolve('paris rows');
    runs[1].resolve('rome rows');
    await settle();
    expect(shown.filter((x) => x.startsWith('answer'))).toEqual(['answer Rome: rome rows']);
  });

  it('clearing the box cancels what is pending and running', async () => {
    const s = scheduler();
    s.typed('Berlin');
    wait(SEARCH_PAUSE_MS);
    s.typed('Mun');
    s.cancel();
    wait(SEARCH_PAUSE_MS * 2);
    expect(runs).toHaveLength(1);
    expect(runs[0].isCancelled()).toBe(true);
  });

  it('a keystroke that leaves the text the same (a trailing space) keeps the search running', () => {
    const s = scheduler();
    s.typed('Berlin');
    wait(SEARCH_PAUSE_MS);
    s.typed('Berlin ');
    expect(runs[0].isCancelled()).toBe(false);
    wait(SEARCH_PAUSE_MS);
    expect(runs).toHaveLength(1);
  });
});

describe('a finished query is never run again', () => {
  it('its answer is shown again, after a pause or on Enter; one run per settled query', async () => {
    const s = scheduler();
    s.typed('Berlin');
    wait(SEARCH_PAUSE_MS);
    runs[0].resolve('rows');
    await settle();
    s.typed('Berlinx');
    s.typed('Berlin');
    wait(SEARCH_PAUSE_MS);
    s.enter('berlin');
    s.enter('  BERLIN ');
    expect(runs).toHaveLength(1);
    expect(shown.filter((x) => x === 'answer Berlin: rows' || x === 'answer berlin: rows' || x === 'answer   BERLIN : rows')).toHaveLength(4);
    expect(searchKey('  BERLIN  Mitte ')).toBe('berlin mitte');
  });

  it('a cancelled or failed one may run again', async () => {
    const s = scheduler();
    s.enter('Berlin');
    s.enter('Munich');
    runs[1].reject(new Error('down'));
    await settle();
    expect(shown.at(-1)).toBe('failed Munich');
    s.enter('Munich');
    s.enter('Berlin');
    expect(runs.map((r) => r.query)).toEqual(['Berlin', 'Munich', 'Munich', 'Berlin']);
  });

  it('an answer the caller doesn\'t keep (the search couldn\'t run) is run again', async () => {
    const s = scheduler((r) => r !== 'unavailable');
    s.enter('Berlin');
    runs[0].resolve('unavailable');
    await settle();
    expect(shown.at(-1)).toBe('answer Berlin: unavailable');
    s.enter('Berlin');
    expect(runs).toHaveLength(2);
    runs[1].resolve('rows');
    await settle();
    s.enter('Berlin');
    expect(runs).toHaveLength(2);
  });

  it('the same words somewhere else are another search; back where they were asked, the answer is shown again', async () => {
    const s = scheduler();
    s.typed('bakery');
    wait(SEARCH_PAUSE_MS);
    runs[0].resolve('berlin bakeries');
    await settle();
    // The map moved to another town, the box was cleared, the same word typed again.
    place = 'munich';
    s.cancel();
    s.typed('bakery');
    wait(SEARCH_PAUSE_MS);
    expect(runs.map((r) => r.query)).toEqual(['bakery', 'bakery']);
    // Searching there, not Berlin's answer shown again.
    expect(shown.at(-1)).toBe('searching bakery');
    runs[1].resolve('munich bakeries');
    await settle();
    expect(shown.at(-1)).toBe('answer bakery: munich bakeries');
    place = 'berlin';
    s.enter('bakery');
    expect(runs).toHaveLength(2);
    expect(shown.at(-1)).toBe('answer bakery: berlin bakeries');
  });

  it('a running search is kept by a same-text keystroke only while the map is where it started', () => {
    const s = scheduler();
    s.typed('bakery');
    wait(SEARCH_PAUSE_MS);
    place = 'munich';
    s.typed('bakery ');
    expect(runs[0].isCancelled()).toBe(true);
    wait(SEARCH_PAUSE_MS);
    expect(runs).toHaveLength(2);
  });

  it('a place is keyed as the server\'s cache keys it: about 100 m', () => {
    expect(placeKey({ lat: 52.52001, lng: 13.40499 })).toBe('52.520,13.405');
    expect(placeKey({ lat: 52.5204, lng: 13.4049 })).toBe(placeKey({ lat: 52.52001, lng: 13.40499 }));
    expect(placeKey({ lat: 52.5214, lng: 13.405 })).not.toBe(placeKey({ lat: 52.52, lng: 13.405 }));
    expect(placeKey(null)).toBe('-');
    expect(placeKey(undefined)).toBe('-');
    expect(placeKey({ lat: Number.NaN, lng: 1 })).toBe('-');
  });

  it('a wider kind of search for the same text is its own search', async () => {
    const s = scheduler();
    s.enter('Main St');
    runs[0].resolve('cell rows');
    await settle();
    s.enter('Main St', 'city');
    expect(runs.map((r) => `${r.variant}|${r.query}`)).toEqual(['|Main St', 'city|Main St']);
    runs[1].resolve('city rows');
    await settle();
    s.enter('Main St', 'city');
    expect(runs).toHaveLength(2);
    expect(shown.at(-1)).toBe('answer cityMain St: city rows');
  });
});

describe('a finished query searched again', () => {
  it('runs once more when asked to (the lists of well-known places arrived), its kind kept', async () => {
    const s = scheduler();
    s.enter('eiffel', 'farther');
    runs[0].resolve('nothing');
    await settle();
    s.enter('eiffel', 'farther');
    expect(runs).toHaveLength(1);
    s.again('eiffel', 'farther');
    expect(runs.map((r) => `${r.variant}|${r.query}`)).toEqual(['farther|eiffel', 'farther|eiffel']);
    runs[1].resolve('Eiffel Tower');
    await settle();
    expect(shown.at(-1)).toBe('answer farthereiffel: Eiffel Tower');
  });
});
