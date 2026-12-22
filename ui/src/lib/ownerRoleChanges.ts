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
 * The chain owner's own role changes in a circle with records (a role changes
 * only in a record the chain's owner signs; every other record carries each
 * role over, and a newcomer comes in as a member): when they call for a record
 * now, and what a record the server took settles. Pure, so each rule runs
 * through a shared vector (lib/__vectors__/role-changes-vector.json), which
 * track-ios and track-android run too. A lost promotion fails safe; a lost
 * demotion fails unsafe.
 */
import type { ChainRole } from './refreshRecord';

const lc = (id: string): string => id.trim().toLowerCase();

/** A member as these rules read them (the vector's `members[]`). */
export interface RoleMember {
  userId: string;
  /** On the complete roster read now. */
  listed: boolean;
  /** Listed with both keys. */
  hasKeys: boolean;
  /** Eligible now (`eligibility`). */
  eligible: boolean;
  /** The chain's role for them; undefined: the chain never named them, or no longer counts them. */
  chainRole: ChainRole | undefined;
}

/**
 * Whether the owed role changes call for a record now (the vector's `due`): on
 * the chain owner's device only, some owed (member, role) either has the chain
 * counting the member with another role, or has the chain never naming them,
 * role 'admin', and the member listed with keys and eligible (the promotion's
 * own admission makes them so). A never-named member's demotion is never due:
 * the chain already takes a newcomer as a member, and a record built for
 * anything else names them so.
 */
export function roleChangesDueFor(input: {
  myChainRole: ChainRole | undefined;
  owed: ReadonlyMap<string, ChainRole>;
  members: readonly RoleMember[];
}): boolean {
  if (input.myChainRole !== 'owner') return false;
  const byId = new Map(input.members.map((m) => [lc(m.userId), m]));
  for (const [userId, role] of input.owed) {
    const m = byId.get(lc(userId));
    if (!m) continue;
    if (m.chainRole !== undefined) {
      if (m.chainRole !== role) return true;
    } else if (role === 'admin' && m.listed && m.hasKeys && m.eligible) {
      return true;
    }
  }
  return false;
}

/**
 * At plan time, what a record built now settles once the server takes it (the
 * vector's `settles`, before the take): each owed (member, role) the plan names
 * with that role, plus those of members off the list, and all of them where
 * this device isn't the chain's owner (they can never be written from here). By
 * member and role, so a change made while the record is on its way stays.
 */
export function rolesToSettle(input: {
  chainOwner: boolean;
  owed: ReadonlyMap<string, ChainRole>;
  listed: ReadonlySet<string>;
  planned: ReadonlyArray<{ userId: string; role?: ChainRole }>;
}): Array<[string, ChainRole]> {
  const listed = new Set([...input.listed].map(lc));
  return [...input.owed]
    .filter(([userId, role]) => !input.chainOwner
      || !listed.has(lc(userId))
      || input.planned.some((p) => lc(p.userId) === lc(userId) && p.role === role))
    .map(([userId, role]) => [lc(userId), role]);
}

/**
 * When the server takes the record: of `toSettle`, those the owed changes
 * still hold with the same role (`atTake`, by member). A "Remove admin" made
 * while a promotion's record was on its way stays owed, and the next record
 * writes it.
 */
export function settledAtTake(
  toSettle: ReadonlyArray<readonly [string, ChainRole]>,
  atTake: ReadonlyMap<string, ChainRole>,
): Array<[string, ChainRole]> {
  const now = new Map([...atTake].map(([id, role]) => [lc(id), role]));
  return toSettle.filter(([userId, role]) => now.get(lc(userId)) === role).map(([userId, role]) => [lc(userId), role]);
}
