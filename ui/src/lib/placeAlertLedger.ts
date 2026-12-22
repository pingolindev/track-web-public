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
 * State + event ledger for subscriber-side place alerts.
 *
 * Backs two rules of the place-alert model:
 *   State:   per-(place, member) in/out state plus the watermark of the last
 *           location already accounted for.
 *   Once:    a given crossing surfaces at most once, claimed by its
 *           `ledgerId`, which is byte-identical on Android, iOS and here.
 *
 * ## Kept in memory, not persisted
 *
 * Android backs the same two structures with Room tables and iOS with CacheStore
 * snapshots. This port keeps them in memory for the session only:
 *
 * - **It is decrypted location data.**
 *   A ledger row is `place:user:transition:time`
 *   ("member X was at place Y at 18:05")
 *   in plaintext. Writing that to IndexedDB
 *   would put it on disk, on what is often
 *   a shared computer, only to close a
 *   dedupe edge case.
 *
 * - **A browser tab is not a background agent.** iOS and Android persist because
 *   the OS kills their process while a crossing is in flight. A tab that reloads
 *   was not watching anything in the meantime.
 *
 * What that costs:
 *
 * - **A crossing missed across a reload** (state resets, so a
 *   member who left while the page reloaded re-seeds as "outside"
 *   and no departure fires). This is a miss, not a false alert,
 *   and the mobile clients cover the same alert reliably.
 * - **Two open tabs each evaluate.** Handled where it shows: the notification
 *   carries `tag = ledgerId`, so the browser replaces rather than stacks and
 *   the user sees one notification per crossing regardless of tab count.
 *
 * It does not cost a duplicate after a reload. `reconcile` primes on first
 * observation and emits nothing, so a refresh while sitting inside a place
 * announces no arrival, as in the mobile SDK.
 *
 * ## Atomicity
 *
 * Every function here is synchronous and contains no `await`. That is the
 * ordering guarantee: JS is single-threaded, so an await-free claim path cannot
 * interleave with a second evaluation the way iOS's could (see the `@MainActor`
 * note in PlaceAlertLedger.swift: an await inside a critical section would let
 * one crossing notify twice). Keep these functions await-free.
 */
import type { Crossing, MemberPlaceState, Transition } from './placeAlertRules';
import { ledgerId } from './placeAlertRules';
import { canonicalIdOrNull } from './canonicalId';
import { MAX_FUTURE_SKEW_MS } from './clockSkew';

/** Which path surfaced a crossing. Used for cross-path de-duplication. */
export type SurfaceSource = 'local' | 'server';

interface LedgerEntry {
  placeId: string;
  userId: string;
  transition: Transition;
  crossedAt: number;
  surfacedAt: number;
  source: SurfaceSource;
  /** Accounted for but never shown (outside the staleness window). */
  silent: boolean;
}

/** `${placeId}|${userId}` -> state. */
const memberStates = new Map<string, MemberPlaceState>();
/** `placeId` -> when the place moved: only later fixes are judged against where it is now. */
const movedAt = new Map<string, number>();
/** `ledgerId` -> entry. Insertion order is chronological enough for pruning. */
const entries = new Map<string, LedgerEntry>();

/**
 * Newest local surface, in epoch ms. The wake-style paths sample this before and
 * after driving a refresh to tell "local evaluation handled it" from "nothing
 * happened" without needing ids in the payload.
 */
let lastLocalSurface = 0;

/**
 * Cap on retained ledger rows. Only the recent past is ever consulted (the
 * dedupe window is 90 s and staleness is 2 h), so this exists purely to stop a
 * long-lived tab growing without bound.
 */
const MAX_ENTRIES = 500;

/** `${placeId}|${userId}`, the member in its canonical spelling where it is a UUID: a re-spelled id can't reset its state. */
const stateKey = (placeId: string, userId: string): string => `${placeId}|${canonicalIdOrNull(userId) ?? userId}`;

/**
 * The per-(place, member) state. A watermark beyond the clock skew is read
 * as none, keeping the in/out state: the next genuine fix is judged again,
 * and nothing re-fires as it would after a reset.
 */
export function memberState(placeId: string, userId: string, now: number = Date.now()): MemberPlaceState | null {
  const state = memberStates.get(stateKey(placeId, userId)) ?? null;
  if (state && state.lastLocationAt > now + MAX_FUTURE_SKEW_MS) return { ...state, lastLocationAt: 0 };
  return state;
}

/**
 * Advance the per-(place, member) state.
 *
 * The watermark only ever moves forward. Two feeds can race (the circle poll and
 * MapView's discrete refresh both accept locations), and letting an older batch
 * lower `lastLocationAt` would let an already-accounted-for point be replayed
 * through `reconcile` and re-drive a transition that was already surfaced.
 */
export function setMemberState(placeId: string, userId: string, state: MemberPlaceState, now: number = Date.now()): void {
  const key = stateKey(placeId, userId);
  const existing = memberStates.get(key);
  // A watermark beyond the clock skew holds nothing back, as memberState reads it.
  if (existing && existing.lastLocationAt <= now + MAX_FUTURE_SKEW_MS && existing.lastLocationAt > state.lastLocationAt) return;
  memberStates.set(key, state);
}

