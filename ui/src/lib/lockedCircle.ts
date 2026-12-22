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
 * "Locked circle": one placeholder for every circle this browser cannot read,
 * explained by cause.
 *
 * A literal name such as 'Circle' would look real and say nothing of a
 * problem. The causes need opposite responses from the user: wait for an
 * admin, ask an admin to re-key, or restore their own pre-reset keys in the
 * account portal, which few would think to do after an email reset made the
 * data look gone.
 */

export type LockedCircleCause =
  /** We hold no wrap yet: just joined; any member's app online hands it over. */
  | 'awaiting-key'
  /** Our wrap is older than the circle's key: a newer key was not delivered to us (yet). */
  | 'behind'
  /** A wrap was refused: its signature or signer did not check out, or it would
   *  have replaced a key this browser already holds with a different one. */
  | 'unverified'
  /** This browser has already accepted a newer key than the server now offers. */
  | 'stale'
  /** The wrap is sealed to the identity from before this account's password reset. */
  | 'reset'
  /** The wrap does not open with any key this browser has. */
  | 'unreadable';

export interface LockedCircleFacts {
  /** The server served a wrap of the circle key for us. */
  hasWrap: boolean;
  /** Version of our own wrap (`member_key_version`). */
  memberKeyVersion?: number | null;
  /** Version the circle has moved to (`key_version`). */
  circleKeyVersion: number;
  /** What the last key import said about this circle (circleKeyHeal). */
  importOutcome?: 'refused' | 'unreadable';
  /** Some version is held, but none new enough to be the active key. */
  heldButStale: boolean;
  /** An email reset has superseded this account's keys at least once. */
  accountWasReset: boolean;
}

export function lockedCircleCause(f: LockedCircleFacts): LockedCircleCause {
  if (!f.hasWrap) return 'awaiting-key';
  if (typeof f.memberKeyVersion === 'number' && f.memberKeyVersion < f.circleKeyVersion) return 'behind';
  if (f.importOutcome === 'refused') return 'unverified';
  if (f.heldButStale) return 'stale';
  return f.accountWasReset ? 'reset' : 'unreadable';
}

/**
 * The en.json keys (title, body) explaining each cause: what happens and when,
 * never keys. A member who just joined is "Almost ready"; a browser that is
 * behind or cannot open its copy is "Waiting to sync" (the web sends no
 * locations, so nothing is queued here); a password reset waits for another
 * member to confirm it's them.
 */
export const LOCKED_CAUSE_TEXT_KEY: Record<LockedCircleCause, { title: string; body: string }> = {
  'awaiting-key': { title: 'circles.almostReadyTitle', body: 'circles.almostReadyBody' },
  behind: { title: 'circles.waitingToSyncTitle', body: 'circles.waitingToSyncBody' },
  unverified: { title: 'circles.waitingToSyncTitle', body: 'circles.waitingToSyncBody' },
  stale: { title: 'circles.waitingToSyncTitle', body: 'circles.waitingToSyncBody' },
  reset: { title: 'circles.waitingForCircleTitle', body: 'circles.waitingForCircleBody' },
  unreadable: { title: 'circles.waitingToSyncTitle', body: 'circles.waitingToSyncBody' },
};

/**
 * Has an email reset ever superseded this account's keys? Asked of the portal's
 * archived-recovery listing, which is empty for every account that never had
 * one. Once per session, and only when some circle turned out unreadable: it is
 * rate limited and carries wrapped key material we do not otherwise need. Any
 * failure answers false, and the generic explanation is shown.
 */
let resetProbe: Promise<boolean> | null = null;

export function accountWasReset(apiUrl = ''): Promise<boolean> {
  if (!resetProbe) {
    resetProbe = (async () => {
      try {
        const res = await fetch(`${apiUrl}/auth/archived-recovery`, { credentials: 'include' });
        if (!res.ok) return false;
        const body = await res.json();
        const archived = body?.data?.archived;
        return Array.isArray(archived) && archived.length > 0;
      } catch {
        return false;
      }
    })();
  }
  return resetProbe;
}

/** Sign-out: the next account must ask for itself. */
export function resetLockedCircleProbe(): void {
  resetProbe = null;
}
