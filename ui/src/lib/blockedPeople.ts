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
 * "Blocked people": addresses whose owners may not invite this person to a
 * circle (wording in en.json under `blockedPeople`).
 *
 * The server keeps the list and does all of the work (track-backend
 * `services/invite_blocks`): a blocked person's invitation is made and stays
 * pending for them, and this person is never told or shown it. This module is
 * the three requests and the decisions of the dialog.
 */
import { apiGet, apiPost, isApiSuccess } from './apiClient';

export interface BlockedPerson {
  blocked_email: string;
  created_at: string;
}

/** Something@something.something, with no spaces: enough to tell an address from a slip of the hand. */
const LOOKS_LIKE_AN_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The address to send for what was typed, or null when there is nothing to
 * send: not an address, one that is already on the list, or the person's own
 * (the server refuses that one; here the button simply stays off). Compared
 * whatever the case: the server stores every address in lower case.
 */
export function addressToBlock(
  typed: string,
  blocked: readonly { blocked_email: string }[],
  ownEmail?: string | null,
): string | null {
  const address = typed.trim();
  if (!LOOKS_LIKE_AN_ADDRESS.test(address)) return null;
  const lower = address.toLowerCase();
  if (ownEmail && ownEmail.trim().toLowerCase() === lower) return null;
  return blocked.some((b) => b.blocked_email.toLowerCase() === lower) ? null : address;
}

/** The list as it is shown: by address, whatever its case, the same in every browser and language. */
export function inListOrder<B extends { blocked_email: string }>(blocked: readonly B[]): B[] {
  const key = (b: B) => b.blocked_email.toLowerCase();
  return [...blocked].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** The person's list, or null when it could not be read (which is not "nobody is blocked"). */
export async function listBlockedPeople(): Promise<BlockedPerson[] | null> {
  try {
    const res = await apiGet<BlockedPerson[]>('/api/v1/invites/blocks');
    return isApiSuccess(res) && Array.isArray(res.data) ? res.data : null;
  } catch {
    return null;
  }
}

/**
 * The server's code for a block refused because the list holds as many
 * addresses as it may (track-backend `ErrorCode::BLOCKED_PEOPLE_LIMIT`, a 409).
 */
export const LIST_FULL_CODE = 'blocked_people_limit';

/**
 * What became of a block: the server took it; it refused because the list is
 * full; or it did not go through.
 *
 * A full list is not "did not go through": nothing was unreachable, and
 * trying again never helps, so the dialog says what it is (en.json
 * `blockedPeople.full`). Told apart by the server's code, never by its status
 * or its words.
 */
export type BlockOutcome = 'blocked' | 'full' | 'failed';

/** Block an address, and say what became of it. */
export async function blockPerson(email: string): Promise<BlockOutcome> {
  try {
    const res = await apiPost('/api/v1/invites/block', { email });
    if (isApiSuccess(res)) return 'blocked';
    return (res as { errorCode?: string }).errorCode === LIST_FULL_CODE ? 'full' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * Take an address off the list. True when the server took it.
 *
 * The address goes in the body, like a block's. In the path (`DELETE
 * /api/v1/invites/block/{email}`) it would stand in a proxy's access log:
 * every address a person unblocks, in the clear, for as long as the log is
 * kept.
 */
export async function unblockPerson(email: string): Promise<boolean> {
  try {
    return isApiSuccess(await apiPost('/api/v1/invites/unblock', { email }));
  } catch {
    return false;
  }
}

/** A block or an unblock the server took in this dialog, since it opened. */
export interface Settled {
  blocked: boolean;
  /** The address as it was typed or listed. */
  address: string;
  at: string;
}

/**
 * The list to show: the list as read just now (or what was on screen, when it
 * could not be read), put right by what the server has taken in this dialog.
 *
 * @param listed  the list as read back just now, or null when it could not be
 * @param shown   what was on screen
 * @param settled the blocks and unblocks the server took, by lower-cased address
 *
 * An address is on the list, or off it, because the server said so when it
 * took the request; a read can add to that and never take it back. Otherwise
 * a failed read after a block that went through would say "nothing has
 * changed yet" under it.
 */
export function listAsKnown<T extends { blocked_email: string; created_at: string }>(
  listed: readonly T[] | null,
  shown: readonly T[],
  settled: ReadonlyMap<string, Settled>,
): (T | BlockedPerson)[] {
  const key = (address: string) => address.toLowerCase();
  const out: (T | BlockedPerson)[] = (listed ?? shown).filter((b) => settled.get(key(b.blocked_email))?.blocked !== false);
  for (const [address, s] of settled) {
    if (s.blocked && !out.some((b) => key(b.blocked_email) === address)) {
      out.push({ blocked_email: s.address, created_at: s.at });
    }
  }
  return out;
}

/**
 * What stands under the field.
 *
 * "You haven't blocked anyone." is a statement about the server's list, so it
 * is made only for a list that was read and is empty. One that could not be
 * read shows no list at all (the failure is said above it).
 */
export function blockedListView(people: readonly unknown[] | null, loading: boolean): 'loading' | 'unread' | 'nobody' | 'people' {
  if (loading) return 'loading';
  if (people === null) return 'unread';
  return people.length > 0 ? 'people' : 'nobody';
}
