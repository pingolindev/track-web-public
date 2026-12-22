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

// Post-quantum only, kept.
//
// An account can sign a one-way statement: keys for it travel only as seals that stand alone, and
// its signatures count only as pairs. A browser that has verified that statement under the keys it
// pinned for the account keeps the fact here, for good. A server can withhold the statement from
// someone who has never seen it, but it cannot take it back from a browser that has kept it.
//
// What is kept is the whole identity the statement names: account, signing key, sharing key,
// X-Wing key, ML-DSA key. From then on those two post-quantum keys are the only ones this browser
// uses for that identity, whatever is pinned or served later (a forger with a quantum computer can
// make a new key statement, whose ML-DSA half is self-signed, but not one under the key kept here).
//
// The pins are one blob that every tab writes whole from its own memory, so a tab that loaded them
// before the fact was kept would write it away, and an approved key change rewrites the record. So
// this is not a field of a pin: every identity is a storage entry of its own, written once and
// never rewritten. Two tabs keeping different facts cannot lose each other's, two keeping the same
// fact write the same thing, and nothing in this module removes an entry. An approved key change
// needs nothing done either: the entry is named by the signing key, so it no longer matches the
// identity now pinned, and the new identity has made no statement.
//
// An entry that is there but does not read is `unreadable`, never `none`: "kept, but I cannot say
// what" must not turn into "nothing kept", and nothing here writes over it.

/** The products a statement speaks for; this app keeps Track's. */
export type KeptProduct = 'track';

/** The identity a kept statement names, beside the account and signing key that name the entry. */
export interface KeptIdentity {
  /** X25519 sharing key, hex (32 bytes). */
  sharingPubkeyHex: string;
  /** X-Wing key, hex (1216 bytes). */
  kemPubkeyHex: string;
  /** ML-DSA-65 key, hex (1952 bytes). */
  mldsaPubkeyHex: string;
  /** When this browser kept it, unix seconds. */
  keptAt: number;
}

export type Kept =
  | { state: 'kept'; identity: KeptIdentity }
  /** No entry for this identity: this browser has verified no statement of it. */
  | { state: 'none' }
  /** An entry is there and does not read, or storage cannot be read at all. */
  | { state: 'unreadable' };

export type KeepResult =
  /** Kept now. */
  | 'kept'
  /** Kept before, with the same keys. */
  | 'already'
  /** Kept before with other keys for the same account and signing key: the first stays. */
  | 'conflict'
  /** An entry is there and does not read: nothing was written. */
  | 'unreadable'
  /** Storage refused the write (full, or not available): not kept, the caller may try again. */
  | 'failed';

const PREFIX = 'pingolin.pq_only.v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hexOf = (bytes: number) => new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
const SIGNING = hexOf(32);
const SHARING = hexOf(32);
const KEM = hexOf(1216);
const MLDSA = hexOf(1952);

/**
 * The storage key of one identity's entry, or null when a name is not in its one spelling: ids as
 * lower-case hyphenated UUIDs, the signing key as 64 lower-case hex digits. Callers pass canonical
 * forms; a spelling this does not know names no entry rather than a second one.
 */
export function keptKey(account: string, userId: string, signingPubkeyHex: string, product: KeptProduct = 'track'): string | null {
  if (!UUID.test(account) || !UUID.test(userId) || !SIGNING.test(signingPubkeyHex)) return null;
  return `${PREFIX}.${product}.${account}.${userId}.${signingPubkeyHex}`;
}

/**
 * The signed-in account an entry of this store is kept for, or null for any other key. For the one
 * thing that ends an entry: the erasure of that account on this browser (lib/forgetAccount), which
 * removes everything the browser kept for it. Nothing else, and nothing in this module, removes
 * one.
 */
