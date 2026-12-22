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
 * Post-quantum writers: whether this page seals circle keys to members' X-Wing keys beside
 * the classical wraps. On everywhere; localStorage `pq-seal-writers` set to 'false' turns
 * them off in this browser, except for an account held to pairs and for a recipient held to
 * seals: those are sealed to whatever the switch says.
 */

import { accountHeldToPairs } from './accountReadiness';

const LOCAL_SWITCH = 'pq-seal-writers';

export function pqSealWritersEnabled(): boolean {
  // Once this account is held to pairs, this browser's switch turns nothing off.
  if (accountHeldToPairs()) return true;
  try {
    if (globalThis.localStorage?.getItem(LOCAL_SWITCH) === 'false') return false;
  } catch {
    // No storage (a worker, private mode).
  }
  return true;
}

/** Readiness bit 32: every signature this page sends
 *  carries its ML-DSA half. */
export const WRITES_PAIRS = 32;

/**
 * The readiness a tab that holds the account root reports for its session (stores/auth): 1 the
 * root | 4 Track's X-Wing wraps beside a classical wrap | 8 alone, and 32 where this page writes
 * seals. Statements, records and heads carry their ML-DSA half wherever the root is held (each
 * path loads the ML-DSA code before it signs), and seals are written only here, each with its
 * half, so the bit stays true for the session even if writers are turned off later.
 */
export function pqReadsToReport(): number {
  return 1 | 4 | 8 | (pqSealWritersEnabled() ? WRITES_PAIRS : 0);
}

const ALONE_SWITCH = 'pq-seal-alone-writers';

/**
 * Seals alone: whether this page writes a copy as the seal alone, with no classical wrap, to
 * a recipient every one of whose sessions reads one (Track readiness bit 8). Only where seals
 * are written at all; localStorage `pq-seal-alone-writers` set to 'false' keeps both forms.
 */
export function pqSealAloneWritersEnabled(): boolean {
  if (accountHeldToPairs()) return true;
  if (!pqSealWritersEnabled()) return false;
  try {
    return globalThis.localStorage?.getItem(ALONE_SWITCH) !== 'false';
  } catch {
    return true;
  }
}

/**
 * Tell auth what this session reads (`PUT /auth/session/pq-reads`), and read its answer. A fetch
 * whose body nobody reads stays open in the browser (DevTools never sees it finish), and a page
 * with a request open never goes network-idle, so a browser test that waits for that runs into its
 * timeout.
 */
export async function sendPqReads(apiUrl: string, reads: number, fetchImpl: typeof fetch = fetch): Promise<void> {
  const response = await fetchImpl(`${apiUrl}/auth/session/pq-reads`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reads, client: 'web' }),
  });
  await response.text();
}
