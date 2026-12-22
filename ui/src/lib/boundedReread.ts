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
 * A list read again on a miss, but not on every miss: at most once per gap,
 * the misses in between answered by the last read (the shape of
 * `readKeysBounded` in stores/namedNotifications.ts). Used for the places a
 * notification names (stores/namedNotifications.ts).
 */

/**
 * `read`, run again at most once per `gapMs`. A call within the gap waits on
 * the last read instead. `mayRead` false (a read now would come too early)
 * answers at once, without reading and without spending the gap. A failed read
 * answers like a finished one: the caller looks again and finds what it finds.
 */
export function boundedReread(
  read: () => Promise<unknown>,
  gapMs: number,
  mayRead: () => boolean = () => true,
): () => Promise<void> {
  let last: { at: number; done: Promise<void> } | null = null;
  return () => {
    if (!mayRead()) return Promise.resolve();
    if (!last || Date.now() - last.at >= gapMs) {
      last = { at: Date.now(), done: read().then(() => undefined, () => undefined) };
    }
    return last.done;
  };
}

/** What `lookup` finds now; or, when it finds nothing, what it finds after one `reread`. */
export async function heldOrAfterReread<T>(lookup: () => T | null, reread: () => Promise<void>): Promise<T | null> {
  const held = lookup();
  if (held !== null) return held;
  await reread();
  return lookup();
}
