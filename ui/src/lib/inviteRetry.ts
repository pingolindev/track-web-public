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
 * An invitation the server refused with 409 invite_lookup_changed: the
 * address's account changed between this browser's look-up and the server's.
 * It is looked up and signed again, once, as the phones do (iOS
 * `inviteMember(…, lookupRetried: true, confirmed: confirmed, …)`), and never
 * a third time.
 *
 * With the same "It's them" the person gave, if any: then the invitation goes
 * to exactly the account and keys they confirmed, or to nobody: createInvite
 * answers "details changed" when the address now names another account or
 * other keys. Dropping it would let the second look-up sign an account nobody
 * saw (a new account has no pin, so nothing would ask "Is this really …?").
 * Without a confirmation the second look-up is what pressing Invite again
 * would be: a known account whose keys changed is asked about, a new one is a
 * first contact.
 */
export async function inviteWithOneRelookup<C, R extends { success: boolean; errorCode?: string }>(
  create: (confirmed?: C) => Promise<R>,
  confirmed?: C,
): Promise<R> {
  const first = await create(confirmed);
  if (first.success || first.errorCode !== 'invite_lookup_changed') return first;
  return create(confirmed);
}
