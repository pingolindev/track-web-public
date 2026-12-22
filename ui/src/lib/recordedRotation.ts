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
 * Who a rotation of a circle with refresh records names, and how (track-ios's
 * RecordedRotation, rule for rule). Pure, so each rule is testable. The builder
 * (lib/refreshBuild) then checks the record exactly as every other device will
 * check it, and refuses it otherwise: a wrong plan costs a rotation, never a
 * wrong record.
 *
 * The app names this account (included), the members eligible here
 * (included), the others the chain still counts (pending: the builder takes
 * their commitment from the chain), its own person's removals, and, on the
 * chain owner's browser, its own person's role changes. Nobody else: the
 * builder fills in every member the previous record included or carried
 * pending who is off the complete list, and refuses a listed member the plan
 * leaves out.
 */

import type { ChainRole } from './refreshRecord';
import type { PlannedEntry } from './refreshBuild';
import type { VersionStatus } from './refreshRules';

/** A member on the complete roster the confirmation pass judged. */
export interface ListedForPlan {
  userId: string;
  /** The server's word: only a transition's roles and an owner's claim read it. */
  role: ChainRole;
  /**
   * Whether they have published keys. A member with none is never included
   * (nothing to wrap to) and never named in a transition (no commitment
   * yet); one the chain already counts is carried pending with the chain's
   * commitment.
   */
  hasKeys: boolean;
}

const lc = (id: string) => id.toLowerCase();
const lowered = (ids: Iterable<string>) => new Set([...ids].map(lc));
const loweredMap = <V>(map: Map<string, V>) => {
  const out = new Map<string, V>();
  for (const [k, v] of map) if (!out.has(lc(k))) out.set(lc(k), v);
  return out;
};

/**
 * A rotation or a repair.
 * - `includable`: a yes from `refreshEligibility(…, 'include')`; it
 *   needs the keys this browser confirms, so a member whose keys changed
 *   without their person's yes is never in it, and is left pending.
 * - `counted`: the chain's role of each member it counts (`chainRole`).
 * - `removing`: this browser's person's own removals
 *   the chain doesn't carry yet: the member an eject
 *   removes, and those its person removed since.
 * - `rejectedIncluded`: on any record built on a record rejected
 *   here (a repair or not), the listed members that record names
 *   included or pending whom the chain doesn't count here: they were
 *   not eligible, or nobody here matched them. A record must name
 *   every one of them, so they are carried pending, never included.
 * - `roleChanges`: the role changes this browser's person made, on the
 *   chain owner's browser only. Nobody copies a role from the list.
 * - `claimsOwner`: the listed owner's claim (see `claimsOwner` below).
 * - `handOverTo`: the owner's hand-over: that member is named
 *   owner and this account member, as the server's transfer leaves
 *   them, from the person's tap alone, never from the list.
 * - `tipNamed`: of the members this person removes, those
 *   the record this browser's next record goes on names
 *   (a rejected tip's included or pending), whether or
 *   not the chain counts them here: named "removed" too,
 *   never left to the builder's departure fill.
 */
