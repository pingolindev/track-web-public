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
 * The lock a pass over an account's waiting changes runs under, in whichever
 * tab runs it (stores/pendingChanges), and that a delete of them takes too: a
 * pass that read them can't put one back after they go (the forget route, and
 * an open tab that hears the account was erased).
 */
import type { PendingStorage } from './storage';

/** The part of the Web Locks API used here. */
export interface PendingLocks {
  request(name: string, fn: () => Promise<void>): Promise<void>;
}

export const pendingLockName = (account: string): string => `pingolin.pending.${account}`;

/** This browser's Web Locks, or null without them. */
export function webLocks(): PendingLocks | null {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as unknown as { locks?: Partial<PendingLocks> }).locks
    : undefined;
  return locks?.request ? (locks as PendingLocks) : null;
}

/** `account`'s waiting changes and notices go once no pass over them is running; without Web Locks, at once. */
export async function deleteAccountWhenIdle(store: PendingStorage, account: string, locks: PendingLocks | null): Promise<void> {
  if (!locks) {
    await store.deleteAccount(account);
    return;
  }
  await locks.request(pendingLockName(account), () => store.deleteAccount(account));
}