export function keptEntryAccount(key: string): string | null {
  if (!key.startsWith(`${PREFIX}.`)) return null;
  const parts = key.slice(PREFIX.length + 1).split('.');
  if (parts.length !== 4) return null;
  const [product, account, userId, signing] = parts;
  return /^[a-z]+$/.test(product) && UUID.test(account) && UUID.test(userId) && SIGNING.test(signing) ? account : null;
}

function parse(raw: string): KeptIdentity | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.sharingPubkeyHex !== 'string' || !SHARING.test(v.sharingPubkeyHex)) return null;
  if (typeof v.kemPubkeyHex !== 'string' || !KEM.test(v.kemPubkeyHex)) return null;
  if (typeof v.mldsaPubkeyHex !== 'string' || !MLDSA.test(v.mldsaPubkeyHex)) return null;
  if (typeof v.keptAt !== 'number' || !Number.isSafeInteger(v.keptAt) || v.keptAt < 0) return null;
  return { sharingPubkeyHex: v.sharingPubkeyHex, kemPubkeyHex: v.kemPubkeyHex, mldsaPubkeyHex: v.mldsaPubkeyHex, keptAt: v.keptAt };
}

function storageOrNull(storage?: Storage): Storage | null {
  if (storage) return storage;
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * What this browser has kept for the identity (`userId`, `signingPubkeyHex`) as the signed-in
 * `account`. Read from storage every time, so a fact another tab kept a moment ago counts here too.
 */
export function keptPqOnly(account: string, userId: string, signingPubkeyHex: string, storage?: Storage): Kept {
  const key = keptKey(account, userId, signingPubkeyHex);
  if (!key) return { state: 'none' };
  const store = storageOrNull(storage);
  if (!store) return { state: 'unreadable' };
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return { state: 'unreadable' };
  }
  if (raw === null) return { state: 'none' };
  const identity = parse(raw);
  return identity ? { state: 'kept', identity } : { state: 'unreadable' };
}

/**
 * Keeps the fact that the identity (`userId`, `signingPubkeyHex`) is post-quantum only, with the
 * keys its statement named. The caller has verified the statement under the keys it pinned for
 * that account; this only stores. An entry is written once: one already there stays whatever is
 * offered, and one that does not read is left as it is.
 */
export function keepPqOnly(
  account: string, userId: string, signingPubkeyHex: string,
  identity: { sharingPubkeyHex: string; kemPubkeyHex: string; mldsaPubkeyHex: string }, nowSeconds: number, storage?: Storage,
): KeepResult {
  const key = keptKey(account, userId, signingPubkeyHex);
  const entry = { ...identity, keptAt: Math.floor(nowSeconds) };
  // The same checks a read makes: nothing is written that would not read back.
  if (!key || !parse(JSON.stringify(entry))) return 'failed';
  const held = keptPqOnly(account, userId, signingPubkeyHex, storage);
  if (held.state === 'unreadable') return 'unreadable';
  if (held.state === 'kept') {
    const same = held.identity.sharingPubkeyHex === entry.sharingPubkeyHex
      && held.identity.kemPubkeyHex === entry.kemPubkeyHex && held.identity.mldsaPubkeyHex === entry.mldsaPubkeyHex;
    return same ? 'already' : 'conflict';
  }
  const store = storageOrNull(storage);
  if (!store) return 'failed';
  try {
    store.setItem(key, JSON.stringify(entry));
  } catch {
    return 'failed';
  }
  // Kept only if it reads back as written. Storage has no write-if-absent, so two tabs that keep
  // the same identity in the same instant both write; they verified the same statement under the
  // same pinned keys, so they write the same entry.
  const now = keptPqOnly(account, userId, signingPubkeyHex, storage);
  if (now.state !== 'kept') return now.state === 'unreadable' ? 'unreadable' : 'failed';
  const same = now.identity.sharingPubkeyHex === entry.sharingPubkeyHex
    && now.identity.kemPubkeyHex === entry.kemPubkeyHex && now.identity.mldsaPubkeyHex === entry.mldsaPubkeyHex;
  return same ? 'kept' : 'conflict';
}