export function rotationPlan(input: {
  me: string;
  roster: ListedForPlan[];
  includable: Iterable<string>;
  counted: Map<string, ChainRole>;
  removing: Iterable<string>;
  rejectedIncluded?: Iterable<string>;
  roleChanges?: Map<string, ChainRole>;
  claimsOwner?: boolean;
  handOverTo?: string;
  tipNamed?: Iterable<string>;
}): PlannedEntry[] {
  const includable = lowered(input.includable);
  const rejectedIncluded = lowered(input.rejectedIncluded ?? []);
  const tipNamed = lowered(input.tipNamed ?? []);
  const counted = loweredMap(input.counted);
  const roleChanges = loweredMap(input.roleChanges ?? new Map<string, ChainRole>());
  const handOverTo = input.handOverTo ? lc(input.handOverTo) : undefined;
  const selfRole: ChainRole | undefined = input.claimsOwner ? 'owner' : handOverTo ? 'member' : undefined;
  const plan: PlannedEntry[] = [{ userId: input.me, state: 'included', ...(selfRole ? { role: selfRole } : {}) }];
  const named = new Set([lc(input.me)]);
  // An own removal counts only for someone the chain still counts, or the
  // record this one goes on names; the chain never named anyone else, so
  // there is nothing to remove.
  for (const userId of [...input.removing].sort()) {
    if (!(counted.has(lc(userId)) || tipNamed.has(lc(userId))) || named.has(lc(userId))) continue;
    named.add(lc(userId));
    plan.push({ userId, state: 'removed' });
  }
  const removed = lowered(input.removing);
  for (const member of input.roster) {
    const id = lc(member.userId);
    // Someone this person removes is never given the new key, even one the
    // chain never counted (a newcomer ejected before any record).
    if (named.has(id) || removed.has(id)) continue;
    const role: ChainRole | undefined = id === handOverTo ? 'owner' : roleChanges.get(id);
    if (member.hasKeys && includable.has(id)) {
      plan.push({ userId: member.userId, state: 'included', ...(role ? { role } : {}) });
    } else if (counted.has(id) || rejectedIncluded.has(id)) {
      // Carried with the chain's commitment, so no keys are needed: a listed
      // member who has none now is carried too (the builder refuses a listed
      // member the plan leaves out).
      plan.push({ userId: member.userId, state: 'pending', ...(role ? { role } : {}) });
    } else {
      // Not in the chain yet and not allowed in: named in no record until an
      // admission or invitation lets them in.
      continue;
    }
    named.add(id);
  }
  return plan;
}

/**
 * A transition, the first record of a circle made without refresh records: the
 * confirmation rules (confirmed: included; every other listed member with
 * keys: pending), with every role exactly as the list shows it. Null when this
 * browser can't write one: its account isn't an owner or admin on the list,
 * the list doesn't show exactly one owner, or the owner has no published keys
 * (the circle stays legacy until they do; nobody else is ever named owner).
 * The caller passes a complete roster only.
 */
export function transitionPlan(input: { me: string; roster: ListedForPlan[]; confirmed: Iterable<string> }): PlannedEntry[] | null {
  const confirmed = lowered(input.confirmed);
  const mine = input.roster.find((m) => lc(m.userId) === lc(input.me));
  if (!mine || mine.role === 'member') return null;
  const owners = input.roster.filter((m) => m.role === 'owner');
  if (owners.length !== 1 || !owners[0].hasKeys) return null;
  const plan: PlannedEntry[] = [{ userId: input.me, state: 'included', role: mine.role }];
  const named = new Set([lc(input.me)]);
  for (const member of input.roster) {
    const id = lc(member.userId);
    if (!member.hasKeys || named.has(id)) continue;
    named.add(id);
    plan.push({ userId: member.userId, state: confirmed.has(id) ? 'included' : 'pending', role: member.role });
  }
  return plan;
}

/**
 * The listed owner's claim: an admin in the chain who is the owner on this
 * browser's list names itself owner, in the record that removes the chain's
 * owner (a listed old owner: only then), or once the chain counts no owner any
 * more (a gone owner: in its next rotation). Whether an owner this browser
 * doesn't list still counts is the chain's to say: a claim the builder refuses
 * is planned again without it, never retried in a loop. Nothing is ever claimed
 * on a completed claim's word alone.
 */
export function claimsOwner(input: {
  myChainRole: ChainRole | undefined;
  myListedRole: ChainRole | undefined;
  removing: Iterable<string>;
  counted: Map<string, ChainRole>;
}): boolean {
  if (input.myChainRole !== 'admin' || input.myListedRole !== 'owner') return false;
  const counted = loweredMap(input.counted);
  const removesOwner = [...lowered(input.removing)].some((id) => counted.get(id) === 'owner');
  const noOwnerKnown = ![...counted.values()].includes('owner');
  return removesOwner || noOwnerKnown;
}

/**
 * The versions a repair answers: rejected here for whom it includes (a member
 * included who isn't eligible, an entry that matches nobody confirmed, a role
 * or a removal without the right), or as misattributed (signed with another
 * member's key than its signer entry names: nothing is sealed under its key,
 * and only a repair brings writes back). A version rejected for its structure,
 * signature or chain is no record at all: no repair links to it.
 */
export function repairable(versions: VersionStatus[]): VersionStatus[] {
  const answers = new Set(['r2NotAllowed', 'r2UnmatchedEntry', 'role', 'removal', 'misattributed']);
  return versions.filter((v) => v.state === 'rejected' && answers.has(v.problem));
}