/**
 * A place moved: what was believed about everyone there is forgotten, because
 * in or out of the old ring says nothing about the new one, and read against it
 * makes someone who never went anywhere "leave". The next fix after `at` seeds
 * them again, silently (`reconcile` with no prior state).
 */
export function forgetPlace(placeId: string, at: number): void {
  const prefix = `${placeId}|`;
  for (const key of memberStates.keys()) {
    if (key.startsWith(prefix)) memberStates.delete(key);
  }
  movedAt.set(placeId, at);
}

/** Whether a fix from `timestamp` can be judged against the place as it is now: not one from before it moved. */
export function judgesPlaceNow(placeId: string, timestamp: number): boolean {
  const at = movedAt.get(placeId);
  return at === undefined || timestamp > at;
}

function prune(): void {
  if (entries.size <= MAX_ENTRIES) return;
  const excess = entries.size - MAX_ENTRIES;
  let removed = 0;
  for (const key of entries.keys()) {
    entries.delete(key);
    if (++removed >= excess) break;
  }
}

/**
 * Claim a crossing for surfacing. Returns true exactly once per crossing
 * identity: a second call for the same `ledgerId`, from an overlapping batch or
 * the other detection path, returns false.
 *
 * `now` is injectable so tests need no clock control.
 */
export function claim(
  crossing: Crossing,
  source: SurfaceSource = 'local',
  now: number = Date.now(),
  silent = false,
): boolean {
  return claimWithId(ledgerId(crossing), crossing, source, now, silent);
}

function claimWithId(
  id: string,
  crossing: Crossing,
  source: SurfaceSource,
  now: number,
  silent: boolean,
): boolean {
  if (entries.has(id)) return false;
  entries.set(id, {
    placeId: crossing.placeId,
    userId: crossing.userId,
    transition: crossing.transition,
    crossedAt: Math.trunc(crossing.crossedAt),
    surfacedAt: now,
    source,
    silent,
  });
  if (source === 'local' && !silent) lastLocalSurface = Math.max(lastLocalSurface, now);
  prune();
  return true;
}

/**
 * Record a crossing the server-routed path surfaced (a place-alert notification
 * arriving over the notification poll / web push).
 *
 * The server's notification carries no crossing timestamp (the worker's
 * metadata is place / target / event-type-hash only), so this stamps `now` and
 * relies on `alreadySurfacedNearby` matching on (place, member, transition)
 * within CROSS_PATH_DEDUPE_WINDOW_MS rather than on an exact id.
 */
export function claimServerCrossing(
  placeId: string,
  userId: string,
  transition: Transition,
  now: number = Date.now(),
): boolean {
  // A separate id namespace from the local `ledgerId`, matching Android. Reusing
  // the local form would let a server row claim an id a real local crossing
  // could later derive (same place, member, transition and millisecond), which
  // would silently swallow that crossing. The window check in
  // alreadySurfacedNearby, not this id, is what de-duplicates the two paths.
  return claimWithId(
    `${placeId}:${userId}:${transition}:server:${now}`,
    { placeId, userId, transition, crossedAt: now },
    'server',
    now,
    false,
  );
}

/**
 * Whether the other path already surfaced this crossing near `at`.
 *
 * Mirrors Android's `countSurfacedSince` exactly, including its two filters:
 *
 * - **Scoped to the other `source`.** A window match means "a crossing of
 *   this shape happened recently", which is exactly what a genuine
 *   re-crossing looks like. Checking a path against its own rows would make
 *   a real second arrival look like a duplicate of the first, and a user
 *   who left and came back would lose their alert. Each path de-duplicates
 *   itself exactly: the local one via the ledger id (which includes
 *   `crossedAt`), the server one via its own notification dedupe key.
 * - **Silent rows excluded.** A crossing that only folded into history must
 *   never suppress a genuine live one.
 *
 * Anchored on the crossing time, not "now", and with no upper bound: the other
 * path's view of the same crossing may land either side of ours.
 *
 * A row this page showed within the window matches too, however old its
 * crossing: a server row says nothing about when the crossing was, so it is
 * looked up at the moment it arrives, and one judged late (the phone was
 * offline, the tab hidden) would be shown a second time.
 */
export function alreadySurfacedNearby(
  placeId: string,
  userId: string,
  transition: Transition,
  fromSource: SurfaceSource,
  at: number,
  windowMs: number,
): boolean {
  const since = at - windowMs;
  for (const entry of entries.values()) {
    if (entry.source !== fromSource || entry.silent) continue;
    if (entry.placeId !== placeId || entry.userId !== userId || entry.transition !== transition) continue;
    if (entry.crossedAt >= since || entry.surfacedAt >= since) return true;
  }
  return false;
}

/** Newest local surface in epoch ms, or 0 if nothing has surfaced this session. */
export function lastLocalSurfacedAt(): number {
  return lastLocalSurface;
}

/**
 * Drop everything. Called on logout / account switch alongside
 * `clearAllKeys()` and `locationsStore.clearLocations()`: this holds an
 * account's place and member ids and must not outlive their session.
 */
export function clearLedger(): void {
  memberStates.clear();
  movedAt.clear();
  entries.clear();
  lastLocalSurface = 0;
}

/** Test seam: current row count. */
export function ledgerSize(): number {
  return entries.size;
}
