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
 * What the forget route deletes for an erased account: everything this
 * browser kept for that account, and nothing of anyone else's.
 *
 * - The account's own stores (lib/localState PER_ACCOUNT_PREFIXES), in any
 *   spelling of its id, with the `.premerge` copies of them; its waiting
 *   changes and notices; its ticks and device id (they are per-account keys).
 * - What older builds kept with no account in the key (LEGACY), and what this
 *   browser keeps for whoever is signed in (PER_BROWSER, the offline tiles),
 *   only when the browser's recorded owner (LAST_ACCOUNT, read before anything
 *   goes) is this account. Anyone else's, or nobody's: left, for the next
 *   sign-in's own rule.
 * - The tab's state, only when the tab is this account's, or keeps state with
 *   no account and the recorded owner is this account.
 * Never another account's stores, the live account's state, the auth cookie
 * (no request is made), the browser's push subscription, or ownerless
 * settings.
 */
import { canonicalIdOrNull } from './canonicalId';
import { keptEntryAccount } from './pqOnlyKept';
import { PREMERGE_SUFFIX } from './accountSpellings';
import {
  LAST_ACCOUNT, LEGACY, LEGACY_PREFIXES, LEGACY_TAB, PER_ACCOUNT_PREFIXES, PER_BROWSER, PER_BROWSER_DATABASES,
  TAB_ACCOUNT, TAB_STATE,
} from './localState';
import { IdbPendingStorage, PENDING_DB_NAME, type PendingStorage } from './pending/storage';
import { deleteAccountWhenIdle, webLocks, type PendingLocks } from './pending/lock';
import { clearPMTilesCache } from './pmtilesCaching';
import { announceSessionEnd } from './sessionEnd';

export interface ForgetDeps {
  local: Storage;
  session: Storage;
  /** The waiting-changes store, or null when this browser never kept one. */
  pending: () => Promise<PendingStorage | null>;
  /**
   * This browser's Web Locks: the delete of the waiting changes waits for a
   * pass over them to end (lib/pending/lock). Without them, at once.
   */
  locks?: () => PendingLocks | null;
  dropDatabase: (name: string) => void;
  dropTileCache: () => Promise<void>;
  /**
   * Tell this browser's open Track tabs the account is erased: they end
   * their session at once and show nothing more of it. Their own tab state
   * is theirs to drop; this page can't reach it.
   */
  announce?: (account: string) => void;
}

/** The account a per-account key is kept for (any spelling of its id; a `.premerge` copy is its), or null. */
export function accountOfKey(key: string): string | null {
  for (const prefix of PER_ACCOUNT_PREFIXES) {
    if (!key.startsWith(`${prefix}.`)) continue;
    let id = key.slice(prefix.length + 1);
    if (id.endsWith(PREMERGE_SUFFIX)) id = id.slice(0, -PREMERGE_SUFFIX.length);
    const account = canonicalIdOrNull(id);
    if (account) return account;
  }
  // What the account kept about others' post-quantum-only statements (lib/pqOnlyKept): an entry
  // per identity, named `…<account>.<member>.<signing key>`. Erasure is the one thing that ends them.
  return keptEntryAccount(key);
}

const keysOf = (storage: Storage): string[] => {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null) keys.push(k);
  }
  return keys;
};

const read = (storage: Storage, key: string): string | null => {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
};

const remove = (storage: Storage, key: string): void => {
  try {
    storage.removeItem(key);
  } catch { /* ignore */ }
};

/** Opened only when this browser kept it: a store that was never made isn't made here. */
async function pendingIfKept(): Promise<PendingStorage | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    if (typeof indexedDB.databases === 'function') {
      const kept = await indexedDB.databases();
      if (!kept.some((db) => db.name === PENDING_DB_NAME)) return null;
    }
  } catch { /* can't tell: open it */ }
  return new IdbPendingStorage();
}

export const browserDeps = (): ForgetDeps => ({
  local: localStorage,
  session: sessionStorage,
  pending: pendingIfKept,
  locks: webLocks,
  dropDatabase: (name) => {
    try { indexedDB.deleteDatabase(name); } catch { /* no IndexedDB here */ }
  },
  dropTileCache: () => clearPMTilesCache(),
  announce: (account) => announceSessionEnd('erased', account),
});

/**
 * `account`'s waiting changes and notices go, once no pass over them is
 * running (lib/pending/lock). For this route, and for an open tab that hears
 * the account was erased (stores/auth): nothing can ever send them now.
 */
export async function forgetWaitingChanges(
  account: string,
  deps: Pick<ForgetDeps, 'pending' | 'locks'> = { pending: pendingIfKept, locks: webLocks },
): Promise<void> {
  try {
    const store = await deps.pending();
    if (store) await deleteAccountWhenIdle(store, account, deps.locks?.() ?? null);
  } catch (e) {
    console.warn('[forget] the waiting changes could not be read:', e instanceof Error ? e.name : 'error');
  }
}

/**
 * Delete what this browser kept for `sub`, the erased account (canonical, as
 * the receipt names it). Every synchronous delete comes before the first wait,
 * so a store that holds up (IndexedDB, the tile cache) never keeps the rest
 * from going when the route moves on without it.
 */
export async function forgetAccountData(sub: string, deps: ForgetDeps = browserDeps()): Promise<void> {
  const account = canonicalIdOrNull(sub);
  if (!account || account !== sub) return;
  // First, so an open tab stops showing the account while the rest goes.
  try { deps.announce?.(account); } catch { /* best-effort */ }
  const { local, session } = deps;
  // Whose the browser's unnamed things and this tab are, read before anything goes.
  const owner = canonicalIdOrNull(read(local, LAST_ACCOUNT));
  const tabOwner = canonicalIdOrNull(read(session, TAB_ACCOUNT));
  const tabKeeps = TAB_STATE.some((k) => read(session, k) !== null);

  for (const key of keysOf(local)) {
    if (accountOfKey(key) === account) remove(local, key);
  }
  if (owner === account) {
    for (const key of [...LEGACY, ...PER_BROWSER, LAST_ACCOUNT]) remove(local, key);
    for (const key of keysOf(local)) {
      if (LEGACY_PREFIXES.some((prefix) => key.startsWith(prefix))) remove(local, key);
    }
  }
  if (tabOwner === account || (tabOwner === null && tabKeeps && owner === account)) {
    for (const key of [...TAB_STATE, TAB_ACCOUNT, ...LEGACY_TAB]) remove(session, key);
  }
  // Then what may have to wait.
  if (owner === account) {
    for (const db of PER_BROWSER_DATABASES) deps.dropDatabase(db);
  }
  const waits: Array<Promise<void>> = [forgetWaitingChanges(account, deps)];
  if (owner === account) {
    waits.push((async () => {
      try { await deps.dropTileCache(); } catch { /* ignore */ }
    })());
  }
  await Promise.all(waits);
}
