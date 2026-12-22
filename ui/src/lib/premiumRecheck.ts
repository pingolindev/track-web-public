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
 * When the page reads its plan again. Premium (own or through
 * a circle) is read at sign-in; read only then, after an
 * upgrade in the portal Track would still say "Free" and keep
 * premium controls locked until a reload. So it is read again:
 *   - when the tab comes back into view (the portal's upgrade is usually in
 *     another tab), at most once a minute;
 *   - when the server answers a plan limit (402), at most once every few
 *     seconds: the person may have upgraded elsewhere since the last read.
 */
export const PREMIUM_RECHECK_GAP_MS = 60_000;
export const PREMIUM_LIMIT_GAP_MS = 5_000;

export interface PremiumRechecker {
  /** The tab came back into view. */
  onVisible(): void;
  /** The server answered a plan limit (402). */
  onLimit(): void;
}

export function premiumRechecker(read: () => void, now: () => number = () => Date.now()): PremiumRechecker {
  // The sign-in's own read counts as the first.
  let lastVisible = now();
  let lastLimit = -Infinity;
  return {
    onVisible() {
      const t = now();
      if (t - lastVisible < PREMIUM_RECHECK_GAP_MS) return;
      lastVisible = t;
      read();
    },
    onLimit() {
      const t = now();
      if (t - lastLimit < PREMIUM_LIMIT_GAP_MS) return;
      lastLimit = t;
      lastVisible = t;
      read();
    },
  };
}
