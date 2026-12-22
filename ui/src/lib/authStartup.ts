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
 * Start-up's answer to "who is signed in here?".
 *
 * A `checkAuth` that finds no session may only mean that /auth/me failed (a
 * 5xx, a 429, a WAF page, no connection). The portal hands an
 * already-signed-in visitor straight back, so leaving for the sign-in page
 * then would bounce the tab between the two, blank, and add load to whatever
 * is already failing.
 *
 * So only a confirmed signed-out answer leaves. A failure says so and asks
 * again, with backoff: 2 s, 4 s, 8 s, … up to 30 s, or sooner when the caller's
 * wait ends early (back online, "Try now").
 */
import type { AuthCheck } from '../stores/auth';

export const FIRST_RETRY_MS = 2_000;
export const MAX_RETRY_MS = 30_000;

export interface SettleOptions {
  /** Told before each wait, with how long it will be. */
  onUnreachable: (retryInMs: number) => void;
  /** Wait this long; may end early. */
  wait: (ms: number) => Promise<void>;
  firstDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Ask until the answer is a confirmed one. A check that throws counts as
 * unreachable: nothing about the session was learned.
 */
export async function settleAuth(
  check: () => Promise<AuthCheck>,
  opts: SettleOptions,
): Promise<'signedIn' | 'signedOut'> {
  const max = opts.maxDelayMs ?? MAX_RETRY_MS;
  let delay = opts.firstDelayMs ?? FIRST_RETRY_MS;
  for (;;) {
    let outcome: AuthCheck;
    try {
      outcome = await check();
    } catch {
      outcome = 'unreachable';
    }
    if (outcome !== 'unreachable') return outcome;
    opts.onUnreachable(delay);
    await opts.wait(delay);
    delay = Math.min(delay * 2, max);
  }
}
