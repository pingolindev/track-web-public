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
 * When the page reads its received invitations again.
 *
 * The only way to accept an invitation is the Received Invites button, which
 * shows only while the list of them has something in it. Read once per load,
 * the list would miss an invitation that arrives while the page is open: the
 * bell announces it ("You've been invited to join a circle"), and it could
 * not be accepted until the page was reloaded.
 *
 * So:
 * - a new invitation row in the bell reads them at once: it is news;
 * - the window coming back into view (focus, or the tab shown again) reads
 *   them too, at most once per `minGapMs`, so switching windows can't turn it
 *   into a stream of reads. Nothing a read does triggers another.
 */

export const INVITES_REREAD_GAP_MS = 30_000;

export interface ReceivedInvitesRefresher {
  /** The bell saw a new invitation row. */
  onInvitationRow(): void;
  /** The window was focused or the tab shown again. */
  onVisible(): void;
}

export function receivedInvitesRefresher(
  read: () => unknown,
  { minGapMs = INVITES_REREAD_GAP_MS, now = () => Date.now() }: { minGapMs?: number; now?: () => number } = {},
): ReceivedInvitesRefresher {
  let last = -Infinity;
  const go = () => {
    last = now();
    try {
      void Promise.resolve(read()).catch(() => undefined);
    } catch {
      // A failed read leaves the list as it was; the next one tries again.
    }
  };
  return {
    onInvitationRow: go,
    onVisible: () => {
      if (now() - last < minGapMs) return;
      go();
    },
  };
}
