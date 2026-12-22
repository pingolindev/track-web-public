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
 * The members a circle's refresh records are judged against, from a
 * roster pass (lib/membershipConfirmation):
 * - everyone on the complete list the pass judged is `listed`, never
 *   anyone from a later fetch;
 * - `confirmed` with the keys the pass confirmed them with, this
 *   account with its own (when they are known here: with only the
 *   stand-in signing key loaded they aren't, and this account is listed
 *   like anyone else); anyone else carries the keys the list shows for
 *   them, unconfirmed, which only the account's own head can vouch for;
 * - someone who published no keys carries none (listed and nothing
 *   more);
 * - the statements on their row (the invitation and the vouches), read;
 * - the list's role, and whether the server holds a wrap for them.
 * `personConfirmedKeys`, for a delivery: this browser's own person
 * chose them with the keys the pass confirmed (`personConfirmed`, from
 * the approval set: "It's them", "Let them in" or their own
 * invitation).
 * A statement whose signer is its subject is kept only when it is an
 * admission (kind 3) and the row's keys are this device's pin for them
 * in this circle (`pinOf`, read as it stands now), or, for this
 * account's own row, its current keys; every other one is dropped as
 * read, so the eligibility check never sees it.
 */

import { keysEqual, type MemberKeys, type RosterEntry, type Verdict } from './membershipConfirmation';
import { uuidToBytes } from './refreshRecord';
import { readStatement, unhex, type HeldStatement, type ListedMember } from './refreshRules';

export function recordMembers(input: {
  entries: RosterEntry[];
  verdicts: Map<string, Verdict>;
  me: string;
  /** This account's own keys (null: not known here, so it is listed with the list's keys, unconfirmed). */
  myKeys: MemberKeys | null;
  /** This browser's own person confirmed this member's current keys. */
  personConfirmed?: (userId: string) => boolean;
  /** This device's pin for a member in this circle (none: not pinned here). */
  pinOf?: (userId: string) => MemberKeys | null;
}): ListedMember[] {
  const members: ListedMember[] = [];
  for (const e of input.entries) {
    let uid: Uint8Array;
    try {
      uid = uuidToBytes(e.userId);
    } catch {
      continue;
    }
    const v = input.verdicts.get(e.userId);
    const confirmedKeys = e.userId === input.me ? input.myKeys : v?.status === 'confirmed' ? v.keys ?? null : null;
    const keys = confirmedKeys ?? e.keys ?? null;
    const known = !!keys && (e.userId === input.me ? input.myKeys !== null : keysEqual(input.pinOf?.(e.userId) ?? null, keys));
    const statements = [e.invitation, ...(e.vouches ?? [])]
      .filter((st): st is NonNullable<typeof st> => !!st)
      .map((st) => readStatement(st.statementHex, st.signatureHex, st.signatureMldsaHex))
      .filter((st): st is HeldStatement => st !== null)
      .filter((st) => st.subject !== st.signer || (known && st.fields.kind === 3));
    members.push({
      userId: e.userId,
      uid,
      ...(keys ? { sharing: unhex(keys.sharingKeyHex), signing: unhex(keys.signingKeyHex) } : {}),
      confirmed: confirmedKeys !== null,
      listed: true,
      listedRole: e.role,
      statements,
      personConfirmedKeys: confirmedKeys !== null && e.userId !== input.me && (input.personConfirmed?.(e.userId) ?? false),
      serverSaysKeyless: typeof e.wrapVersion !== 'number',
    });
  }
  return members;
}
