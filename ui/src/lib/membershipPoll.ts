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
 * The circle list poll's rhythm.
 *
 * The web has no push for what the phones are woken for (MapView's
 * `membershipTick`): a newcomer owed the circle's key, a refresh to finish,
 * this browser's own key having arrived. So a web-only owner's open tab is
 * what hands a newcomer the key, hidden or not. Every 20 s while the tab is
 * visible; every 2 min while it is hidden, slower but never stopped, or
 * "Joining…" would wait for somebody to look at the tab; and at once when it
 * is shown again.
 */
import type { VisibleRefreshOptions } from './visibleRefresh';

export const MEMBERSHIP_POLL_MS = 20_000;
export const MEMBERSHIP_POLL_HIDDEN_MS = 120_000;

/** For `refreshWhileVisible`. The first tick waits: the page has just read the list. */
export const MEMBERSHIP_POLL: VisibleRefreshOptions = {
  intervalMs: MEMBERSHIP_POLL_MS,
  hiddenIntervalMs: MEMBERSHIP_POLL_HIDDEN_MS,
  immediate: false,
};

/** A circle this browser cannot open yet, as the poll's row shows it: its id and this account's own wrap there. */
export interface LockedRow {
  id: string;
  member_key_version?: number | null;
  encrypted_circle_key?: string | null;
}

export const LOCKED_IMPORT_MAX_GAP_MS = 5 * 60_000;

const wrapOf = (row: LockedRow) => `${row.member_key_version ?? ''}:${row.encrypted_circle_key ?? ''}`;

/**
 * When the membership poll asks for this account's circle keys again
 * (`importCircleKeysFromServer`: GET /circles/keys and the crypto) for circles
 * it cannot open yet. Not on every tick, or one locked circle would cost a
 * lookup every 20 s:
 *
 * - when a circle is locked that was not at the last import;
 * - when a locked circle's own wrap on the list (`member_key_version`,
 *   `encrypted_circle_key`) differs from what it was then: a key was handed
 *   over, or replaced, and this is what "Joining…" waits for;
 * - otherwise 5 min after the last import, for what a row cannot show (a
 *   wrap that did not open then, and might now).
 *
 * A circle opening needs nothing: fewer locked circles is no reason to ask.
 * An import whose lookup did not answer counts for nothing, so the next tick
 * asks again.
 */
export class LockedKeyImports {
  private last: { at: number; wraps: Map<string, string> } | null = null;

  /** Whether to import now, for these locked rows. */
  due(locked: readonly LockedRow[], now: number): boolean {
    if (locked.length === 0) return false;
    const last = this.last;
    if (last === null || now - last.at >= LOCKED_IMPORT_MAX_GAP_MS) return true;
    return locked.some((row) => last.wraps.get(row.id) !== wrapOf(row));
  }

  /** An import for these rows got its answer. */
  imported(locked: readonly LockedRow[], now: number): void {
    this.last = { at: now, wraps: new Map(locked.map((row) => [row.id, wrapOf(row)])) };
  }
}
