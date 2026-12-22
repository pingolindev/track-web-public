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
 * The post-quantum-only publisher: the sweep and the account's statement, wired to the app (the
 * rules are lib/pqOnlyPublish). Tried once a page load, after a records import: by then the
 * keys are loaded and /auth/me has been read. An attempt that does not get through says why in
 * the console and is not tried again until the next load.
 */

import { apiGet, apiPut, isApiSuccess } from '../lib/apiClient';
import { accountHeldToPairs, accountPqOnlyPublishAsked, accountPqOnlyServed, accountTrackReads } from '../lib/accountReadiness';
import { canonicalIdOrNull } from '../lib/canonicalId';
import { ensureMlDsa, hasAuthoritativeSigningKey, hasPqRoot, ownStatementHalf, signOwnPqOnlyStatement } from '../lib/crypto';
import { parseStatementHex } from '../lib/membershipStatement';
import {
  publishWhenSwept, publishingSwitchOn, statementsPaired, toPublish,
  type ListedStatement, type PublishOutcome, type PublishState, type Publisher,
} from '../lib/pqOnlyPublish';
import { ownHeadsPaired } from '../lib/refreshRecords';
import { authStore } from './auth';

interface UnpairedAnswer {
  statements?: Array<{ statement?: unknown; signature?: unknown }>;
  more?: unknown;
}

const state = (): PublishState => ({
  site: publishingSwitchOn(),
  asked: accountPqOnlyPublishAsked(),
  reads: accountTrackReads(),
  served: accountPqOnlyServed() !== null,
  held: accountHeldToPairs(),
  keys: hasPqRoot() && hasAuthoritativeSigningKey(),
});

/** The statements this account signed that the server keeps with one half; null when the read gave no answer. */
async function listUnpaired(): Promise<{ statements: ListedStatement[]; more: boolean } | null> {
  const res = await apiGet<UnpairedAnswer>('/api/v1/circles/statements/unpaired');
  if (!isApiSuccess(res) || !Array.isArray(res.data?.statements)) return null;
  const statements: ListedStatement[] = [];
  for (const st of res.data.statements) {
    // A row this page cannot read is not "none left": the list gave no answer.
    if (typeof st?.statement !== 'string' || typeof st?.signature !== 'string') return null;
    statements.push({ statementHex: st.statement, signatureHex: st.signature });
  }
  return { statements, more: res.data.more === true };
}

/**
 * The half this browser adds to a listed statement, or null to leave it alone: only for one
 * that names the signed-in account as its signer and verifies under the signing key in use
 * (lib/crypto `ownStatementHalf`).
 */
function halfFor(me: string, st: ListedStatement): string | null {
  const parsed = parseStatementHex(st.statementHex);
  if (!parsed || canonicalIdOrNull(parsed.signerUserId) !== me) return null;
  return ownStatementHalf(st.statementHex, st.signatureHex);
}

function publisherFor(me: string): Publisher {
  const stillMe = (): boolean => canonicalIdOrNull(authStore.user()?.id) === me;
  return {
    state: () => (stillMe() ? state() : { ...state(), asked: false }),
    headsPaired: () => (stillMe() ? ownHeadsPaired() : Promise.resolve('not-yet')),
    statementsPaired: async () => {
      // A fresh answer first: the halves go up only while /auth/me serves no statement of this
      // account's, and never after. No answer, no pass.
      if (!(await authStore.rereadOwnPqOnly()) || !stillMe() || !toPublish(state())) return 'not-yet';
      await ensureMlDsa();
      return statementsPaired({
        list: listUnpaired,
        half: (st) => (stillMe() ? halfFor(me, st) : null),
        add: async (halves) => stillMe() && isApiSuccess(await apiPut('/api/v1/circles/statements/halves', { halves })),
      });
    },
    sign: () => (stillMe() ? signOwnPqOnlyStatement(me) : Promise.resolve(null)),
    put: (signed) => authStore.putOwnPqOnly(signed),
    readBack: async () => {
      await authStore.rereadOwnPqOnly();
    },
  };
}

let triedFor: string | null = null;
let inFlight: Promise<PublishOutcome | null> | null = null;

/**
 * After a records import: sweep and publish for the signed-in account, once a page load and
 * account. Null when this load already tried, or nobody is signed in.
 */
export function publishPqOnlyAfterImport(): Promise<PublishOutcome | null> {
  const me = canonicalIdOrNull(authStore.user()?.id);
  if (!me || triedFor === me) return Promise.resolve(null);
  if (inFlight) return inFlight;
  // Cheap, and before anything is marked: an account that is not asked is looked at again at
  // the next import (its keys may not have been loaded yet).
  if (!toPublish(state())) return Promise.resolve('not-asked');
  triedFor = me;
  inFlight = publishWhenSwept(publisherFor(me))
    .then((outcome) => {
      if (outcome === 'published') console.info("[pq-only] this account's post-quantum-only statement for Track is published");
      else console.info(`[pq-only] not published in this page load: ${outcome}`);
      return outcome;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Sign-out: the next account starts from nothing (tests reset it the same way). */
export function resetPqOnlyPublisher(): void {
  triedFor = null;
  inFlight = null;
}
