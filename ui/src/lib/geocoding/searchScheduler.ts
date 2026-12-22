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

/**
 * When a place search runs, the same for the map's search bar
 * and Add Place's:
 * - after a typing pause of SEARCH_PAUSE_MS with at least
 *   MIN_SEARCH_CHARS characters, or two in a script that writes a
 *   name in two (isLongEnough), the search runs: the same wide one
 *   Enter runs (city, address, tile and POI data), which may download
 *   tiles.
 * - Enter searches at once, with no minimum.
 * - Every keystroke that changes the query cancels the pending search and the
 *   running one, so only the latest query's answer is ever shown.
 * - A query whose search already finished is never run again: its answer is
 *   shown again. "The same query" includes where it is about (`scope`): the
 *   same words with the map on another town are another search.
 *
 * Pure: the caller supplies the search and what to show; the timer is
 * injectable. Shared by the map's search bar and Add Place's search.
 */

export const SEARCH_PAUSE_MS = 500;
export const MIN_SEARCH_CHARS = 3;

/** Two characters of a script that writes a name in that many: 東京, 서울, 大阪. */
const TWO_ARE_A_NAME = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]{2}/u;

/**
 * Whether a text is long enough to be searched after a typing pause:
 * MIN_SEARCH_CHARS characters, or two of Chinese, Japanese or Korean. The same
 * rule as both phones'.
 */
export const isLongEnough = (text: string): boolean =>
  Array.from(text.trim()).length >= MIN_SEARCH_CHARS || TWO_ARE_A_NAME.test(text);

/** The text a search is about: trimmed, spaces collapsed, case folded. */
export const searchKey = (query: string): string => query.trim().replace(/\s+/g, ' ').toLowerCase();

/** A position at 3 decimals (about 100 m), as the phones key a search's place; '-' for none. */
export const placeKey = (p?: { lat: number; lng: number } | null): string =>
  p && Number.isFinite(p.lat) && Number.isFinite(p.lng) ? `${p.lat.toFixed(3)},${p.lng.toFixed(3)}` : '-';

export interface SearchSchedulerDeps<R> {
  /**
   * Run the search. `isCancelled()` turns true once a newer query supersedes
   * it. `variant` is a wider kind of search for the same text (Add Place's
   * "search the whole city"), remembered apart; '' for the normal one.
   */
  run(query: string, isCancelled: () => boolean, variant: string): Promise<R>;
  /** A search for `query` started ("Searching…"). */
  started(query: string, variant: string): void;
  /** `query`'s answer, also when it is a finished one shown again. */
  answered(query: string, result: R, variant: string): void;
  /** `query`'s search failed; it may be run again. */
  failed(query: string, error: unknown, variant: string): void;
  /** Nothing to search: the text is empty, or short of the minimum for a pause. */
  idle(): void;
  /** Whether an answer is kept as finished (default yes). An answer that says
   *  the search couldn't run is not: the next pause or Enter tries again. */
  remember?(result: R): boolean;
  /** Where a search now would be about (placeKey of the map's centre, say):
   *  a finished answer is shown again, and a running one kept, only for the
   *  same place. Default: one place. */
  scope?(): string;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface SearchScheduler {
  /** The text changed: cancel, then search after the pause. */
  typed(query: string): void;
  /** Enter, or an explicit wider search: search now. */
  enter(query: string, variant?: string): void;
  /** The search box was cleared or closed: nothing pending, nothing running. */
  cancel(): void;
  /** The same text searched again now, its finished answer forgotten: what it would find has changed (the lists of
   *  well-known places downloaded after it found nothing). */
  again(query: string, variant?: string): void;
}

export function createSearchScheduler<R>(deps: SearchSchedulerDeps<R>): SearchScheduler {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let seq = 0;
  /** What is running now, as `variant|scope|key`; null when nothing is. */
  let running: string | null = null;
  /** Finished searches' answers, by `variant|scope|key`. */
  const settled = new Map<string, R>();
  const idOf = (variant: string, key: string) => `${variant}|${deps.scope?.() ?? ''}|${key}`;

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };
  const stopRunning = () => {
    seq++;
    running = null;
  };

  const start = (query: string, variant: string) => {
    const key = searchKey(query);
    if (!key) {
      stopRunning();
      deps.idle();
      return;
    }
    const id = idOf(variant, key);
    // The same search is already running: let it finish (Enter right after the pause).
    if (running === id) return;
    const known = settled.get(id);
    if (known !== undefined) {
      // Never run again: show its answer again.
      stopRunning();
      deps.answered(query, known, variant);
      return;
    }
    const mine = ++seq;
    running = id;
    deps.started(query, variant);
    deps.run(query, () => mine !== seq, variant).then(
      (result) => {
        if (mine !== seq) return;
        running = null;
        if (deps.remember?.(result) !== false) settled.set(id, result);
        deps.answered(query, result, variant);
      },
      (error) => {
        if (mine !== seq) return;
        running = null;
        deps.failed(query, error, variant);
      },
    );
  };

  return {
    typed(query) {
      stopTimer();
      const key = searchKey(query);
      // The text the running search is about (a trailing space, say): keep it.
      if (running === idOf('', key)) return;
      stopRunning();
      if (!isLongEnough(key)) {
        deps.idle();
        return;
      }
      timer = setTimer(() => {
        timer = null;
        start(query, '');
      }, SEARCH_PAUSE_MS);
    },
    enter(query, variant = '') {
      stopTimer();
      start(query, variant);
    },
    cancel() {
      stopTimer();
      stopRunning();
    },
    again(query, variant = '') {
      stopTimer();
      settled.delete(idOf(variant, searchKey(query)));
      start(query, variant);
    },
  };
}
