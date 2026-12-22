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
 * Whether a record this browser keeps for the account can't be read: the
 * refresh record state (lib/refreshState), the trust records
 * (lib/deliveryApprovals) or the refresh ledger (lib/refreshLedger): a read
 * that threw, text that doesn't parse, a top level that isn't an object. Or
 * it holds a circle's entry that doesn't read in full. Such text is never
 * written over, so the page says so and offers the way forward: "Sync error.
 * Please sign in again." (SyncErrorBanner). The first sign-in after this
 * browser's own sign-out replaces text that still doesn't decode, or only the
 * entries that still don't read in full.
 */

import { createSignal } from 'solid-js';

export type KeptStore = 'records' | 'trust' | 'ledger';

const STORE_NAMES: Record<KeptStore, string> = { records: 'record state', trust: 'trust records', ledger: 'refresh ledger' };

const [unreadable, setUnreadable] = createSignal(false);
const logged = new Set<string>();

/** A kept record can't be read in this page load: the banner shows. */
export const storeUnreadable = unreadable;

const [signInNeeded, setSignInNeeded] = createSignal(false);

/**
 * This account's signing key changed on another device, and this page can't
 * open the new one without the password: the same banner, "Sync error.
 * Please sign in again."
 */
export function noteSignInNeeded(): void {
  setSignInNeeded(true);
}

/** Whether the banner shows: a kept record that can't be read, or a sign-in needed. */
export const syncErrorShown = (): boolean => unreadable() || signInNeeded();

/** Note an unreadable kept record: logged once per store and account, and the banner shows. */
export function noteStoreUnreadable(store: KeptStore, me: string): void {
  const key = `${store}:${me.toLowerCase()}`;
  if (!logged.has(key)) {
    logged.add(key);
    console.warn(`[store] this browser's kept ${STORE_NAMES[store]} can't be read: nothing is written over it; signing in again replaces it`);
  }
  setUnreadable(true);
}

/** Note a circle's entry that doesn't read in full (kept as it is, the circle strict): logged once, and the banner shows. */
export function noteEntryUnreadable(store: KeptStore, me: string): void {
  const key = `${store}:entry:${me.toLowerCase()}`;
  if (!logged.has(key)) {
    logged.add(key);
    console.warn(`[store] a circle's entry in this browser's kept ${STORE_NAMES[store]} doesn't read in full: it is kept as it is, and signing in again replaces it`);
  }
  setUnreadable(true);
}

const SIGNED_OUT_PREFIX = 'pingolin.signed_out_here.';

/**
 * This browser's own sign-out (authStore.logout): the next sign-in of this
 * account here is an explicit one, the one that may replace kept text that
 * still doesn't decode.
 */
export function markSignedOutHere(me: string | undefined): void {
  if (!me) return;
  try {
    localStorage.setItem(`${SIGNED_OUT_PREFIX}${me.toLowerCase()}`, '1');
  } catch {
    // Not marked: the next sign-in replaces nothing, and the banner stays.
  }
}

/** Whether this account signed out on this browser since it last signed in here; the mark goes. */
export function takeSignedOutHere(me: string): boolean {
  const key = `${SIGNED_OUT_PREFIX}${me.toLowerCase()}`;
  try {
    if (localStorage.getItem(key) === null) return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
