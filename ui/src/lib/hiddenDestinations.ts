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
 * Locally hidden destinations.
 *
 * The destinations list is circle-scoped, not user-scoped (`list_by_circle`
 * and `list_all` both return every member's destinations), so most of what you
 * see on the map was put there by somebody else. You cannot cancel those: the
 * backend restricts DELETE to the creator. Hiding is therefore the only "I
 * don't need to see this" that can exist, and it is per device by design: a
 * shared destination is still live for everyone else.
 *
 * Persisted in localStorage rather than on the server because it is a local
 * preference. The cost is that it does not follow you between browsers, which
 * is the accepted trade for not inventing a server-side per-user dismissal
 * table.
 */
import { createSignal } from 'solid-js';

const STORAGE_KEY = 'pingolin_hidden_destinations';
/** destinationId -> circleId, so a per-circle fetch can prune only its own. */
const CIRCLE_KEY = 'pingolin_hidden_destination_circles';

function load(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    // Private mode, quota, or a corrupted value: showing every destination is
    // the safe failure, never losing the map.
    return [];
  }
}

function loadCircles(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CIRCLE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const [hidden, setHidden] = createSignal<string[]>(load());
const [circleOf, setCircleOf] = createSignal<Record<string, string>>(loadCircles());

function persist(ids: string[], circles?: Record<string, string>): void {
  setHidden(ids);
  // Keep the id->circle map to exactly the ids still hidden, so it cannot
  // outlive them.
  const next = circles ?? circleOf();
  const trimmed: Record<string, string> = {};
  for (const id of ids) if (next[id]) trimmed[id] = next[id];
  setCircleOf(trimmed);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
    localStorage.setItem(CIRCLE_KEY, JSON.stringify(trimmed));
  } catch {
    /* the in-memory signals still apply for this session */
  }
}

/** Reactive: reading this in a component/effect re-runs it on hide/unhide. */
export const hiddenDestinationIds = hidden;

export function isDestinationHidden(id: string): boolean {
  return hidden().includes(id);
}

export function hideDestination(id: string, circleId?: string): void {
  if (!id || hidden().includes(id)) return;
  const circles = { ...circleOf() };
  if (circleId) circles[id] = circleId;
  persist([...hidden(), id], circles);
}

export function unhideDestination(id: string): void {
  if (!hidden().includes(id)) return;
  persist(hidden().filter((v) => v !== id));
}

/**
 * Drop hides for destinations that circle no longer has.
 *
 * Without this the set only grows: a destination that flips to `arrived`
 * leaves the list for good, and its hide would sit in localStorage forever for
 * a row nobody can see again.
 *
 * Scoped to one circle on purpose. The web only ever fetches destinations per
 * circle, so a global prune against a single circle's response would delete
 * every hide belonging to the others. Entries are keyed by circle at hide time
 * precisely so this can be safe; an entry whose circle is unknown (hidden by an
 * older build) is left alone rather than guessed at.
 */
export function pruneHiddenDestinations(circleId: string, liveIds: string[]): void {
  if (!circleId) return;
  const live = new Set(liveIds);
  const kept = hidden().filter((id) => {
    const owner = circleOf()[id];
    if (owner !== circleId) return true; // another circle's, or unknown
    return live.has(id);
  });
  if (kept.length !== hidden().length) persist(kept);
}

/** Sign-out: the next account must not inherit this one's hides. */
export function clearHiddenDestinations(): void {
  persist([]);
}
